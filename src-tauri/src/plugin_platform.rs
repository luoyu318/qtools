use crate::{
    plugin,
    plugin_host::{Grant, GrantSpec, Identity, PluginError},
    AppState,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, mpsc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State, WebviewWindow};

type Result<T> = std::result::Result<T, PluginError>;
fn internal(error: impl std::fmt::Display) -> PluginError {
    PluginError::new("E_INTERNAL", error.to_string())
}
fn invalid(message: &str) -> PluginError {
    PluginError::new("E_INVALID_PARAMS", message)
}
fn permission(message: &str) -> PluginError {
    PluginError::new("E_PERMISSION_DENIED", message)
}
fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("请求参数缺少必需的文本字段。"))
}

fn readonly_fields<'a>(
    params: &'a Value,
    fields: &[&str],
) -> Result<&'a serde_json::Map<String, Value>> {
    let object = params
        .as_object()
        .ok_or_else(|| invalid("请求参数必须是对象。"))?;
    if object.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err(invalid("请求包含不支持的字段。"));
    }
    Ok(object)
}

fn readonly_page(params: &Value) -> Result<(usize, usize)> {
    let object = readonly_fields(params, &["offset", "limit"])?;
    let offset = match object.get("offset") {
        None => 0,
        Some(value) => value
            .as_u64()
            .filter(|offset| *offset <= u32::MAX as u64)
            .ok_or_else(|| invalid("分页偏移须为 0–4294967295 的整数。"))?,
    };
    let limit = match object.get("limit") {
        None => 100,
        Some(value) => value
            .as_u64()
            .filter(|limit| (1..=100).contains(limit))
            .ok_or_else(|| invalid("每页数量须为 1–100 的整数。"))?,
    };
    Ok((offset as usize, limit as usize))
}

fn readonly_storage_key(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|key| !key.is_empty() && key.len() <= 256)
        .ok_or_else(|| invalid("存储键须为 1–256 字节。"))
}

fn readonly_storage(
    database: &crate::storage::Database,
    plugin_id: &str,
    method: &str,
    params: &Value,
) -> Result<Value> {
    match method {
        "storage.keys" => {
            let (offset, limit) = readonly_page(params)?;
            let (keys, total) = database
                .plugin_storage_keys(plugin_id, offset, limit)
                .map_err(internal)?;
            let next = offset as u64 + keys.len() as u64;
            Ok(
                json!({"keys":keys,"total":total,"nextOffset":if next < total {Some(next)} else {None}}),
            )
        }
        "storage.has" => {
            readonly_fields(params, &["key"])?;
            let key = readonly_storage_key(params.get("key").unwrap_or(&Value::Null))?;
            Ok(json!(database
                .plugin_storage_has(plugin_id, key)
                .map_err(internal)?))
        }
        "storage.getMany" => {
            readonly_fields(params, &["keys"])?;
            let keys = params
                .get("keys")
                .and_then(Value::as_array)
                .filter(|keys| keys.len() <= 100)
                .ok_or_else(|| invalid("批量读取须提供最多 100 个存储键。"))?;
            let mut unique = std::collections::HashSet::new();
            let mut requested = Vec::with_capacity(keys.len());
            for key in keys {
                let key = readonly_storage_key(key)?;
                if !unique.insert(key) {
                    return Err(invalid("批量读取的存储键不能重复。"));
                }
                requested.push(key.to_owned());
            }
            let mut values = serde_json::Map::new();
            for (key, value) in database
                .plugin_storage_get_many(plugin_id, &requested)
                .map_err(internal)?
            {
                values.insert(key, serde_json::from_str(&value).map_err(internal)?);
            }
            let result = Value::Object(values);
            if serde_json::to_vec(&result).map_err(internal)?.len() > plugin::MAX_MESSAGE_BYTES {
                return Err(PluginError::new(
                    "E_TOO_LARGE",
                    "批量存储响应超过256 KiB，请减少请求键数量。",
                ));
            }
            Ok(result)
        }
        "storage.getUsage" => {
            readonly_fields(params, &[])?;
            let (used, count) = database.plugin_storage_usage(plugin_id).map_err(internal)?;
            Ok(json!({"usedBytes":used,"quotaBytes":plugin::MAX_STORAGE_BYTES,"keyCount":count}))
        }
        _ => Err(PluginError::new("E_UNSUPPORTED", "未支持的只读存储接口。")),
    }
}

fn standard_directory(path: Option<PathBuf>) -> Value {
    path.filter(|path| path.is_absolute() && path.is_dir())
        .and_then(|path| path.to_str().map(str::to_owned))
        .map_or(Value::Null, Value::String)
}

fn installed_apps_page(entries: &[crate::search::IndexedEntry], params: &Value) -> Result<Value> {
    let (offset, limit) = readonly_page(params)?;
    let mut apps: Vec<_> = entries
        .iter()
        .filter_map(|indexed| {
            let entry = &indexed.entry;
            if entry.hidden
                || entry.kind != "app"
                || !matches!(entry.source.as_str(), "start-menu" | "apps-folder")
            {
                return None;
            }
            let crate::model::LaunchTarget::Shell { path } = &entry.target else {
                return None;
            };
            if path.trim().is_empty() {
                return None;
            }
            Some((entry.title.to_lowercase(), entry, path))
        })
        .collect();
    apps.sort_unstable_by(|first, second| {
        first
            .0
            .cmp(&second.0)
            .then_with(|| first.1.id.cmp(&second.1.id))
    });
    let total = apps.len();
    let items: Vec<_> = apps
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|(_, entry, path)| json!({"id":entry.id,"name":entry.title,"path":path}))
        .collect();
    let next = offset as u64 + items.len() as u64;
    Ok(
        json!({"items":items,"total":total,"nextOffset":if next < total as u64 {Some(next)} else {None}}),
    )
}

fn system_notification_text<'a>(params: &'a Value) -> Result<(&'a str, &'a str)> {
    let object = params
        .as_object()
        .ok_or_else(|| invalid("系统通知参数必须是对象。"))?;
    if object
        .keys()
        .any(|key| !matches!(key.as_str(), "title" | "message"))
    {
        return Err(invalid("系统通知包含不支持的字段。"));
    }
    let message = object
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty() && message.chars().count() <= 240)
        .ok_or_else(|| invalid("系统通知正文须为 1–240 个字符。"))?;
    let title = object
        .get("title")
        .map(|title| {
            title
                .as_str()
                .filter(|title| !title.trim().is_empty() && title.chars().count() <= 64)
                .ok_or_else(|| invalid("系统通知标题须为 1–64 个字符。"))
        })
        .transpose()?
        .unwrap_or("Qtools");
    Ok((title, message))
}

pub struct SelectedFile {
    session_id: String,
    activation_owner: Option<(String, String)>,
    lease: Option<crate::plugin_host::Authorization>,
    file: File,
    size: u64,
}

impl SelectedFile {
    pub(crate) fn activation(
        session_id: &str,
        plugin_id: &str,
        package_hash: &str,
        file: File,
        size: u64,
    ) -> Self {
        Self {
            session_id: session_id.into(),
            activation_owner: Some((plugin_id.into(), package_hash.into())),
            lease: None,
            file,
            size,
        }
    }

    pub(crate) fn belongs_to(&self, session_id: &str) -> bool {
        self.session_id == session_id
    }

    fn accessible(&self, identity: &Identity) -> bool {
        self.belongs_to(&identity.session_id)
            || (identity.session_id.starts_with("node-")
                && self
                    .activation_owner
                    .as_ref()
                    .is_some_and(|(plugin_id, hash)| {
                        *plugin_id == identity.plugin_id && *hash == identity.package_hash
                    }))
    }
}

fn check_selected(_state: &AppState, identity: &Identity, selected: &SelectedFile) -> Result<()> {
    if !selected.accessible(identity) {
        return Err(permission("文件引用不属于此会话。"));
    }
    if let Some(lease) = &selected.lease {
        lease.check()?;
    }
    Ok(())
}

pub fn cleanup_session(state: &AppState, session_id: &str) {
    state.plugin_host.end_session(session_id);
    state.plugin_runtime.cancel_session(session_id);
    if let Ok(mut contexts) = state.plugin_context.lock() {
        contexts.retain(|_, file| file.session_id != session_id);
    }
}

pub fn set_window_activity(state: &AppState, label: &str, suspended: bool) {
    let sessions: Vec<_> = state
        .plugin_sessions
        .lock()
        .map(|sessions| {
            sessions
                .iter()
                .filter(|(_, session)| session.owner_label == label)
                .map(|(id, _)| id.clone())
                .collect()
        })
        .unwrap_or_default();
    for session in sessions {
        if suspended {
            state.plugin_host.suspend_session(&session);
        } else {
            state.plugin_host.resume_session(&session);
        }
    }
}

#[tauri::command]
pub fn set_plugin_session_suspended(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
    suspended: bool,
) -> Result<()> {
    identity(&state, &window, &session_id, true)?;
    if suspended {
        state.plugin_host.suspend_session(&session_id);
    } else {
        state.plugin_host.resume_session(&session_id);
    }
    Ok(())
}

fn basic(permission: &str) -> bool {
    matches!(
        permission,
        "context.text"
            | "context.image"
            | "context.files.selected"
            | "context.paths.selected"
            | "storage"
            | "system.theme"
            | "system.paths"
            | "system.apps"
            | "clipboard.readText"
            | "clipboard.writeText"
            | "clipboard.readImage"
            | "clipboard.writeImage"
            | "ui.notify"
            | "ui.dialog"
            | "notifications.system"
            | "ui.resize"
            | "shell.openUrl"
    )
}

pub fn grant_basic_permissions(
    state: &AppState,
    manifest: &plugin::ManifestV1,
    hash: &str,
    permissions: &[String],
) -> std::result::Result<(), String> {
    let _ = (state, manifest, hash, permissions);
    Ok(())
}

pub(crate) fn identity(
    state: &AppState,
    window: &WebviewWindow,
    session_id: &str,
    ready: bool,
) -> Result<(Identity, plugin::ManifestV1, Vec<String>)> {
    // Lock order is always database then sessions, and no guard escapes this call.
    let db = state.database.lock().map_err(internal)?;
    let sessions = state.plugin_sessions.lock().map_err(internal)?;
    let session = sessions
        .get(session_id)
        .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"))?;
    if !session.owns_window(window.label()) {
        return Err(permission("插件窗口身份不匹配。"));
    }
    if ready && !session.ready {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件尚未就绪。"));
    }
    let row = db
        .plugin(&session.plugin_id)
        .map_err(internal)?
        .ok_or_else(|| PluginError::new("E_NOT_FOUND", "插件已卸载。"))?;
    if !row.enabled {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件已停用。"));
    }
    let manifest: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(internal)?;
    if !manifest
        .contributes
        .commands
        .iter()
        .any(|command| command.id == session.command_id)
    {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件命令已失效。"));
    }
    let grants: Vec<String> = serde_json::from_str(&row.permissions).map_err(internal)?;
    let identity = Identity {
        plugin_id: session.plugin_id.clone(),
        package_hash: row.package_hash,
        session_id: session_id.into(),
        declared_permissions: manifest
            .declared_capabilities()
            .into_iter()
            .map(|p| p.id)
            .collect(),
    };
    Ok((identity, manifest, grants))
}

fn settings_identity(
    state: &AppState,
    window: &WebviewWindow,
    plugin_id: &str,
    session_id: Option<&str>,
) -> Result<Identity> {
    if let Some(session_id) = session_id {
        let (identity, manifest, _) = identity(state, window, session_id, true)?;
        if identity.plugin_id != plugin_id || manifest.manifest_version < 2 {
            return Err(permission("插件身份或协议版本不匹配。"));
        }
        return Ok(identity);
    }
    crate::host(window).map_err(|_| permission("只有宿主设置页能管理授权。"))?;
    let db = state.database.lock().map_err(internal)?;
    let row = db
        .plugin(plugin_id)
        .map_err(internal)?
        .ok_or_else(|| PluginError::new("E_NOT_FOUND", "插件未安装。"))?;
    let manifest: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(internal)?;
    if manifest.manifest_version < 2 {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "此插件使用 v1 基础授权。",
        ));
    }
    Ok(Identity {
        plugin_id: plugin_id.into(),
        package_hash: row.package_hash,
        session_id: String::new(),
        declared_permissions: manifest
            .declared_capabilities()
            .into_iter()
            .map(|p| p.id)
            .collect(),
    })
}

#[tauri::command]
pub fn list_plugin_grants(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
) -> Result<Vec<Grant>> {
    crate::host(&window).map_err(|_| permission("只有宿主能查询完整授权。"))?;
    Ok(state.plugin_host.grants(&plugin_id))
}

#[tauri::command]
pub fn grant_plugin_permission(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    session_id: Option<String>,
    spec: GrantSpec,
) -> Result<Grant> {
    let state = app.state::<AppState>();
    let identity = settings_identity(&state, &window, &plugin_id, session_id.as_deref())?;
    state.plugin_host.grant(&identity, spec)
}

#[tauri::command]
pub fn revoke_plugin_grant(
    app: tauri::AppHandle,
    window: WebviewWindow,
    grant_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能管理旧版授权记录。"))?;
    app.state::<AppState>().plugin_host.revoke(&grant_id)
}

#[tauri::command]
pub fn plugin_diagnostics(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
) -> Result<Value> {
    crate::host(&window).map_err(|_| permission("只有宿主能查看完整诊断。"))?;
    Ok(state.plugin_host.diagnostics(&plugin_id))
}

#[tauri::command]
pub fn cancel_plugin_task(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
    task_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能管理任务。"))?;
    state.plugin_host.cancel_task(&plugin_id, &task_id)
}

#[tauri::command]
pub fn list_plugin_credentials(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
) -> Result<Value> {
    crate::host(&window).map_err(|_| permission("只有宿主能管理凭据。"))?;
    state.plugin_host.list_credentials(&plugin_id)
}

#[tauri::command]
pub fn delete_plugin_credential(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
    credential_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能管理凭据。"))?;
    state
        .plugin_host
        .delete_credential(&plugin_id, &credential_id)
}

#[tauri::command]
pub fn record_plugin_diagnostic(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
    mut payload: Value,
) -> Result<()> {
    let (identity, _, _) = identity(&state, &window, &session_id, false)?;
    let development_message = payload
        .as_object_mut()
        .and_then(|object| object.remove("developmentMessage"));
    if serde_json::to_vec(&payload).map_err(internal)?.len() > 2048 {
        return Err(invalid("诊断元信息过长。"));
    }
    // The broker retains only metadata. Source projects can additionally put
    // bounded console text in their temporary developer log.
    state
        .plugin_host
        .dispatch(&identity, "runtime.report", payload.clone())?;
    if let Some(Value::String(message)) = development_message {
        if crate::dev::projects::is_development_plugin(&app, &identity.plugin_id) {
            let level = match payload.get("level").and_then(Value::as_str) {
                Some("error") => "error",
                Some("warn") => "warn",
                Some("debug") => "debug",
                _ if payload.get("kind").and_then(Value::as_str) != Some("console") => "error",
                _ => "info",
            };
            let message: String = message.chars().take(4096).collect();
            crate::dev::projects::record_log(&app, &identity.plugin_id, "console", level, &message);
            if let Some(dev) = app.try_state::<crate::dev::DevState>() {
                if dev.snapshot().plugin_id.as_deref() == Some(&identity.plugin_id) {
                    dev.push_log("console", level, &message);
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn set_plugin_credentials(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
    credential_id: String,
    origin: String,
    header_name: String,
    secret: String,
) -> Result<()> {
    let identity = settings_identity(&state, &window, &plugin_id, None)?;
    state
        .plugin_host
        .set_credential(&identity, &credential_id, &origin, &header_name, &secret)
}

#[tauri::command]
pub async fn get_plugin_execution_details(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: Option<String>,
    plugin_id: Option<String>,
    executable: String,
    args: Option<Vec<String>>,
    cwd: Option<String>,
) -> Result<Value> {
    let state = app.state::<AppState>();
    let _identity = if let Some(session_id) = session_id.as_deref() {
        identity(&state, &window, session_id, true)?.0
    } else {
        settings_identity(
            &state,
            &window,
            plugin_id
                .as_deref()
                .ok_or_else(|| invalid("缺少插件身份。"))?,
            None,
        )?
    };
    tauri::async_runtime::spawn_blocking(move || {
        use sha2::{Digest,Sha256};
        let path = PathBuf::from(&executable);
        if !path.is_absolute() || !path.extension().is_some_and(|extension|extension.eq_ignore_ascii_case("exe")) {return Err(invalid("请选择完整的 .exe 程序路径。"));}
        let canonical = fs::canonicalize(&path).map_err(PluginError::io)?;
        let mut file = File::open(&canonical).map_err(PluginError::io)?;
        if !file.metadata().map_err(PluginError::io)?.is_file() {return Err(invalid("程序路径不是文件。"));}
        let mut hash = Sha256::new(); let mut buffer = [0u8;65536];
        loop {let read=file.read(&mut buffer).map_err(PluginError::io)?;if read==0{break;}hash.update(&buffer[..read]);}
        let normalized = canonical.to_string_lossy().strip_prefix("\\\\?\\").map(str::to_owned).unwrap_or_else(||canonical.to_string_lossy().into_owned());
        Ok(json!({"executable":normalized,"sha256":format!("{:x}",hash.finalize()),"args":args.unwrap_or_default(),"cwd":cwd}))
    }).await.map_err(internal)?
}

#[tauri::command]
pub async fn pick_plugin_paths(
    window: WebviewWindow,
    directory: bool,
    multiple: bool,
) -> Result<Vec<String>> {
    if !matches!(window.label(), "main" | "settings") && !window.label().starts_with("plugin-") {
        return Err(permission("窗口身份不匹配。"));
    }
    tauri::async_runtime::spawn_blocking(move || pick_paths(directory, multiple, false))
        .await
        .map_err(internal)
}

fn pick_paths(directory: bool, multiple: bool, image: bool) -> Vec<String> {
    crate::plugin_host::pick_native_paths(directory, multiple, image)
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

#[tauri::command]
pub fn list_plugin_data_backups(
    window: WebviewWindow,
    state: State<AppState>,
    plugin_id: String,
) -> Result<Vec<crate::storage::PluginDataBackup>> {
    crate::host(&window).map_err(|_| permission("只有宿主能查看数据备份。"))?;
    state
        .database
        .lock()
        .map_err(internal)?
        .plugin_data_backups(&plugin_id)
        .map_err(internal)
}

#[tauri::command]
pub async fn restore_plugin_data_backup(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    backup_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能恢复数据备份。"))?;
    crate::revoke_plugin_sessions(&app, &plugin_id)
        .await
        .map_err(internal)?;
    let state = app.state::<AppState>();
    state
        .database
        .lock()
        .map_err(internal)?
        .restore_plugin_data_backup(&plugin_id, &backup_id)
        .map_err(internal)?;
    Ok(())
}

#[tauri::command]
pub async fn select_plugin_context(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
    kind: String,
) -> Result<Value> {
    let (identity, manifest, _) = identity(&app.state::<AppState>(), &window, &session_id, true)?;
    if manifest.manifest_version < 2 {
        return Err(PluginError::new("E_UNSUPPORTED", "文件上下文需要 v2。"));
    }
    tauri::async_runtime::spawn_blocking(move || select_context(&app, &identity, &kind))
        .await
        .map_err(internal)?
}

fn selected_file(host: &crate::plugin_host::PluginHost, path: &Path) -> Result<File> {
    host.open_context_file(path)
}

#[cfg(test)]
mod selected_file_tests {
    use super::*;
    #[test]
    fn selection_accepts_user_paths_and_retains_read_only_identity() {
        let root = std::env::temp_dir().join(format!(
            "qtools-selected-file-{}",
            plugin::make_session_id(crate::model::now_millis())
        ));
        let data = root.join("data");
        let cache = root.join("cache");
        let user = root.join("user");
        for directory in [&data, &cache, &user] {
            fs::create_dir_all(directory).unwrap();
            fs::write(directory.join("fixture.txt"), "fixture").unwrap();
        }
        let host =
            crate::plugin_host::PluginHost::new(data.clone(), vec![data.clone(), cache.clone()])
                .unwrap();
        assert_eq!(
            selected_file(&host, &data.join("fixture.txt"))
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        assert_eq!(
            selected_file(&host, &cache.join("fixture.txt"))
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        let path = user.join("fixture.txt");
        let selected = selected_file(&host, &path).unwrap();
        #[cfg(windows)]
        {
            assert!(fs::write(&path, "replace").is_err());
            assert!(fs::remove_file(&path).is_err());
        }
        drop(selected);
        fs::remove_dir_all(root).unwrap();
    }
}

fn select_context(app: &tauri::AppHandle, identity: &Identity, kind: &str) -> Result<Value> {
    let permission_id = match kind {
        "files" => "context.files.selected",
        "image" => "context.image",
        _ => return Err(invalid("上下文类型无效。")),
    };
    let paths = pick_paths(false, kind == "files", kind == "image");
    if paths.is_empty() {
        return Ok(Value::Null);
    }
    if paths.len() > 64 {
        return Err(PluginError::new("E_TOO_LARGE", "一次最多选择 64 个文件。"));
    }
    let state = app.state::<AppState>();
    let lease = state
        .plugin_host
        .authorize(identity, permission_id, &json!({}))?;
    lease.check()?;
    let mut selected = Vec::new();
    let mut items = Vec::new();
    for path in paths {
        let path = PathBuf::from(path);
        let file = selected_file(&state.plugin_host, &path)?;
        let size = file.metadata().map_err(PluginError::io)?.len();
        if size > crate::plugin_host::MAX_TRANSFER_BYTES {
            return Err(PluginError::new("E_TOO_LARGE", "所选文件超过 256 MiB。"));
        }
        let reference =
            plugin::make_session_id(state.plugin_session_counter.fetch_add(1, Ordering::Relaxed));
        let extension = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let mime = match extension.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            "webp" => "image/webp",
            _ => "application/octet-stream",
        };
        if kind == "image" && !mime.starts_with("image/") {
            return Err(invalid("请选择支持的图片。"));
        }
        items.push(json!({"ref":reference,"name":path.file_name().unwrap_or_default().to_string_lossy(),"size":size,"mimeType":mime}));
        selected.push((
            reference,
            SelectedFile {
                session_id: identity.session_id.clone(),
                activation_owner: None,
                lease: None,
                file,
                size,
            },
        ));
    }
    for (_, file) in &mut selected {
        file.lease = Some(lease.clone());
    }
    let mut contexts = state.plugin_context.lock().map_err(internal)?;
    if contexts
        .values()
        .filter(|file| file.session_id == identity.session_id)
        .count()
        + selected.len()
        > 128
    {
        return Err(PluginError::new(
            "E_TOO_LARGE",
            "所选文件引用已满，请关闭插件后重试。",
        ));
    }
    contexts.extend(selected);
    Ok(json!({"kind":kind,"source":"file","items":items}))
}

fn method_permission(method: &str) -> Option<&'static str> {
    crate::plugin_host::capability_for_method(method)
}

fn dialog_text<'a>(
    object: &'a serde_json::Map<String, Value>,
    key: &str,
    limit: usize,
    required: bool,
) -> Result<&'a str> {
    let value = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("对话框文本参数无效。"))?;
    if value.chars().count() > limit || (required && value.trim().is_empty()) {
        return Err(invalid("对话框文本长度无效。"));
    }
    Ok(value)
}

fn validate_dialog_request(method: &str, params: &Value) -> Result<()> {
    let object = params
        .as_object()
        .ok_or_else(|| invalid("对话框参数必须是对象。"))?;
    let allowed: &[&str] = match method {
        "dialog.confirm" => &["title", "message", "confirmLabel", "cancelLabel"],
        "dialog.select" => &["title", "message", "options"],
        "dialog.prompt" => &[
            "title",
            "message",
            "placeholder",
            "defaultValue",
            "maxLength",
        ],
        _ => return Err(PluginError::new("E_UNSUPPORTED", "未支持的插件对话框。")),
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(invalid("对话框包含不支持的字段。"));
    }
    dialog_text(object, "title", 64, true)?;
    let message = object.get("message");
    if message.is_some() {
        dialog_text(object, "message", 2000, false)?;
    } else if method == "dialog.confirm" {
        return Err(invalid("确认对话框需要正文。"));
    }
    match method {
        "dialog.confirm" => {
            if object.contains_key("confirmLabel") {
                dialog_text(object, "confirmLabel", 32, false)?;
            }
            if object.contains_key("cancelLabel") {
                dialog_text(object, "cancelLabel", 32, false)?;
            }
        }
        "dialog.select" => {
            let options = object
                .get("options")
                .and_then(Value::as_array)
                .filter(|options| (1..=20).contains(&options.len()))
                .ok_or_else(|| invalid("选项数量必须在 1–20 项之间。"))?;
            let mut ids = std::collections::HashSet::new();
            for option in options {
                let option = option
                    .as_object()
                    .ok_or_else(|| invalid("选项格式无效。"))?;
                if option.keys().any(|key| key != "id" && key != "label") {
                    return Err(invalid("选项包含不支持的字段。"));
                }
                let id = option
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty() && id.chars().count() <= 64)
                    .ok_or_else(|| invalid("选项编号无效。"))?;
                let _label = option
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|label| !label.trim().is_empty() && label.chars().count() <= 80)
                    .ok_or_else(|| invalid("选项名称无效。"))?;
                if !ids.insert(id) {
                    return Err(invalid("选项编号不能重复。"));
                }
            }
        }
        "dialog.prompt" => {
            if object.contains_key("maxLength") {
                let max = object
                    .get("maxLength")
                    .and_then(Value::as_u64)
                    .filter(|max| (1..=1024).contains(max))
                    .ok_or_else(|| invalid("输入长度上限必须在 1–1024 个字符之间。"))?
                    as usize;
                if object.contains_key("defaultValue") {
                    dialog_text(object, "defaultValue", max, false)?;
                }
            } else if object.contains_key("defaultValue") {
                dialog_text(object, "defaultValue", 256, false)?;
            }
            if object.contains_key("placeholder") {
                dialog_text(object, "placeholder", 120, false)?;
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

#[cfg(test)]
mod readonly_api_tests {
    use super::{
        installed_apps_page, method_permission, readonly_fields, readonly_page, readonly_storage,
        standard_directory,
    };
    use crate::{
        model::{Entry, LaunchTarget},
        search::IndexedEntry,
        storage::Database,
    };
    use serde_json::{json, Value};
    use std::path::Path;

    #[test]
    fn readonly_pages_reject_unknown_fields_and_non_integer_or_out_of_range_values() {
        assert_eq!(readonly_page(&json!({})).unwrap(), (0, 100));
        assert_eq!(
            readonly_page(&json!({"offset": 12, "limit": 1})).unwrap(),
            (12, 1)
        );
        assert_eq!(
            readonly_page(&json!({"offset": u32::MAX, "limit": 100})).unwrap(),
            (u32::MAX as usize, 100)
        );
        for params in [
            json!(null),
            json!([]),
            json!({"offset": -1}),
            json!({"offset": 1.5}),
            json!({"offset": u32::MAX as u64 + 1}),
            json!({"offset": null}),
            json!({"limit": 0}),
            json!({"limit": 101}),
            json!({"limit": "10"}),
            json!({"limit": null}),
            json!({"pluginId": "dev.example.other"}),
        ] {
            assert_eq!(
                readonly_page(&params).unwrap_err().code,
                "E_INVALID_PARAMS",
                "accepted: {params}"
            );
        }
        assert!(readonly_fields(&json!({}), &[]).is_ok());
        assert!(readonly_fields(&json!({"path":"C:\\private"}), &[]).is_err());
    }

    #[test]
    fn readonly_storage_distinguishes_null_from_missing_and_does_not_accept_other_namespaces() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let owner = "dev.example.owner";
        database.plugin_storage_set(owner, "a", "null").unwrap();
        database
            .plugin_storage_set(owner, "__proto__", "{\"safe\":true}")
            .unwrap();
        database
            .plugin_storage_set("dev.example.other", "private", "true")
            .unwrap();
        assert_eq!(
            readonly_storage(&database, owner, "storage.has", &json!({"key":"a"})).unwrap(),
            json!(true)
        );
        assert_eq!(
            readonly_storage(&database, owner, "storage.has", &json!({"key":"private"})).unwrap(),
            json!(false)
        );
        assert_eq!(
            readonly_storage(
                &database,
                owner,
                "storage.getMany",
                &json!({"keys":["a","missing","private","__proto__"]})
            )
            .unwrap(),
            json!({"a":null,"__proto__":{"safe":true}})
        );
        assert_eq!(
            readonly_storage(&database, owner, "storage.getMany", &json!({"keys":[]})).unwrap(),
            json!({})
        );
        assert_eq!(
            readonly_storage(&database, owner, "storage.keys", &json!({"limit":1})).unwrap(),
            json!({"keys":["__proto__"],"total":2,"nextOffset":1})
        );
        assert_eq!(
            readonly_storage(
                &database,
                owner,
                "storage.keys",
                &json!({"offset":1,"limit":1})
            )
            .unwrap(),
            json!({"keys":["a"],"total":2,"nextOffset":null})
        );
        assert_eq!(
            readonly_storage(&database, owner, "storage.keys", &json!({"offset":10})).unwrap(),
            json!({"keys":[],"total":2,"nextOffset":null})
        );
        let (used, count) = database.plugin_storage_usage(owner).unwrap();
        assert_eq!(
            readonly_storage(&database, owner, "storage.getUsage", &json!({})).unwrap(),
            json!({"usedBytes":used,"quotaBytes":crate::plugin::MAX_STORAGE_BYTES,"keyCount":count})
        );
        for method in [
            "storage.keys",
            "storage.has",
            "storage.getMany",
            "storage.getUsage",
        ] {
            assert_eq!(method_permission(method), Some("storage"));
            assert_eq!(
                readonly_storage(
                    &database,
                    owner,
                    method,
                    &json!({"pluginId":"dev.example.other"})
                )
                .unwrap_err()
                .code,
                "E_INVALID_PARAMS"
            );
        }
    }

    #[test]
    fn readonly_storage_rejects_invalid_keys_and_caps_the_batch_response() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let owner = "dev.example.owner";
        for params in [
            json!({}),
            json!({"key":""}),
            json!({"key":42}),
            json!({"key":"界".repeat(86)}),
        ] {
            assert_eq!(
                readonly_storage(&database, owner, "storage.has", &params)
                    .unwrap_err()
                    .code,
                "E_INVALID_PARAMS"
            );
        }
        for params in [
            json!({}),
            json!({"keys":"a"}),
            json!({"keys":["a","a"]}),
            json!({"keys":[""]}),
            json!({"keys":[null]}),
            json!({"keys":(0..101).map(|index| format!("k-{index}")).collect::<Vec<_>>()}),
        ] {
            assert_eq!(
                readonly_storage(&database, owner, "storage.getMany", &params)
                    .unwrap_err()
                    .code,
                "E_INVALID_PARAMS"
            );
        }
        let value =
            serde_json::to_string(&"x".repeat(crate::plugin::MAX_STORAGE_VALUE_BYTES - 2)).unwrap();
        let keys: Vec<_> = (0..4).map(|index| format!("key-{index}")).collect();
        for key in &keys {
            database.plugin_storage_set(owner, key, &value).unwrap();
        }
        assert_eq!(
            readonly_storage(&database, owner, "storage.getMany", &json!({"keys":keys}))
                .unwrap_err()
                .code,
            "E_TOO_LARGE"
        );
        assert!(readonly_storage(
            &database,
            owner,
            "storage.getMany",
            &json!({"keys":["key-0"]})
        )
        .is_ok());
    }

    fn app_entry(id: &str, title: &str, source: &str, path: &str) -> Entry {
        Entry {
            id: id.into(),
            title: title.into(),
            subtitle: "not returned".into(),
            kind: "app".into(),
            source: source.into(),
            target: LaunchTarget::Shell { path: path.into() },
            icon: Some("private-icon-cache.png".into()),
            aliases: vec!["private alias".into()],
            hidden: false,
        }
    }

    #[test]
    fn installed_apps_are_filtered_sorted_paginated_and_exclude_private_metadata() {
        let mut entries = vec![
            app_entry("app:z", "Alpha", "start-menu", "C:\\Apps\\alpha.lnk"),
            app_entry(
                "app:beta",
                "beta",
                "apps-folder",
                "shell:AppsFolder\\Example!App",
            ),
            app_entry("app:a", "alpha", "start-menu", "C:\\Apps\\alpha2.lnk"),
            app_entry("custom:entry", "Custom", "custom", "C:\\custom.exe"),
            app_entry("app:empty", "Empty", "start-menu", " "),
        ];
        let mut hidden = app_entry("app:hidden", "Hidden", "start-menu", "C:\\hidden.exe");
        hidden.hidden = true;
        entries.push(hidden);
        let mut file = app_entry("file:entry", "File", "start-menu", "C:\\file.txt");
        file.kind = "file".into();
        entries.push(file);
        let mut url = app_entry("url:entry", "URL", "start-menu", "unused");
        url.target = LaunchTarget::Url {
            url: "https://example.com".into(),
        };
        entries.push(url);
        let mut plugin = app_entry("plugin:entry", "Plugin", "start-menu", "unused");
        plugin.target = LaunchTarget::Plugin {
            plugin_id: "dev.example.plugin".into(),
            command_id: "main".into(),
            mode: None,
        };
        entries.push(plugin);
        let index: Vec<_> = entries.into_iter().map(IndexedEntry::new).collect();
        assert_eq!(
            installed_apps_page(&index, &json!({"limit":2})).unwrap(),
            json!({"items":[{"id":"app:a","name":"alpha","path":"C:\\Apps\\alpha2.lnk"},{"id":"app:z","name":"Alpha","path":"C:\\Apps\\alpha.lnk"}],"total":3,"nextOffset":2})
        );
        assert_eq!(
            installed_apps_page(&index, &json!({"offset":2,"limit":2})).unwrap(),
            json!({"items":[{"id":"app:beta","name":"beta","path":"shell:AppsFolder\\Example!App"}],"total":3,"nextOffset":null})
        );
        assert_eq!(
            installed_apps_page(&index, &json!({"offset":20})).unwrap(),
            json!({"items":[],"total":3,"nextOffset":null})
        );
        assert!(installed_apps_page(&index, &json!({"source":"custom"})).is_err());
        assert_eq!(
            method_permission("system.getInstalledApps"),
            Some("system.apps")
        );
        assert_eq!(method_permission("system.getPaths"), Some("system.paths"));
        assert_eq!(method_permission("system.getTheme"), Some("system.theme"));
    }

    #[test]
    fn standard_directories_are_existing_absolute_directories_or_null() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("file.txt");
        std::fs::write(&file, "file").unwrap();
        assert_eq!(
            standard_directory(Some(directory.path().to_owned())),
            json!(directory.path().to_str().unwrap())
        );
        for path in [
            None,
            Some(file),
            Some(directory.path().join("missing")),
            Some("relative".into()),
        ] {
            assert_eq!(standard_directory(path), Value::Null);
        }
    }
}

#[cfg(test)]
mod system_notification_tests {
    use super::{method_permission, system_notification_text};
    use serde_json::json;

    #[test]
    fn notification_method_requires_its_dedicated_permission() {
        assert_eq!(
            method_permission("notifications.show"),
            Some("notifications.system")
        );
    }

    #[test]
    fn notification_defaults_title_and_accepts_character_limit_boundaries() {
        let message = "界".repeat(240);
        assert_eq!(
            system_notification_text(&json!({"message": message})).unwrap(),
            ("Qtools", message.as_str())
        );

        let title = "题".repeat(64);
        let message = "文".repeat(240);
        assert_eq!(
            system_notification_text(&json!({"title": title, "message": message})).unwrap(),
            (title.as_str(), message.as_str())
        );
    }

    #[test]
    fn notification_rejects_missing_empty_oversized_and_unknown_values() {
        for params in [
            json!({}),
            json!({"message": " \n "}),
            json!({"message": "x".repeat(241)}),
            json!({"title": "x".repeat(65), "message": "ok"}),
            json!({"title": "", "message": "ok"}),
            json!({"message": "ok", "unexpected": true}),
            json!({"message": 42}),
        ] {
            assert!(
                system_notification_text(&params).is_err(),
                "accepted: {params}"
            );
        }
    }
}

#[tauri::command]
pub async fn plugin_request(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
    request_id: String,
    method: String,
    params: Value,
) -> Result<Value> {
    if !params.is_object()
        || serde_json::to_vec(&params).map_err(internal)?.len() > plugin::MAX_MESSAGE_BYTES
    {
        return Err(PluginError::new(
            "E_TOO_LARGE",
            "请求必须是小于 256 KiB 的对象。",
        ));
    }
    if method.len() > 80 {
        return Err(invalid("方法名过长。"));
    }
    let numeric = request_id
        .parse::<u64>()
        .map_err(|_| invalid("请求序号必须是正整数。"))?;
    if numeric == 0 || numeric > 9_007_199_254_740_991 || numeric.to_string() != request_id {
        return Err(invalid("请求序号无效。"));
    }
    let (identity, manifest, _) = identity(&app.state::<AppState>(), &window, &session_id, true)?;
    {
        let state = app.state::<AppState>();
        let mut sessions = state.plugin_sessions.lock().map_err(internal)?;
        let session = sessions
            .get_mut(&session_id)
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "会话已结束。"))?;
        if !session.owns_window(window.label()) {
            return Err(permission("窗口身份已变化。"));
        }
        if !session.request_sequence.accept(numeric) {
            return Err(invalid("重复或过期的请求序号。"));
        }
        let now = crate::model::now_millis();
        while session
            .requests
            .front()
            .is_some_and(|time| now.saturating_sub(*time) > 60_000)
        {
            session.requests.pop_front();
        }
        // v2 chunked transfers need more than the v1 60 requests/minute budget.
        let limit = if manifest.manifest_version == 1 {
            60
        } else {
            6000
        };
        if session.requests.len() >= limit {
            return Err(PluginError::new("E_RATE_LIMITED", "插件请求过于频繁。"));
        }
        session.requests.push_back(now);
    }
    host_request(app, identity, manifest, method, params, "ui", Some(window)).await
}

/// Shared routing for authenticated UI sessions and independent Node runtimes.
/// The caller owns identity validation; capability declarations never deny calls.
pub(crate) async fn host_request(
    app: tauri::AppHandle,
    identity: Identity,
    manifest: plugin::ManifestV1,
    method: String,
    params: Value,
    source: &str,
    window: Option<WebviewWindow>,
) -> Result<Value> {
    let start = crate::model::now_millis();
    let observed_identity = identity.clone();
    let observed_method = method.clone();
    let observed_app = app.clone();
    let result = host_request_inner(app, identity, manifest, method, params, source, window).await;
    observed_app
        .state::<AppState>()
        .plugin_host
        .observe_request(&observed_identity, &observed_method, source, start, &result);
    result
}

async fn host_request_inner(
    app: tauri::AppHandle,
    identity: Identity,
    manifest: plugin::ManifestV1,
    method: String,
    params: Value,
    source: &str,
    window: Option<WebviewWindow>,
) -> Result<Value> {
    if !params.is_object()
        || method.len() > 80
        || serde_json::to_vec(&params).map_err(internal)?.len() > plugin::MAX_MESSAGE_BYTES
    {
        return Err(invalid("请求方法或参数无效。"));
    }
    app.state::<AppState>()
        .plugin_host
        .authorize(&identity, "", &json!({}))?
        .check()?;
    if manifest.manifest_version == 1
        && !matches!(
            method.as_str(),
            "plugin.capabilities"
                | "permissions.query"
                | "permissions.request"
                | "storage.get"
                | "storage.set"
                | "storage.delete"
                | "clipboard.readText"
                | "ui.notify"
                | "shell.openUrl"
        )
    {
        return Err(PluginError::new("E_UNSUPPORTED", "v1 不支持此能力。"));
    }
    if method.starts_with("dialog.") && method != "dialog.abort" {
        validate_dialog_request(&method, &params)?;
    }
    if matches!(method.as_str(), "permissions.query" | "permissions.request") {
        return app
            .state::<AppState>()
            .plugin_host
            .dispatch_unobserved(&identity, &method, params);
    }
    if method.starts_with("backend.") {
        if manifest.manifest_version < 3 || manifest.backend.is_none() {
            return Err(PluginError::new(
                "E_UNSUPPORTED",
                "此接口需要 v3 插件和 Node 后台。",
            ));
        }
        return crate::plugin_runtime::dispatch_backend(&app, &identity, &method, params, source)
            .await;
    }
    if method == "plugin.capabilities" {
        let mut methods = vec![
            "plugin.capabilities",
            "storage.get",
            "storage.set",
            "storage.delete",
            "storage.keys",
            "storage.has",
            "storage.getMany",
            "storage.getUsage",
            "system.getTheme",
            "system.getPaths",
            "system.getInstalledApps",
            "permissions.query",
            "permissions.request",
            "network.request",
            "network.upload",
            "network.download",
            "network.abort",
            "network.readChunk",
            "network.close",
            "fs.read",
            "fs.write",
            "fs.openRead",
            "fs.readChunk",
            "fs.writeBegin",
            "fs.writeChunk",
            "fs.writeCommit",
            "fs.writeAbort",
            "fs.close",
            "fs.stat",
            "fs.list",
            "fs.mkdir",
            "fs.move",
            "fs.delete",
            "fs.watch",
            "fs.poll",
            "fs.unwatch",
            "process.execute",
            "process.abort",
            "tasks.abort",
            "context.selectFiles",
            "context.selectImage",
            "context.selectPaths",
            "context.readFile",
            "context.closeFile",
            "clipboard.readText",
            "clipboard.writeText",
            "clipboard.readImage",
            "clipboard.writeImage",
            "ui.notify",
            "notifications.show",
            "dialog.confirm",
            "dialog.select",
            "dialog.prompt",
            "dialog.abort",
            "context.saveFile",
            "context.writeBegin",
            "context.writeChunk",
            "context.writeCommit",
            "context.writeAbort",
            "ui.resize",
            "shell.openUrl",
            "runtime.report",
        ];
        if manifest.manifest_version >= 2 && source == "ui" && !manifest.entry.is_empty() {
            methods.extend_from_slice(crate::plugin_window::METHODS);
        }
        if manifest.manifest_version >= 3 && manifest.backend.is_some() {
            methods.extend(["backend.emit", "backend.broadcast", "backend.getStatus"]);
            if source == "ui" {
                methods.extend([
                    "backend.invoke",
                    "backend.stream",
                    "backend.next",
                    "backend.cancel",
                ]);
            }
        }
        if manifest.manifest_version == 1 {
            methods.retain(|method| {
                matches!(
                    *method,
                    "plugin.capabilities"
                        | "permissions.query"
                        | "permissions.request"
                        | "storage.get"
                        | "storage.set"
                        | "storage.delete"
                        | "clipboard.readText"
                        | "ui.notify"
                        | "shell.openUrl"
                )
            });
        }
        if manifest.manifest_version >= 3 {
            methods.extend(["tray.create", "tray.update", "tray.remove", "tray.getState"]);
            if source != "ui" && !manifest.entry.is_empty() {
                methods.push("window.show");
            }
        }
        let protocol = format!("qtools.plugin/{}", manifest.manifest_version);
        let mut events: Vec<&str> =
            if manifest.manifest_version >= 2 && source == "ui" && !manifest.entry.is_empty() {
                vec!["host.fileDragDrop", "host.windowStateChanged"]
            } else {
                vec![]
            };
        if manifest.manifest_version >= 3 && manifest.backend.is_some() {
            events.push("backend.event");
        }
        if manifest.manifest_version >= 3 {
            events.push("tray.event");
            if source == "ui" {
                events.push("host.closeRequested");
            }
        }
        let development_project =
            crate::dev::projects::project_for_plugin(&app, &identity.plugin_id);
        let source_plugin_id = development_project
            .as_ref()
            .map(|project| project.source_plugin_id())
            .unwrap_or(&identity.plugin_id);
        let mut capabilities = json!({"protocol":protocol,"hostVersion":env!("CARGO_PKG_VERSION"),
            "pluginId":identity.plugin_id,"sourcePluginId":source_plugin_id,
            "development":development_project.is_some(),
            "maxMessageBytes":plugin::MAX_MESSAGE_BYTES,"chunkBytes":crate::plugin_host::CHUNK_BYTES,
            "permissions":identity.declared_permissions,"capabilityMode":"unrestricted","enforced":false,
            "limits":{"requestsPerMinute":if manifest.manifest_version == 1 {60}else{6000},
                "maxTransferBytes":crate::plugin_host::MAX_TRANSFER_BYTES},"methods":methods,"events":events});
        if let Some(project) = development_project {
            capabilities["projectId"] = Value::String(project.id);
        }
        return Ok(capabilities);
    }
    if manifest.manifest_version >= 3
        && (method.starts_with("tray.") || source != "ui" && method == "window.show")
    {
        return tauri::async_runtime::spawn_blocking(move || {
            crate::desktop::request(&app, &manifest, &method, params).map_err(|e| invalid(&e))
        })
        .await
        .map_err(internal)?;
    }
    let node_dialog = method.starts_with("dialog.");
    let result = tauri::async_runtime::spawn_blocking(move || {
        if node_dialog {
            background_dialog(&app, &identity, &manifest.name, &method, params)
        } else {
            dispatch(
                &app,
                window.as_ref(),
                &identity,
                manifest.manifest_version,
                &method,
                params,
            )
        }
    })
    .await
    .map_err(internal)??;
    if serde_json::to_vec(&result).map_err(internal)?.len() > plugin::MAX_MESSAGE_BYTES {
        return Err(PluginError::new(
            "E_TOO_LARGE",
            "响应超过256 KiB，请使用分块接口。",
        ));
    }
    Ok(result)
}

fn dispatch(
    app: &tauri::AppHandle,
    window: Option<&WebviewWindow>,
    identity: &Identity,
    version: u8,
    method: &str,
    params: Value,
) -> Result<Value> {
    let state = app.state::<AppState>();
    if method.starts_with("window.") {
        return crate::plugin_window::dispatch(window, &identity.session_id, method, params);
    }
    if matches!(method, "context.selectFiles" | "context.selectImage") {
        return select_context(
            app,
            identity,
            if method.ends_with("Files") {
                "files"
            } else {
                "image"
            },
        );
    }
    if method == "context.readFile" {
        let reference = text(&params, "ref")?;
        let mut files = state.plugin_context.lock().map_err(internal)?;
        let selected = files
            .get_mut(reference)
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "文件引用不存在或已结束。"))?;
        check_selected(&state, identity, selected)?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0);
        let length = params
            .get("length")
            .and_then(Value::as_u64)
            .unwrap_or(crate::plugin_host::CHUNK_BYTES as u64);
        if length == 0 || length > crate::plugin_host::CHUNK_BYTES as u64 || offset > selected.size
        {
            return Err(invalid("文件读取块大小或偏移无效。"));
        }
        selected
            .file
            .seek(SeekFrom::Start(offset))
            .map_err(PluginError::io)?;
        let mut bytes = vec![0; length as usize];
        let count = selected.file.read(&mut bytes).map_err(PluginError::io)?;
        bytes.truncate(count);
        check_selected(&state, identity, selected)?;
        let eof = offset + count as u64 >= selected.size;
        let result = json!({"dataBase64":BASE64.encode(bytes),"offset":offset,"nextOffset":offset+count as u64,"eof":eof,"size":selected.size});
        if eof {
            files.remove(reference);
        }
        return Ok(result);
    }
    if method == "context.closeFile" {
        let reference = text(&params, "ref")?;
        let mut files = state.plugin_context.lock().map_err(internal)?;
        if files
            .get(reference)
            .is_some_and(|file| !file.accessible(identity))
        {
            return Err(permission("文件引用属于其他会话。"));
        }
        files.remove(reference);
        return Ok(Value::Null);
    }
    let authorization = if version >= 2 {
        match method_permission(method) {
            Some(required) if basic(required) => {
                Some(state.plugin_host.authorize(identity, required, &params)?)
            }
            _ => None,
        }
    } else {
        None
    };
    let check = || -> Result<()> {
        if let Some(authorization) = &authorization {
            authorization.check()?;
        }
        Ok(())
    };
    check()?;
    let result = match method {
        "storage.keys" | "storage.has" | "storage.getMany" | "storage.getUsage" => {
            let database = state.database.lock().map_err(internal)?;
            readonly_storage(&database, &identity.plugin_id, method, &params)
        }
        "system.getTheme" => {
            readonly_fields(&params, &[])?;
            let main = app
                .get_webview_window("main")
                .ok_or_else(|| PluginError::new("E_NO_VIEW", "宿主主窗口不可用。"))?;
            match main.theme().map_err(internal)? {
                tauri::Theme::Light => Ok(json!("light")),
                tauri::Theme::Dark => Ok(json!("dark")),
                _ => Err(PluginError::new("E_UNSUPPORTED", "宿主主题暂不可用。")),
            }
        }
        "system.getPaths" => {
            readonly_fields(&params, &[])?;
            let paths = app.path();
            Ok(json!({
                "home":standard_directory(paths.home_dir().ok()),
                "desktop":standard_directory(paths.desktop_dir().ok()),
                "documents":standard_directory(paths.document_dir().ok()),
                "downloads":standard_directory(paths.download_dir().ok()),
                "pictures":standard_directory(paths.picture_dir().ok()),
                "music":standard_directory(paths.audio_dir().ok()),
                "videos":standard_directory(paths.video_dir().ok())
            }))
        }
        "system.getInstalledApps" => {
            let entries = state.entries.read().map_err(internal)?;
            installed_apps_page(&entries, &params)
        }
        "storage.get" | "storage.set" | "storage.delete" => {
            let key = text(&params, "key")?;
            if key.is_empty() || key.len() > 256 {
                return Err(invalid("存储键须为 1–256 字节。"));
            }
            let db = state.database.lock().map_err(internal)?;
            match method {
                "storage.get" => db
                    .plugin_storage_get(&identity.plugin_id, key)
                    .map_err(internal)?
                    .map_or(Ok(Value::Null), |value| {
                        serde_json::from_str(&value).map_err(internal)
                    }),
                "storage.set" => {
                    let value = params.get("value").ok_or_else(|| invalid("缺少存储值。"))?;
                    let value = serde_json::to_string(value).map_err(internal)?;
                    if value.len() > plugin::MAX_STORAGE_VALUE_BYTES {
                        return Err(PluginError::new("E_TOO_LARGE", "单项存储超过64 KiB。"));
                    }
                    check()?;
                    db.plugin_storage_set(&identity.plugin_id, key, &value)
                        .map_err(|error| PluginError::new("E_STORAGE_QUOTA", error))?;
                    Ok(Value::Null)
                }
                _ => {
                    check()?;
                    db.plugin_storage_delete(&identity.plugin_id, key)
                        .map_err(internal)?;
                    Ok(Value::Null)
                }
            }
        }
        "clipboard.readText" => {
            let text = crate::platform::clipboard_text().map_err(internal)?;
            if text
                .as_ref()
                .is_some_and(|s| s.len() > plugin::MAX_MESSAGE_BYTES)
            {
                return Err(PluginError::new("E_TOO_LARGE", "剪贴板文本超过256 KiB。"));
            }
            Ok(text.map_or(Value::Null, Value::String))
        }
        "clipboard.writeText" => {
            let value = text(&params, "text")?;
            if value.len() > 128 * 1024 {
                return Err(PluginError::new("E_TOO_LARGE", "剪贴板写入文本过大。"));
            }
            arboard::Clipboard::new()
                .and_then(|mut clipboard| clipboard.set_text(value.to_owned()))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "clipboard.readImage" => {
            let image = arboard::Clipboard::new()
                .and_then(|mut clipboard| clipboard.get_image())
                .map_err(internal)?;
            if image.width.saturating_mul(image.height) > 16_000_000 {
                return Err(PluginError::new(
                    "E_TOO_LARGE",
                    "剪贴板图片超过1600万像素。",
                ));
            }
            let image = image::RgbaImage::from_raw(
                image.width as u32,
                image.height as u32,
                image.bytes.into_owned(),
            )
            .ok_or_else(|| invalid("剪贴板图片数据无效。"))?;
            let mut encoded = std::io::Cursor::new(Vec::new());
            image::DynamicImage::ImageRgba8(image)
                .write_to(&mut encoded, image::ImageFormat::Png)
                .map_err(internal)?;
            // Store binary out of band; context.readFile transfers bounded chunks.
            let reference = plugin::make_session_id(
                state.plugin_session_counter.fetch_add(1, Ordering::Relaxed),
            );
            let cache = app
                .path()
                .app_cache_dir()
                .map_err(internal)?
                .join("plugin-clipboard");
            fs::create_dir_all(&cache).map_err(PluginError::io)?;
            let path = cache.join(format!("{reference}.png"));
            fs::write(&path, encoded.get_ref()).map_err(PluginError::io)?;
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options
                    .access_mode(0x80000000 | 0x00010000)
                    .share_mode(1)
                    .custom_flags(0x04000000);
            }
            // Delete-on-close on Windows, remove immediately on Unix.
            let file = options.open(&path).map_err(PluginError::io)?;
            #[cfg(not(windows))]
            {
                let _ = fs::remove_file(&path);
            }
            let size = encoded.get_ref().len() as u64;
            let mut files = state.plugin_context.lock().map_err(internal)?;
            if files
                .values()
                .filter(|file| file.session_id == identity.session_id)
                .count()
                >= 128
            {
                return Err(PluginError::new("E_TOO_LARGE", "文件引用超过会话限制。"));
            }
            files.insert(
                reference.clone(),
                SelectedFile {
                    session_id: identity.session_id.clone(),
                    activation_owner: None,
                    lease: authorization.clone(),
                    file,
                    size,
                },
            );
            Ok(
                json!({"kind":"image","source":"clipboard","items":[{"ref":reference,"name":"clipboard.png","size":size,"mimeType":"image/png"}]}),
            )
        }
        "clipboard.writeImage" => {
            let bytes = if let Some(reference) = params.get("ref").and_then(Value::as_str) {
                let mut files = state.plugin_context.lock().map_err(internal)?;
                let selected = files
                    .get_mut(reference)
                    .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "图片引用已结束。"))?;
                check_selected(&state, identity, selected)?;
                if selected.size > 32 * 1024 * 1024 {
                    return Err(PluginError::new("E_TOO_LARGE", "图片文件超过32 MiB。"));
                }
                selected
                    .file
                    .seek(SeekFrom::Start(0))
                    .map_err(PluginError::io)?;
                let mut bytes = Vec::with_capacity(selected.size as usize);
                let mut remaining = selected.size;
                while remaining > 0 {
                    check_selected(&state, identity, selected)?;
                    let mut block = vec![0u8; remaining.min(65536) as usize];
                    let count = selected.file.read(&mut block).map_err(PluginError::io)?;
                    if count == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&block[..count]);
                    remaining -= count as u64;
                }
                check_selected(&state, identity, selected)?;
                files.remove(reference);
                bytes
            } else {
                let encoded = text(&params, "dataBase64")?;
                if encoded.len() > 200 * 1024 {
                    return Err(PluginError::new(
                        "E_TOO_LARGE",
                        "图片数据超过内联限制，请使用选中文件引用。",
                    ));
                }
                BASE64
                    .decode(encoded)
                    .map_err(|_| invalid("图片编码无效。"))?
            };
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(4096);
            limits.max_image_height = Some(4096);
            limits.max_alloc = Some(64 * 1024 * 1024);
            let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
                .with_guessed_format()
                .map_err(internal)?;
            reader.limits(limits);
            let image = reader.decode().map_err(internal)?.into_rgba8();
            let (width, height) = image.dimensions();
            check()?;
            arboard::Clipboard::new()
                .and_then(|mut clipboard| {
                    clipboard.set_image(arboard::ImageData {
                        width: width as usize,
                        height: height as usize,
                        bytes: std::borrow::Cow::Owned(image.into_raw()),
                    })
                })
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "shell.openUrl" => {
            let target = text(&params, "url")?;
            let url = tauri::Url::parse(target).map_err(|_| invalid("网址无效。"))?;
            if !matches!(url.scheme(), "http" | "https")
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err(invalid("只能打开不含凭据的 http/https 网址。"));
            }
            crate::platform::launch(url.as_str()).map_err(internal)?;
            Ok(Value::Null)
        }
        "ui.notify" => {
            let message = text(&params, "message")?;
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("插件通知");
            if message.trim().is_empty()
                || message.chars().count() > 240
                || title.chars().count() > 64
            {
                return Err(invalid("通知内容或标题长度无效。"));
            }
            let _ = app.emit(
                "plugin-notify",
                json!({"pluginId":identity.plugin_id,"title":title,"message":message}),
            );
            Ok(Value::Null)
        }
        "notifications.show" => {
            let (title, message) = system_notification_text(&params)?;
            state.plugin_host.check_notification_rate_limit(identity)?;
            use tauri_plugin_notification::NotificationExt;
            app.notification()
                .builder()
                .title(title)
                .body(message)
                .show()
                .map_err(internal)?;
            Ok(Value::Null)
        }
        "dialog.confirm" | "dialog.select" | "dialog.prompt" | "dialog.abort" => Ok(Value::Null),
        "context.saveFile"
        | "context.writeBegin"
        | "context.writeChunk"
        | "context.writeCommit"
        | "context.writeAbort" => state
            .plugin_host
            .dispatch_unobserved(identity, method, params),
        "ui.resize" => {
            let width = params
                .get("width")
                .and_then(Value::as_f64)
                .ok_or_else(|| invalid("缺少窗口宽度。"))?;
            let height = params
                .get("height")
                .and_then(Value::as_f64)
                .ok_or_else(|| invalid("缺少窗口高度。"))?;
            if !(360.0..=1600.0).contains(&width) || !(240.0..=1200.0).contains(&height) {
                return Err(invalid("窗口尺寸须为360–1600 × 240–1200。"));
            }
            let window = window
                .ok_or_else(|| PluginError::new("E_NO_VIEW", "当前后台没有关联的插件窗口。"))?;
            if window.label().starts_with("plugin-") {
                crate::plugin_window::dispatch(
                    Some(window),
                    &identity.session_id,
                    "window.setSize",
                    params,
                )
            } else {
                window
                    .set_size(tauri::LogicalSize::new(width, height))
                    .map_err(internal)?;
                Ok(Value::Null)
            }
        }
        _ => state
            .plugin_host
            .dispatch_unobserved(identity, method, params),
    };
    if let Some(authorization) = authorization {
        authorization.check()?;
    }
    result
}

struct PendingDialog {
    plugin_id: String,
    session_id: String,
    response: mpsc::Sender<Value>,
}
fn pending_dialogs() -> &'static Mutex<std::collections::HashMap<String, PendingDialog>> {
    static PENDING: OnceLock<Mutex<std::collections::HashMap<String, PendingDialog>>> =
        OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

#[tauri::command]
pub fn resolve_plugin_dialog(
    window: WebviewWindow,
    request_id: String,
    result: Value,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主窗口能响应插件对话框。"))?;
    let pending = pending_dialogs()
        .lock()
        .map_err(internal)?
        .remove(&request_id)
        .ok_or_else(|| PluginError::new("E_NOT_FOUND", "对话框请求已结束。"))?;
    pending
        .response
        .send(result)
        .map_err(|_| PluginError::new("E_CONTEXT_EXPIRED", "对话框请求已结束。"))
}

fn background_dialog(
    app: &tauri::AppHandle,
    identity: &Identity,
    name: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    if method == "dialog.abort" {
        let mut pending = pending_dialogs().lock().map_err(internal)?;
        let ids: Vec<_> = pending
            .iter()
            .filter(|(_, item)| {
                item.plugin_id == identity.plugin_id && item.session_id == identity.session_id
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(item) = pending.remove(&id) {
                let _ = item.response.send(Value::Null);
            }
            let _ = app.emit_to("main", "plugin-dialog-cancelled", json!({"requestId":id}));
        }
        return Ok(Value::Null);
    }
    let state = app.state::<AppState>();
    let authorization = state
        .plugin_host
        .authorize(identity, "ui.dialog", &params)?;
    let request_id = format!(
        "dialog-{}",
        plugin::make_session_id(state.plugin_session_counter.fetch_add(1, Ordering::Relaxed))
    );
    let (send, receive) = mpsc::channel();
    {
        let mut pending = pending_dialogs().lock().map_err(internal)?;
        if pending
            .values()
            .filter(|item| item.plugin_id == identity.plugin_id)
            .count()
            >= 8
        {
            return Err(PluginError::new(
                "E_RATE_LIMITED",
                "请先完成已有插件对话框。",
            ));
        }
        pending.insert(
            request_id.clone(),
            PendingDialog {
                plugin_id: identity.plugin_id.clone(),
                session_id: identity.session_id.clone(),
                response: send,
            },
        );
    }
    let outcome = (|| {
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| PluginError::new("E_NO_VIEW", "宿主主窗口不可用。"))?;
        window.show().map_err(internal)?;
        window.set_focus().map_err(internal)?;
        app.emit_to("main","plugin-dialog-request",json!({"requestId":request_id,"pluginId":identity.plugin_id,"pluginName":name,"method":method,"params":params})).map_err(internal)?;
        let deadline = Instant::now() + Duration::from_secs(300);
        loop {
            authorization.check()?;
            match receive.recv_timeout(Duration::from_millis(100)) {
                Ok(value) => {
                    let valid = match method {
                        "dialog.confirm" => value.is_boolean() || value.is_null(),
                        "dialog.select" => {
                            value.is_null()
                                || value.as_str().is_some_and(|id| {
                                    params["options"].as_array().is_some_and(|items| {
                                        items.iter().any(|item| item["id"].as_str() == Some(id))
                                    })
                                })
                        }
                        "dialog.prompt" => {
                            value.is_null()
                                || value.as_str().is_some_and(|text| {
                                    text.chars().count()
                                        <= params["maxLength"].as_u64().unwrap_or(256) as usize
                                })
                        }
                        _ => false,
                    };
                    return if valid {
                        Ok(if method == "dialog.confirm" && value.is_null() {
                            json!(false)
                        } else {
                            value
                        })
                    } else {
                        Err(invalid("插件对话框响应无效。"))
                    };
                }
                Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(PluginError::new("E_TIMEOUT", "插件对话框已超时。"))
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(PluginError::new("E_CANCELLED", "插件对话框已关闭。"))
                }
            }
        }
    })();
    pending_dialogs()
        .lock()
        .map_err(internal)?
        .remove(&request_id);
    let _ = app.emit_to(
        "main",
        "plugin-dialog-cancelled",
        json!({"requestId":request_id}),
    );
    outcome
}
