//! Persistent local plugin projects that run directly in the current host.

use crate::{error, plugin, plugin_platform, plugin_runtime, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::{Duration, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_PROJECT_LOGS: usize = 500;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevProject {
    pub id: String,
    pub project_root: String,
    pub plugin_id: String,
    #[serde(default)]
    pub source_plugin_id: String,
    pub name: String,
    pub version: String,
    pub mode: String,
    pub development_entry: Option<String>,
    pub manifest: plugin::ManifestV1,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub last_error: Option<String>,
    pub updated_at: u64,
}

impl DevProject {
    pub fn package_hash(&self) -> String {
        source_hash(Path::new(&self.project_root))
    }

    pub fn source_plugin_id(&self) -> &str {
        if self.source_plugin_id.is_empty() {
            &self.plugin_id
        } else {
            &self.source_plugin_id
        }
    }

    fn has_development_identity(&self) -> bool {
        !self.source_plugin_id.is_empty()
            && self.id.len() == 24
            && self.id.bytes().all(|byte| byte.is_ascii_hexdigit())
            && plugin::valid_plugin_id(&self.source_plugin_id)
            && self.plugin_id == development_plugin_id(&self.source_plugin_id, &self.id)
            && self.manifest.id == self.plugin_id
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registry {
    #[serde(default = "registry_version")]
    version: u32,
    projects: Vec<DevProject>,
}

fn registry_version() -> u32 {
    1
}

struct ProjectsState {
    path: PathBuf,
    registry_error: Option<String>,
    projects: Mutex<Vec<DevProject>>,
    registered_plugins: Mutex<HashSet<String>>,
    mutation: Mutex<()>,
    fingerprints: Mutex<HashMap<String, String>>,
    logs: Mutex<HashMap<String, VecDeque<super::DevLog>>>,
    next_cursor: Mutex<u64>,
    runtime_gate: tokio::sync::Mutex<()>,
    backend_offsets: Mutex<HashMap<String, u64>>,
}

impl ProjectsState {
    fn snapshot(&self) -> Vec<DevProject> {
        self.projects
            .lock()
            .map(|items| items.clone())
            .unwrap_or_default()
    }

    fn seed_source_fingerprint(&self, project: &DevProject, initial: String) -> Result<(), String> {
        self.fingerprints
            .lock()
            .map_err(error)?
            .entry(project.id.clone())
            .or_insert(initial);
        Ok(())
    }

    fn source_changed(&self, project: &DevProject) -> Result<bool, String> {
        let next = fingerprint(project)?;
        let previous = self
            .fingerprints
            .lock()
            .ok()
            .and_then(|mut items| items.insert(project.id.clone(), next.clone()));
        Ok(previous.is_some_and(|previous| previous != next) || project.last_error.is_some())
    }

    fn save(&self, projects: &[DevProject]) -> Result<(), String> {
        if let Some(message) = &self.registry_error {
            return Err(message.clone());
        }
        let bytes = serde_json::to_vec_pretty(&Registry {
            version: registry_version(),
            projects: projects.to_vec(),
        })
        .map_err(error)?;
        let temporary = self.path.with_extension("json.tmp");
        fs::write(&temporary, bytes).map_err(error)?;
        fs::rename(&temporary, &self.path).map_err(error)
    }

    fn log(&self, project_id: &str, level: &str, message: impl Into<String>) {
        self.log_source(project_id, "project", level, message);
    }

    fn log_source(&self, project_id: &str, source: &str, level: &str, message: impl Into<String>) {
        let Ok(mut cursor) = self.next_cursor.lock() else {
            return;
        };
        let Ok(mut logs) = self.logs.lock() else {
            return;
        };
        *cursor += 1;
        let entries = logs.entry(project_id.into()).or_default();
        entries.push_back(super::DevLog {
            cursor: *cursor,
            time: crate::model::now_millis(),
            source: source.chars().take(64).collect(),
            level: level.into(),
            message: message.into().chars().take(4096).collect(),
            generation: 0,
        });
        while entries.len() > MAX_PROJECT_LOGS {
            entries.pop_front();
        }
    }
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .to_string()
}

fn source_hash(path: &Path) -> String {
    let normalized = display_path(path).replace('\\', "/");
    #[cfg(windows)]
    let normalized = normalized.to_ascii_lowercase();
    format!("{:x}", Sha256::digest(normalized.as_bytes()))
}

fn development_plugin_id(source_id: &str, project_id: &str) -> String {
    let suffix = format!(".dev.{project_id}");
    let available = 128 - suffix.len();
    if source_id.len() <= available {
        return format!("{source_id}{suffix}");
    }
    let digest = format!("{:x}", Sha256::digest(source_id.as_bytes()));
    let prefix = source_id[..available - 17].trim_end_matches(['.', '-']);
    format!("{prefix}-{}{suffix}", &digest[..16])
}

fn development_title(value: &str) -> String {
    const SUFFIX: &str = " [开发]";
    if value.ends_with(SUFFIX) {
        return value.into();
    }
    let prefix: String = value.chars().take(64 - SUFFIX.chars().count()).collect();
    format!("{prefix}{SUFFIX}")
}

fn copy_legacy_development_data(
    data_directory: &Path,
    legacy_id: &str,
    development_id: &str,
) -> Result<(), String> {
    if !plugin::valid_plugin_id(legacy_id)
        || !plugin::valid_plugin_id(development_id)
        || legacy_id == development_id
    {
        return Err("开发数据迁移的插件 ID 无效。".into());
    }
    let root = data_directory.join("plugin-data");
    let source = root.join(legacy_id);
    let source_metadata = match fs::symlink_metadata(&source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("无法读取旧开发数据：{error}")),
    };
    if source_metadata.is_symlink() || !source_metadata.is_dir() {
        return Err("旧开发数据目录包含链接或不是目录，请检查后重试。".into());
    }
    let root = root.canonicalize().map_err(error)?;
    let source = source.canonicalize().map_err(error)?;
    if !source.starts_with(&root) {
        return Err("旧开发数据目录超出宿主管理范围。".into());
    }
    let destination = root.join(development_id);
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => return Ok(()),
        Ok(_) => return Err("开发数据目标不是普通目录，请检查后重试。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("无法检查开发数据目标：{error}")),
    }
    fn copy_tree(source: &Path, destination: &Path) -> Result<(), String> {
        for entry in fs::read_dir(source).map_err(error)? {
            let entry = entry.map_err(error)?;
            let metadata = fs::symlink_metadata(entry.path()).map_err(error)?;
            if metadata.is_symlink() {
                return Err("旧开发数据包含链接，已保留原数据，请检查后重试。".into());
            }
            let target = destination.join(entry.file_name());
            if metadata.is_dir() {
                fs::create_dir(&target).map_err(error)?;
                copy_tree(&entry.path(), &target)?;
            } else if metadata.is_file() {
                fs::copy(entry.path(), target).map_err(error)?;
            } else {
                return Err("旧开发数据包含不支持的文件类型，请检查后重试。".into());
            }
        }
        Ok(())
    }
    // Publish a complete copy in one rename. A failed copy only removes this
    // newly created temporary directory; the source remains available.
    let staging = tempfile::Builder::new()
        .prefix(".development-migration-")
        .tempdir_in(&root)
        .map_err(error)?;
    copy_tree(&source, staging.path())?;
    fs::rename(staging.path(), &destination).map_err(error)?;
    Ok(())
}

fn canonical_root(path: &Path) -> Result<PathBuf, String> {
    let root = path
        .canonicalize()
        .map_err(|e| format!("项目目录不可用：{e}"))?;
    if !root.is_dir() {
        return Err("请选择插件项目目录。".into());
    }
    Ok(root)
}

pub fn validate_development_url(value: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(value).map_err(|_| "本地开发服务地址无效。")?;
    if url.scheme() != "http"
        || !matches!(
            url.host_str(),
            Some("localhost" | "127.0.0.1" | "::1" | "[::1]")
        )
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("开发服务只能使用本机 localhost、127.0.0.1 或 ::1 的 HTTP 地址。".into());
    }
    Ok(url)
}

fn source_file(root: &Path, relative: &str) -> Result<PathBuf, String> {
    plugin::validate_package_path(relative)?;
    let canonical = root
        .join(relative)
        .canonicalize()
        .map_err(|e| format!("项目文件不可用 {relative}：{e}"))?;
    if !canonical.starts_with(root) {
        return Err(format!("项目文件超出源码目录：{relative}"));
    }
    Ok(canonical)
}

fn read_project(path: &Path) -> Result<DevProject, String> {
    let root = canonical_root(path)?;
    let manifest_path = source_file(&root, "manifest.json")?;
    if fs::metadata(&manifest_path).map_err(error)?.len() > MAX_MANIFEST_BYTES {
        return Err("项目清单不能超过 128 KB。".into());
    }
    let bytes = fs::read(&manifest_path).map_err(error)?;
    let mut raw: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("manifest.json 格式无效：{e}"))?;
    let object = raw.as_object_mut().ok_or("manifest.json 必须是对象。")?;
    let development = object.remove("development");
    let configured_entry = match development {
        Some(Value::Object(mut value)) => {
            let entry = value.remove("entry");
            if !value.is_empty() {
                return Err("development 目前只支持 entry 字段。".into());
            }
            match entry {
                None => None,
                Some(Value::String(value)) if !value.trim().is_empty() => {
                    Some(value.trim().to_string())
                }
                _ => return Err("development.entry 必须是非空字符串。".into()),
            }
        }
        None => None,
        _ => return Err("development 必须是对象。".into()),
    };
    let mut manifest: plugin::ManifestV1 =
        serde_json::from_value(raw).map_err(|e| format!("插件清单格式无效：{e}"))?;
    let server = configured_entry
        .as_ref()
        .is_some_and(|value| value.contains("://"));
    if let Some(entry) = configured_entry.as_deref().filter(|_| server) {
        validate_development_url(entry)?;
    }
    let release_entry = manifest.entry.clone();
    let has_ui = !manifest.entry.is_empty() || configured_entry.is_some();
    let development_entry = if server {
        configured_entry
    } else if let Some(entry) = configured_entry {
        Some(entry)
    } else if has_ui && root.join("src/index.html").is_file() {
        Some("src/index.html".into())
    } else if has_ui {
        Some(manifest.entry.clone())
    } else {
        None
    };
    if server {
        if manifest.entry.is_empty() {
            manifest.entry = "index.html".into();
        }
    } else if let Some(entry) = &development_entry {
        manifest.entry = entry.clone();
    }
    if let Some(source_entry) = development_entry.as_deref().filter(|_| !server) {
        let release_directory = Path::new(&release_entry).parent().unwrap_or(Path::new(""));
        let source_directory = Path::new(source_entry).parent().unwrap_or(Path::new(""));
        let source_relative = |relative: &str| -> String {
            if let Ok(suffix) = Path::new(relative).strip_prefix(release_directory) {
                let candidate = source_directory.join(suffix);
                if root.join(&candidate).exists() {
                    return candidate.to_string_lossy().replace('\\', "/");
                }
            }
            relative.into()
        };
        manifest.icon = manifest.icon.as_deref().map(source_relative);
        manifest.resources = manifest
            .resources
            .iter()
            .map(|relative| source_relative(relative))
            .collect();
    }
    // A development backend starts when the developer opens it. Its release
    // lifecycle remains unchanged in the project's original manifest.
    if manifest.backend.is_some() {
        manifest.lifecycle = Some("on-demand".into());
        if manifest.contributes.commands.is_empty() {
            manifest.contributes.commands.push(plugin::PluginCommand {
                internal: false,
                open_mode: None,
                id: "main".into(),
                mode: None,
                title: manifest.name.clone(),
                description: "启动开发后台".into(),
                keywords: vec![manifest.id.rsplit('.').next().unwrap_or("plugin").into()],
                accepts: None,
            });
        }
    }
    let mut files = HashMap::new();
    if !manifest.entry.is_empty() {
        let entry = if server {
            root.join(&manifest.entry)
        } else {
            source_file(&root, &manifest.entry)?
        };
        if !server && !entry.is_file() {
            return Err("开发页面入口必须是 HTML 文件。".into());
        }
        files.insert(manifest.entry.clone(), entry);
    }
    if let Some(backend) = &manifest.backend {
        let file = source_file(&root, backend)?;
        if !file.is_file() {
            return Err("开发后台入口必须是文件。".into());
        }
        files.insert(backend.clone(), file);
    }
    if let Some(icon) = &manifest.icon {
        files.insert(icon.clone(), source_file(&root, icon)?);
    }
    for relative in &manifest.resources {
        files.insert(relative.clone(), source_file(&root, relative)?);
    }
    plugin::validate_manifest(&manifest, Some(env!("CARGO_PKG_VERSION")), &files)?;
    let key = source_hash(&root);
    let source_plugin_id = manifest.id.clone();
    let name = manifest.name.clone();
    manifest.id = development_plugin_id(&source_plugin_id, &key[..24]);
    manifest.name = development_title(&manifest.name);
    for command in &mut manifest.contributes.commands {
        command.title = development_title(&command.title);
    }
    plugin::validate_manifest(&manifest, Some(env!("CARGO_PKG_VERSION")), &files)?;
    Ok(DevProject {
        id: key[..24].into(),
        project_root: display_path(&root),
        plugin_id: manifest.id.clone(),
        source_plugin_id,
        name,
        version: manifest.version.clone(),
        mode: if server {
            "server"
        } else if has_ui {
            "static"
        } else {
            "node"
        }
        .into(),
        development_entry,
        manifest,
        running: false,
        last_error: None,
        updated_at: crate::model::now_millis(),
    })
}

fn register(app: &AppHandle, project: DevProject) -> Result<DevProject, String> {
    register_project(app, project, false)
}

fn refresh_project(app: &AppHandle, project: DevProject) -> Result<DevProject, String> {
    register_project(app, project, true)
}

fn register_project(
    app: &AppHandle,
    mut project: DevProject,
    existing_only: bool,
) -> Result<DevProject, String> {
    let app_state = app.state::<AppState>();
    let _installation = app_state
        .plugin_install_lock
        .try_lock()
        .map_err(|_| "插件管理正在处理其他操作，请稍后重试。".to_string())?;
    let state = app.state::<ProjectsState>();
    let _mutation = state.mutation.lock().map_err(error)?;
    let previous_projects = state.snapshot();
    let mut projects = previous_projects.clone();
    if existing_only && !projects.iter().any(|item| item.id == project.id) {
        return Err("开发项目已移除。".into());
    }
    // Capture a new project's source before registration publishes it to the
    // polling watcher. A save during registration must remain detectable.
    let initial_fingerprint = if previous_projects.iter().any(|item| item.id == project.id) {
        None
    } else {
        Some(fingerprint(&project)?)
    };
    if let Some(previous) = projects.iter().find(|item| item.id == project.id) {
        if previous.source_plugin_id() != project.source_plugin_id() {
            return Err("开发项目的插件 ID 已变化，请先移除旧项目，再重新导入。".into());
        }
        project.running = previous.running;
    }
    if projects
        .iter()
        .any(|item| item.id != project.id && item.plugin_id == project.plugin_id)
    {
        return Err("生成的开发插件 ID 已关联其他目录，请检查项目登记。".into());
    }
    let legacy_id = previous_projects
        .iter()
        .find(|item| item.id == project.id)
        .map(|_| project.source_plugin_id());
    if let Some(existing) = projects.iter_mut().find(|item| item.id == project.id) {
        *existing = project.clone();
    } else {
        projects.insert(0, project.clone());
    }
    let permissions = project
        .manifest
        .declared_capabilities()
        .into_iter()
        .map(|item| item.id)
        .collect::<Vec<_>>();
    let database = app_state.database.lock().map_err(error)?;
    let mut migrated = false;
    let result = database.register_development_plugin(
        &project.plugin_id,
        &serde_json::to_string(&project.manifest).map_err(error)?,
        &project.package_hash(),
        &permissions,
        legacy_id,
        |copy_data| {
            if copy_data {
                copy_legacy_development_data(
                    &app_state.data_directory,
                    project.source_plugin_id(),
                    &project.plugin_id,
                )?;
                migrated = true;
            }
            state.save(&projects)
        },
    );
    if let Err(message) = result {
        let restore = state.save(&previous_projects);
        return Err(match restore {
            Ok(()) => format!("无法登记开发项目，原登记和数据已保留：{message}"),
            Err(restore) => format!("无法登记开发项目：{message}；登记恢复失败，可重试：{restore}"),
        });
    }
    drop(database);
    if let Some(initial) = initial_fingerprint {
        state.seed_source_fingerprint(&project, initial)?;
    }
    *state.projects.lock().map_err(error)? = projects;
    state
        .registered_plugins
        .lock()
        .map_err(error)?
        .insert(project.plugin_id.clone());
    if migrated {
        state.log(
            &project.id,
            "info",
            "旧开发数据已复制到独立开发 ID，原数据副本已保留。身份绑定的凭据请重新配置。",
        );
    }
    Ok(project)
}

fn emit_projects(app: &AppHandle) {
    let _ = app.emit("dev-projects-changed", ());
}

fn find_project(app: &AppHandle, project_id: &str) -> Result<DevProject, String> {
    app.state::<ProjectsState>()
        .snapshot()
        .into_iter()
        .find(|item| item.id == project_id)
        .ok_or("未找到开发项目。".into())
}

pub fn project_for_plugin(app: &AppHandle, plugin_id: &str) -> Option<DevProject> {
    let state = app.try_state::<ProjectsState>()?;
    if !state.registered_plugins.lock().ok()?.contains(plugin_id) {
        return None;
    }
    state
        .snapshot()
        .into_iter()
        .find(|item| item.plugin_id == plugin_id && item.has_development_identity())
}

pub fn source_root(app: &AppHandle, plugin_id: &str) -> Option<PathBuf> {
    project_for_plugin(app, plugin_id).map(|project| PathBuf::from(project.project_root))
}

pub fn is_development_plugin(app: &AppHandle, plugin_id: &str) -> bool {
    project_for_plugin(app, plugin_id).is_some()
}

pub fn record_log(app: &AppHandle, plugin_id: &str, source: &str, level: &str, message: &str) {
    let Some(project) = project_for_plugin(app, plugin_id) else {
        return;
    };
    if let Some(state) = app.try_state::<ProjectsState>() {
        state.log_source(&project.id, source, level, message);
    }
}

pub fn runtime_url(_app: &AppHandle, _plugin_id: &str, _session_id: &str) -> Option<String> {
    None
}

pub fn resolve_runtime(
    app: &AppHandle,
    installed: &plugin::InstalledPlugin,
) -> Result<Option<plugin::RuntimeBundle>, String> {
    let Some(project) = project_for_plugin(app, &installed.manifest.id) else {
        return Ok(None);
    };
    if !installed.descriptor.enabled {
        return Err("开发插件已停用。".into());
    }
    let entry_html = if project.mode == "static" {
        let root = canonical_root(Path::new(&project.project_root))?;
        let file = source_file(&root, &installed.manifest.entry)?;
        if fs::metadata(&file).map_err(error)?.len() > plugin::MAX_UI_FILE_BYTES {
            return Err("开发页面入口超过 16 MiB。".into());
        }
        fs::read_to_string(file).map_err(|e| format!("无法读取开发页面：{e}"))?
    } else {
        String::new()
    };
    Ok(Some(plugin::RuntimeBundle {
        manifest: installed.manifest.clone(),
        package_hash: installed.descriptor.package_hash.clone(),
        icon: installed.descriptor.icon.clone(),
        entry_html,
        files: Vec::new(),
    }))
}

pub fn setup(app: &AppHandle) -> Result<(), String> {
    let path = app
        .state::<AppState>()
        .data_directory
        .join("developer-projects.json");
    let loaded = (|| -> Result<Vec<DevProject>, String> {
        match fs::read(&path) {
            Ok(bytes) => {
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err("开发项目登记文件超过大小限制。".into());
                }
                let registry: Registry = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("开发项目登记文件损坏：{e}"))?;
                if registry.version != registry_version() {
                    return Err("开发项目登记版本不受支持。".into());
                }
                Ok(registry.projects)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(format!("无法读取开发项目登记：{error}")),
        }
    })();
    // A damaged developer registry must not prevent the launcher from opening.
    // Preserve the file and report the problem inside the developer center.
    let (projects, registry_error) = match loaded {
        Ok(projects) => (projects, None),
        Err(message) => (Vec::new(), Some(message)),
    };
    app.manage(ProjectsState {
        path,
        registry_error,
        projects: Mutex::new(projects),
        registered_plugins: Mutex::new(HashSet::new()),
        mutation: Mutex::new(()),
        fingerprints: Mutex::new(HashMap::new()),
        logs: Mutex::new(HashMap::new()),
        next_cursor: Mutex::new(0),
        runtime_gate: tokio::sync::Mutex::new(()),
        backend_offsets: Mutex::new(HashMap::new()),
    });
    for previous in app.state::<ProjectsState>().snapshot() {
        match read_project(Path::new(&previous.project_root))
            .and_then(|project| register(app, project))
        {
            Ok(project) => {
                if let Ok(fingerprint) = fingerprint(&project) {
                    if let Ok(mut fingerprints) = app.state::<ProjectsState>().fingerprints.lock() {
                        fingerprints.insert(project.id, fingerprint);
                    }
                }
            }
            Err(message) => {
                set_project_error(app, &previous.id, &message);
                let app_state = app.state::<AppState>();
                if let Ok(database) = app_state.database.lock() {
                    if database
                        .plugin(&previous.plugin_id)?
                        .is_some_and(|row| row.package_hash == previous.package_hash())
                    {
                        let _ = database.set_plugin_enabled(&previous.plugin_id, false);
                    }
                };
            }
        }
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(700));
        loop {
            interval.tick().await;
            let projects = handle.state::<ProjectsState>().snapshot();
            for project in projects {
                let changed = match handle.state::<ProjectsState>().source_changed(&project) {
                    Ok(value) => value,
                    Err(message) => {
                        set_project_error(&handle, &project.id, &message);
                        continue;
                    }
                };
                if !changed {
                    continue;
                }
                match read_project(Path::new(&project.project_root))
                    .and_then(|next| refresh_project(&handle, next))
                {
                    Ok(next) => {
                        handle.state::<ProjectsState>().log(
                            &next.id,
                            "info",
                            "源码已更新，正在刷新开发插件。",
                        );
                        let _ = crate::publish_index(&handle);
                        let _ = handle.emit("plugins-changed", ());
                        emit_projects(&handle);
                        let _ = handle.emit(
                            "dev-source-changed",
                            json!({"projectId":next.id,"pluginId":next.plugin_id}),
                        );
                    }
                    Err(message) => set_project_error(&handle, &project.id, &message),
                }
            }
        }
    });
    Ok(())
}

fn set_project_error(app: &AppHandle, project_id: &str, message: &str) {
    let state = app.state::<ProjectsState>();
    let Ok(_mutation) = state.mutation.lock() else {
        return;
    };
    let mut projects = state.snapshot();
    let Some(project) = projects.iter_mut().find(|item| item.id == project_id) else {
        return;
    };
    if project.last_error.as_deref() == Some(message) {
        return;
    }
    let plugin_id = project_for_plugin(app, &project.plugin_id).map(|project| project.plugin_id);
    project.last_error = Some(message.into());
    project.updated_at = crate::model::now_millis();
    let _ = state.save(&projects);
    if let Ok(mut items) = state.projects.lock() {
        *items = projects;
    }
    state.log(project_id, "error", message);
    if let Some(dev_state) = app.try_state::<super::DevState>() {
        let mut active_project = false;
        dev_state.mutate(|inner| {
            if plugin_id
                .as_deref()
                .is_some_and(|plugin_id| inner.snapshot.plugin_id.as_deref() == Some(plugin_id))
            {
                inner.snapshot.last_error = Some(message.into());
                active_project = true;
            }
        });
        if active_project {
            super::emit_state(app);
        }
    }
    emit_projects(app);
    let mut event = json!({"projectId":project_id,"message":message});
    if let Some(plugin_id) = plugin_id {
        event["pluginId"] = json!(plugin_id);
    }
    let _ = app.emit("dev-project-error", event);
}

fn fingerprint(project: &DevProject) -> Result<String, String> {
    fn visit(
        path: &Path,
        relative: &Path,
        digest: &mut Sha256,
        count: &mut usize,
    ) -> Result<(), String> {
        let metadata = fs::symlink_metadata(path).map_err(|e| format!("读取源码失败：{e}"))?;
        if metadata.file_type().is_symlink() {
            return Ok(());
        }
        if metadata.is_dir() {
            let mut children = fs::read_dir(path)
                .map_err(error)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(error)?;
            children.sort_by_key(|item| item.file_name());
            for child in children {
                if matches!(
                    child.file_name().to_str(),
                    Some(".git" | ".qtools" | "node_modules" | "target")
                ) || child
                    .path()
                    .extension()
                    .is_some_and(|value| value == "qplugin")
                {
                    continue;
                }
                visit(
                    &child.path(),
                    &relative.join(child.file_name()),
                    digest,
                    count,
                )?;
            }
        } else if metadata.is_file() {
            *count += 1;
            if *count > 32768 {
                return Err("项目源码文件过多，超过自动监听限制。".into());
            }
            digest.update(relative.to_string_lossy().as_bytes());
            digest.update(metadata.len().to_le_bytes());
            let modified = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map(|value| value.as_nanos())
                .unwrap_or_default();
            digest.update(modified.to_le_bytes());
        }
        Ok(())
    }
    let root = canonical_root(Path::new(&project.project_root))?;
    let mut digest = Sha256::new();
    let mut count = 0;
    if project.mode == "server" {
        for relative in [
            Some("manifest.json"),
            Some("package.json"),
            project
                .manifest
                .backend
                .as_deref()
                .map(|value| value.split('/').next().unwrap_or(value)),
        ]
        .into_iter()
        .flatten()
        {
            if root.join(relative).exists() {
                visit(
                    &root.join(relative),
                    Path::new(relative),
                    &mut digest,
                    &mut count,
                )?;
            }
        }
    } else {
        visit(&root, Path::new(""), &mut digest, &mut count)?;
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[tauri::command]
pub fn dev_list_projects(app: AppHandle, window: WebviewWindow) -> Result<Vec<DevProject>, String> {
    crate::host(&window)?;
    let project_state = app.state::<ProjectsState>();
    if let Some(message) = &project_state.registry_error {
        return Err(message.clone());
    }
    let mut projects = project_state.snapshot();
    let registered_plugins = project_state
        .registered_plugins
        .lock()
        .map_err(error)?
        .clone();
    let app_state = app.state::<AppState>();
    let sessions = app_state.plugin_sessions.lock().map_err(error)?;
    for project in &mut projects {
        project.running = project.has_development_identity()
            && registered_plugins.contains(&project.plugin_id)
            && sessions
                .values()
                .any(|session| session.plugin_id == project.plugin_id);
    }
    Ok(projects)
}

#[tauri::command]
pub fn dev_import_project(
    app: AppHandle,
    window: WebviewWindow,
    project_root: String,
) -> Result<DevProject, String> {
    crate::host(&window)?;
    let project = register(&app, read_project(Path::new(&project_root))?)?;
    app.state::<ProjectsState>().log(
        &project.id,
        "info",
        "已关联源码目录，可直接在当前宿主运行。",
    );
    crate::publish_index(&app)?;
    let _ = app.emit("plugins-changed", ());
    emit_projects(&app);
    Ok(project)
}

fn tooling_paths(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let executable = std::env::current_exe().map_err(error)?;
    let directory = executable.parent().ok_or("无法确定程序目录。")?;
    let resource = app.path().resource_dir().map_err(error)?;
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = [
        directory.join("node").join(node_name),
        resource.join("node").join(node_name),
        source.join("vendor/node").join(node_name),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .ok_or("随程序提供的 Node 运行时缺失。")?;
    let cli = [
        directory.join("resources/qtools-plugin/bin/qtools-plugin.mjs"),
        resource.join("resources/qtools-plugin/bin/qtools-plugin.mjs"),
        resource.join("qtools-plugin/bin/qtools-plugin.mjs"),
        source.join("../tools/qtools-plugin/bin/qtools-plugin.mjs"),
    ]
    .into_iter()
    .find(|path| path.is_file())
    .ok_or("插件开发工具缺失，请使用完整安装包。")?;
    Ok((node, cli))
}

async fn run_tool(app: &AppHandle, root: &Path, arguments: &[String]) -> Result<String, String> {
    let (node, cli) = tooling_paths(app)?;
    let mut command = tokio::process::Command::new(node);
    command
        .arg(display_path(&cli))
        .args(arguments)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let result = tokio::time::timeout(Duration::from_secs(180), command.output())
        .await
        .map_err(|_| "插件工具执行超时。")?
        .map_err(|e| format!("无法执行插件工具：{e}"))?;
    let output = format!(
        "{}{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    if !result.status.success() {
        return Err(format!(
            "插件工具执行失败：{}",
            output.chars().take(8192).collect::<String>()
        ));
    }
    Ok(output)
}

#[tauri::command]
pub async fn dev_create_project(
    app: AppHandle,
    window: WebviewWindow,
    project_root: String,
    template: String,
    id: Option<String>,
    name: Option<String>,
) -> Result<DevProject, String> {
    crate::host(&window)?;
    if !matches!(
        template.as_str(),
        "ui" | "react" | "vue" | "node" | "hybrid"
    ) {
        return Err("未知的插件模板。".into());
    }
    let root = PathBuf::from(project_root.trim());
    if !root.is_absolute() {
        return Err("请填写新项目的完整目录。".into());
    }
    let parent = root.parent().ok_or("项目目录无效。")?;
    if !parent.is_dir() {
        return Err("新项目的父目录不存在。".into());
    }
    let mut arguments = vec![
        "init".into(),
        display_path(&root),
        "--template".into(),
        template,
    ];
    if let Some(id) = id.filter(|value| !value.trim().is_empty()) {
        arguments.extend(["--id".into(), id.trim().into()]);
    }
    if let Some(name) = name.filter(|value| !value.trim().is_empty()) {
        arguments.extend(["--name".into(), name.trim().into()]);
    }
    run_tool(&app, parent, &arguments).await?;
    dev_import_project(app, window, display_path(&root))
}

fn notify_ended_sessions(
    app: &AppHandle,
    project: &DevProject,
    sessions: &[(String, String)],
    incoming_owner: Option<&str>,
) {
    for (session_id, owner_label) in sessions {
        if incoming_owner == Some(owner_label.as_str()) {
            continue;
        }
        let _ = app.emit_to(
            owner_label.as_str(),
            "dev-session-ended",
            json!({"sessionId":session_id,"pluginId":project.plugin_id}),
        );
    }
}

async fn stop_project_sessions(
    app: &AppHandle,
    project: &DevProject,
    incoming_owner: Option<&str>,
) -> Result<Vec<(String, String)>, String> {
    // A failed legacy migration can retain the source ID in the registry. It
    // must never stop the release plugin that currently owns that source ID.
    if project_for_plugin(app, &project.plugin_id).is_none() {
        return Ok(Vec::new());
    }
    let state = app.state::<AppState>();
    state.plugin_runtime.stop(app, &project.plugin_id).await?;
    let (ended, closing_windows) = {
        let mut sessions = state.plugin_sessions.lock().map_err(error)?;
        let ended = sessions
            .iter()
            .filter(|(_, session)| session.plugin_id == project.plugin_id)
            .map(|(id, session)| (id.clone(), session.owner_label.clone()))
            .collect::<Vec<_>>();
        let closing_windows = sessions
            .values()
            .filter(|session| session.plugin_id == project.plugin_id)
            .flat_map(|session| {
                std::iter::once(session.owner_label.clone()).chain(
                    session
                        .pending_transfer
                        .as_ref()
                        .map(|transfer| transfer.target_label.clone()),
                )
            })
            .collect::<std::collections::HashSet<_>>();
        sessions.retain(|_, session| session.plugin_id != project.plugin_id);
        (ended, closing_windows)
    };
    state
        .plugin_launches
        .lock()
        .map_err(error)?
        .retain(|_, launch| launch.runtime.manifest.id != project.plugin_id);
    for (session_id, _) in &ended {
        plugin_platform::cleanup_session(&state, &session_id);
        super::view_closed(app, &session_id);
    }
    notify_ended_sessions(app, project, &ended, incoming_owner);
    for label in closing_windows {
        if label.starts_with("plugin-") && incoming_owner != Some(label.as_str()) {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
    }
    crate::sync_launcher_window_level(app);
    Ok(ended)
}

fn validate_expected_session(
    session: Option<&plugin::Session>,
    plugin_id: &str,
    owner_label: &str,
) -> Result<(), String> {
    if !session
        .is_some_and(|session| session.plugin_id == plugin_id && session.owns_window(owner_label))
    {
        return Err("开发插件会话已更新或已结束，请重新打开项目。".into());
    }
    Ok(())
}

fn authorize_development_run(
    sessions: &HashMap<String, plugin::Session>,
    plugin_id: &str,
    owner_label: &str,
    expected_session_id: Option<&str>,
) -> Result<(), String> {
    if let Some(expected) = expected_session_id {
        return validate_expected_session(sessions.get(expected), plugin_id, owner_label);
    }
    if matches!(owner_label, "main" | "settings")
        || sessions
            .values()
            .any(|session| session.plugin_id == plugin_id && session.owns_window(owner_label))
    {
        Ok(())
    } else {
        Err("此窗口没有可重载的开发插件会话。".into())
    }
}

fn validate_development_target(
    closing_windows: &std::collections::HashSet<String>,
    owner_label: &str,
    window_exists: bool,
) -> Result<(), String> {
    if !window_exists || closing_windows.contains(owner_label) {
        Err("开发插件窗口已关闭，已取消本次运行。".into())
    } else {
        Ok(())
    }
}

fn validate_development_run_state(
    closing_windows: &std::collections::HashSet<String>,
    sessions: &HashMap<String, plugin::Session>,
    plugin_id: &str,
    owner_label: &str,
    window_exists: bool,
    session_id: Option<&str>,
) -> Result<(), String> {
    validate_development_target(closing_windows, owner_label, window_exists)?;
    if let Some(session_id) = session_id {
        validate_expected_session(sessions.get(session_id), plugin_id, owner_label)?;
    }
    Ok(())
}

fn validate_development_launch(
    app: &AppHandle,
    plugin_id: &str,
    owner_label: &str,
    session_id: Option<&str>,
) -> Result<(), String> {
    let window_exists = app.get_webview_window(owner_label).is_some();
    let state = app.state::<AppState>();
    let closing = state.plugin_closing_windows.lock().map_err(error)?;
    let sessions = state.plugin_sessions.lock().map_err(error)?;
    validate_development_run_state(
        &closing,
        &sessions,
        plugin_id,
        owner_label,
        window_exists,
        session_id,
    )
}

async fn discard_cancelled_launch(app: &AppHandle, launch: &plugin::PluginLaunch) {
    let state = app.state::<AppState>();
    let session_id = &launch.activation.session_id;
    if let Ok(mut sessions) = state.plugin_sessions.lock() {
        sessions.remove(session_id);
    }
    if let Ok(mut launches) = state.plugin_launches.lock() {
        launches.remove(session_id);
    }
    plugin_platform::cleanup_session(&state, session_id);
    super::view_closed(app, session_id);
    crate::sync_launcher_window_level(app);
    let plugin_id = &launch.runtime.manifest.id;
    let has_session = state
        .plugin_sessions
        .lock()
        .map(|sessions| {
            sessions
                .values()
                .any(|session| session.plugin_id == *plugin_id)
        })
        .unwrap_or(true);
    if !has_session {
        let _ = state.plugin_runtime.stop(app, plugin_id).await;
    }
}

pub fn stop_closed_project_runtime(app: &AppHandle, plugin_id: &str) {
    if !is_development_plugin(app, plugin_id) {
        return;
    }
    let app = app.clone();
    let plugin_id = plugin_id.to_owned();
    tauri::async_runtime::spawn(async move {
        let projects = app.state::<ProjectsState>();
        // Wait for an in-flight activation to finish, then stop only if another
        // run has not already installed a replacement view for this project.
        let _runtime = projects.runtime_gate.lock().await;
        let state = app.state::<AppState>();
        let has_session = state
            .plugin_sessions
            .lock()
            .map(|sessions| {
                sessions
                    .values()
                    .any(|session| session.plugin_id == plugin_id)
            })
            .unwrap_or(true);
        if !has_session {
            let _ = state.plugin_runtime.stop(&app, &plugin_id).await;
        }
    });
}

fn development_command(
    manifest: &plugin::ManifestV1,
    requested: Option<&str>,
    automatic_refresh: bool,
) -> Result<String, String> {
    let commands = &manifest.contributes.commands;
    if let Some(requested) = requested {
        if commands.iter().any(|command| command.id == requested) {
            return Ok(requested.into());
        }
        if !automatic_refresh {
            return Err("开发插件命令不存在，请重新选择命令。".into());
        }
    }
    commands
        .first()
        .map(|command| command.id.clone())
        .ok_or("开发插件没有可运行的命令。".into())
}

#[tauri::command]
pub async fn dev_open_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    command_id: Option<String>,
    text: Option<String>,
) -> Result<plugin::PluginLaunch, String> {
    crate::host(&window)?;
    let main = app.get_webview_window("main").ok_or("宿主主窗口不存在。")?;
    let launch = dev_run_project(app.clone(), main, project_id, command_id, text, None).await?;
    if !crate::desktop::detached(
        &app,
        &launch.runtime.manifest,
        &launch.activation.command_id,
    ) {
        crate::show_launcher(&app)?;
    }
    Ok(launch)
}

#[tauri::command]
pub async fn dev_run_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    command_id: Option<String>,
    text: Option<String>,
    expected_session_id: Option<String>,
) -> Result<plugin::PluginLaunch, String> {
    let project_state = app.state::<ProjectsState>();
    let _runtime = project_state.runtime_gate.lock().await;
    let previous = find_project(&app, &project_id)?;
    {
        let state = app.state::<AppState>();
        let sessions = state.plugin_sessions.lock().map_err(error)?;
        authorize_development_run(
            &sessions,
            &previous.plugin_id,
            window.label(),
            expected_session_id.as_deref(),
        )?;
    }
    if text.as_ref().is_some_and(|value| value.len() > 1024) {
        return Err("开发插件启动文本不能超过 1024 字节。".into());
    }
    let project = match read_project(Path::new(&previous.project_root))
        .and_then(|next| register(&app, next))
    {
        Ok(project) => project,
        Err(message) => {
            set_project_error(&app, &project_id, &message);
            return Err(message);
        }
    };
    let command_id = development_command(
        &project.manifest,
        command_id.as_deref(),
        expected_session_id.is_some(),
    )?;
    let ended = stop_project_sessions(&app, &project, Some(window.label())).await?;
    // CloseRequested can run while stopping a slow backend. A retained window
    // handle does not mean its native target can still accept a new view.
    validate_development_launch(&app, &project.plugin_id, window.label(), None)?;
    let prepared = crate::prepare_dev_plugin_session(
        &app,
        &window,
        plugin::StartSessionInput {
            plugin_id: project.plugin_id.clone(),
            command_id,
            invocation: "search".into(),
            query: text.unwrap_or_default(),
            context: None,
        },
    );
    let launch = match prepared {
        Ok(launch) => launch,
        Err(message) => {
            let _ = stop_project_sessions(&app, &project, None).await;
            notify_ended_sessions(&app, &project, &ended, None);
            set_project_error(&app, &project_id, &message);
            return Err(message);
        }
    };
    if let Err(message) = validate_development_launch(
        &app,
        &project.plugin_id,
        window.label(),
        Some(&launch.activation.session_id),
    ) {
        discard_cancelled_launch(&app, &launch).await;
        notify_ended_sessions(&app, &project, &ended, None);
        return Err(message);
    }
    if project.manifest.backend.is_some() {
        if let Err(message) =
            plugin_runtime::activate(&app, &project.plugin_id, Some(launch.activation.clone()))
                .await
        {
            let _ = stop_project_sessions(&app, &project, None).await;
            notify_ended_sessions(&app, &project, &ended, None);
            set_project_error(&app, &project_id, &message);
            return Err(message);
        }
    }
    if let Err(message) = validate_development_launch(
        &app,
        &project.plugin_id,
        window.label(),
        Some(&launch.activation.session_id),
    ) {
        discard_cancelled_launch(&app, &launch).await;
        notify_ended_sessions(&app, &project, &ended, None);
        return Err(message);
    }
    // Preparation already bound this exact view. Rebinding after an await could
    // otherwise recreate DevState for a session removed by CloseRequested.
    if project.manifest.backend.is_some() {
        super::notify_runtime_ready(&app, &launch.activation.session_id);
    }
    app.state::<ProjectsState>()
        .log(&project.id, "info", "开发插件已在当前宿主中打开。");
    if window.label() == "main"
        && crate::desktop::detached(
            &app,
            &launch.runtime.manifest,
            &launch.activation.command_id,
        )
    {
        crate::desktop::launch(app.clone(), window.clone(), &launch).await?;
        emit_projects(&app);
        return Ok(launch);
    }
    let _ = app.emit_to(
        window.label(),
        "dev-command-launch",
        json!({"launch":launch}),
    );
    emit_projects(&app);
    Ok(launch)
}

#[tauri::command]
pub async fn dev_stop_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
) -> Result<(), String> {
    crate::host(&window)?;
    let project_state = app.state::<ProjectsState>();
    let _runtime = project_state.runtime_gate.lock().await;
    let app_state = app.state::<AppState>();
    let _installation = app_state.plugin_install_lock.lock().await;
    let project = find_project(&app, &project_id)?;
    stop_project_sessions(&app, &project, None).await?;
    let mut event = json!({"projectId":project.id});
    if project_for_plugin(&app, &project.plugin_id).is_some() {
        event["pluginId"] = json!(project.plugin_id);
    }
    let _ = app.emit("dev-project-stopped", event);
    app.state::<ProjectsState>()
        .log(&project.id, "info", "开发插件已停止。");
    emit_projects(&app);
    Ok(())
}

#[tauri::command]
pub async fn dev_remove_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
) -> Result<(), String> {
    crate::host(&window)?;
    let project_state = app.state::<ProjectsState>();
    let _runtime = project_state.runtime_gate.lock().await;
    let app_state = app.state::<AppState>();
    let _installation = app_state.plugin_install_lock.lock().await;
    let project = find_project(&app, &project_id)?;
    stop_project_sessions(&app, &project, None).await?;
    let mut stopped_event = json!({"projectId":project.id});
    if project_for_plugin(&app, &project.plugin_id).is_some() {
        stopped_event["pluginId"] = json!(project.plugin_id);
    }
    let state = app.state::<ProjectsState>();
    let _mutation = state.mutation.lock().map_err(error)?;
    let previous = state.snapshot();
    let mut projects = previous.clone();
    projects.retain(|item| item.id != project_id);
    state.save(&projects)?;
    let detached = (|| {
        app.state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .detach_development_plugin(&project.plugin_id, &project.package_hash())
    })();
    if let Err(message) = detached {
        state.save(&previous).map_err(|restore| {
            format!("移除开发登记失败：{message}；恢复登记文件失败：{restore}")
        })?;
        return Err(message);
    }
    *state.projects.lock().map_err(error)? = projects;
    state
        .registered_plugins
        .lock()
        .map_err(error)?
        .remove(&project.plugin_id);
    if let Ok(mut fingerprints) = state.fingerprints.lock() {
        fingerprints.remove(&project_id);
    }
    crate::publish_index(&app)?;
    let _ = app.emit("plugins-changed", ());
    let _ = app.emit("dev-project-stopped", stopped_event);
    emit_projects(&app);
    Ok(())
}

#[tauri::command]
pub fn dev_update_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    development_entry: String,
) -> Result<DevProject, String> {
    crate::host(&window)?;
    let project = find_project(&app, &project_id)?;
    let root = canonical_root(Path::new(&project.project_root))?;
    let path = source_file(&root, "manifest.json")?;
    let previous = fs::read(&path).map_err(error)?;
    let mut manifest: Value = serde_json::from_slice(&previous).map_err(error)?;
    let object = manifest
        .as_object_mut()
        .ok_or("manifest.json 必须是对象。")?;
    let entry = development_entry.trim();
    if entry.is_empty() {
        object.remove("development");
    } else {
        if entry.contains("://") {
            validate_development_url(entry)?;
        } else {
            source_file(&root, entry)?;
        }
        object.insert("development".into(), json!({"entry":entry}));
    }
    fs::write(&path, serde_json::to_vec_pretty(&manifest).map_err(error)?).map_err(error)?;
    match read_project(&root).and_then(|next| refresh_project(&app, next)) {
        Ok(next) => {
            emit_projects(&app);
            crate::publish_index(&app)?;
            let _ = app.emit(
                "dev-source-changed",
                json!({"projectId":next.id,"pluginId":next.plugin_id}),
            );
            Ok(next)
        }
        Err(message) => {
            let _ = fs::write(path, previous);
            Err(message)
        }
    }
}

#[tauri::command]
pub fn dev_open_project_directory(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
) -> Result<(), String> {
    crate::host(&window)?;
    let project = find_project(&app, &project_id)?;
    let root = canonical_root(Path::new(&project.project_root))?;
    crate::platform::launch(&display_path(&root))
}

#[tauri::command]
pub async fn dev_choose_project_directory(window: WebviewWindow) -> Result<Option<String>, String> {
    crate::host(&window)?;
    let path = rfd::AsyncFileDialog::new()
        .set_title("选择插件项目目录")
        .pick_folder()
        .await;
    Ok(path.map(|handle| display_path(handle.path())))
}

#[tauri::command]
pub fn dev_open_devtools(
    app: AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> Result<(), String> {
    let app_state = app.state::<AppState>();
    let plugin_id = {
        let sessions = app_state.plugin_sessions.lock().map_err(error)?;
        let session = sessions.get(&session_id).ok_or("开发插件会话已结束。")?;
        if !session.owns_window(window.label()) {
            return Err("只能调试当前窗口中的开发插件。".into());
        }
        session.plugin_id.clone()
    };
    if !is_development_plugin(&app, &plugin_id) {
        return Err("调试工具仅适用于开发插件。".into());
    }
    window.open_devtools();
    Ok(())
}

#[tauri::command]
pub async fn dev_pack_project(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
) -> Result<Value, String> {
    crate::host(&window)?;
    let project = find_project(&app, &project_id)?;
    let root = canonical_root(Path::new(&project.project_root))?;
    let directory = root.join(".qtools/packages");
    fs::create_dir_all(&directory).map_err(error)?;
    let output = directory.join(format!(
        "{}-{}.qplugin",
        project.source_plugin_id(),
        project.version
    ));
    match run_tool(
        &app,
        &root,
        &[
            "pack".into(),
            ".".into(),
            "--out".into(),
            display_path(&output),
        ],
    )
    .await
    {
        Ok(log) => {
            app.state::<ProjectsState>().log(&project.id, "info", log);
            Ok(
                json!({"path":display_path(&output),"bytes":fs::metadata(output).map_err(error)?.len()}),
            )
        }
        Err(message) => {
            app.state::<ProjectsState>()
                .log(&project.id, "error", &message);
            Err(message)
        }
    }
}

#[tauri::command]
pub fn dev_project_logs(
    app: AppHandle,
    window: WebviewWindow,
    project_id: String,
    cursor: Option<u64>,
    limit: Option<usize>,
) -> Result<Value, String> {
    crate::host(&window)?;
    let project = find_project(&app, &project_id)?;
    let state = app.state::<ProjectsState>();
    if project.manifest.backend.is_some() && project_for_plugin(&app, &project.plugin_id).is_some()
    {
        let path = app
            .state::<AppState>()
            .data_directory
            .join("plugin-data")
            .join(&project.plugin_id)
            .join("runtime.log");
        if let Ok(mut file) = fs::File::open(path) {
            if let Ok(metadata) = file.metadata() {
                let length = metadata.len();
                if let Ok(mut offsets) = state.backend_offsets.lock() {
                    let previous = offsets.get(&project_id).copied().unwrap_or(0);
                    let offset = if previous > length { 0 } else { previous }
                        .max(length.saturating_sub(128 * 1024));
                    if file.seek(SeekFrom::Start(offset)).is_ok() {
                        let mut bytes = Vec::new();
                        if file.take(128 * 1024).read_to_end(&mut bytes).is_ok() {
                            for line in String::from_utf8_lossy(&bytes).lines().take(300) {
                                state.log_source(&project_id, "node", "info", line);
                            }
                            offsets.insert(project_id.clone(), offset + bytes.len() as u64);
                        }
                    }
                }
            }
        }
    }
    let logs = state.logs.lock().map_err(error)?;
    let entries = logs
        .get(&project_id)
        .map(|entries| {
            entries
                .iter()
                .filter(|entry| entry.cursor > cursor.unwrap_or(0))
                .take(limit.unwrap_or(200).min(MAX_PROJECT_LOGS))
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let next_cursor = entries
        .last()
        .map(|entry| entry.cursor)
        .unwrap_or(cursor.unwrap_or(0));
    Ok(json!({"items":entries,"nextCursor":next_cursor}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_state(root: &Path) -> ProjectsState {
        ProjectsState {
            path: root.join("developer-projects.json"),
            registry_error: None,
            projects: Mutex::new(Vec::new()),
            registered_plugins: Mutex::new(HashSet::new()),
            mutation: Mutex::new(()),
            fingerprints: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            next_cursor: Mutex::new(0),
            runtime_gate: tokio::sync::Mutex::new(()),
            backend_offsets: Mutex::new(HashMap::new()),
        }
    }

    fn session(plugin_id: &str, owner: &str) -> plugin::Session {
        plugin::Session {
            plugin_id: plugin_id.into(),
            command_id: "main".into(),
            granted_permissions: std::collections::HashSet::new(),
            requests: VecDeque::new(),
            request_sequence: Default::default(),
            ready: true,
            owner_label: owner.into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        }
    }

    fn manifest(root: &Path, extra: Value) {
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/index.html"), "<html>source</html>").unwrap();
        let mut value = json!({"manifestVersion":3,"id":"dev.example.project","version":"0.1.0","name":"源码项目","engines":{"qtools":"*"},"entry":"dist/index.html","contributes":{"commands":[{"id":"main","title":"源码项目","keywords":["project"]}]}});
        for (key, extra_value) in extra.as_object().unwrap() {
            value[key] = extra_value.clone();
        }
        fs::write(
            root.join("manifest.json"),
            serde_json::to_vec(&value).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn static_project_uses_source_without_build_output() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        assert_eq!(project.mode, "static");
        assert_eq!(project.manifest.entry, "src/index.html");
        assert!(!directory.path().join("dist").exists());
        assert_eq!(project.package_hash().len(), 64);
        assert_eq!(project.id.len(), 24);
    }

    #[test]
    fn development_identity_is_stable_and_does_not_rewrite_the_source_manifest() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        manifest(first.path(), json!({}));
        manifest(second.path(), json!({}));
        let source = fs::read(first.path().join("manifest.json")).unwrap();
        let project = read_project(first.path()).unwrap();
        let refreshed = read_project(first.path()).unwrap();
        let other = read_project(second.path()).unwrap();
        assert_eq!(project.source_plugin_id(), "dev.example.project");
        assert_eq!(
            project.plugin_id,
            format!("dev.example.project.dev.{}", project.id)
        );
        assert_eq!(project.plugin_id, project.manifest.id);
        assert_eq!(project.plugin_id, refreshed.plugin_id);
        assert_ne!(project.plugin_id, other.plugin_id);
        assert!(project.has_development_identity());
        assert_eq!(project.manifest.name, "源码项目 [开发]");
        assert_eq!(refreshed.manifest.name, project.manifest.name);
        assert_eq!(
            refreshed.manifest.contributes.commands[0].title,
            "源码项目 [开发]"
        );
        assert_eq!(
            fs::read(first.path().join("manifest.json")).unwrap(),
            source
        );
        assert_eq!(project.name, "源码项目");
    }

    #[test]
    fn long_source_ids_keep_legal_distinct_development_ids_and_bounded_titles() {
        let directory = tempfile::tempdir().unwrap();
        let first_id = format!("{}.bc", "a".repeat(125));
        let second_id = format!("{}.bd", "a".repeat(125));
        assert_eq!(first_id.len(), 128);
        assert!(plugin::valid_plugin_id(&first_id));
        manifest(
            directory.path(),
            json!({"id": first_id, "name": "名".repeat(64)}),
        );
        let first = read_project(directory.path()).unwrap();
        manifest(directory.path(), json!({"id": second_id}));
        let second = read_project(directory.path()).unwrap();
        assert!(plugin::valid_plugin_id(&first.plugin_id));
        assert!(plugin::valid_plugin_id(&second.plugin_id));
        assert!(first.plugin_id.len() <= 128);
        assert!(second.plugin_id.len() <= 128);
        assert_ne!(first.plugin_id, second.plugin_id);
        assert!(first.plugin_id.ends_with(&format!(".dev.{}", first.id)));
        assert_eq!(first.manifest.name.chars().count(), 64);
        assert!(first.manifest.name.ends_with(" [开发]"));
        assert_eq!(development_title("已经标注 [开发]"), "已经标注 [开发]");
    }

    #[test]
    fn legacy_registry_records_keep_the_source_id_without_claiming_a_runtime() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let mut legacy = serde_json::to_value(&project).unwrap();
        legacy.as_object_mut().unwrap().remove("sourcePluginId");
        legacy["pluginId"] = json!(project.source_plugin_id());
        legacy["manifest"]["id"] = json!(project.source_plugin_id());
        let parsed: DevProject = serde_json::from_value(legacy).unwrap();
        assert!(parsed.source_plugin_id.is_empty());
        assert_eq!(parsed.source_plugin_id(), project.source_plugin_id());
        assert!(!parsed.has_development_identity());
        let registry: Registry =
            serde_json::from_value(json!({"version":1,"projects":[parsed]})).unwrap();
        assert_eq!(
            registry.projects[0].source_plugin_id(),
            project.source_plugin_id()
        );
    }

    #[test]
    fn legacy_node_data_copy_preserves_source_and_never_replaces_existing_target_data() {
        let directory = tempfile::tempdir().unwrap();
        let old_id = "dev.example.project";
        let new_id = "dev.example.project.dev.1234";
        let source = directory.path().join("plugin-data").join(old_id);
        let target = directory.path().join("plugin-data").join(new_id);
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::write(source.join("nested/state.json"), "original").unwrap();
        copy_legacy_development_data(directory.path(), old_id, new_id).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("nested/state.json")).unwrap(),
            "original"
        );
        assert_eq!(
            fs::read_to_string(source.join("nested/state.json")).unwrap(),
            "original"
        );
        fs::write(target.join("nested/state.json"), "new development data").unwrap();
        fs::write(source.join("extra.json"), "old additional data").unwrap();
        copy_legacy_development_data(directory.path(), old_id, new_id).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("nested/state.json")).unwrap(),
            "new development data"
        );
        assert!(!target.join("extra.json").exists());
    }

    #[test]
    fn failed_legacy_node_data_copy_can_retry_without_modifying_the_original() {
        let directory = tempfile::tempdir().unwrap();
        let old_id = "dev.example.project";
        let new_id = "dev.example.project.dev.1234";
        let source = directory.path().join("plugin-data").join(old_id);
        let target = directory.path().join("plugin-data").join(new_id);
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("state.json"), "saved state").unwrap();
        fs::write(&target, "preserve target file").unwrap();
        assert!(copy_legacy_development_data(directory.path(), old_id, new_id).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "preserve target file");
        assert_eq!(
            fs::read_to_string(source.join("state.json")).unwrap(),
            "saved state"
        );
        fs::remove_file(&target).unwrap();
        copy_legacy_development_data(directory.path(), old_id, new_id).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("state.json")).unwrap(),
            "saved state"
        );
        assert_eq!(
            fs::read_to_string(source.join("state.json")).unwrap(),
            "saved state"
        );
    }

    #[test]
    fn queued_refresh_requires_the_same_existing_session_and_window() {
        let id = "dev.example.project";
        let original = session(id, "settings");
        assert!(validate_expected_session(Some(&original), id, "settings").is_ok());
        assert!(validate_expected_session(Some(&original), id, "main").is_err());
        assert!(
            validate_expected_session(Some(&original), "dev.example.other", "settings").is_err()
        );
        assert!(validate_expected_session(None, id, "settings").is_err());
    }

    #[test]
    fn detached_refresh_requires_ownership_of_the_same_development_project() {
        let id = "dev.example.project";
        let label = "plugin-first-session";
        let sessions = HashMap::from([("replacement-session".into(), session(id, label))]);
        assert!(authorize_development_run(&sessions, id, label, None).is_ok());
        assert!(
            authorize_development_run(&sessions, id, label, Some("replacement-session")).is_ok()
        );
        assert!(authorize_development_run(&sessions, id, label, Some("first-session")).is_err());
        assert!(authorize_development_run(&sessions, id, "plugin-unrelated", None).is_err());
        assert!(authorize_development_run(&sessions, "dev.example.other", label, None).is_err());
        assert!(authorize_development_run(&sessions, id, "main", None).is_ok());
        assert!(authorize_development_run(&sessions, id, "settings", None).is_ok());
        assert!(
            authorize_development_run(&sessions, id, "main", Some("replacement-session")).is_err()
        );
    }

    #[test]
    fn transfer_target_cannot_reload_before_it_owns_the_view() {
        let id = "dev.example.project";
        let mut current = session(id, "main");
        current
            .begin_transfer("main", "plugin-target".into(), None)
            .unwrap();
        let mut sessions = HashMap::from([("session".into(), current)]);
        assert!(authorize_development_run(&sessions, id, "plugin-target", None).is_err());
        sessions
            .get_mut("session")
            .unwrap()
            .mark_ready("plugin-target")
            .unwrap();
        assert!(authorize_development_run(&sessions, id, "plugin-target", None).is_ok());
    }

    #[test]
    fn closing_during_backend_stop_cancels_reload_before_a_new_session_is_prepared() {
        let id = "dev.example.project";
        let owner = "plugin-first-session";
        let mut closing = std::collections::HashSet::new();
        let sessions = HashMap::new();
        assert!(
            validate_development_run_state(&closing, &sessions, id, owner, true, None,).is_ok()
        );
        closing.insert(owner.to_owned());
        // CloseRequested precedes native destruction: a registered handle alone
        // must not permit this run to recreate its removed view.
        assert!(
            validate_development_run_state(&closing, &sessions, id, owner, true, None,).is_err()
        );
        assert!(
            validate_development_run_state(&closing, &sessions, id, owner, false, None,).is_err()
        );
        // A transfer may recreate the same target after cancellation.
        closing.remove(owner);
        assert!(
            validate_development_run_state(&closing, &sessions, id, owner, true, None,).is_ok()
        );
    }

    #[test]
    fn activation_completion_requires_the_original_live_session_and_owner() {
        let id = "dev.example.project";
        let owner = "plugin-original-session";
        let closing = std::collections::HashSet::new();
        let mut sessions = HashMap::from([("current".into(), session(id, owner))]);
        assert!(validate_development_run_state(
            &closing,
            &sessions,
            id,
            owner,
            true,
            Some("current"),
        )
        .is_ok());
        sessions.remove("current");
        assert!(validate_development_run_state(
            &closing,
            &sessions,
            id,
            owner,
            true,
            Some("current"),
        )
        .is_err());
        sessions.insert("replacement".into(), session(id, owner));
        assert!(validate_development_run_state(
            &closing,
            &sessions,
            id,
            owner,
            true,
            Some("current"),
        )
        .is_err());
        sessions.insert("current".into(), session(id, "main"));
        assert!(validate_development_run_state(
            &closing,
            &sessions,
            id,
            owner,
            true,
            Some("current"),
        )
        .is_err());
        sessions.insert("current".into(), session(id, owner));
        assert!(validate_development_run_state(
            &closing,
            &sessions,
            id,
            owner,
            false,
            Some("current"),
        )
        .is_err());
    }

    #[test]
    fn renamed_command_falls_back_only_for_an_automatic_source_refresh() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let mut project = read_project(directory.path()).unwrap();
        assert_eq!(
            development_command(&project.manifest, Some("main"), false).unwrap(),
            "main"
        );
        project.manifest.contributes.commands[0].id = "renamed".into();
        assert!(development_command(&project.manifest, Some("main"), false).is_err());
        assert_eq!(
            development_command(&project.manifest, Some("main"), true).unwrap(),
            "renamed"
        );
        project.manifest.contributes.commands.clear();
        assert!(development_command(&project.manifest, Some("main"), true).is_err());
    }

    #[test]
    fn development_artwork_uses_source_beside_the_source_entry() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({"icon":"dist/icon.svg"}));
        fs::write(directory.path().join("src/icon.svg"), "<svg/>").unwrap();
        let project = read_project(directory.path()).unwrap();
        assert_eq!(project.manifest.icon.as_deref(), Some("src/icon.svg"));
        assert!(!directory.path().join("dist").exists());
    }

    #[test]
    fn service_project_accepts_only_local_development_urls() {
        let directory = tempfile::tempdir().unwrap();
        manifest(
            directory.path(),
            json!({"development":{"entry":"http://127.0.0.1:5173/"}}),
        );
        let project = read_project(directory.path()).unwrap();
        assert_eq!(project.mode, "server");
        assert_eq!(
            project.development_entry.as_deref(),
            Some("http://127.0.0.1:5173/")
        );
        for invalid in [
            "https://example.com/",
            "https://127.0.0.1:5173/",
            "file:///C:/private",
            "http://localhost.example.com/",
            "http://name@127.0.0.1:5173/",
            "http://127.0.0.1/#fragment",
        ] {
            assert!(validate_development_url(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn headless_project_gets_a_development_command_without_source_changes() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir_all(directory.path().join("backend")).unwrap();
        fs::write(directory.path().join("backend/index.mjs"), "export {};").unwrap();
        manifest(
            directory.path(),
            json!({"entry":"","backend":"backend/index.mjs","lifecycle":"persistent","contributes":{"commands":[]}}),
        );
        let project = read_project(directory.path()).unwrap();
        assert_eq!(project.mode, "node");
        assert_eq!(project.manifest.contributes.commands[0].id, "main");
        assert_eq!(project.manifest.lifecycle.as_deref(), Some("on-demand"));
        let original: Value =
            serde_json::from_slice(&fs::read(directory.path().join("manifest.json")).unwrap())
                .unwrap();
        assert!(original["contributes"]["commands"]
            .as_array()
            .unwrap()
            .is_empty());
        assert_eq!(original["lifecycle"], "persistent");
    }

    #[test]
    fn source_fingerprint_excludes_tool_output_and_observes_source_edits() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let initial = fingerprint(&project).unwrap();
        fs::create_dir_all(directory.path().join(".qtools/packages")).unwrap();
        fs::write(
            directory.path().join(".qtools/packages/test.qplugin"),
            "archive",
        )
        .unwrap();
        assert_eq!(fingerprint(&project).unwrap(), initial);
        fs::write(
            directory.path().join("src/index.html"),
            "<html>changed source</html>",
        )
        .unwrap();
        assert_ne!(fingerprint(&project).unwrap(), initial);
    }

    #[test]
    fn source_watcher_detects_first_save_before_initial_poll() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let state = project_state(directory.path());
        state
            .seed_source_fingerprint(&project, fingerprint(&project).unwrap())
            .unwrap();

        fs::write(
            directory.path().join("src/index.html"),
            "<html>saved immediately after import</html>",
        )
        .unwrap();

        assert!(state.source_changed(&project).unwrap());
        assert!(!state.source_changed(&project).unwrap());
    }

    #[test]
    fn source_watcher_retains_save_during_initial_registration() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let state = project_state(directory.path());
        let initial = fingerprint(&project).unwrap();

        // Registration may perform disk writes before publishing the project.
        // The baseline must be the earlier sample, not a fresh post-save read.
        fs::write(
            directory.path().join("src/index.html"),
            "<html>saved while registration was in progress</html>",
        )
        .unwrap();
        state.seed_source_fingerprint(&project, initial).unwrap();

        assert!(state.source_changed(&project).unwrap());
    }

    #[test]
    fn source_watcher_does_not_reload_an_unchanged_import() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let state = project_state(directory.path());
        state
            .seed_source_fingerprint(&project, fingerprint(&project).unwrap())
            .unwrap();

        assert!(!state.source_changed(&project).unwrap());
        assert!(!state.source_changed(&project).unwrap());
    }

    #[test]
    fn source_watcher_preserves_an_existing_baseline_when_seeded_again() {
        let directory = tempfile::tempdir().unwrap();
        manifest(directory.path(), json!({}));
        let project = read_project(directory.path()).unwrap();
        let state = project_state(directory.path());
        state
            .seed_source_fingerprint(&project, fingerprint(&project).unwrap())
            .unwrap();
        fs::write(
            directory.path().join("src/index.html"),
            "<html>pending source update</html>",
        )
        .unwrap();
        state
            .seed_source_fingerprint(&project, fingerprint(&project).unwrap())
            .unwrap();

        assert!(state.source_changed(&project).unwrap());
    }

    #[test]
    fn server_fingerprint_leaves_frontend_edits_to_the_development_service() {
        let directory = tempfile::tempdir().unwrap();
        manifest(
            directory.path(),
            json!({"development":{"entry":"http://localhost:5173/"}}),
        );
        let project = read_project(directory.path()).unwrap();
        let initial = fingerprint(&project).unwrap();
        fs::write(
            directory.path().join("src/index.html"),
            "<html>hot update</html>",
        )
        .unwrap();
        assert_eq!(fingerprint(&project).unwrap(), initial);
    }
}
