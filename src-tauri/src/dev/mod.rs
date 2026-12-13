//! Local developer host session.
//!
//! This module intentionally keeps the control surface small: a random,
//! per-session token protects a current-user named pipe; all commands carry
//! the active build generation and no arbitrary Tauri invoke or JavaScript
//! evaluation is exposed.  The actual window/DOM work is delegated to the
//! frontend through `dev-ui-request` events and returned with
//! [`dev_bridge_reply`].

pub mod projects;
pub mod server;

use crate::{
    error, install_plugin_bytes, plugin, plugin_platform, plugin_runtime,
    prepare_dev_plugin_session, AppState,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD as BASE64, Engine as _};
use getrandom::fill as random_fill;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt,
    BufReader as AsyncBufReader,
};
use tokio::sync::oneshot;
use tokio::time::{timeout, Duration};

pub const PROTOCOL_VERSION: u32 = 1;
const MAX_REQUEST_FRAME: usize = 1024 * 1024;
const MAX_RESPONSE_FRAME: usize = 48 * 1024 * 1024;
const MAX_LOGS: usize = 2048;
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Debug)]
pub struct LaunchOptions {
    pub project_root: PathBuf,
    pub profile_root: PathBuf,
    pub data_root: PathBuf,
    pub cache_root: PathBuf,
    pub webview_root: PathBuf,
}

fn project_key(path: &Path) -> String {
    let value = path
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('\\', "/")
        .to_ascii_lowercase();
    let digest = Sha256::digest(value.as_bytes());
    hex_prefix(&digest, 24)
}

fn hex_prefix(bytes: &[u8], length: usize) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut value = String::with_capacity(length);
    for byte in bytes.iter().take((length + 1) / 2) {
        value.push(HEX[(byte >> 4) as usize] as char);
        if value.len() < length {
            value.push(HEX[(byte & 15) as usize] as char);
        }
    }
    value.truncate(length);
    value
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    random_fill(&mut bytes).map_err(|_| "无法生成开发会话令牌。".to_string())?;
    Ok(BASE64.encode(bytes))
}

fn session_id() -> Result<String, String> {
    let mut bytes = [0_u8; 12];
    random_fill(&mut bytes).map_err(|_| "无法生成开发会话 ID。".to_string())?;
    Ok(format!("dev-{}", hex_prefix(&bytes, 24)))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevDescriptor {
    pub protocol_version: u32,
    pub session_id: String,
    pub pipe: String,
    pub pid: u32,
    pub process_start_time: u64,
    pub project_root: String,
    pub profile_root: String,
    pub token_path: String,
    pub host_version: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActiveView {
    pub view_id: String,
    pub plugin_session_id: String,
    pub generation: u64,
    pub window_label: String,
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DevSnapshot {
    pub isolated: bool,
    pub session_id: String,
    pub project_root: String,
    pub profile_root: String,
    pub generation: u64,
    pub state: String,
    pub manifest: Option<Value>,
    pub plugin_id: Option<String>,
    pub source_plugin_id: Option<String>,
    pub active_view: Option<ActiveView>,
    pub runtime_ready: bool,
    pub view_ready: bool,
    pub last_error: Option<String>,
    pub updated_at: u64,
}

fn rebind_active_view(snapshot: &mut DevSnapshot, session_id: &str, window_label: &str) -> bool {
    let Some(view) = snapshot
        .active_view
        .as_mut()
        .filter(|view| view.plugin_session_id == session_id)
    else {
        return false;
    };
    view.window_label = window_label.into();
    true
}

pub(crate) fn set_launch_window(launch: &mut plugin::PluginLaunch, window_label: &str) {
    if let Some(view) = launch
        .development
        .as_mut()
        .and_then(|development| development.get_mut("activeView"))
        .and_then(Value::as_object_mut)
    {
        view.insert("windowLabel".into(), Value::String(window_label.into()));
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevLog {
    pub cursor: u64,
    pub time: u64,
    pub source: String,
    pub level: String,
    pub message: String,
    pub generation: u64,
}

struct DevInner {
    snapshot: DevSnapshot,
    token: String,
    descriptor: DevDescriptor,
    active_package: Option<PathBuf>,
    active_session: Option<String>,
    logs: VecDeque<DevLog>,
    next_cursor: u64,
    next_request: u64,
    pending: std::collections::HashMap<String, oneshot::Sender<Result<Value, String>>>,
}

pub struct DevState {
    inner: Mutex<DevInner>,
    operation_lock: tokio::sync::Mutex<()>,
}

impl DevState {
    fn new(options: &LaunchOptions) -> Result<Self, String> {
        for directory in [
            &options.profile_root,
            &options.data_root,
            &options.cache_root,
            &options.webview_root,
        ] {
            fs::create_dir_all(directory).map_err(|e| format!("无法创建开发 profile：{e}"))?;
        }
        let session = session_id()?;
        let token = token()?;
        let pipe = if cfg!(windows) {
            format!(r"\\.\pipe\qtools-dev-{}", session)
        } else {
            options
                .profile_root
                .join("session.sock")
                .to_string_lossy()
                .into_owned()
        };
        let token_path = options.profile_root.join("token.txt");
        write_private(&token_path, &token)?;
        let descriptor = DevDescriptor {
            protocol_version: PROTOCOL_VERSION,
            session_id: session.clone(),
            pipe,
            pid: std::process::id(),
            process_start_time: now(),
            project_root: options.project_root.to_string_lossy().into_owned(),
            profile_root: options.profile_root.to_string_lossy().into_owned(),
            token_path: token_path.to_string_lossy().into_owned(),
            host_version: env!("CARGO_PKG_VERSION").into(),
            capabilities: vec![
                "load".into(),
                "run".into(),
                "reload".into(),
                "logs".into(),
                "inspect".into(),
                "action".into(),
                "screenshot".into(),
                "stop".into(),
            ],
        };
        let snapshot = DevSnapshot {
            isolated: true,
            session_id: session,
            project_root: descriptor.project_root.clone(),
            profile_root: descriptor.profile_root.clone(),
            state: "starting".into(),
            updated_at: now(),
            ..Default::default()
        };
        Ok(Self {
            inner: Mutex::new(DevInner {
                snapshot,
                token,
                descriptor,
                active_package: None,
                active_session: None,
                logs: VecDeque::new(),
                next_cursor: 0,
                next_request: 0,
                pending: std::collections::HashMap::new(),
            }),
            operation_lock: tokio::sync::Mutex::new(()),
        })
    }
    pub fn descriptor(&self) -> DevDescriptor {
        self.inner
            .lock()
            .map(|inner| inner.descriptor.clone())
            .unwrap_or_else(|_| DevDescriptor {
                protocol_version: PROTOCOL_VERSION,
                session_id: "unknown".into(),
                pipe: String::new(),
                pid: 0,
                process_start_time: 0,
                project_root: String::new(),
                profile_root: String::new(),
                token_path: String::new(),
                host_version: env!("CARGO_PKG_VERSION").into(),
                capabilities: Vec::new(),
            })
    }
    pub fn snapshot(&self) -> DevSnapshot {
        self.inner
            .lock()
            .map(|inner| inner.snapshot.clone())
            .unwrap_or_default()
    }
    pub(crate) fn push_log(&self, source: &str, level: &str, message: &str) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.next_cursor += 1;
            let generation = inner.snapshot.generation;
            let cursor = inner.next_cursor;
            inner.logs.push_back(DevLog {
                cursor,
                time: now(),
                source: source.into(),
                level: level.into(),
                message: message.chars().take(4096).collect(),
                generation,
            });
            while inner.logs.len() > MAX_LOGS {
                inner.logs.pop_front();
            }
        }
    }
    fn mutate(&self, f: impl FnOnce(&mut DevInner)) {
        if let Ok(mut inner) = self.inner.lock() {
            f(&mut inner);
            inner.snapshot.updated_at = now();
        }
    }
    fn auth(&self, value: &str) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.token == value)
            .unwrap_or(false)
    }
    fn take_token(&self) -> String {
        self.inner
            .lock()
            .map(|inner| inner.token.clone())
            .unwrap_or_default()
    }
    fn descriptor_path(&self) -> PathBuf {
        self.inner
            .lock()
            .map(|inner| {
                PathBuf::from(&inner.descriptor.project_root).join(".qtools/dev/session.json")
            })
            .unwrap_or_default()
    }
    fn logs(&self, cursor: u64, limit: usize) -> Vec<DevLog> {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .logs
                    .iter()
                    .filter(|entry| entry.cursor > cursor)
                    .take(limit.min(500))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }
    fn active(&self) -> Option<(String, String, u64)> {
        self.inner.lock().ok().and_then(|inner| {
            Some((
                inner.active_session.clone()?,
                inner.snapshot.plugin_id.clone()?,
                inner.snapshot.generation,
            ))
        })
    }
}

fn write_private(path: &Path, value: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let temp = path.with_extension("tmp");
    fs::write(&temp, value.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(temp, path).map_err(|e| e.to_string())
}

pub fn setup(app: &AppHandle, options: LaunchOptions) -> Result<(), String> {
    let state = DevState::new(&options)?;
    let descriptor = state.descriptor();
    let descriptor_path = state.descriptor_path();
    if let Some(parent) = descriptor_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(
        &descriptor_path,
        serde_json::to_vec_pretty(&descriptor).map_err(error)?,
    )
    .map_err(|e| e.to_string())?;
    // Also publish a global registry entry so an agent can discover a session
    // without knowing the project path.  This contains no token.
    let registry = options
        .profile_root
        .parent()
        .and_then(Path::parent)
        .map(|root| {
            root.join("sessions")
                .join(format!("{}.json", descriptor.session_id))
        });
    if let Some(path) = registry {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(
            path,
            serde_json::to_vec_pretty(&descriptor).unwrap_or_default(),
        );
    }
    app.manage(state);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        pipe_loop(app).await;
    });
    Ok(())
}

/// Bind a directly mounted project to the local automation transport.
pub fn bind_project_session(
    app: &AppHandle,
    project: &projects::DevProject,
    launch: &plugin::PluginLaunch,
    window_label: &str,
) -> Result<plugin::PluginLaunch, String> {
    if app.try_state::<DevState>().is_none() {
        let root = PathBuf::from(&project.project_root);
        let profile_root = std::env::var_os("LOCALAPPDATA")
            .or_else(|| std::env::var_os("APPDATA"))
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or("无法确定开发会话目录。")?
            .join("Qtools/developer/projects")
            .join(project_key(&root));
        setup(
            app,
            LaunchOptions {
                project_root: root,
                data_root: profile_root.join("data"),
                cache_root: profile_root.join("cache"),
                webview_root: profile_root.join("webview"),
                profile_root,
            },
        )?;
        app.state::<DevState>().mutate(|inner| {
            inner.snapshot.isolated = false;
            inner.descriptor.capabilities.push("load-source".into());
        });
    }
    let state = app.state::<DevState>();
    let previous = state.snapshot();
    if previous.isolated {
        return Ok(launch.clone());
    }
    if previous
        .active_view
        .as_ref()
        .is_some_and(|view| view.plugin_session_id == launch.activation.session_id)
    {
        state.mutate(|inner| {
            rebind_active_view(
                &mut inner.snapshot,
                &launch.activation.session_id,
                window_label,
            );
        });
        let mut launch = launch.clone();
        set_launch_window(&mut launch, window_label);
        return Ok(launch);
    }
    if previous.project_root != project.project_root {
        let old_path = state.descriptor_path();
        if old_path.is_file() {
            let _ = fs::remove_file(old_path);
        }
        let developer_root = PathBuf::from(&state.descriptor().profile_root)
            .parent()
            .and_then(Path::parent)
            .map(Path::to_owned)
            .ok_or("开发数据目录不可用。")?;
        let profile = developer_root
            .join("projects")
            .join(project_key(Path::new(&project.project_root)));
        fs::create_dir_all(&profile).map_err(error)?;
        let token_path = profile.join("token.txt");
        write_private(&token_path, &state.take_token())?;
        state.mutate(|inner| {
            inner.descriptor.profile_root = profile.to_string_lossy().into_owned();
            inner.descriptor.token_path = token_path.to_string_lossy().into_owned();
            inner.snapshot.profile_root = inner.descriptor.profile_root.clone();
        });
    }
    let id = launch.activation.session_id.clone();
    state.mutate(|inner| {
        if inner.active_session.as_ref() != Some(&id) {
            inner.snapshot.generation += 1;
        }
        inner.snapshot.project_root = project.project_root.clone();
        inner.descriptor.project_root = project.project_root.clone();
        inner.snapshot.manifest = serde_json::to_value(&launch.runtime.manifest).ok();
        inner.snapshot.plugin_id = Some(project.plugin_id.clone());
        inner.snapshot.source_plugin_id = Some(project.source_plugin_id().to_owned());
        inner.snapshot.state = "running".into();
        inner.snapshot.last_error = None;
        inner.snapshot.view_ready = launch.runtime.manifest.entry.is_empty();
        inner.snapshot.runtime_ready = launch.runtime.manifest.backend.is_none();
        inner.active_session = Some(id.clone());
        inner.snapshot.active_view = Some(ActiveView {
            view_id: format!("dev-view-{id}"),
            plugin_session_id: id.clone(),
            generation: inner.snapshot.generation,
            window_label: window_label.into(),
        });
    });
    let snapshot = state.snapshot();
    let mut result = launch.clone();
    result.development = Some(json!({
        "projectId": project.id, "projectRoot": project.project_root,
        "pluginId": project.plugin_id, "sourcePluginId": project.source_plugin_id(),
        "mode": project.mode, "entry": project.development_entry,
        "activeView": snapshot.active_view,
    }));
    let descriptor = state.descriptor();
    let descriptor_path = state.descriptor_path();
    if let Some(parent) = descriptor_path.parent() {
        fs::create_dir_all(parent).map_err(error)?;
    }
    fs::write(
        descriptor_path,
        serde_json::to_vec_pretty(&descriptor).map_err(error)?,
    )
    .map_err(error)?;
    // Global discovery stores the current project association without tokens.
    if let Some(root) = PathBuf::from(&descriptor.profile_root)
        .parent()
        .and_then(Path::parent)
    {
        let registry = root
            .join("sessions")
            .join(format!("{}.json", descriptor.session_id));
        if let Some(parent) = registry.parent() {
            fs::create_dir_all(parent).map_err(error)?;
        }
        fs::write(
            registry,
            serde_json::to_vec_pretty(&descriptor).map_err(error)?,
        )
        .map_err(error)?;
    }
    state.push_log(
        "project",
        "info",
        &format!("已运行 {} 的本地源码", project.name),
    );
    emit_state(app);
    Ok(result)
}

fn emit_state(app: &AppHandle) {
    if let Some(state) = app.try_state::<DevState>() {
        let snapshot = state.snapshot();
        let _ = app.emit("dev-state", snapshot);
    }
}

async fn stop_active_session(app: &AppHandle) {
    let Some(state) = app.try_state::<DevState>() else {
        return;
    };
    let (session_id, plugin_id) = {
        let Ok(inner) = state.inner.lock() else {
            return;
        };
        (
            inner.active_session.clone(),
            inner.snapshot.plugin_id.clone(),
        )
    };
    if let Some(plugin_id) = plugin_id {
        let _ = app
            .state::<AppState>()
            .plugin_runtime
            .stop(app, &plugin_id)
            .await;
    }
    if let Some(session_id) = session_id {
        if let Ok(app_state) = app.try_state::<AppState>().ok_or(()) {
            plugin_platform::cleanup_session(&app_state, &session_id);
            if let Ok(mut sessions) = app_state.plugin_sessions.lock() {
                sessions.remove(&session_id);
            }
            if let Ok(mut launches) = app_state.plugin_launches.lock() {
                launches.remove(&session_id);
            }
        }
    }
    state.mutate(|inner| {
        inner.active_session = None;
        inner.snapshot.active_view = None;
        inner.snapshot.view_ready = false;
        inner.snapshot.runtime_ready = false;
        inner.snapshot.state = "project.loaded".into();
    });
}

pub fn view_ready(app: &AppHandle, plugin_session_id: &str, window_label: &str) {
    let Some(state) = app.try_state::<DevState>() else {
        return;
    };
    state.mutate(|inner| {
        if inner.active_session.as_deref() == Some(plugin_session_id)
            && rebind_active_view(&mut inner.snapshot, plugin_session_id, window_label)
        {
            inner.snapshot.view_ready = true;
            inner.snapshot.state = if inner.snapshot.runtime_ready {
                "ready"
            } else {
                "running"
            }
            .into();
        }
    });
    if let Ok(mut launches) = app.state::<AppState>().plugin_launches.lock() {
        if let Some(launch) = launches.get_mut(plugin_session_id) {
            set_launch_window(launch, window_label);
        }
    }
    emit_state(app);
}

pub fn view_closed(app: &AppHandle, plugin_session_id: &str) {
    let Some(state) = app.try_state::<DevState>() else {
        return;
    };
    state.mutate(|inner| {
        if inner.active_session.as_deref() == Some(plugin_session_id) {
            inner.active_session = None;
            inner.snapshot.active_view = None;
            inner.snapshot.view_ready = false;
            inner.snapshot.runtime_ready = false;
            inner.snapshot.state = "project.loaded".into();
        }
    });
    emit_state(app);
}

#[tauri::command]
pub fn dev_status(app: AppHandle, _window: WebviewWindow) -> Result<DevSnapshot, String> {
    app.try_state::<DevState>()
        .map(|state| state.snapshot())
        .ok_or("当前不是开发实例。".into())
}

#[tauri::command]
pub async fn dev_control(
    app: AppHandle,
    _window: WebviewWindow,
    method: String,
    params: Value,
) -> Result<Value, String> {
    control(&app, &method, params).await
}

#[tauri::command]
pub fn dev_bridge_reply(
    app: AppHandle,
    window: WebviewWindow,
    request_id: String,
    generation: u64,
    view_id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let state = app.try_state::<DevState>().ok_or("当前不是开发实例。")?;
    let snapshot = state.snapshot();
    if snapshot
        .active_view
        .as_ref()
        .map(|view| view.window_label.as_str())
        != Some(window.label())
    {
        return Err("开发视图已移到其他窗口。".into());
    }
    let pending = state
        .inner
        .lock()
        .map_err(|_| "开发会话锁不可用。")?
        .pending
        .remove(&request_id);
    let Some(sender) = pending else {
        return Err("开发桥请求已过期。".into());
    };
    if snapshot.generation != generation
        || snapshot
            .active_view
            .as_ref()
            .map(|view| view.view_id.as_str())
            != Some(view_id.as_str())
    {
        let _ = sender.send(Err("开发视图已换代。".into()));
        return Ok(());
    }
    let result = result.unwrap_or(Value::Null);
    if serde_json::to_vec(&result).map_or(true, |bytes| bytes.len() > MAX_REQUEST_FRAME) {
        let _ = sender.send(Err("开发界面回复超过 1 MiB。".into()));
        return Ok(());
    }
    let _ = sender.send(error.map_or_else(|| Ok(result), Err));
    Ok(())
}

async fn control(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    let state = app.try_state::<DevState>().ok_or("当前不是开发实例。")?;
    // Independent clients can inspect a watched project concurrently, but
    // changes to its plugin session must finish before the next one begins.
    let _operation = if matches!(method, "load" | "load-source" | "run" | "reload" | "stop") {
        Some(state.operation_lock.lock().await)
    } else {
        None
    };
    match method {
        "status" => Ok(app.state::<DevState>().snapshot().into_value()),
        "logs" => {
            let cursor = params.get("cursor").and_then(Value::as_u64).unwrap_or(0);
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(200) as usize;
            Ok(
                json!({"items":app.state::<DevState>().logs(cursor, limit),"nextCursor":app.state::<DevState>().inner.lock().map(|inner|inner.next_cursor).unwrap_or(cursor)}),
            )
        }
        "load" => load(app, params).await,
        "load-source" => {
            let root = params
                .get("projectRoot")
                .and_then(Value::as_str)
                .ok_or("load-source 需要 projectRoot。")?;
            let window = app.get_webview_window("main").ok_or("宿主主窗口不存在。")?;
            let project =
                projects::dev_import_project(app.clone(), window.clone(), root.to_owned())?;
            projects::dev_open_project(app.clone(), window, project.id, None, None).await?;
            Ok(app.state::<DevState>().snapshot().into_value())
        }
        "run" => run(app, params).await,
        "reload" => {
            if !state.snapshot().isolated {
                let snapshot = state.snapshot();
                let plugin_id = snapshot.plugin_id.ok_or("尚未加载开发项目。")?;
                let project =
                    projects::project_for_plugin(app, &plugin_id).ok_or("开发项目已移除。")?;
                let current = state.active().and_then(|(session, _, _)| {
                    app.state::<AppState>()
                        .plugin_launches
                        .lock()
                        .ok()?
                        .get(&session)
                        .cloned()
                });
                let command_id = current
                    .as_ref()
                    .map(|launch| launch.activation.command_id.clone());
                let text = current
                    .as_ref()
                    .map(|launch| launch.activation.query.clone());
                let window = developer_window(app).await?;
                projects::dev_run_project(app.clone(), window, project.id, command_id, text, None)
                    .await?;
                return Ok(app.state::<DevState>().snapshot().into_value());
            }
            stop_active_session(app).await;
            app.emit("dev-reload-request", ()).map_err(error)?;
            app.state::<DevState>().mutate(|inner| {
                inner.snapshot.state = "project.loaded".into();
                inner.snapshot.active_view = None;
                inner.snapshot.view_ready = false;
                inner.snapshot.runtime_ready = false;
                inner.active_session = None;
            });
            emit_state(app);
            Ok(app.state::<DevState>().snapshot().into_value())
        }
        "inspect" | "action" => bridge_control(app, method, params).await,
        "screenshot" => {
            validate_active_view(&app.state::<DevState>(), &params, true)?;
            native_screenshot(app).await
        }
        "stop" => {
            if !state.snapshot().isolated {
                let snapshot = state.snapshot();
                if let Some(project) = snapshot
                    .plugin_id
                    .and_then(|id| projects::project_for_plugin(app, &id))
                {
                    let main = app.get_webview_window("main").ok_or("宿主主窗口不存在。")?;
                    projects::dev_stop_project(app.clone(), main, project.id).await?;
                }
                return Ok(json!({"stopped":true}));
            }
            stop_active_session(app).await;
            app.emit("dev-stop-request", ()).map_err(error)?;
            Ok(json!({"stopped":true}))
        }
        "log" => {
            let source = params
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("agent");
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .unwrap_or("info");
            let message = params.get("message").and_then(Value::as_str).unwrap_or("");
            app.state::<DevState>().push_log(source, level, message);
            if let Some(plugin_id) = state.snapshot().plugin_id {
                projects::record_log(app, &plugin_id, source, level, message);
            }
            if source == "build" && level == "error" {
                app.state::<DevState>().mutate(|inner| {
                    inner.snapshot.last_error = Some(message.chars().take(4096).collect());
                });
                emit_state(app);
            }
            Ok(json!({"recorded":true}))
        }
        _ => Err(format!("不支持开发会话方法：{method}")),
    }
}

#[cfg(windows)]
async fn native_screenshot(app: &AppHandle) -> Result<Value, String> {
    let label = app
        .state::<DevState>()
        .snapshot()
        .active_view
        .map(|view| view.window_label)
        .unwrap_or_else(|| "main".into());
    let window = app
        .get_webview_window(&label)
        .ok_or("开发宿主设置窗口不存在。")?;
    let (sender, receiver) = std::sync::mpsc::channel();
    window
        .with_webview(move |webview| {
            let result = capture_webview_png(webview);
            let _ = sender.send(result);
        })
        .map_err(error)?;
    let bytes = receiver
        .recv_timeout(std::time::Duration::from_secs(20))
        .map_err(|_| "WebView2 截图超时。")??;
    Ok(json!({
        "mimeType": "image/png",
        "data": BASE64.encode(bytes),
    }))
}

#[cfg(windows)]
fn capture_webview_png(webview: tauri::webview::PlatformWebview) -> Result<Vec<u8>, String> {
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows_webview::{
        core::Interface,
        Win32::{
            Foundation::HGLOBAL,
            System::Com::{
                StructuredStorage::CreateStreamOnHGlobal, STATFLAG_NONAME, STREAM_SEEK_SET,
            },
        },
    };

    let controller = webview.controller();
    let core: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2 = unsafe {
        controller
            .CoreWebView2()
            .map_err(|e| format!("无法访问 WebView2：{e}"))?
    };
    let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }
        .map_err(|e| format!("无法创建截图缓冲区：{e}"))?;
    let capture_stream = stream.clone();
    CapturePreviewCompletedHandler::wait_for_async_operation(
        Box::new(move |handler| unsafe {
            core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &capture_stream,
                &handler,
            )
            .map_err(webview2_com::Error::from)
        }),
        Box::new(|result| result),
    )
    .map_err(|e| format!("WebView2 截图失败：{e}"))?;

    let mut stat = windows_webview::Win32::System::Com::STATSTG::default();
    unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }
        .map_err(|e| format!("读取截图大小失败：{e}"))?;
    const MAX_SCREENSHOT_BYTES: u64 = 32 * 1024 * 1024;
    if stat.cbSize == 0 || stat.cbSize > MAX_SCREENSHOT_BYTES {
        return Err("截图为空或超过 32 MiB。".into());
    }
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }.map_err(|e| format!("读取截图流失败：{e}"))?;
    let mut output = vec![0_u8; stat.cbSize as usize];
    let mut read = 0_u32;
    unsafe {
        stream
            .Read(
                output.as_mut_ptr().cast(),
                output.len() as u32,
                Some(&mut read),
            )
            .ok()
    }
    .map_err(|e| format!("读取截图数据失败：{e}"))?;
    output.truncate(read as usize);
    if !output.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("WebView2 未返回有效 PNG 图片。".into());
    }
    Ok(output)
}

#[cfg(not(windows))]
async fn native_screenshot(_app: &AppHandle) -> Result<Value, String> {
    Err("本地开发截图当前仅支持 Windows WebView2。".into())
}

async fn load(app: &AppHandle, params: Value) -> Result<Value, String> {
    let state = app.state::<DevState>();
    let path = params
        .get("packagePath")
        .and_then(Value::as_str)
        .ok_or("load 需要 packagePath。")?;
    let path = fs::canonicalize(path).map_err(|e| format!("插件包路径无效：{e}"))?;
    let project_root = PathBuf::from(&state.snapshot().project_root);
    if !path.starts_with(&project_root)
        || path.extension().and_then(|e| e.to_str()) != Some("qplugin")
    {
        return Err("开发插件包必须位于项目目录内。".into());
    }
    let bytes = fs::read(&path).map_err(|e| format!("读取开发插件包失败：{e}"))?;
    if bytes.len() > plugin::MAX_PACKAGE_BYTES {
        return Err("开发插件包过大。".into());
    }
    let package = plugin::validate_package(&bytes, env!("CARGO_PKG_VERSION"))?;
    if let Some(hash) = params.get("packageHash").and_then(Value::as_str) {
        if hash != package.package_hash {
            return Err("插件包哈希与构建结果不一致。".into());
        }
    }
    let already_installed = {
        let app_state = app.state::<AppState>();
        let database = app_state.database.lock().map_err(error)?;
        database
            .plugin(&package.manifest.id)?
            .is_some_and(|row| row.package_hash == package.package_hash)
    };
    // Rebuilding unchanged output is valid while developing: README edits,
    // reverting a broken build, and restarting the same project all do this.
    // The normal installer rejects duplicate packages, so reuse the validated
    // installed files and create a fresh developer generation/session instead.
    if !already_installed {
        install_plugin_bytes(
            app.clone(),
            &bytes,
            package.package_hash.clone(),
            Vec::new(),
            Some(false),
            Some(true),
            Some(false),
            None,
            false,
        )
        .await?;
    }
    stop_active_session(app).await;
    state.mutate(|inner| {
        inner.snapshot.generation += 1;
        inner.snapshot.state = "project.loaded".into();
        inner.snapshot.manifest = serde_json::to_value(&package.manifest).ok();
        inner.snapshot.plugin_id = Some(package.manifest.id.clone());
        inner.snapshot.source_plugin_id = Some(package.manifest.id.clone());
        inner.snapshot.active_view = None;
        inner.snapshot.runtime_ready = false;
        inner.snapshot.view_ready = false;
        inner.snapshot.last_error = None;
        inner.active_package = Some(path);
        inner.active_session = None;
    });
    state.push_log(
        "build",
        "info",
        &format!(
            "已挂载 {} v{}",
            package.manifest.name, package.manifest.version
        ),
    );
    emit_state(app);
    let _ = app.emit("dev-project-loaded", state.snapshot());
    Ok(state.snapshot().into_value())
}

async fn run(app: &AppHandle, params: Value) -> Result<Value, String> {
    let state = app.state::<DevState>();
    let snapshot = state.snapshot();
    let plugin_id = snapshot.plugin_id.ok_or("尚未加载开发插件。")?;
    let command_id = params
        .get("commandId")
        .and_then(Value::as_str)
        .ok_or("run 需要 commandId。")?
        .to_string();
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let generation = params
        .get("generation")
        .and_then(Value::as_u64)
        .unwrap_or(snapshot.generation);
    if generation != snapshot.generation {
        return Err("开发构建代次已过期。".into());
    }
    if !snapshot.isolated {
        let project = projects::project_for_plugin(app, &plugin_id).ok_or("开发项目已移除。")?;
        let window = developer_window(app).await?;
        let launch = projects::dev_run_project(
            app.clone(),
            window,
            project.id,
            Some(command_id),
            Some(text),
            None,
        )
        .await?;
        return Ok(json!({"status":state.snapshot(), "launch":launch}));
    }
    stop_active_session(app).await;
    let input = plugin::StartSessionInput {
        plugin_id: plugin_id.clone(),
        command_id,
        invocation: "search".into(),
        query: text,
        context: None,
    };
    let window = app
        .get_webview_window("settings")
        .ok_or("开发宿主设置窗口不存在。")?;
    let launch = prepare_dev_plugin_session(app, &window, input)?;
    if launch.runtime.manifest.backend.is_some() {
        plugin_runtime::activate(app, &plugin_id, Some(launch.activation.clone())).await?;
        notify_runtime_ready(app, &launch.activation.session_id);
    }
    let plugin_session_id = launch.activation.session_id.clone();
    let view_id = format!("dev-view-{plugin_session_id}");
    // Node activation above waits for the backend's ready handshake.  A
    // UI-only plugin has no backend to wait for, so the runtime side is ready
    // immediately; UI readiness is reported by the actual PluginView.
    let runtime_ready = true;
    let view_ready = launch.runtime.manifest.entry.is_empty();
    state.mutate(|inner| {
        inner.active_session = Some(plugin_session_id.clone());
        inner.snapshot.active_view = Some(ActiveView {
            view_id: view_id.clone(),
            plugin_session_id: plugin_session_id.clone(),
            generation,
            window_label: "settings".into(),
        });
        inner.snapshot.runtime_ready = runtime_ready;
        inner.snapshot.view_ready = view_ready;
        inner.snapshot.state = if runtime_ready && view_ready {
            "ready".into()
        } else {
            "running".into()
        };
    });
    emit_state(app);
    app.emit(
        "dev-command-launch",
        json!({"generation":generation,"viewId":view_id,"launch":launch.clone()}),
    )
    .map_err(error)?;
    Ok(json!({"status":state.snapshot(),"launch":launch}))
}

async fn developer_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    let label = app
        .state::<DevState>()
        .snapshot()
        .active_view
        .map(|view| view.window_label);
    if let Some(window) = label.and_then(|label| app.get_webview_window(&label)) {
        return Ok(window);
    }
    app.get_webview_window("main")
        .ok_or("宿主主窗口不存在。".into())
}

async fn bridge_control(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    let state = app.state::<DevState>();
    let (snapshot, view, generation) = validate_active_view(&state, &params, false)?;
    let request_id = {
        let mut inner = state.inner.lock().map_err(|_| "开发会话锁不可用。")?;
        inner.next_request = inner.next_request.wrapping_add(1);
        format!("{}-{}", snapshot.generation, inner.next_request)
    };
    let (sender, receiver) = oneshot::channel();
    state
        .inner
        .lock()
        .map_err(|_| "开发会话锁不可用。")?
        .pending
        .insert(request_id.clone(), sender);
    app.emit_to(view.window_label.as_str(), "dev-ui-request", json!({"requestId":request_id,"generation":generation,"viewId":view.view_id,"method":method,"params":params})).map_err(error)?;
    timeout(BRIDGE_TIMEOUT, receiver)
        .await
        .map_err(|_| "开发界面请求超时。")?
        .map_err(|_| "开发界面请求已取消。")?
}

fn validate_active_view(
    state: &DevState,
    params: &Value,
    require_ready: bool,
) -> Result<(DevSnapshot, ActiveView, u64), String> {
    let snapshot = state.snapshot();
    let generation = params
        .get("generation")
        .and_then(Value::as_u64)
        .unwrap_or(snapshot.generation);
    let view = snapshot.active_view.clone().ok_or("当前没有开发视图。")?;
    if generation != snapshot.generation
        || params
            .get("viewId")
            .and_then(Value::as_str)
            .is_some_and(|id| id != view.view_id)
    {
        return Err("开发视图已换代。".into());
    }
    if require_ready && !snapshot.view_ready {
        return Err("开发界面尚未就绪。".into());
    }
    Ok((snapshot, view, generation))
}

fn into_value<T: Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}
trait SnapshotValue {
    fn into_value(self) -> Value;
}
impl SnapshotValue for DevSnapshot {
    fn into_value(self) -> Value {
        into_value(self)
    }
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message.into()}})
}
fn rpc_result(id: Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    jsonrpc: Option<String>,
    id: Value,
    auth: Option<String>,
    method: String,
    #[serde(default)]
    params: Value,
}

async fn pipe_loop(app: AppHandle) {
    let Some(state) = app.try_state::<DevState>() else {
        return;
    };
    let descriptor = state.descriptor();
    #[cfg(windows)]
    {
        // Prepare the next listener before serving the connected instance so
        // another client can connect while the build watcher stays attached.
        let Ok(mut server) = create_current_user_pipe(&descriptor.pipe, true) else {
            state.push_log("host", "error", "无法创建开发 Named Pipe");
            return;
        };
        loop {
            if server.connect().await.is_err() {
                return;
            }
            let Ok(next_server) = create_current_user_pipe(&descriptor.pipe, false) else {
                state.push_log("host", "error", "无法创建开发 Named Pipe");
                return;
            };
            let stream = std::mem::replace(&mut server, next_server);
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                serve_connection(app, stream).await;
            });
        }
    }
    #[cfg(unix)]
    {
        let _ = fs::remove_file(&descriptor.pipe);
        let Ok(listener) = tokio::net::UnixListener::bind(&descriptor.pipe) else {
            state.push_log("host", "error", "无法创建开发 Unix socket");
            return;
        };
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        serve_connection(app, stream).await;
                    });
                }
                Err(_) => break,
            }
        }
    }
}

#[cfg(windows)]
async fn serve_connection(
    app: AppHandle,
    stream: tokio::net::windows::named_pipe::NamedPipeServer,
) {
    let (read, write) = tokio::io::split(stream);
    serve_frames(app, read, write).await;
}
#[cfg(unix)]
async fn serve_connection(app: AppHandle, stream: tokio::net::UnixStream) {
    let (read, write) = tokio::io::split(stream);
    serve_frames(app, read, write).await;
}

async fn serve_frames<R, W>(app: AppHandle, read: R, mut write: W)
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut reader = AsyncBufReader::new(read);
    loop {
        let line = match read_frame(&mut reader).await {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(FrameReadError::TooLarge) => {
                let response = rpc_error(Value::Null, -32600, "请求消息超过 1 MiB。连接已关闭。");
                let mut data = serde_json::to_vec(&response).unwrap_or_default();
                data.push(b'\n');
                let _ = write.write_all(&data).await;
                break;
            }
            Err(FrameReadError::Io(_)) => break,
        };
        let request: RpcRequest = match serde_json::from_slice(&line) {
            Ok(value) => value,
            Err(_) => {
                let mut data =
                    serde_json::to_vec(&rpc_error(Value::Null, -32600, "JSON-RPC 请求无效。"))
                        .unwrap_or_default();
                data.push(b'\n');
                let _ = write.write_all(&data).await;
                continue;
            }
        };
        let id = request.id.clone();
        if request.jsonrpc.as_deref() != Some("2.0")
            || !app
                .state::<DevState>()
                .auth(request.auth.as_deref().unwrap_or(""))
        {
            let response = rpc_error(id, -32001, "开发会话令牌无效。");
            let mut data = serde_json::to_vec(&response).unwrap_or_default();
            data.push(b'\n');
            let _ = write.write_all(&data).await;
            continue;
        }
        let result = control(&app, &request.method, request.params).await;
        let response = match result {
            Ok(value) => rpc_result(id, value),
            Err(message) => rpc_error(id, -32000, message),
        };
        let mut data = serde_json::to_vec(&response).unwrap_or_default();
        data.push(b'\n');
        if write.write_all(&data).await.is_err() {
            break;
        }
    }
}

enum FrameReadError {
    TooLarge,
    Io(std::io::Error),
}

/// Read a single NDJSON request frame without allowing `Lines` to grow its
/// internal buffer without limit. Responses may be larger for PNG screenshots,
/// but caller-provided request frames remain capped at 1 MiB.
async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, FrameReadError> {
    let mut frame = Vec::with_capacity(4096);
    loop {
        let available = reader.fill_buf().await.map_err(FrameReadError::Io)?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Ok(Some(frame))
            };
        }
        let consumed;
        let completed;
        if let Some(end) = available.iter().position(|byte| *byte == b'\n') {
            consumed = end + 1;
            completed = true;
            if frame.len() + end > MAX_REQUEST_FRAME {
                return Err(FrameReadError::TooLarge);
            }
            frame.extend_from_slice(&available[..end]);
        } else {
            consumed = available.len();
            completed = false;
            if frame.len() + consumed > MAX_REQUEST_FRAME {
                return Err(FrameReadError::TooLarge);
            }
            frame.extend_from_slice(available);
        }
        reader.consume(consumed);
        if completed {
            if frame.last() == Some(&b'\r') {
                frame.pop();
            }
            return Ok(Some(frame));
        }
    }
}

#[cfg(windows)]
fn create_current_user_pipe(
    name: &str,
    first_instance: bool,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    use std::{ffi::c_void, ptr};
    use windows::Win32::{
        Foundation::{GetLastError, LocalFree, ERROR_PIPE_CONNECTED},
        Security::{
            Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
            PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES,
        },
    };

    // OWNER RIGHTS (OW) resolves to the SID of the process that creates this
    // pipe. Protecting the DACL avoids broad inherited access on shared PCs.
    let descriptor_string = windows::core::w!("D:P(A;;GA;;;OW)");
    let mut security_descriptor = PSECURITY_DESCRIPTOR(ptr::null_mut());
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            descriptor_string,
            1,
            &mut security_descriptor,
            None,
        )
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    }
    struct LocalSecurityDescriptor(*mut c_void);
    impl Drop for LocalSecurityDescriptor {
        fn drop(&mut self) {
            unsafe {
                let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(self.0)));
            }
        }
    }
    let descriptor_guard = LocalSecurityDescriptor(security_descriptor.0);
    let mut attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor_guard.0,
        bInheritHandle: false.into(),
    };
    let server = unsafe {
        tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(first_instance)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut attributes as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }?;
    drop(descriptor_guard);
    // NamedPipeServer::connect handles clients that raced the create call;
    // retain ERROR_PIPE_CONNECTED conversion here only as documentation that
    // the descriptor was accepted by CreateNamedPipe.
    let _ = ERROR_PIPE_CONNECTED;
    let _ = GetLastError;
    Ok(server)
}

/// Called from the plugin session ready command.  A generation-aware hook
/// prevents an old iframe from marking a replacement view as ready.
pub fn notify_runtime_ready(app: &AppHandle, plugin_session_id: &str) {
    let Some(state) = app.try_state::<DevState>() else {
        return;
    };
    state.mutate(|inner| {
        if inner.active_session.as_deref() == Some(plugin_session_id) {
            inner.snapshot.runtime_ready = true;
            if inner.snapshot.view_ready {
                inner.snapshot.state = "ready".into();
            }
        }
    });
    emit_state(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_key_is_stable_and_bounded() {
        let a = project_key(Path::new(r"C:\Work\Plugin"));
        let b = project_key(Path::new(r"c:/work/plugin"));
        assert_eq!(a, b);
        assert_eq!(a.len(), 24);
    }
    #[test]
    fn frame_prefix_is_lower_hex() {
        assert_eq!(hex_prefix(&[0xab, 0xcd], 3), "abc");
    }

    #[test]
    fn moving_the_current_view_preserves_generation_and_readiness() {
        let mut snapshot = DevSnapshot {
            generation: 9,
            state: "ready".into(),
            runtime_ready: true,
            view_ready: true,
            active_view: Some(ActiveView {
                view_id: "dev-view-current".into(),
                plugin_session_id: "current".into(),
                generation: 9,
                window_label: "main".into(),
            }),
            ..Default::default()
        };
        assert!(rebind_active_view(
            &mut snapshot,
            "current",
            "plugin-original"
        ));
        assert_eq!(snapshot.generation, 9);
        assert!(snapshot.runtime_ready);
        assert!(snapshot.view_ready);
        assert_eq!(snapshot.state, "ready");
        let view = snapshot.active_view.as_ref().unwrap();
        assert_eq!(view.view_id, "dev-view-current");
        assert_eq!(view.generation, 9);
        assert_eq!(view.window_label, "plugin-original");
        let previous = serde_json::to_value(&snapshot).unwrap();
        assert!(!rebind_active_view(&mut snapshot, "expired", "main"));
        assert_eq!(serde_json::to_value(&snapshot).unwrap(), previous);
    }
}
