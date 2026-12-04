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
    sync::atomic::Ordering,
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

pub struct SelectedFile {
    session_id: String,
    grant_id: Option<String>,
    lease: Option<crate::plugin_host::Authorization>,
    file: File,
    size: u64,
}

fn check_selected(state: &AppState, identity: &Identity, selected: &SelectedFile) -> Result<()> {
    if selected.session_id != identity.session_id {
        return Err(permission("文件引用不属于此会话。"));
    }
    if let Some(lease) = &selected.lease {
        lease.check()?;
    }
    if let Some(grant_id) = &selected.grant_id {
        if !state
            .plugin_host
            .grants(&identity.plugin_id)
            .iter()
            .any(|grant| {
                grant.grant_id == *grant_id
                    && grant.package_hash == identity.package_hash
                    && grant.session_id.as_deref() == Some(&identity.session_id)
            })
        {
            return Err(PluginError::new(
                "E_PERMISSION_EXPIRED",
                "文件选择授权已撤销或过期。",
            ));
        }
    }
    Ok(())
}

pub fn cleanup_session(state: &AppState, session_id: &str) {
    state.plugin_host.end_session(session_id);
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
            | "storage"
            | "clipboard.readText"
            | "clipboard.writeText"
            | "clipboard.readImage"
            | "clipboard.writeImage"
            | "ui.notify"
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
    let identity = Identity {
        plugin_id: manifest.id.clone(),
        package_hash: hash.into(),
        session_id: String::new(),
        declared_permissions: manifest.permissions.iter().map(|p| p.id.clone()).collect(),
    };
    let existing = state.plugin_host.grants(&manifest.id);
    for permission in permissions.iter().filter(|p| basic(p)) {
        if existing.iter().any(|grant| {
            grant.permission == *permission
                && grant.package_hash == hash
                && grant.lifetime == "persistent"
                && grant.expires_at.is_none()
        }) {
            continue;
        }
        state
            .plugin_host
            .grant(
                &identity,
                GrantSpec {
                    permission: permission.clone(),
                    scope: json!({}),
                    lifetime: "persistent".into(),
                    expires_at: None,
                },
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn identity(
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
        declared_permissions: manifest.permissions.iter().map(|p| p.id.clone()).collect(),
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
        if identity.plugin_id != plugin_id || manifest.manifest_version != 2 {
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
    if manifest.manifest_version != 2 {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "此插件使用 v1 基础授权。",
        ));
    }
    Ok(Identity {
        plugin_id: plugin_id.into(),
        package_hash: row.package_hash,
        session_id: String::new(),
        declared_permissions: manifest.permissions.into_iter().map(|p| p.id).collect(),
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
    if spec.lifetime != "persistent" && identity.session_id.is_empty() {
        return Err(invalid("单次与会话授权需要活动会话。"));
    }
    let grant = state.plugin_host.grant(&identity, spec)?;
    let db = state.database.lock().map_err(internal)?;
    let row = db
        .plugin(&plugin_id)
        .map_err(internal)?
        .ok_or_else(|| PluginError::new("E_NOT_FOUND", "插件未安装。"))?;
    let mut gates: Vec<String> = serde_json::from_str(&row.permissions).map_err(internal)?;
    if !gates.contains(&grant.permission) {
        gates.push(grant.permission.clone());
        db.set_plugin_permissions(&plugin_id, &gates)
            .map_err(internal)?;
    }
    drop(db);
    if let Ok(mut sessions) = state.plugin_sessions.lock() {
        for session in sessions.values_mut().filter(|s| s.plugin_id == plugin_id) {
            session.granted_permissions.insert(grant.permission.clone());
        }
    }
    let _ = app.emit(
        "plugin-permissions-changed",
        json!({"pluginId":plugin_id,"grants":state.plugin_host.grants(&plugin_id)}),
    );
    let _ = app.emit("plugins-changed", ());
    Ok(grant)
}

#[tauri::command]
pub fn revoke_plugin_grant(
    app: tauri::AppHandle,
    window: WebviewWindow,
    grant_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能撤销授权。"))?;
    let state = app.state::<AppState>();
    let plugin_id = state
        .database
        .lock()
        .map_err(internal)?
        .plugins()
        .map_err(internal)?
        .into_iter()
        .find(|row| {
            state
                .plugin_host
                .grants(&row.id)
                .iter()
                .any(|grant| grant.grant_id == grant_id)
        })
        .map(|row| row.id)
        .ok_or_else(|| PluginError::new("E_NOT_FOUND", "授权不存在。"))?;
    state.plugin_host.revoke(&grant_id)?;
    let _ = app.emit(
        "plugin-permissions-changed",
        json!({"pluginId":plugin_id,"grantId":grant_id}),
    );
    let _ = app.emit("plugins-changed", ());
    Ok(())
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
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
    payload: Value,
) -> Result<()> {
    let (identity, _, _) = identity(&state, &window, &session_id, false)?;
    if serde_json::to_vec(&payload).map_err(internal)?.len() > 2048 {
        return Err(invalid("诊断元信息过长。"));
    }
    // The broker stores only permitted metadata and never error messages or arguments.
    state
        .plugin_host
        .dispatch(&identity, "runtime.report", payload)?;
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
    let identity = if let Some(session_id) = session_id.as_deref() {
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
    if !identity
        .declared_permissions
        .iter()
        .any(|id| id == "process.execute")
    {
        return Err(permission("插件未声明执行本机程序。"));
    }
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
    let mut picker = rfd::FileDialog::new().set_title(if directory {
        "Qtools：选择授权目录"
    } else {
        "Qtools：选择插件可访问的文件"
    });
    if image {
        picker = picker.add_filter("图片", &["png", "jpg", "jpeg", "webp", "bmp", "gif"]);
    }
    let paths = match (directory, multiple) {
        (true, true) => picker.pick_folders().unwrap_or_default(),
        (true, false) => picker.pick_folder().into_iter().collect(),
        (false, true) => picker.pick_files().unwrap_or_default(),
        (false, false) => picker.pick_file().into_iter().collect(),
    };
    paths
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
pub fn restore_plugin_data_backup(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    backup_id: String,
) -> Result<()> {
    crate::host(&window).map_err(|_| permission("只有宿主能恢复数据备份。"))?;
    crate::revoke_plugin_sessions(&app, &plugin_id).map_err(internal)?;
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
    if manifest.manifest_version != 2 {
        return Err(PluginError::new("E_UNSUPPORTED", "文件上下文需要 v2。"));
    }
    tauri::async_runtime::spawn_blocking(move || select_context(&app, &identity, &kind))
        .await
        .map_err(internal)?
}

fn selected_file(path: &Path, reserved: &[PathBuf]) -> Result<File> {
    fn within(path: &Path, root: &Path) -> bool {
        #[cfg(windows)]
        {
            let path = path.to_string_lossy().to_lowercase();
            let root = root.to_string_lossy().trim_end_matches('\\').to_lowercase();
            path == root
                || path
                    .strip_prefix(&root)
                    .is_some_and(|tail| tail.starts_with('\\'))
        }
        #[cfg(not(windows))]
        {
            path.starts_with(root)
        }
    }
    let final_path = fs::canonicalize(path).map_err(PluginError::io)?;
    if reserved.iter().any(|root| within(&final_path, root)) {
        return Err(permission("宿主控制目录不向插件开放。"));
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1).custom_flags(0x00200000); // OPEN_REPARSE_POINT; deny write/delete while retained.
    }
    let file = options.open(path).map_err(PluginError::io)?;
    let meta = file.metadata().map_err(PluginError::io)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(permission("只能选择普通文件。"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows::Win32::{
            Foundation::HANDLE,
            Storage::FileSystem::{
                GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
                FILE_NAME_NORMALIZED, GETFINALPATHNAMEBYHANDLE_FLAGS, VOLUME_NAME_DOS,
            },
        };
        if meta.file_attributes() & 0x400 != 0 {
            return Err(permission("不允许读取重解析文件。"));
        }
        let handle = HANDLE(file.as_raw_handle());
        let mut information = BY_HANDLE_FILE_INFORMATION::default();
        unsafe {
            GetFileInformationByHandle(handle, &mut information).map_err(PluginError::io)?;
        }
        if information.nNumberOfLinks > 1 {
            return Err(permission("不允许使用多硬链接文件作为上下文。"));
        }
        let mut buffer = vec![0u16; 32768];
        let length = unsafe {
            GetFinalPathNameByHandleW(
                handle,
                &mut buffer,
                GETFINALPATHNAMEBYHANDLE_FLAGS(FILE_NAME_NORMALIZED.0 | VOLUME_NAME_DOS.0),
            )
        } as usize;
        if length == 0 || length >= buffer.len() {
            return Err(PluginError::io("无法取得所选文件的最终路径。"));
        }
        let actual = PathBuf::from(String::from_utf16_lossy(&buffer[..length]));
        if actual != final_path || reserved.iter().any(|root| within(&actual, root)) {
            return Err(permission("所选文件路径已变化或位于宿主控制区。"));
        }
    }
    Ok(file)
}

#[cfg(test)]
mod selected_file_tests {
    use super::*;
    #[test]
    fn selection_excludes_all_host_roots_and_retains_a_read_only_identity() {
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
            selected_file(&data.join("fixture.txt"), host.control_roots())
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        assert_eq!(
            selected_file(&cache.join("fixture.txt"), host.control_roots())
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        let path = user.join("fixture.txt");
        let selected = selected_file(&path, host.control_roots()).unwrap();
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
    if !identity
        .declared_permissions
        .iter()
        .any(|p| p == permission_id)
    {
        return Err(permission("插件未声明此类上下文。"));
    }
    let paths = pick_paths(false, kind == "files", kind == "image");
    if paths.is_empty() {
        return Ok(Value::Null);
    }
    if paths.len() > 64 {
        return Err(PluginError::new("E_TOO_LARGE", "一次最多选择 64 个文件。"));
    }
    let state = app.state::<AppState>();
    if !state
        .plugin_sessions
        .lock()
        .map_err(internal)?
        .contains_key(&identity.session_id)
    {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
    }
    let reserved = state.plugin_host.control_roots();
    let mut selected = Vec::new();
    let mut items = Vec::new();
    for path in paths {
        let path = PathBuf::from(path);
        let file = selected_file(&path, reserved)?;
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
                grant_id: None,
                lease: None,
                file,
                size,
            },
        ));
    }
    let grant = state.plugin_host.grant(
        identity,
        GrantSpec {
            permission: permission_id.into(),
            scope: json!({}),
            lifetime: "session".into(),
            expires_at: None,
        },
    )?;
    let lease = state
        .plugin_host
        .authorize_grant(identity, permission_id, &grant.grant_id)?;
    for (_, file) in &mut selected {
        file.grant_id = Some(grant.grant_id.clone());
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
    Some(match method {
        "storage.get" | "storage.set" | "storage.delete" => "storage",
        "clipboard.readText" => "clipboard.readText",
        "clipboard.writeText" => "clipboard.writeText",
        "clipboard.readImage" => "clipboard.readImage",
        "clipboard.writeImage" => "clipboard.writeImage",
        "ui.notify" => "ui.notify",
        "ui.resize" => "ui.resize",
        "shell.openUrl" => "shell.openUrl",
        "network.request" | "network.upload" | "network.download" => "network.request",
        "fs.read" | "fs.openRead" | "fs.list" | "fs.stat" => "fs.read",
        "fs.write" | "fs.writeBegin" | "fs.mkdir" | "fs.move" => "fs.write",
        "fs.delete" => "fs.delete",
        "fs.watch" => "fs.watch",
        "process.execute" => "process.execute",
        _ => return None,
    })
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
    let (identity, manifest, gates) =
        identity(&app.state::<AppState>(), &window, &session_id, true)?;
    {
        let state = app.state::<AppState>();
        let mut sessions = state.plugin_sessions.lock().map_err(internal)?;
        let session = sessions
            .get_mut(&session_id)
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "会话已结束。"))?;
        if !session.owns_window(window.label()) {
            return Err(permission("窗口身份已变化。"));
        }
        if numeric <= session.last_request_id {
            return Err(invalid("重复或倒序的请求序号。"));
        }
        session.last_request_id = numeric;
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
    if manifest.manifest_version == 1
        && !matches!(
            method.as_str(),
            "plugin.capabilities"
                | "permissions.query"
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
    if let Some(required) = method_permission(&method) {
        if !identity.declared_permissions.iter().any(|p| p == required)
            || !gates.iter().any(|p| p == required)
        {
            return Err(permission("插件尚未获准使用此能力，请申请授权。"));
        }
    }
    if method == "permissions.request" {
        let permission_id = text(&params, "permission")?;
        let declared = manifest
            .permissions
            .iter()
            .find(|p| p.id == permission_id)
            .ok_or_else(|| permission("插件未声明所请求的能力。"))?;
        return Ok(
            json!({"permission":declared.id,"reason":declared.reason,"grants":app.state::<AppState>().plugin_host.grants(&identity.plugin_id)}),
        );
    }
    if method == "plugin.capabilities" {
        let v1_methods = [
            "plugin.capabilities",
            "permissions.query",
            "storage.get",
            "storage.set",
            "storage.delete",
            "clipboard.readText",
            "ui.notify",
            "shell.openUrl",
        ];
        let v2_methods = [
            "plugin.capabilities",
            "storage.get",
            "storage.set",
            "storage.delete",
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
            "context.readFile",
            "context.closeFile",
            "clipboard.readText",
            "clipboard.writeText",
            "clipboard.readImage",
            "clipboard.writeImage",
            "ui.notify",
            "ui.resize",
            "shell.openUrl",
            "runtime.report",
        ];
        let (protocol, requests_per_minute, methods): (&str, u64, &[&str]) =
            if manifest.manifest_version == 1 {
                ("qtools.plugin/1", 60, &v1_methods)
            } else {
                ("qtools.plugin/2", 6000, &v2_methods)
            };
        return Ok(
            json!({"protocol":protocol,"hostVersion":env!("CARGO_PKG_VERSION"),"maxMessageBytes":plugin::MAX_MESSAGE_BYTES,"chunkBytes":crate::plugin_host::CHUNK_BYTES,"permissions":identity.declared_permissions,"limits":{"requestsPerMinute":requests_per_minute,"maxTransferBytes":crate::plugin_host::MAX_TRANSFER_BYTES},"methods":methods}),
        );
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        dispatch(
            &app,
            &window,
            &identity,
            manifest.manifest_version,
            &method,
            params,
        )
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
    window: &WebviewWindow,
    identity: &Identity,
    version: u8,
    method: &str,
    params: Value,
) -> Result<Value> {
    let state = app.state::<AppState>();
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
            .is_some_and(|file| file.session_id != identity.session_id)
        {
            return Err(permission("文件引用属于其他会话。"));
        }
        files.remove(reference);
        return Ok(Value::Null);
    }
    let authorization = if version == 2 {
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
                    grant_id: None,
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
            window
                .set_size(tauri::LogicalSize::new(width, height))
                .map_err(internal)?;
            Ok(Value::Null)
        }
        _ => state.plugin_host.dispatch(identity, method, params),
    };
    if let Some(authorization) = authorization {
        authorization.check()?;
    }
    result
}
