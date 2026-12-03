mod model;
mod platform;
mod search;
mod storage;

use model::*;
use search::IndexedEntry;
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, RwLock,
    },
};
use tauri::{
    Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct AppState {
    database: Mutex<storage::Database>,
    entries: RwLock<Vec<IndexedEntry>>,
    preferences: RwLock<Preferences>,
    status: Mutex<IndexStatus>,
    tool_active: AtomicBool,
    executing: AtomicBool,
    frontend_ready: AtomicBool,
    exit_pending: Mutex<Option<(u64, HashSet<String>)>>,
    icon_directory: PathBuf,
}

fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}
fn host(window: &WebviewWindow) -> Result<(), String> {
    if matches!(window.label(), "main" | "settings") {
        Ok(())
    } else {
        Err("此操作只允许在主窗口或设置中执行".into())
    }
}
fn valid_tool(id: &str) -> Result<(), String> {
    if matches!(id, "json" | "time" | "calc") {
        Ok(())
    } else {
        Err("未找到内置工具".into())
    }
}
fn tool_access(window: &WebviewWindow, id: &str) -> Result<(), String> {
    valid_tool(id)?;
    if window.label() == "main" || window.label() == format!("tool-{id}") {
        Ok(())
    } else {
        Err("无法访问其他工具的数据".into())
    }
}

fn publish_index(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let entries = {
        let db = state.database.lock().map_err(error)?;
        let mut entries = db.entries()?;
        entries.extend(builtin_tools());
        db.apply_states(&mut entries)?;
        entries
    };
    let count = entries.iter().filter(|entry| entry.kind == "app").count();
    *state.entries.write().map_err(error)? = entries.into_iter().map(IndexedEntry::new).collect();
    state.status.lock().map_err(error)?.count = count;
    let _ = app.emit("entries-changed", ());
    Ok(())
}

fn start_index(app: tauri::AppHandle) {
    {
        let state = app.state::<AppState>();
        let mut status = state.status.lock().unwrap();
        if status.scanning {
            return;
        }
        status.scanning = true;
        status.error = None;
        let _ = app.emit("index-state", status.clone());
    }
    std::thread::spawn(move || {
        let outcome = (|| -> Result<(), String> {
            let state = app.state::<AppState>();
            let mut entries = platform::scan(&state.icon_directory)?;
            // Publish names before extracting icons so queries remain usable during indexing.
            for entry in &mut entries {
                let icon = state
                    .icon_directory
                    .join(format!("{}.png", entry.id.replace(':', "-")));
                if icon.exists() {
                    entry.icon = Some(icon.to_string_lossy().into());
                }
            }
            state
                .database
                .lock()
                .map_err(error)?
                .replace_apps(&entries)?;
            publish_index(&app)?;
            let _apartment = platform::ComApartment::new()?;
            for entry in &mut entries {
                if entry.icon.is_none() {
                    platform::cache_icon(entry, &state.icon_directory);
                }
            }
            state
                .database
                .lock()
                .map_err(error)?
                .replace_apps(&entries)?;
            publish_index(&app)?;
            Ok(())
        })();
        let state = app.state::<AppState>();
        let mut status = state.status.lock().unwrap();
        status.scanning = false;
        match outcome {
            Ok(()) => status.updated_at = Some(now_millis()),
            Err(error) => status.error = Some(error),
        }
        let _ = app.emit("index-state", status.clone());
    });
}

fn show_launcher(app: &tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("主窗口不可用")?;
    let prefs = app
        .state::<AppState>()
        .preferences
        .read()
        .map_err(error)?
        .clone();
    let monitor = if prefs.screen == "last" {
        window.current_monitor().map_err(error)?
    } else {
        let position = app.cursor_position().map_err(error)?;
        app.monitor_from_point(position.x, position.y)
            .map_err(error)?
    }
    .or(app.primary_monitor().map_err(error)?);
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let scale = monitor.scale_factor();
        let width = (800.0_f64.min(area.size.width as f64 / scale - 24.0)).max(300.0);
        let current = window.inner_size().map_err(error)?;
        let height = (current.height as f64 / scale)
            .min(area.size.height as f64 / scale - 24.0)
            .max(200.0);
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(error)?;
        let x = area.position.x + ((area.size.width as f64 - width * scale) / 2.0).round() as i32;
        let y = area.position.y
            + (area.size.height as f64 * 0.22)
                .min((area.size.height as f64 - height * scale - 12.0).max(0.0))
                .round() as i32;
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(error)?;
    }
    window.show().map_err(error)?;
    let _ = window.unminimize();
    window.set_focus().map_err(error)?;
    let _ = window.emit("launcher-shown", ());
    Ok(())
}

fn toggle_launcher(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = show_launcher(app);
        }
    }
}

#[tauri::command]
fn bootstrap(state: State<AppState>) -> Result<Bootstrap, String> {
    Ok(Bootstrap {
        preferences: state.preferences.read().map_err(error)?.clone(),
        status: state.status.lock().map_err(error)?.clone(),
        version: env!("CARGO_PKG_VERSION").into(),
    })
}
#[tauri::command]
fn read_clipboard(window: WebviewWindow) -> Result<Option<String>, String> {
    host(&window)?;
    platform::clipboard_text()
}
#[tauri::command]
fn search(
    window: WebviewWindow,
    state: State<AppState>,
    query: String,
    request_id: u64,
) -> Result<SearchResponse, String> {
    host(&window)?;
    if query.len() > 1024 {
        return Err("搜索词过长".into());
    }
    let usage = state.database.lock().map_err(error)?.usage()?;
    let pinyin = state.preferences.read().map_err(error)?.pinyin;
    let items = search::search(
        &state.entries.read().map_err(error)?,
        &usage,
        &query,
        120,
        pinyin,
    );
    Ok(SearchResponse {
        request_id,
        items,
        status: state.status.lock().map_err(error)?.clone(),
    })
}
#[tauri::command]
fn execute_entry(app: tauri::AppHandle, window: WebviewWindow, id: String) -> Result<(), String> {
    host(&window)?;
    let entry = app
        .state::<AppState>()
        .entries
        .read()
        .map_err(error)?
        .iter()
        .find(|entry| entry.entry.id == id && !entry.entry.hidden)
        .map(|entry| entry.entry.clone())
        .ok_or("入口已失效，请重新搜索")?;
    if app
        .state::<AppState>()
        .executing
        .swap(true, Ordering::SeqCst)
    {
        return Err("正在打开，请稍候".into());
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let target = match entry.target {
            LaunchTarget::Shell { path } => path,
            LaunchTarget::Url { url } => url,
            LaunchTarget::Tool { .. } => {
                let _ = handle.emit("launch-error", "请通过工具入口打开");
                handle
                    .state::<AppState>()
                    .executing
                    .store(false, Ordering::SeqCst);
                return;
            }
        };
        let result = platform::launch(&target).and_then(|()| {
            handle
                .state::<AppState>()
                .database
                .lock()
                .map_err(error)?
                .record_use(&id)
        });
        match result {
            Ok(()) => {
                let _ = handle.emit("entries-changed", ());
            }
            Err(message) => {
                let _ = handle.emit("launch-error", message);
                if handle.get_webview_window("main").is_some() {
                    let _ = show_launcher(&handle);
                }
            }
        }
        handle
            .state::<AppState>()
            .executing
            .store(false, Ordering::SeqCst);
    });
    Ok(())
}
#[tauri::command]
fn record_tool_use(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
) -> Result<bool, String> {
    host(&window)?;
    valid_tool(&id)?;
    app.state::<AppState>()
        .database
        .lock()
        .map_err(error)?
        .record_use(&format!("tool:{id}"))?;
    let _ = app.emit("entries-changed", ());
    if let Some(tool) = app.get_webview_window(&format!("tool-{id}")) {
        tool.show().map_err(error)?;
        let _ = tool.unminimize();
        tool.set_focus().map_err(error)?;
        return Ok(true);
    }
    Ok(false)
}
#[tauri::command]
fn list_entries(window: WebviewWindow, state: State<AppState>) -> Result<Vec<Entry>, String> {
    host(&window)?;
    Ok(state
        .entries
        .read()
        .map_err(error)?
        .iter()
        .map(|entry| entry.entry.clone())
        .collect())
}
#[tauri::command]
fn refresh_index(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    start_index(app);
    Ok(())
}

#[tauri::command]
fn save_preferences(
    app: tauri::AppHandle,
    window: WebviewWindow,
    preferences: Preferences,
) -> Result<Preferences, String> {
    host(&window)?;
    if !matches!(preferences.theme.as_str(), "system" | "light" | "dark")
        || !matches!(
            preferences.skin.as_str(),
            "classic" | "ocean" | "forest" | "sunset"
        )
        || preferences.accent_color.len() != 7
        || !preferences.accent_color.starts_with('#')
        || !preferences.accent_color[1..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
        || !matches!(preferences.screen.as_str(), "mouse" | "last")
    {
        return Err("设置选项无效".into());
    }
    let state = app.state::<AppState>();
    let mut current = state.preferences.write().map_err(error)?;
    let changed_key = current.hotkey != preferences.hotkey;
    let shortcut: Shortcut = preferences
        .hotkey
        .parse()
        .map_err(|_| "快捷键无效，请使用如 Alt+Space 的组合")?;
    if changed_key {
        app.global_shortcut()
            .register(shortcut)
            .map_err(|e| format!("快捷键无法注册，可能已被占用：{e}"))?;
    }
    if current.autostart != preferences.autostart {
        if let Err(error) = platform::autostart(preferences.autostart) {
            if changed_key {
                let _ = app.global_shortcut().unregister(shortcut);
            }
            return Err(format!("无法更改开机启动：{error}"));
        }
    }
    if let Err(error) = state
        .database
        .lock()
        .map_err(error)?
        .save_preferences(&preferences)
    {
        if changed_key {
            let _ = app.global_shortcut().unregister(shortcut);
        }
        if current.autostart != preferences.autostart {
            let _ = platform::autostart(current.autostart);
        }
        return Err(error);
    }
    if changed_key {
        if let Ok(old) = current.hotkey.parse::<Shortcut>() {
            let _ = app.global_shortcut().unregister(old);
        }
        state.status.lock().map_err(error)?.shortcut_error = None;
    }
    *current = preferences.clone();
    drop(current);
    let _ = app.emit("preferences-changed", &preferences);
    Ok(preferences)
}
#[tauri::command]
fn set_entry_state(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
    hidden: bool,
    aliases: Vec<String>,
) -> Result<(), String> {
    host(&window)?;
    if aliases.len() > 20 || aliases.iter().any(|alias| alias.len() > 128) {
        return Err("别名最多 20 个，每个不超过 128 字节".into());
    }
    app.state::<AppState>()
        .database
        .lock()
        .map_err(error)?
        .set_entry_state(&id, hidden, &aliases)?;
    publish_index(&app)
}
#[derive(serde::Deserialize)]
struct ShortcutInput {
    id: Option<String>,
    title: String,
    kind: String,
    target: String,
    aliases: Vec<String>,
}
#[tauri::command]
fn save_shortcut(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: ShortcutInput,
) -> Result<(), String> {
    host(&window)?;
    let title = input.title.trim().to_string();
    let target = input.target.trim().to_string();
    if title.is_empty()
        || title.len() > 200
        || target.is_empty()
        || target.len() > 4096
        || target.contains('\0')
    {
        return Err("请填写有效的名称和目标".into());
    }
    if input.aliases.len() > 20 || input.aliases.iter().any(|alias| alias.len() > 128) {
        return Err("别名过多或过长".into());
    }
    let launch = match input.kind.as_str() {
        "url" => {
            let url = tauri::Url::parse(&target).map_err(|_| "请输入完整的 http 或 https 网址")?;
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return Err("仅支持 http 和 https 网址".into());
            }
            LaunchTarget::Url {
                url: url.to_string(),
            }
        }
        "file" | "directory" => {
            let path = std::path::Path::new(&target);
            if !path.is_absolute() || !path.exists() {
                return Err("目标不存在，请填写有效的绝对路径".into());
            }
            if input.kind == "directory" && !path.is_dir() {
                return Err("目标不是文件夹".into());
            }
            if input.kind == "file" && !path.is_file() {
                return Err("目标不是文件".into());
            }
            LaunchTarget::Shell {
                path: target.clone(),
            }
        }
        _ => return Err("快捷入口类型无效".into()),
    };
    let id = input
        .id
        .unwrap_or_else(|| stable_id("custom", &format!("{}:{target}", input.kind)));
    if !id.starts_with("custom:") {
        return Err("只能编辑自定义入口".into());
    }
    let mut entry = Entry {
        id,
        title,
        subtitle: target,
        kind: input.kind,
        source: "custom".into(),
        target: launch,
        icon: None,
        aliases: input.aliases,
        hidden: false,
    };
    let state = app.state::<AppState>();
    if let Ok(_apartment) = platform::ComApartment::new() {
        platform::cache_icon(&mut entry, &state.icon_directory);
    }
    state.database.lock().map_err(error)?.save_entry(&entry)?;
    publish_index(&app)
}
#[tauri::command]
fn delete_shortcut(app: tauri::AppHandle, window: WebviewWindow, id: String) -> Result<(), String> {
    host(&window)?;
    if !id.starts_with("custom:") {
        return Err("只能删除自定义入口".into());
    }
    app.state::<AppState>()
        .database
        .lock()
        .map_err(error)?
        .delete_entry(&id)?;
    publish_index(&app)
}
#[tauri::command]
fn clear_history(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    app.state::<AppState>()
        .database
        .lock()
        .map_err(error)?
        .clear_usage()?;
    let _ = app.emit("entries-changed", ());
    Ok(())
}
#[tauri::command]
fn get_draft(
    window: WebviewWindow,
    state: State<AppState>,
    id: String,
) -> Result<Option<String>, String> {
    tool_access(&window, &id)?;
    state.database.lock().map_err(error)?.draft(&id)
}
#[tauri::command]
fn save_draft(
    window: WebviewWindow,
    state: State<AppState>,
    id: String,
    draft: String,
) -> Result<(), String> {
    tool_access(&window, &id)?;
    if draft.len() > 1_048_576 {
        return Err("工具草稿超过 1 MB，请缩减内容后重试".into());
    }
    state
        .database
        .lock()
        .map_err(error)?
        .save_draft(&id, &draft)
}
#[tauri::command]
async fn detach_tool(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
    draft: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能从主窗口分离工具".into());
    }
    save_draft(window, app.state(), id.clone(), draft)?;
    if let Some(tool) = app.get_webview_window(&format!("tool-{id}")) {
        tool.show().map_err(error)?;
        tool.set_focus().map_err(error)?;
        return Ok(());
    }
    let title = builtin_tools()
        .into_iter()
        .find(|tool| tool.id == format!("tool:{id}"))
        .unwrap()
        .title;
    WebviewWindowBuilder::new(
        &app,
        format!("tool-{id}"),
        WebviewUrl::App(format!("index.html?tool={id}").into()),
    )
    .title(format!("{title} · Qtools"))
    .inner_size(720.0, 640.0)
    .min_inner_size(380.0, 380.0)
    .decorations(false)
    .visible(false)
    .center()
    .build()
    .map_err(error)?;
    Ok(())
}
#[tauri::command]
fn tool_ready(app: tauri::AppHandle, window: WebviewWindow, id: String) -> Result<(), String> {
    tool_access(&window, &id)?;
    if window.label() != format!("tool-{id}") {
        return Err("窗口身份不匹配".into());
    }
    window.show().map_err(error)?;
    window.set_focus().map_err(error)?;
    let _ = app.emit_to("main", "tool-detached", &id);
    if let Some(main) = app.get_webview_window("main") {
        main.hide().map_err(error)?;
    }
    Ok(())
}
#[derive(Clone, serde::Serialize)]
struct Attachment {
    id: String,
    draft: String,
}
#[tauri::command]
fn attach_tool(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
    draft: String,
) -> Result<(), String> {
    if window.label() != format!("tool-{id}") {
        return Err("窗口身份不匹配".into());
    }
    save_draft(window, app.state(), id.clone(), draft.clone())?;
    show_launcher(&app)?;
    app.emit_to("main", "attach-tool", Attachment { id, draft })
        .map_err(error)
}
#[tauri::command]
fn complete_attach(app: tauri::AppHandle, window: WebviewWindow, id: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能由主窗口完成工具迁移".into());
    }
    valid_tool(&id)?;
    if let Some(tool) = app.get_webview_window(&format!("tool-{id}")) {
        tool.destroy().map_err(error)?;
    }
    Ok(())
}
#[tauri::command]
fn close_tool(
    window: WebviewWindow,
    state: State<AppState>,
    id: String,
    draft: String,
) -> Result<(), String> {
    if window.label() != format!("tool-{id}") {
        return Err("窗口身份不匹配".into());
    }
    save_draft(window.clone(), state, id, draft)?;
    window.destroy().map_err(error)
}
#[tauri::command]
fn set_tool_active(
    window: WebviewWindow,
    state: State<AppState>,
    active: bool,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("窗口身份不匹配".into());
    }
    state.tool_active.store(active, Ordering::SeqCst);
    Ok(())
}
#[tauri::command]
fn hide_main(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    app.get_webview_window("main")
        .ok_or("主窗口不可用")?
        .hide()
        .map_err(error)
}
#[tauri::command]
fn show_main(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    show_launcher(&app)
}
#[tauri::command]
fn frontend_ready(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<AppState>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("窗口身份不匹配".into());
    }
    if !state.frontend_ready.swap(true, Ordering::SeqCst)
        && !std::env::args().any(|arg| arg == "--background")
    {
        show_launcher(&app)?;
    }
    Ok(())
}
#[tauri::command]
async fn open_tool_from_settings(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
) -> Result<(), String> {
    if window.label() != "settings" {
        return Err("只能从设置窗口执行此操作".into());
    }
    valid_tool(&id)?;
    if record_tool_use(app.clone(), window, id.clone())? {
        return Ok(());
    }
    let title = builtin_tools()
        .into_iter()
        .find(|tool| tool.id == format!("tool:{id}"))
        .unwrap()
        .title;
    WebviewWindowBuilder::new(
        &app,
        format!("tool-{id}"),
        WebviewUrl::App(format!("index.html?tool={id}").into()),
    )
    .title(format!("{title} · Qtools"))
    .inner_size(720.0, 640.0)
    .min_inner_size(380.0, 380.0)
    .decorations(false)
    .visible(false)
    .center()
    .build()
    .map_err(error)?;
    Ok(())
}
#[tauri::command]
fn resize_main(app: tauri::AppHandle, window: WebviewWindow, height: f64) -> Result<(), String> {
    if window.label() != "main" || !height.is_finite() {
        return Err("窗口参数无效".into());
    }
    if window.is_maximized().map_err(error)? {
        return Ok(());
    }
    let monitor = window
        .current_monitor()
        .map_err(error)?
        .or(app.primary_monitor().map_err(error)?);
    let max = monitor
        .as_ref()
        .map(|m| m.work_area().size.height as f64 / m.scale_factor() * 0.7)
        .unwrap_or(700.0);
    let size = window.inner_size().map_err(error)?;
    let scale = window.scale_factor().map_err(error)?;
    window
        .set_size(tauri::LogicalSize::new(
            size.width as f64 / scale,
            height.clamp(200.0, max.max(200.0)),
        ))
        .map_err(error)
}
#[tauri::command]
async fn open_settings(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    if let Some(settings) = app.get_webview_window("settings") {
        settings.show().map_err(error)?;
        settings.set_focus().map_err(error)?;
    } else {
        WebviewWindowBuilder::new(
            &app,
            "settings",
            WebviewUrl::App("index.html?settings".into()),
        )
        .title("Qtools 设置")
        .inner_size(940.0, 680.0)
        .min_inner_size(680.0, 500.0)
        .decorations(false)
        .center()
        .build()
        .map_err(error)?;
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    Ok(())
}
fn begin_exit(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut pending = state.exit_pending.lock().map_err(error)?;
    if pending.is_some() {
        return Ok(());
    }
    let windows: HashSet<String> = app
        .webview_windows()
        .keys()
        .filter(|label| {
            label.starts_with("tool-")
                || (label.as_str() == "main" && state.tool_active.load(Ordering::SeqCst))
        })
        .cloned()
        .collect();
    if windows.is_empty() {
        drop(pending);
        app.exit(0);
        return Ok(());
    }
    let nonce = now_millis();
    *pending = Some((nonce, windows.clone()));
    drop(pending);
    for label in windows {
        if let Err(message) = app.emit_to(&label, "prepare-quit", nonce) {
            *state.exit_pending.lock().map_err(error)? = None;
            return Err(format!("工具内容尚未保存，请重试退出：{message}"));
        }
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(5));
        let state = handle.state::<AppState>();
        let mut pending = state.exit_pending.lock().unwrap();
        if pending
            .as_ref()
            .is_some_and(|(current, _)| *current == nonce)
        {
            *pending = None;
            let _ = handle.emit(
                "quit-cancelled",
                "工具内容尚未完成保存，已取消退出，请稍后重试。",
            );
        }
    });
    Ok(())
}
#[tauri::command]
fn quit_flushed(
    app: tauri::AppHandle,
    window: WebviewWindow,
    nonce: u64,
    failure: Option<String>,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut pending = state.exit_pending.lock().map_err(error)?;
    if let Some((current, labels)) = pending.as_mut() {
        if *current != nonce || !labels.contains(window.label()) {
            return Err("退出保存会话已失效".into());
        }
        if let Some(message) = failure {
            *pending = None;
            drop(pending);
            let _ = app.emit(
                "quit-cancelled",
                format!("保存工具草稿失败，已保留窗口：{message}"),
            );
            return Ok(());
        }
        labels.remove(window.label());
        if labels.is_empty() {
            *pending = None;
            drop(pending);
            app.exit(0);
        }
    }
    Ok(())
}
#[tauri::command]
fn quit(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    begin_exit(&app)
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let _ = show_launcher(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_launcher(app);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let directory = app.path().app_data_dir()?;
            // Native smoke tests use a separate database and never edit the user's history.
            #[cfg(debug_assertions)]
            let directory = std::env::var_os("QTOOLS_TEST_DATA_DIR")
                .map(PathBuf::from)
                .unwrap_or(directory);
            let icon_directory = app.path().app_cache_dir()?.join("icons");
            std::fs::create_dir_all(&directory)?;
            std::fs::create_dir_all(&icon_directory)?;
            let database = storage::Database::open(&directory.join("qtools.db"))?;
            let preferences = database.preferences();
            let mut entries = database.entries().unwrap_or_default();
            entries.extend(builtin_tools());
            database.apply_states(&mut entries)?;
            let count = entries.iter().filter(|entry| entry.kind == "app").count();
            app.manage(AppState {
                database: Mutex::new(database),
                entries: RwLock::new(entries.into_iter().map(IndexedEntry::new).collect()),
                preferences: RwLock::new(preferences.clone()),
                status: Mutex::new(IndexStatus {
                    count,
                    ..Default::default()
                }),
                tool_active: AtomicBool::new(false),
                executing: AtomicBool::new(false),
                frontend_ready: AtomicBool::new(false),
                exit_pending: Mutex::new(None),
                icon_directory,
            });
            let shortcut = preferences
                .hotkey
                .parse::<Shortcut>()
                .map_err(error)
                .and_then(|key| app.global_shortcut().register(key).map_err(error));
            if let Err(message) = shortcut {
                app.state::<AppState>()
                    .status
                    .lock()
                    .unwrap()
                    .shortcut_error = Some(format!(
                    "快捷键未注册：{message}。可从托盘打开并修改快捷键。"
                ));
            }
            use tauri::{
                menu::{Menu, MenuItem},
                tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
            };
            let open = MenuItem::with_id(app, "open", "打开 Qtools", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
            let refresh = MenuItem::with_id(app, "refresh", "刷新应用列表", true, None::<&str>)?;
            let exit = MenuItem::with_id(app, "quit", "退出 Qtools", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &settings, &refresh, &exit])?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Qtools · Alt + Space")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        let _ = show_launcher(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        let _ = show_launcher(app);
                    }
                    "settings" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(main) = handle.get_webview_window("main") {
                                let _ = open_settings(handle, main).await;
                            }
                        });
                    }
                    "refresh" => start_index(app.clone()),
                    "quit" => {
                        if let Err(message) = begin_exit(app) {
                            let _ = app.emit("quit-cancelled", message);
                        }
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            start_index(app.handle().clone());
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(600));
                start_index(handle.clone());
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Focused(false) => {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        if state.preferences.read().unwrap().hide_on_blur
                            && !state.tool_active.load(Ordering::SeqCst)
                        {
                            let _ = window.hide();
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            read_clipboard,
            search,
            execute_entry,
            record_tool_use,
            list_entries,
            refresh_index,
            save_preferences,
            set_entry_state,
            save_shortcut,
            delete_shortcut,
            clear_history,
            get_draft,
            save_draft,
            detach_tool,
            tool_ready,
            attach_tool,
            complete_attach,
            close_tool,
            set_tool_active,
            hide_main,
            show_main,
            resize_main,
            frontend_ready,
            open_tool_from_settings,
            open_settings,
            quit,
            quit_flushed
        ])
        .build(tauri::generate_context!())
        .expect("Qtools 无法启动");
    app.run(|_, _| {});
}
