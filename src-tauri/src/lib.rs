mod everything;
mod model;
mod platform;
mod plugin;
mod plugin_host;
mod plugin_icon;
mod plugin_install;
mod plugin_platform;
mod plugin_runtime;
mod plugin_repository;
mod repository_commands;
mod search;
mod search_dispatch;
mod shortcut_drop;
mod storage;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use model::*;
use search::IndexedEntry;
use search_dispatch::{SearchDispatch, SearchTicket};
use shortcut_drop::ShortcutInput;
use std::{
    collections::HashSet,
    fs,
    io::{BufRead, BufReader, Cursor, Write},
    net::{TcpListener, TcpStream},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, RwLock,
    },
    time::Duration,
};
use tauri::{
    ipc::Channel, Emitter, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct AppState {
    database: Mutex<storage::Database>,
    entries: RwLock<Vec<IndexedEntry>>,
    file_search: Mutex<everything::EverythingSearch>,
    file_entries: Mutex<VisibleFileEntries>,
    search_dispatch: SearchDispatch<FileSearchWork>,
    preferences: RwLock<Preferences>,
    status: Mutex<IndexStatus>,
    executing: AtomicBool,
    frontend_ready: AtomicBool,
    exit_pending: Mutex<Option<(u64, HashSet<String>)>>,
    icon_directory: PathBuf,
    plugin_directory: PathBuf,
    plugin_server_port: u16,
    plugin_sessions: Mutex<std::collections::HashMap<String, plugin::Session>>,
    plugin_launches: Mutex<std::collections::HashMap<String, plugin::PluginLaunch>>,
    plugin_session_counter: AtomicU64,
    plugin_host: plugin_host::PluginHost,
    plugin_runtime: plugin_runtime::PluginRuntimeManager,
    plugin_context: Mutex<std::collections::HashMap<String, plugin_platform::SelectedFile>>,
    plugin_install_lock: Mutex<()>,
    plugin_repository_directory: PathBuf,
    plugin_repository_jobs: plugin_repository::Jobs,
    plugin_repository_refreshes: Mutex<HashSet<String>>,
}

const APP_SEARCH_RESULT_LIMIT: usize = 7;
#[derive(Default)]
struct VisibleFileEntries {
    ticket: Option<SearchTicket>,
    entries: Vec<Entry>,
}

impl VisibleFileEntries {
    fn replace(&mut self, ticket: SearchTicket, entries: &[Entry]) {
        self.ticket = Some(ticket);
        self.entries.clear();
        self.entries
            .extend(entries.iter().take(everything::MAX_RESULTS).cloned());
    }

    fn get(&self, ticket: SearchTicket, id: &str) -> Option<&Entry> {
        if self.ticket != Some(ticket) {
            return None;
        }
        self.entries.iter().find(|entry| entry.id == id)
    }
}

struct FileSearchWork {
    query: String,
    on_files: Channel<FileSearchResponse>,
}

fn publish_file_search(
    state: &AppState,
    ticket: SearchTicket,
    on_files: &Channel<FileSearchResponse>,
    mut files: Vec<Entry>,
    mut file_search_status: FileSearchStatus,
) {
    state.search_dispatch.commit(ticket, || {
        match state.file_entries.lock() {
            Ok(mut cache) => cache.replace(ticket, &files),
            Err(_) => {
                files.clear();
                file_search_status =
                    FileSearchStatus::new("error", Some("文件搜索结果暂时无法读取"));
            }
        }
        // Holding the dispatch fence also orders publication against a new
        // query. Frontend tokens handle messages already in the IPC queue.
        let _ = on_files.send(FileSearchResponse {
            session_id: ticket.session_id,
            request_id: ticket.request_id,
            files,
            file_search_status,
        });
    });
}

fn drain_file_search(app: tauri::AppHandle) {
    let state = app.state::<AppState>();
    let resource_dir = app.path().resource_dir().ok();
    loop {
        match state.file_search.lock() {
            Ok(mut engine) => {
                engine.with_session(resource_dir.as_deref(), |session| {
                    while let Some((ticket, work)) = state.search_dispatch.take_next() {
                        if let Some((files, status)) = session
                            .search_cancellable(&work.query, &|| {
                                state.search_dispatch.is_current(ticket)
                            })
                        {
                            publish_file_search(&state, ticket, &work.on_files, files, status);
                        }
                    }
                });
            }
            Err(_) => {
                while let Some((ticket, work)) = state.search_dispatch.take_next() {
                    publish_file_search(
                        &state,
                        ticket,
                        &work.on_files,
                        Vec::new(),
                        FileSearchStatus::new("error", Some("文件搜索暂时不可用，请重启 Qtools")),
                    );
                }
            }
        }
        // Teardown must finish before another worker can acquire ownership.
        if !state.search_dispatch.finish_or_continue() {
            break;
        }
    }
}

fn error(value: impl std::fmt::Display) -> String {
    value.to_string()
}

fn bind_plugin_asset_server() -> Result<(TcpListener, u16), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(error)?;
    let port = listener.local_addr().map_err(error)?.port();
    Ok((listener, port))
}

fn start_plugin_asset_server(
    listener: TcpListener,
    app: tauri::AppHandle,
    plugin_directory: PathBuf,
    port: u16,
) {
    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else { continue };
            let app = app.clone();
            let plugin_directory = plugin_directory.clone();
            std::thread::spawn(move || {
                let _ = serve_plugin_asset(stream, &app, &plugin_directory, port);
            });
        }
    });
}

fn serve_plugin_asset(
    mut stream: TcpStream,
    app: &tauri::AppHandle,
    plugin_directory: &Path,
    port: u16,
) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut reader = BufReader::new(stream.try_clone().map_err(error)?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line).map_err(error)?;
    if request_line.len() > 4096 {
        return write_plugin_asset_response(
            &mut stream,
            port,
            414,
            "text/plain",
            b"URI too long",
            false,
        );
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let target = parts.next().unwrap_or_default();
    let version = parts.next().unwrap_or_default();
    if !matches!(method, "GET" | "HEAD") || !matches!(version, "HTTP/1.0" | "HTTP/1.1") {
        return write_plugin_asset_response(
            &mut stream,
            port,
            405,
            "text/plain",
            b"Method not allowed",
            method == "HEAD",
        );
    }
    let mut header_bytes = request_line.len();
    let mut host_matches = false;
    loop {
        let mut line = String::new();
        let bytes = reader.read_line(&mut line).map_err(error)?;
        header_bytes += bytes;
        if header_bytes > 8192 {
            return write_plugin_asset_response(
                &mut stream,
                port,
                431,
                "text/plain",
                b"Headers too large",
                method == "HEAD",
            );
        }
        if bytes == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("host") {
                host_matches = value
                    .trim()
                    .eq_ignore_ascii_case(&format!("127.0.0.1:{port}"));
            }
        }
    }
    if !host_matches || !target.starts_with('/') || target.starts_with("//") {
        return write_plugin_asset_response(
            &mut stream,
            port,
            404,
            "text/plain",
            b"Not found",
            method == "HEAD",
        );
    }
    let raw_path = target.split(['?', '#']).next().unwrap_or_default();
    let decoded = percent_encoding::percent_decode_str(raw_path)
        .decode_utf8()
        .map_err(error)?;
    let mut segments = decoded.trim_start_matches('/').split('/');
    let session_id = segments.next().unwrap_or_default();
    let relative_path = segments.collect::<Vec<_>>().join("/");
    if session_id.len() != 16
        || !session_id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || relative_path.is_empty()
        || relative_path.len() > 240
        || relative_path.contains(['\\', ':', '\0', '?', '#'])
        || !relative_path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
    {
        return write_plugin_asset_response(
            &mut stream,
            port,
            404,
            "text/plain",
            b"Not found",
            method == "HEAD",
        );
    }
    let state = app.state::<AppState>();
    let plugin_id = state
        .plugin_sessions
        .lock()
        .map_err(error)?
        .get(session_id)
        .map(|session| session.plugin_id.clone());
    let Some(plugin_id) = plugin_id else {
        return write_plugin_asset_response(
            &mut stream,
            port,
            404,
            "text/plain",
            b"Session expired",
            method == "HEAD",
        );
    };
    let relative = Path::new(&relative_path);
    if relative
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return write_plugin_asset_response(
            &mut stream,
            port,
            404,
            "text/plain",
            b"Not found",
            method == "HEAD",
        );
    }
    if relative_path == "__qtools_state_bridge__.js" {
        return write_plugin_asset_response(
            &mut stream,
            port,
            200,
            "text/javascript; charset=utf-8",
            concat!(
                include_str!("../../src/services/scrollbar-visibility.js"),
                "\n",
                include_str!("../../src/services/plugin-state-bridge.js")
            )
            .as_bytes(),
            method == "HEAD",
        );
    }
    let root = plugin_directory.join(&plugin_id);
    let manifest: plugin::ManifestV1 = state
        .database
        .lock()
        .map_err(error)?
        .plugin(&plugin_id)?
        .and_then(|row| serde_json::from_str(&row.manifest).ok())
        .ok_or("插件清单已失效。")?;
    if !plugin::is_ui_resource(&manifest, &relative_path) {
        return write_plugin_asset_response(
            &mut stream,
            port,
            404,
            "text/plain",
            b"Not found",
            method == "HEAD",
        );
    }
    if fs::symlink_metadata(&root)
        .map(|metadata| metadata.file_type().is_symlink())
        .unwrap_or(true)
    {
        return write_plugin_asset_response(
            &mut stream,
            port,
            403,
            "text/plain",
            b"Forbidden",
            method == "HEAD",
        );
    }
    let mut path = root.clone();
    for component in relative.components() {
        path.push(component.as_os_str());
        if let Ok(metadata) = fs::symlink_metadata(&path) {
            if metadata.file_type().is_symlink() {
                return write_plugin_asset_response(
                    &mut stream,
                    port,
                    403,
                    "text/plain",
                    b"Forbidden",
                    method == "HEAD",
                );
            }
        }
    }
    let canonical_root = match root.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            return write_plugin_asset_response(
                &mut stream,
                port,
                404,
                "text/plain",
                b"Not found",
                method == "HEAD",
            )
        }
    };
    let canonical_path = match path.canonicalize() {
        Ok(path) if path.starts_with(&canonical_root) && path.is_file() => path,
        _ => {
            return write_plugin_asset_response(
                &mut stream,
                port,
                404,
                "text/plain",
                b"Not found",
                method == "HEAD",
            )
        }
    };
    let extension = canonical_path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let content_type = match extension.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        _ => {
            return write_plugin_asset_response(
                &mut stream,
                port,
                404,
                "text/plain",
                b"Not found",
                method == "HEAD",
            )
        }
    };
    let metadata = fs::metadata(&canonical_path).map_err(error)?;
    if metadata.len() > plugin::MAX_UI_FILE_BYTES {
        return write_plugin_asset_response(
            &mut stream,
            port,
            413,
            "text/plain",
            b"File too large",
            method == "HEAD",
        );
    }
    let mut body = fs::read(&canonical_path).map_err(error)?;
    if extension == "html" {
        let html = std::str::from_utf8(&body).map_err(error)?;
        body = plugin::inject_state_bridge(html, session_id).into_bytes();
    }
    write_plugin_asset_response(
        &mut stream,
        port,
        200,
        content_type,
        &body,
        method == "HEAD",
    )
}

fn write_plugin_asset_response(
    stream: &mut TcpStream,
    port: u16,
    status: u16,
    content_type: &str,
    body: &[u8],
    head_only: bool,
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        414 => "URI Too Long",
        431 => "Request Header Fields Too Large",
        _ => "Forbidden",
    };
    let csp = format!(
        "default-src 'none'; script-src http://127.0.0.1:{port}; style-src http://127.0.0.1:{port} 'unsafe-inline'; img-src http://127.0.0.1:{port} data:; font-src http://127.0.0.1:{port} data:; media-src http://127.0.0.1:{port} data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; navigate-to 'none'"
    );
    let response_body = if head_only { &[][..] } else { body };
    write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nContent-Security-Policy: {csp}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .map_err(error)?;
    stream.write_all(response_body).map_err(error)
}
fn host(window: &WebviewWindow) -> Result<(), String> {
    if matches!(window.label(), "main" | "settings") {
        Ok(())
    } else {
        Err("此操作只允许在主窗口或设置中执行".into())
    }
}
fn installed_plugins(
    database: &storage::Database,
    plugin_directory: &Path,
) -> Result<Vec<plugin::InstalledPlugin>, String> {
    database
        .plugins()?
        .into_iter()
        .map(|row| {
            let manifest: plugin::ManifestV1 = serde_json::from_str(&row.manifest)
                .map_err(|e| format!("插件 {} 的已保存清单无法读取：{e}", row.id))?;
            if manifest.id != row.id {
                return Err(format!("插件 {} 的清单身份不匹配。", row.id));
            }
            let permissions: Vec<String> = serde_json::from_str(&row.permissions)
                .map_err(|e| format!("插件 {} 的权限记录无法读取：{e}", row.id))?;
            let mut descriptor =
                plugin::descriptor(manifest.clone(), row.package_hash, row.enabled, permissions);
            descriptor.icon = plugin_icon::load(&manifest, plugin_directory);
            Ok(plugin::InstalledPlugin {
                descriptor,
                manifest,
            })
        })
        .collect()
}

fn plugin_window(
    window: &WebviewWindow,
    session: &plugin::Session,
    allow_pending: bool,
) -> Result<(), String> {
    if session.owns_window(window.label())
        || allow_pending && session.can_load_window(window.label())
    {
        Ok(())
    } else {
        Err("插件窗口身份不匹配。".into())
    }
}

fn plugin_launch_for_window(
    state: &AppState,
    session_id: &str,
    label: &str,
) -> Result<plugin::PluginLaunch, String> {
    let sessions = state.plugin_sessions.lock().map_err(error)?;
    let session = sessions.get(session_id).ok_or("插件会话已结束。")?;
    if !session.can_load_window(label) {
        return Err("插件窗口身份不匹配。".into());
    }
    let mut launch = state
        .plugin_launches
        .lock()
        .map_err(error)?
        .get(session_id)
        .cloned()
        .ok_or("插件启动数据已失效。")?;
    launch.view_state = session.launch_view_state(label);
    Ok(launch)
}

fn begin_plugin_transfer(
    state: &AppState,
    session_id: &str,
    source_label: &str,
    target_label: String,
    view_state: Option<serde_json::Value>,
) -> Result<(u64, plugin::PluginLaunch), String> {
    if view_state
        .as_ref()
        .map(serde_json::to_vec)
        .transpose()
        .map_err(error)?
        .is_some_and(|value| value.len() > plugin::MAX_MESSAGE_BYTES)
    {
        return Err("插件界面状态超过 256 KB，无法迁移。".into());
    }
    let mut sessions = state.plugin_sessions.lock().map_err(error)?;
    let session = sessions.get_mut(session_id).ok_or("插件会话已结束。")?;
    let mut launch = state
        .plugin_launches
        .lock()
        .map_err(error)?
        .get(session_id)
        .cloned()
        .ok_or("插件启动数据已失效。")?;
    let generation = session.begin_transfer(source_label, target_label.clone(), view_state)?;
    launch.view_state = session.launch_view_state(&target_label);
    Ok((generation, launch))
}

fn rollback_plugin_transfer(
    app: &tauri::AppHandle,
    session_id: &str,
    generation: u64,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let cancelled = {
        let mut sessions = state.plugin_sessions.lock().map_err(error)?;
        sessions.get_mut(session_id).and_then(|session| {
            session
                .cancel_transfer(generation)
                .map(|transfer| (session.owner_label.clone(), transfer.target_label))
        })
    };
    if let Some((source_label, target_label)) = cancelled {
        let _ = app.emit_to(
            source_label.as_str(),
            "plugin-transfer-cancelled",
            session_id,
        );
        let _ = app.emit_to(
            target_label.as_str(),
            "plugin-transfer-cancelled",
            session_id,
        );
        if target_label != "main" {
            if let Some(target) = app.get_webview_window(&target_label) {
                let _ = target.destroy();
            }
        }
        if let Some(source) = app.get_webview_window(&source_label) {
            let _ = source.show();
            let _ = source.set_focus();
        }
        sync_launcher_window_level(app);
    }
    Ok(())
}

fn expire_plugin_transfer(app: tauri::AppHandle, session_id: String, generation: u64) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(10));
        let _ = rollback_plugin_transfer(&app, &session_id, generation);
    });
}

fn revoke_plugin_sessions(app: &tauri::AppHandle, plugin_id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    plugin_runtime::stop_blocking(app, plugin_id);
    let mut sessions = state.plugin_sessions.lock().map_err(error)?;
    let ending: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| session.plugin_id == plugin_id)
        .map(|(id, _)| id.clone())
        .collect();
    sessions.retain(|_, session| session.plugin_id != plugin_id);
    state
        .plugin_launches
        .lock()
        .map_err(error)?
        .retain(|_, launch| launch.runtime.manifest.id != plugin_id);
    drop(sessions);
    sync_launcher_window_level(app);
    for id in ending {
        plugin_platform::cleanup_session(&state, &id);
    }
    let _ = app.emit("plugin-revoked", plugin_id.to_string());
    Ok(())
}

fn publish_index(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let entries = {
        let db = state.database.lock().map_err(error)?;
        let mut entries = db.entries()?;
        entries.extend(plugin::command_entries(&installed_plugins(
            &db,
            &state.plugin_directory,
        )?));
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
        let current = window.inner_size().map_err(error)?;
        let current_scale = window.scale_factor().map_err(error)?;
        let requested = app
            .state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .window_size("main")
            .unwrap_or(WindowSize {
                width: 800.0,
                height: current.height as f64 / current_scale,
            });
        let (width, height) = clamp_window_size(
            requested,
            area.size.width as f64 / scale - 24.0,
            area.size.height as f64 / scale - 24.0,
            360.0,
            240.0,
        );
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
    sync_launcher_window_level(app);
    window.show().map_err(error)?;
    let _ = window.unminimize();
    window.set_focus().map_err(error)?;
    plugin_platform::set_window_activity(&app.state::<AppState>(), "main", false);
    let _ = window.emit("launcher-shown", ());
    Ok(())
}

fn clamp_window_size(
    size: WindowSize,
    available_width: f64,
    available_height: f64,
    min_width: f64,
    min_height: f64,
) -> (f64, f64) {
    let max_width = available_width.max(1.0);
    let max_height = available_height.max(1.0);
    (
        size.width.clamp(min_width.min(max_width), max_width),
        size.height.clamp(min_height.min(max_height), max_height),
    )
}

fn toggle_launcher(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
            plugin_platform::set_window_activity(&app.state::<AppState>(), "main", true);
            let _ = window.emit("launcher-hidden", ());
            let _ = window.hide();
        } else {
            let _ = show_launcher(app);
        }
    }
}

fn should_hide_launcher_on_blur(
    hide_on_blur: bool,
    sessions: &std::collections::HashMap<String, plugin::Session>,
) -> bool {
    // A session is live until removed from the map. Protect its embedded view
    // during startup too, before the plugin bridge has acknowledged readiness.
    // Ownership changes only after a transfer target is ready, so a detached
    // session (including one being attached) cannot keep the launcher visible.
    hide_on_blur && launcher_is_always_on_top(sessions)
}

fn launcher_is_always_on_top(
    sessions: &std::collections::HashMap<String, plugin::Session>,
) -> bool {
    !sessions.values().any(|session| session.owns_window("main"))
}

fn sync_launcher_window_level(app: &tauri::AppHandle) {
    let handle = app.clone();
    // Read ownership on the UI thread immediately before applying the level,
    // so queued updates cannot apply an obsolete session state out of order.
    let _ = app.run_on_main_thread(move || {
        let Some(state) = handle.try_state::<AppState>() else {
            return;
        };
        let always_on_top = state
            .plugin_sessions
            .lock()
            .ok()
            .map(|sessions| launcher_is_always_on_top(&sessions));
        if let (Some(always_on_top), Some(main)) =
            (always_on_top, handle.get_webview_window("main"))
        {
            let _ = main.set_always_on_top(always_on_top);
        }
    });
}

#[tauri::command]
fn bootstrap(state: State<AppState>) -> Result<Bootstrap, String> {
    let main_window_size_saved = state
        .database
        .lock()
        .map_err(error)?
        .window_size("main")
        .is_some();
    Ok(Bootstrap {
        preferences: state.preferences.read().map_err(error)?.clone(),
        status: state.status.lock().map_err(error)?.clone(),
        version: env!("CARGO_PKG_VERSION").into(),
        main_window_size_saved,
    })
}
#[tauri::command]
fn read_clipboard(window: WebviewWindow) -> Result<Option<String>, String> {
    host(&window)?;
    platform::clipboard_text()
}
#[tauri::command]
fn start_search_session(window: WebviewWindow, state: State<AppState>) -> Result<u64, String> {
    host(&window)?;
    Ok(state.search_dispatch.start_session())
}
#[tauri::command]
fn cancel_search(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: u64,
    request_id: u64,
) -> Result<(), String> {
    host(&window)?;
    state.search_dispatch.cancel(session_id, request_id);
    Ok(())
}
#[tauri::command]
async fn search(
    app: tauri::AppHandle,
    window: WebviewWindow,
    query: String,
    request_id: u64,
    session_id: u64,
    on_files: Channel<FileSearchResponse>,
) -> Result<SearchResponse, String> {
    host(&window)?;
    if query.len() > 1024 {
        return Err("搜索词过长".into());
    }
    let ticket = app
        .state::<AppState>()
        .search_dispatch
        .begin(session_id, request_id)
        .ok_or("搜索请求已过期")?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if !state.search_dispatch.is_current(ticket) {
            return Err("搜索请求已过期".into());
        }
        let preferences = state.preferences.read().map_err(error)?.clone();
        let usage = {
            let database = state.database.lock().map_err(error)?;
            if !state.search_dispatch.is_current(ticket) {
                return Err("搜索请求已过期".into());
            }
            database.usage()?
        };
        let entries = state.entries.read().map_err(error)?;
        if !state.search_dispatch.is_current(ticket) {
            return Err("搜索请求已过期".into());
        }
        let items = search::search(
            &entries,
            &usage,
            &query,
            // The launcher fits recent entries into two rows at its current
            // width; return the history so resizing can reveal more entries.
            if query.trim().is_empty() {
                usize::MAX
            } else {
                APP_SEARCH_RESULT_LIMIT
            },
            preferences.pinyin,
        );
        drop(entries);
        if !state.search_dispatch.is_current(ticket) {
            return Err("搜索请求已过期".into());
        }
        // Empty/history and application queries never wait for the SDK mutex.
        let files_pending = preferences.file_search_enabled && !query.trim().is_empty();
        let file_search_status = FileSearchStatus::new(
            if preferences.file_search_enabled {
                "idle"
            } else {
                "disabled"
            },
            None,
        );
        let status = state.status.lock().map_err(error)?.clone();
        if files_pending
            && state
                .search_dispatch
                .enqueue(ticket, FileSearchWork { query, on_files })
        {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || drain_file_search(handle));
        }
        Ok(SearchResponse {
            request_id,
            items,
            files: Vec::new(),
            files_pending,
            file_search_status,
            status,
        })
    })
    .await
    .map_err(error)?
}

#[tauri::command]
async fn check_everything(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<FileSearchStatus, String> {
    host(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if !state.preferences.read().map_err(error)?.file_search_enabled {
            return Ok(FileSearchStatus::new("disabled", None));
        }
        let resource_dir = app.path().resource_dir().ok();
        let status = state
            .file_search
            .lock()
            .map_err(error)?
            .check(resource_dir.as_deref());
        Ok(status)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
fn open_everything_download(window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    #[cfg(windows)]
    {
        return platform::launch("https://www.voidtools.com/downloads/");
    }
    #[cfg(not(windows))]
    {
        Err("Everything 下载页面仅支持 Windows 桌面版。".into())
    }
}

#[tauri::command]
fn open_project_repository(window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    #[cfg(windows)]
    {
        return platform::launch("https://gitee.com/luoyu318/qtools");
    }
    #[cfg(not(windows))]
    {
        Err("Gitee 仓库链接仅支持 Windows 桌面版。".into())
    }
}

#[tauri::command]
fn execute_entry(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
    search_session_id: Option<u64>,
    search_request_id: Option<u64>,
) -> Result<(), String> {
    host(&window)?;
    let state = app.state::<AppState>();
    let entry = state
        .entries
        .read()
        .map_err(error)?
        .iter()
        .find(|entry| entry.entry.id == id && !entry.entry.hidden)
        .map(|entry| entry.entry.clone())
        .or_else(|| {
            if !state.preferences.read().ok()?.file_search_enabled {
                return None;
            }
            state.search_dispatch.with_current(
                search_session_id?,
                search_request_id?,
                |ticket| {
                    state
                        .file_entries
                        .lock()
                        .ok()?
                        .get(ticket, &id)
                        .filter(|entry| entry.source == "everything")
                        .cloned()
                },
            )?
        })
        .ok_or("入口已失效，请重新搜索")?;
    if app
        .state::<AppState>()
        .executing
        .swap(true, Ordering::SeqCst)
    {
        return Err("正在打开，请稍候".into());
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.emit("launcher-hidden", ());
        let _ = main.hide();
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let target = match entry.target {
            LaunchTarget::Shell { path } => path,
            LaunchTarget::Url { url } => url,
            LaunchTarget::Plugin { .. } => {
                let _ = handle.emit("launch-error", "请通过插件入口启动插件。");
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

fn decode_plugin_package(package_base64: &str) -> Result<Vec<u8>, String> {
    if package_base64.len() > (plugin::MAX_PACKAGE_BYTES * 4 / 3) + 8 {
        return Err("插件包必须小于 256 MiB。".into());
    }
    let bytes = BASE64
        .decode(package_base64)
        .map_err(|_| "插件包编码无效。".to_string())?;
    if bytes.len() > plugin::MAX_PACKAGE_BYTES {
        return Err("插件包必须小于 256 MiB。".into());
    }
    Ok(bytes)
}

#[tauri::command]
fn inspect_plugin(
    window: WebviewWindow,
    state: State<AppState>,
    package_base64: String,
) -> Result<plugin::InspectedPackage, String> {
    host(&window)?;
    let bytes = decode_plugin_package(&package_base64)?;
    let mut inspected = plugin::inspect(&bytes, env!("CARGO_PKG_VERSION"))?;
    if let Some(row) = state
        .database
        .lock()
        .map_err(error)?
        .plugin(&inspected.manifest.id)?
    {
        let old: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(error)?;
        inspected.existing = Some(plugin::ExistingPackage {
            version: old.version,
            package_hash: row.package_hash,
            granted_permissions: serde_json::from_str(&row.permissions).map_err(error)?,
        });
    }
    Ok(inspected)
}

#[tauri::command]
fn install_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    package_base64: String,
    expected_hash: String,
    granted_permissions: Vec<String>,
    allow_downgrade: Option<bool>,
    dev_reinstall: Option<bool>,
    reset_data: Option<bool>,
) -> Result<plugin::PluginDescriptor, String> {
    host(&window)?;
    let bytes = decode_plugin_package(&package_base64)?;
    install_plugin_bytes(app, &bytes, expected_hash, granted_permissions, allow_downgrade,
        dev_reinstall, reset_data, None, false)
}

fn install_plugin_bytes(
    app: tauri::AppHandle,
    bytes: &[u8],
    expected_hash: String,
    granted_permissions: Vec<String>,
    allow_downgrade: Option<bool>,
    dev_reinstall: Option<bool>,
    reset_data: Option<bool>,
    repository_url: Option<&str>,
    confirm_source_change: bool,
) -> Result<plugin::PluginDescriptor, String> {
    let state = app.state::<AppState>();
    let _installation = state.plugin_install_lock.lock().map_err(error)?;
    let package = plugin::validate_package(bytes, env!("CARGO_PKG_VERSION"))?;
    if package.package_hash != expected_hash {
        return Err("插件包在检查后发生变化，请重新检查。".into());
    }
    // Keep this legacy argument for command compatibility. Capabilities are
    // declared by the package and shown in the descriptor; installation does
    // not gate them on an approval list.
    let _ = granted_permissions;
    let (previous, previous_source) = {
        let database = state.database.lock().map_err(error)?;
        let previous = database.plugin(&package.manifest.id)?;
        let previous_source = database.plugin_sources()?.remove(&package.manifest.id);
        if let Some(url) = repository_url {
            let candidate = repository_commands::cached_candidate(&database, url, &package.manifest.id, &expected_hash)?;
            if candidate.manifest.version != package.manifest.version {
                return Err("仓库插件版本与检查结果不一致，请重新检查。".into());
            }
            if repository_commands::requires_source_confirmation(previous.is_some(), previous_source.as_deref(), url)
                && !confirm_source_change {
                return Err("请先确认将此插件的更新来源关联到所选仓库。".into());
            }
        }
        (previous, previous_source)
    };
    let associating_same_package = repository_url.is_some_and(|url|
        previous_source.as_deref() != Some(url)
        && confirm_source_change
        && previous.as_ref().is_some_and(|row| row.package_hash == package.package_hash));
    if !associating_same_package {
        plugin_install::compare_version(
            previous.as_ref(), &package,
            allow_downgrade.unwrap_or(false), dev_reinstall.unwrap_or(false),
        )?;
    }
    plugin_install::check_data_compatibility(
        previous.as_ref(),
        &package,
        state
            .database
            .lock()
            .map_err(error)?
            .plugin_has_data(&package.manifest.id)?,
        reset_data.unwrap_or(false),
    )?;
    if let Some(previous) = &previous {
        let old: plugin::ManifestV1 = serde_json::from_str(&previous.manifest).map_err(error)?;
        state
            .database
            .lock()
            .map_err(error)?
            .backup_plugin_data(&package.manifest.id, &old.version)?;
    }
    let manifest = serde_json::to_string(&package.manifest).map_err(error)?;
    let declared_permissions: Vec<String> = package
        .manifest
        .declared_capabilities()
        .into_iter()
        .map(|permission| permission.id)
        .collect();
    let enabled = previous.as_ref().is_none_or(|row| row.enabled);
    // End the old code before any resource/database identity is replaced.
    let mutation = plugin_runtime::begin_mutation_blocking(&app, &package.manifest.id)?;
    revoke_plugin_sessions(&app, &package.manifest.id)?;
    let installed_package = plugin_install::Install::prepare(
        &package,
        &state.plugin_directory,
        previous.as_ref().map(|row| row.package_hash.clone()),
    );
    let installation = match installed_package {
        Ok(installation) => installation,
        Err(message) => {
            drop(mutation);
            drop(_installation);
            if enabled && previous.as_ref().is_some_and(|row| {
                serde_json::from_str::<plugin::ManifestV1>(&row.manifest)
                    .is_ok_and(|manifest| manifest.persistent())
            }) {
                plugin_runtime::restore_persistent(&app);
            }
            return Err(message);
        }
    };
    let save_result = state
        .database
        .lock()
        .map_err(error)?
        .install_plugin_with_source(
            &package.manifest.id,
            &manifest,
            &package.package_hash,
            &declared_permissions,
            reset_data.unwrap_or(false),
            repository_url,
        );
    if let Err(message) = save_result {
        let result = match installation.rollback() {
            Ok(()) => Err(message),
            Err(recovery) => Err(format!("{message}；恢复失败：{recovery}")),
        };
        drop(mutation);
        drop(_installation);
        if enabled && previous.as_ref().is_some_and(|row| {
            serde_json::from_str::<plugin::ManifestV1>(&row.manifest)
                .is_ok_and(|manifest| manifest.persistent())
        }) {
            plugin_runtime::restore_persistent(&app);
        }
        return result;
    }
    if let Err(message) = installation.finish() {
        let _ = app.emit("plugin-notify", serde_json::json!({"title":"插件已安装","message":format!("旧文件将在下次启动清理：{message}")}));
    }
    if let Err(message) = publish_index(&app) {
        let _ = app.emit("plugin-notify", serde_json::json!({"title":"插件已安装","message":format!("搜索索引刷新失败，请重试刷新：{message}")}));
    }
    let icon = plugin_icon::load(&package.manifest, &state.plugin_directory);
    let mut descriptor = plugin::descriptor(
        package.manifest,
        package.package_hash,
        enabled,
        declared_permissions,
    );
    descriptor.icon = icon;
    drop(mutation);
    drop(_installation);
    let _ = app.emit("plugins-changed", ());
    if enabled && descriptor.lifecycle.as_deref() == Some("persistent") {
        plugin_runtime::restore_persistent(&app);
    }
    Ok(descriptor)
}

#[tauri::command]
fn list_plugins(
    window: WebviewWindow,
    state: State<AppState>,
) -> Result<Vec<plugin::PluginDescriptor>, String> {
    host(&window)?;
    let database = state.database.lock().map_err(error)?;
    Ok(installed_plugins(&database, &state.plugin_directory)?
        .into_iter()
        .map(|plugin| plugin.descriptor)
        .collect())
}

#[tauri::command]
fn set_plugin_enabled(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    enabled: bool,
) -> Result<(), String> {
    host(&window)?;
    let state = app.state::<AppState>();
    let _installation = state.plugin_install_lock.lock().map_err(error)?;
    let mutation = plugin_runtime::begin_mutation_blocking(&app, &plugin_id)?;
    if !enabled {
        app.state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .set_plugin_enabled(&plugin_id, false)?;
        revoke_plugin_sessions(&app, &plugin_id)?;
    } else {
        app.state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .set_plugin_enabled(&plugin_id, true)?;
    }
    drop(mutation);
    drop(_installation);
    if enabled {
        plugin_runtime::restore_persistent(&app);
    }
    publish_index(&app)?;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

#[tauri::command]
fn set_plugin_permissions(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    granted_permissions: Vec<String>,
) -> Result<(), String> {
    host(&window)?;
    // Retain the command for older clients, but make it an idempotent
    // compatibility operation. The stored capability list always comes from
    // the installed manifest and cannot be used to revoke runtime access.
    let _ = granted_permissions;
    let state = app.state::<AppState>();
    let manifest = {
        let database = state.database.lock().map_err(error)?;
        let row = database.plugin(&plugin_id)?.ok_or("未找到已安装的插件。")?;
        serde_json::from_str::<plugin::ManifestV1>(&row.manifest).map_err(error)?
    };
    let declared = manifest
        .declared_capabilities()
        .into_iter()
        .map(|permission| permission.id)
        .collect::<Vec<_>>();
    state
        .database
        .lock()
        .map_err(error)?
        .set_plugin_permissions(&plugin_id, &declared)?;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

#[tauri::command]
fn uninstall_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
) -> Result<(), String> {
    host(&window)?;
    if !plugin::valid_plugin_id(&plugin_id) {
        return Err("插件 ID 无效。".into());
    }
    let state = app.state::<AppState>();
    let _installation = state.plugin_install_lock.lock().map_err(error)?;
    let _mutation = plugin_runtime::begin_mutation_blocking(&app, &plugin_id)?;
    // Stop runtime and UI sessions before moving the package directory. A
    // backend may still hold files or create resources under its install root.
    revoke_plugin_sessions(&app, &plugin_id)?;
    let destination = state.plugin_directory.join(&plugin_id);
    let tombstone = state
        .plugin_directory
        .join(format!(".remove-{}-{}", plugin_id, now_millis()));
    if let Ok(metadata) = std::fs::symlink_metadata(&destination) {
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("插件目录状态异常，已拒绝卸载。".into());
        }
        if let Err(error) = std::fs::rename(&destination, &tombstone) {
            drop(_mutation);
            drop(_installation);
            plugin_runtime::restore_persistent(&app);
            return Err(format!("无法安全卸载插件：{error}"));
        }
    }
    if let Err(message) = state
        .database
        .lock()
        .map_err(error)?
        .remove_plugin(&plugin_id)
    {
        if tombstone.exists() {
            let _ = std::fs::rename(&tombstone, &destination);
        }
        drop(_mutation);
        drop(_installation);
        plugin_runtime::restore_persistent(&app);
        return Err(message);
    }
    state.plugin_host.remove_plugin(&plugin_id);
    if tombstone.exists() {
        std::fs::remove_dir_all(tombstone)
            .map_err(|e| format!("插件已卸载，但旧文件未能清理：{e}"))?;
    }
    publish_index(&app)?;
    let _ = app.emit("plugins-changed", ());
    Ok(())
}

fn validate_text_context(context: &plugin::TextContext) -> Result<(), String> {
    if context.kind != "text"
        || !matches!(context.source.as_str(), "clipboard" | "paste" | "file")
        || context.text.len() > plugin::MAX_MESSAGE_BYTES
        || context.mime_type.len() > 128
        || context.mime_type.matches('/').count() != 1
        || !context
            .mime_type
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-/*".contains(&byte))
    {
        return Err("插件文本上下文无效或超过 256 KB。".into());
    }
    Ok(())
}

#[tauri::command]
fn match_plugin_context(
    window: WebviewWindow,
    state: State<AppState>,
    context: plugin::TextContext,
) -> Result<Vec<Entry>, String> {
    host(&window)?;
    validate_text_context(&context)?;
    let database = state.database.lock().map_err(error)?;
    let mut candidates = plugin::accepting_text(
        &installed_plugins(&database, &state.plugin_directory)?,
        &context.mime_type,
    );
    database.apply_states(&mut candidates)?;
    candidates.retain(|entry| !entry.hidden);
    Ok(candidates)
}

#[tauri::command]
async fn start_plugin_session(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<plugin::PluginLaunch, String> {
    let launch = prepare_plugin_session(&app, &window, input)?;
    if launch.runtime.manifest.backend.is_some() {
        if let Err(message) = plugin_runtime::activate(
            &app,
            &launch.runtime.manifest.id,
            Some(launch.activation.clone()),
        ).await {
            let state = app.state::<AppState>();
            let session_id = &launch.activation.session_id;
            state.plugin_launches.lock().map_err(error)?.remove(session_id);
            state.plugin_sessions.lock().map_err(error)?.remove(session_id);
            plugin_platform::cleanup_session(&state, session_id);
            sync_launcher_window_level(&app);
            return Err(message);
        }
    }
    let _ = app.emit("entries-changed", ());
    Ok(launch)
}

fn prepare_plugin_session(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<plugin::PluginLaunch, String> {
    if window.label() != "main" {
        return Err("只能从主窗口启动插件。".into());
    }
    if input.query.len() > 1024 || !matches!(input.invocation.as_str(), "search" | "superPanel") {
        return Err("插件启动参数无效。".into());
    }
    if let Some(context) = &input.context {
        validate_text_context(context)?;
    }
    if input.invocation == "superPanel" && input.context.is_none() {
        return Err("超级面板启动需要提供文本上下文。".into());
    }
    let state = app.state::<AppState>();
    let database = state.database.lock().map_err(error)?;
    let plugins = installed_plugins(&database, &state.plugin_directory)?;
    let installed = plugins
        .iter()
        .find(|plugin| plugin.manifest.id == input.plugin_id)
        .ok_or("插件未安装。")?;
    if !installed.descriptor.enabled {
        return Err("插件已停用。".into());
    }
    let command = installed
        .manifest
        .contributes
        .commands
        .iter()
        .find(|command| command.id == input.command_id)
        .ok_or("插件命令不存在。")?;
    if let Some(context) = &input.context {
        let accepts = command.accepts.as_ref().ok_or("此命令不接受文本上下文。")?;
        if !accepts.text_mime_types.iter().any(|accepted| {
            accepted == &context.mime_type
                || accepted == "text/*" && context.mime_type.starts_with("text/")
        }) {
            return Err("此命令不接受当前文本类型。".into());
        }
    }
    let mut entry = plugin::command_entries(std::slice::from_ref(installed))
        .into_iter()
        .find(|entry| entry.id == format!("plugin:{}/{}", input.plugin_id, input.command_id))
        .ok_or("插件命令当前不可用。")?;
    database.apply_states(std::slice::from_mut(&mut entry))?;
    if entry.hidden {
        return Err("此插件命令已在设置中隐藏。".into());
    }
    let runtime = plugin::load_runtime(installed, &state.plugin_directory)?;
    database.record_use(&format!("plugin:{}/{}", input.plugin_id, input.command_id))?;
    drop(database);
    let permissions: HashSet<String> = installed
        .descriptor
        .granted_permissions
        .iter()
        .cloned()
        .collect();
    let counter = state.plugin_session_counter.fetch_add(1, Ordering::Relaxed);
    let session_id = plugin::make_session_id(counter);
    state.plugin_sessions.lock().map_err(error)?.insert(
        session_id.clone(),
        plugin::Session {
            plugin_id: input.plugin_id.clone(),
            command_id: input.command_id.clone(),
            granted_permissions: permissions,
            requests: std::collections::VecDeque::new(),
            last_request_id: 0,
            ready: false,
            owner_label: "main".into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        },
    );
    sync_launcher_window_level(&app);
    let preferences = state.preferences.read().map_err(error)?.clone();
    let activation = plugin::Activation {
        session_id: session_id.clone(),
        command_id: input.command_id.clone(),
        invocation: input.invocation,
        query: input.query,
        context: input.context,
        theme: preferences.theme,
        accent_color: preferences.accent_color,
    };
    let runtime_url = format!(
        "http://127.0.0.1:{}/{}/{}",
        state.plugin_server_port, session_id, runtime.manifest.entry
    );
    let launch = plugin::PluginLaunch {
        activation,
        runtime,
        runtime_url,
        granted_permissions: installed.descriptor.granted_permissions.clone(),
        view_state: None,
    };
    state
        .plugin_launches
        .lock()
        .map_err(error)?
        .insert(session_id.clone(), launch.clone());
    Ok(launch)
}

#[tauri::command]
fn get_plugin_session_launch(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
) -> Result<plugin::PluginLaunch, String> {
    plugin_launch_for_window(&state, &session_id, window.label())
}

#[tauri::command]
fn focus_plugin_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    command_id: String,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("只能从主窗口查找插件窗口。".into());
    }
    let state = app.state::<AppState>();
    let sessions = state.plugin_sessions.lock().map_err(error)?;
    let mut candidates = Vec::new();
    let mut opening = false;
    for (session_id, session) in sessions.iter() {
        if session.is_open_detached_tool(&plugin_id, &command_id) {
            opening |= session.is_detaching_to_window(&plugin_id, &command_id);
            candidates.push(format!("plugin-{session_id}"));
        }
    }
    drop(sessions);
    let Some(label) = candidates
        .into_iter()
        .find(|label| app.get_webview_window(label).is_some())
    else {
        // A window may not yet exist between registering the transfer and
        // building its WebviewWindow. Treat that in-flight detach as the
        // existing tool so a second session cannot be created in the gap.
        return Ok(opening);
    };
    let existing = app.get_webview_window(&label).ok_or("插件窗口已关闭。")?;
    existing.show().map_err(error)?;
    let _ = existing.unminimize();
    plugin_platform::set_window_activity(&state, &label, false);
    existing.set_focus().map_err(error)?;
    state
        .database
        .lock()
        .map_err(error)?
        .record_use(&format!("plugin:{plugin_id}/{command_id}"))?;
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.emit("launcher-hidden", ());
        plugin_platform::set_window_activity(&state, "main", true);
        let _ = main.hide();
    }
    let _ = app.emit("entries-changed", ());
    Ok(true)
}

#[tauri::command]
async fn open_plugin_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
    view_state: Option<serde_json::Value>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能从主窗口分离插件。".into());
    }
    let state = app.state::<AppState>();
    let label = format!("plugin-{session_id}");
    if app.get_webview_window(&label).is_some() {
        return Err("插件独立窗口已存在，请稍候再试。".into());
    }
    let plugin_id = state
        .plugin_sessions
        .lock()
        .map_err(error)?
        .get(&session_id)
        .map(|session| session.plugin_id.clone())
        .ok_or("插件会话已结束。")?;
    let requested = state
        .database
        .lock()
        .map_err(error)?
        .plugin_window_size(&plugin_id)
        .unwrap_or(WindowSize {
            width: 800.0,
            height: 640.0,
        });
    let monitor = window
        .current_monitor()
        .map_err(error)?
        .or(app.primary_monitor().map_err(error)?);
    let (width, height) = if let Some(monitor) = monitor {
        let work_area = monitor.work_area();
        let scale = monitor.scale_factor();
        clamp_window_size(
            requested,
            work_area.size.width as f64 / scale - 24.0,
            work_area.size.height as f64 / scale - 24.0,
            520.0,
            380.0,
        )
    } else {
        (requested.width.max(520.0), requested.height.max(380.0))
    };
    let (generation, launch) = begin_plugin_transfer(
        &state,
        &session_id,
        window.label(),
        label.clone(),
        view_state,
    )?;
    let title = plugin_command_title(&launch);
    let icon = launch.runtime.icon.as_deref().and_then(plugin_window_icon);
    let plugin_window = match WebviewWindowBuilder::new(
        &app,
        label,
        WebviewUrl::App(format!("index.html?pluginSession={session_id}").into()),
    )
    .title(title)
    .inner_size(width, height)
    .min_inner_size(520.0, 380.0)
    .decorations(false)
    // Match the launcher's transparent inset and CSS shadow. Native shadows
    // leave a non-client border on undecorated Windows 10 windows.
    .transparent(true)
    .shadow(false)
    .visible(false)
    .center()
    .build()
    {
        Ok(window) => window,
        Err(failure) => {
            let _ = rollback_plugin_transfer(&app, &session_id, generation);
            return Err(error(failure));
        }
    };
    if let Some(icon) = icon {
        // The browser header can render SVG too; native window icons use the
        // decodable raster artwork when available and otherwise keep Qtools' icon.
        let _ = plugin_window.set_icon(icon);
    }
    expire_plugin_transfer(app, session_id, generation);
    Ok(())
}

fn plugin_command_title(launch: &plugin::PluginLaunch) -> &str {
    launch
        .runtime
        .manifest
        .contributes
        .commands
        .iter()
        .find(|command| command.id == launch.activation.command_id)
        .map(|command| command.title.as_str())
        .unwrap_or(&launch.runtime.manifest.name)
}

fn plugin_window_icon(icon: &str) -> Option<tauri::image::Image<'static>> {
    let (metadata, encoded) = icon.strip_prefix("data:")?.split_once(',')?;
    if !metadata.starts_with("image/")
        || !metadata
            .split(';')
            .any(|parameter| parameter.eq_ignore_ascii_case("base64"))
    {
        return None;
    }
    let bytes = BASE64.decode(encoded).ok()?;
    if bytes.len() > plugin_icon::MAX_ICON_BYTES {
        return None;
    }
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(512);
    limits.max_image_height = Some(512);
    limits.max_alloc = Some(8 * 1024 * 1024);
    reader.limits(limits);
    let rgba = reader.decode().ok()?.into_rgba8();
    let (width, height) = rgba.dimensions();
    Some(tauri::image::Image::new_owned(
        rgba.into_raw(),
        width,
        height,
    ))
}

#[tauri::command]
fn cancel_plugin_transfer(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let generation = {
        let sessions = state.plugin_sessions.lock().map_err(error)?;
        let session = sessions.get(&session_id).ok_or("插件会话已结束。")?;
        plugin_window(&window, session, true)?;
        session
            .pending_transfer
            .as_ref()
            .map(|transfer| transfer.generation)
    };
    if let Some(generation) = generation {
        rollback_plugin_transfer(&app, &session_id, generation)?;
    }
    Ok(())
}

#[tauri::command]
fn cancel_plugin_session(
    app: tauri::AppHandle,
    window: WebviewWindow,
    session_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("只能由主窗口取消插件启动。".into());
    }
    let label = format!("plugin-{session_id}");
    if app.get_webview_window(&label).is_some() {
        return Err("插件窗口已经打开，无法取消启动。".into());
    }
    let state = app.state::<AppState>();
    let mut sessions = state.plugin_sessions.lock().map_err(error)?;
    let session = sessions.get(&session_id).ok_or("插件会话已结束。")?;
    plugin_window(&window, session, false)?;
    sessions.remove(&session_id);
    drop(sessions);
    sync_launcher_window_level(&app);
    plugin_platform::cleanup_session(&state, &session_id);
    state
        .plugin_launches
        .lock()
        .map_err(error)?
        .remove(&session_id);
    Ok(())
}

#[tauri::command]
fn plugin_session_ready(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
) -> Result<(), String> {
    let database = state.database.lock().map_err(error)?;
    let sessions = state.plugin_sessions.lock().map_err(error)?;
    let session = sessions.get(&session_id).ok_or("插件会话已结束。")?;
    plugin_window(&window, session, true)?;
    let row = database.plugin(&session.plugin_id)?.ok_or("插件已卸载。")?;
    if !row.enabled {
        return Err("插件已停用。".into());
    }
    let manifest: plugin::ManifestV1 = serde_json::from_str(&row.manifest).map_err(error)?;
    if !manifest
        .contributes
        .commands
        .iter()
        .any(|command| command.id == session.command_id)
    {
        return Err("插件命令已失效。".into());
    }
    drop(sessions);
    drop(database);
    // Keep the previous view alive until the target has both connected and can
    // be displayed. A failed target can then cancel without losing the source.
    window.show().map_err(error)?;
    window.set_focus().map_err(error)?;
    let previous_owner = {
        let mut sessions = state.plugin_sessions.lock().map_err(error)?;
        let session = sessions.get_mut(&session_id).ok_or("插件会话已结束。")?;
        session.mark_ready(window.label())?
    };
    let app = window.app_handle();
    state.plugin_host.resume_session(&session_id);
    if previous_owner.is_some() && window.label() != "main" {
        let _ = app.emit_to("main", "plugin-detached", &session_id);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.hide();
        }
    }
    sync_launcher_window_level(app);
    Ok(())
}

#[tauri::command]
fn end_plugin_session(
    window: WebviewWindow,
    state: State<AppState>,
    session_id: String,
) -> Result<(), String> {
    let mut sessions = state.plugin_sessions.lock().map_err(error)?;
    let session = sessions.get(&session_id).ok_or("插件会话已结束。")?;
    plugin_window(&window, session, false)?;
    let pending_target = session
        .pending_transfer
        .as_ref()
        .map(|transfer| transfer.target_label.clone());
    sessions.remove(&session_id);
    drop(sessions);
    sync_launcher_window_level(window.app_handle());
    plugin_platform::cleanup_session(&state, &session_id);
    state
        .plugin_launches
        .lock()
        .map_err(error)?
        .remove(&session_id);
    if let Some(target_label) = pending_target {
        let app = window.app_handle();
        let _ = app.emit_to(
            target_label.as_str(),
            "plugin-transfer-cancelled",
            &session_id,
        );
        if target_label != "main" {
            if let Some(target) = app.get_webview_window(&target_label) {
                let _ = target.destroy();
            }
        }
    }
    Ok(())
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
    let search_changed = current.file_search_enabled != preferences.file_search_enabled
        || current.pinyin != preferences.pinyin;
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
    if search_changed {
        state.search_dispatch.cancel_current();
    }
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
#[tauri::command]
async fn inspect_shortcut_drop(
    app: tauri::AppHandle,
    window: WebviewWindow,
    paths: Vec<String>,
) -> Result<Vec<shortcut_drop::ShortcutDropItem>, String> {
    if window.label() != "settings" {
        return Err("只能在设置的快捷入口页面添加拖放项目。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let entries = {
            let state = app.state::<AppState>();
            let database = state.database.lock().map_err(error)?;
            let mut entries = database.entries()?;
            database.apply_states(&mut entries)?;
            entries
        };
        shortcut_drop::inspect(paths, &entries)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
async fn add_shortcuts(
    app: tauri::AppHandle,
    window: WebviewWindow,
    items: Vec<shortcut_drop::ShortcutBatchItem>,
) -> Result<Vec<shortcut_drop::ShortcutDropResult>, String> {
    if window.label() != "settings" {
        return Err("只能在设置的快捷入口页面添加拖放项目。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _apartment = platform::ComApartment::new().ok();
        let mut results = {
            let database = state.database.lock().map_err(error)?;
            shortcut_drop::add_items(&database, items, |entry| {
                platform::cache_icon(entry, &state.icon_directory);
            })?
        };
        if results.iter().any(|result| result.status == "added") {
            if let Err(reason) = publish_index(&app) {
                // Persistence has already succeeded. Keep the item-level result
                // truthful so a refresh failure does not invite duplicate retries.
                for result in &mut results {
                    if result.status == "added" {
                        result.reason = Some(format!(
                            "入口已保存，但搜索索引刷新失败，请稍后刷新或重启：{reason}"
                        ));
                    }
                }
            }
        }
        Ok(results)
    })
    .await
    .map_err(error)?
}

#[tauri::command]
fn save_shortcut(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: ShortcutInput,
) -> Result<(), String> {
    host(&window)?;
    let state = app.state::<AppState>();
    let _apartment = platform::ComApartment::new().ok();
    let outcome = {
        let database = state.database.lock().map_err(error)?;
        shortcut_drop::save_input(&database, input, |entry| {
            platform::cache_icon(entry, &state.icon_directory);
        })?
    };
    if let shortcut_drop::SaveOutcome::Duplicate(entry) = outcome {
        return Err(format!(
            "已存在快捷入口“{}”，请编辑原入口，未覆盖其名称或别名。",
            entry.title
        ));
    }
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
fn hide_main(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    host(&window)?;
    let _ = app.emit_to("main", "launcher-hidden", ());
    plugin_platform::set_window_activity(&app.state::<AppState>(), "main", true);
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
    let requested_height = height.clamp(200.0, max.max(200.0));
    if ((size.height as f64 / scale) - requested_height).abs() < 1.5 {
        return Ok(());
    }
    window
        .set_size(tauri::LogicalSize::new(
            size.width as f64 / scale,
            requested_height,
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
        let requested = app
            .state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .window_size("settings")
            .unwrap_or(WindowSize {
                width: 940.0,
                height: 680.0,
            });
        let monitor = app.primary_monitor().map_err(error)?;
        let (width, height) = if let Some(monitor) = monitor {
            let work_area = monitor.work_area();
            let scale = monitor.scale_factor();
            clamp_window_size(
                requested,
                work_area.size.width as f64 / scale - 24.0,
                work_area.size.height as f64 / scale - 24.0,
                680.0,
                500.0,
            )
        } else {
            (requested.width.max(680.0), requested.height.max(500.0))
        };
        WebviewWindowBuilder::new(
            &app,
            "settings",
            WebviewUrl::App("index.html?settings".into()),
        )
        .title("Qtools 设置")
        .inner_size(width, height)
        .min_inner_size(680.0, 500.0)
        .decorations(false)
        // Use the shared frontend frame instead of Windows' non-client border.
        .transparent(true)
        .shadow(false)
        .center()
        .build()
        .map_err(error)?;
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.emit("launcher-hidden", ());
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
        .filter(|label| label.starts_with("plugin-"))
        .cloned()
        .collect();
    if windows.is_empty() {
        drop(pending);
        plugin_runtime::stop_all_blocking(app);
        app.exit(0);
        return Ok(());
    }
    let nonce = now_millis();
    *pending = Some((nonce, windows.clone()));
    drop(pending);
    for label in windows {
        if let Err(message) = app.emit_to(&label, "prepare-quit", nonce) {
            *state.exit_pending.lock().map_err(error)? = None;
            return Err(format!("插件窗口尚未准备好退出，请重试：{message}"));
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
                "插件窗口尚未完成退出准备，已取消退出，请稍后重试。",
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
                format!("保存插件窗口状态失败，已保留窗口：{message}"),
            );
            return Ok(());
        }
        labels.remove(window.label());
        if labels.is_empty() {
            *pending = None;
            drop(pending);
            plugin_runtime::stop_all_blocking(&app);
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
    let builder = tauri::Builder::default();
    // Explicit profile roots support isolated desktop verification and
    // portable deployments without touching the default user profile.
    let data_directory = std::env::var_os("QTOOLS_DATA_DIR")
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let executable = std::env::current_exe().ok()?;
            let directory = executable.parent()?;
            directory
                .join(".qtools-portable")
                .is_file()
                .then(|| directory.join("data"))
        });
    #[cfg(debug_assertions)]
    let data_directory = data_directory.or_else(|| {
        std::env::var_os("QTOOLS_TEST_DATA_DIR")
            .filter(|directory| !directory.is_empty())
            .map(PathBuf::from)
    });
    let cache_directory = std::env::var_os("QTOOLS_CACHE_DIR")
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            data_directory
                .as_ref()
                .map(|directory| directory.join("cache"))
        });
    // A verification profile must stay independent of the user's normal
    // single-instance launcher.
    let isolated_test = data_directory.is_some();
    let builder = if isolated_test {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let _ = show_launcher(app);
        }))
    };
    let app = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_launcher(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let directory = data_directory
                .clone()
                .map(Ok)
                .unwrap_or_else(|| app.path().app_data_dir())?;
            let cache_directory = cache_directory
                .clone()
                .map(Ok)
                .unwrap_or_else(|| app.path().app_cache_dir())?;
            if !directory.is_absolute() || !cache_directory.is_absolute() {
                return Err(
                    std::io::Error::other("Qtools 数据与缓存目录必须使用绝对路径。").into(),
                );
            }
            let icon_directory = cache_directory.join("icons");
            let plugin_directory = directory.join("plugins");
            let plugin_repository_directory = cache_directory.join("plugin-repositories");
            std::fs::create_dir_all(&directory)?;
            std::fs::create_dir_all(&icon_directory)?;
            std::fs::create_dir_all(&plugin_directory)?;
            let (plugin_listener, plugin_server_port) =
                bind_plugin_asset_server().map_err(std::io::Error::other)?;
            let database = storage::Database::open(&directory.join("qtools.db"))?;
            plugin_install::recover(&plugin_directory, &database)?;
            let mut reserved_roots = vec![directory.clone(), cache_directory];
            if let Some(parent) = std::env::current_exe()?.parent() {
                reserved_roots.push(parent.to_owned());
            }
            let plugin_host =
                plugin_host::PluginHost::new(directory.join("plugin-host"), reserved_roots)
                    .map_err(std::io::Error::other)?;
            let preferences = database.preferences();
            let mut entries = database.entries().unwrap_or_default();
            entries.extend(plugin::command_entries(&installed_plugins(
                &database,
                &plugin_directory,
            )?));
            database.apply_states(&mut entries)?;
            let count = entries.iter().filter(|entry| entry.kind == "app").count();
            app.manage(AppState {
                database: Mutex::new(database),
                entries: RwLock::new(entries.into_iter().map(IndexedEntry::new).collect()),
                file_search: Mutex::new(everything::EverythingSearch::new()),
                file_entries: Mutex::new(VisibleFileEntries::default()),
                search_dispatch: SearchDispatch::new(),
                preferences: RwLock::new(preferences.clone()),
                status: Mutex::new(IndexStatus {
                    count,
                    ..Default::default()
                }),
                executing: AtomicBool::new(false),
                frontend_ready: AtomicBool::new(false),
                exit_pending: Mutex::new(None),
                icon_directory,
                plugin_directory: plugin_directory.clone(),
                plugin_server_port,
                plugin_sessions: Mutex::new(std::collections::HashMap::new()),
                plugin_launches: Mutex::new(std::collections::HashMap::new()),
                plugin_session_counter: AtomicU64::new(1),
                plugin_host,
                plugin_runtime: plugin_runtime::PluginRuntimeManager::new(),
                plugin_context: Mutex::new(std::collections::HashMap::new()),
                plugin_install_lock: Mutex::new(()),
                plugin_repository_directory,
                plugin_repository_jobs: plugin_repository::Jobs::default(),
                plugin_repository_refreshes: Mutex::new(HashSet::new()),
            });
            start_plugin_asset_server(
                plugin_listener,
                app.handle().clone(),
                plugin_directory,
                plugin_server_port,
            );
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
            // Restore enabled persistent backends after the application state,
            // asset server, and plugin host are fully initialized.
            plugin_runtime::restore_persistent(app.handle());
            start_index(app.handle().clone());
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(600));
                start_index(handle.clone());
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(window.label(), "main" | "settings") {
                if let tauri::WindowEvent::Resized(size) = event {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    if scale.is_finite() && scale > 0.0 {
                        let size = WindowSize {
                            width: size.width as f64 / scale,
                            height: size.height as f64 / scale,
                        };
                        let minimum = if window.label() == "settings" {
                            (680.0, 500.0)
                        } else {
                            (360.0, 240.0)
                        };
                        if size.width >= minimum.0 && size.height >= minimum.1 {
                            if let Some(state) = window.app_handle().try_state::<AppState>() {
                                if let Ok(database) = state.database.lock() {
                                    let _ = database.save_window_size(window.label(), size);
                                }
                            }
                        }
                    }
                }
            }
            if let Some(session_id) = window.label().strip_prefix("plugin-") {
                if let tauri::WindowEvent::Resized(size) = event {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    if scale.is_finite() && scale > 0.0 {
                        let size = WindowSize {
                            width: size.width as f64 / scale,
                            height: size.height as f64 / scale,
                        };
                        if size.width >= 520.0 && size.height >= 380.0 {
                            if let Some(state) = window.app_handle().try_state::<AppState>() {
                                let plugin_id =
                                    state.plugin_sessions.lock().ok().and_then(|sessions| {
                                        sessions
                                            .get(session_id)
                                            .map(|session| session.plugin_id.clone())
                                    });
                                if let Some(plugin_id) = plugin_id {
                                    if let Ok(database) = state.database.lock() {
                                        let _ = database.save_plugin_window_size(&plugin_id, size);
                                    }
                                }
                            }
                        }
                    }
                }
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        // A final close can arrive before the last native resize event is
                        // delivered. Capture the current logical size while the session
                        // identity is still available so reopening the same plugin restores it.
                        let plugin_id = state.plugin_sessions.lock().ok().and_then(|sessions| {
                            sessions
                                .get(session_id)
                                .map(|session| session.plugin_id.clone())
                        });
                        if let Some(plugin_id) = plugin_id {
                            if let (Ok(native_size), Ok(scale)) =
                                (window.inner_size(), window.scale_factor())
                            {
                                if scale.is_finite() && scale > 0.0 {
                                    let size = WindowSize {
                                        width: native_size.width as f64 / scale,
                                        height: native_size.height as f64 / scale,
                                    };
                                    if size.width >= 520.0 && size.height >= 380.0 {
                                        if let Ok(database) = state.database.lock() {
                                            let _ =
                                                database.save_plugin_window_size(&plugin_id, size);
                                        }
                                    }
                                }
                            }
                        }
                        let mut ended = false;
                        let mut cancelled_generation = None;
                        let mut pending_target = None;
                        if let Ok(mut sessions) = state.plugin_sessions.lock() {
                            if let Some(session) = sessions.get(session_id) {
                                if session.owns_window(window.label()) {
                                    pending_target = session
                                        .pending_transfer
                                        .as_ref()
                                        .map(|transfer| transfer.target_label.clone());
                                    ended = true;
                                } else if let Some(transfer) = &session.pending_transfer {
                                    if transfer.target_label == window.label() {
                                        cancelled_generation = Some(transfer.generation);
                                    }
                                }
                            }
                            if ended {
                                sessions.remove(session_id);
                            }
                        }
                        if ended {
                            sync_launcher_window_level(window.app_handle());
                            plugin_platform::cleanup_session(&state, session_id);
                            if let Ok(mut launches) = state.plugin_launches.lock() {
                                launches.remove(session_id);
                            }
                        }
                        if let Some(target_label) = pending_target {
                            let _ = window.app_handle().emit_to(
                                target_label.as_str(),
                                "plugin-transfer-cancelled",
                                session_id,
                            );
                        }
                        if let Some(generation) = cancelled_generation {
                            let _ = rollback_plugin_transfer(
                                window.app_handle(),
                                session_id,
                                generation,
                            );
                        }
                    }
                    let _ = window.destroy();
                }
                return;
            }
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.emit("launcher-hidden", ());
                    let _ = window.hide();
                }
                tauri::WindowEvent::Focused(false) => {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        let hide_on_blur = state
                            .preferences
                            .read()
                            .map(|preferences| preferences.hide_on_blur)
                            .unwrap_or(false);
                        let should_hide = state
                            .plugin_sessions
                            .lock()
                            .map(|sessions| should_hide_launcher_on_blur(hide_on_blur, &sessions))
                            .unwrap_or(false);
                        if should_hide {
                            let _ = window.emit("launcher-hidden", ());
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
            start_search_session,
            cancel_search,
            search,
            check_everything,
            open_everything_download,
            open_project_repository,
            execute_entry,
            inspect_plugin,
            install_plugin,
            repository_commands::list_plugin_repositories,
            repository_commands::list_plugin_sources,
            repository_commands::refresh_plugin_repository,
            repository_commands::remove_plugin_repository,
            repository_commands::inspect_repository_plugin,
            repository_commands::install_repository_plugin,
            repository_commands::cancel_plugin_repository_task,
            list_plugins,
            set_plugin_enabled,
            set_plugin_permissions,
            uninstall_plugin,
            match_plugin_context,
            start_plugin_session,
            focus_plugin_window,
            open_plugin_window,
            cancel_plugin_transfer,
            get_plugin_session_launch,
            cancel_plugin_session,
            plugin_session_ready,
            end_plugin_session,
            plugin_runtime::list_plugin_runtimes,
            plugin_runtime::stop_plugin_runtime,
            plugin_runtime::restart_plugin_runtime,
            plugin_platform::resolve_plugin_dialog,
            plugin_platform::plugin_request,
            plugin_platform::set_plugin_session_suspended,
            plugin_platform::list_plugin_grants,
            plugin_platform::grant_plugin_permission,
            plugin_platform::revoke_plugin_grant,
            plugin_platform::plugin_diagnostics,
            plugin_platform::cancel_plugin_task,
            plugin_platform::list_plugin_credentials,
            plugin_platform::delete_plugin_credential,
            plugin_platform::record_plugin_diagnostic,
            plugin_platform::set_plugin_credentials,
            plugin_platform::get_plugin_execution_details,
            plugin_platform::pick_plugin_paths,
            plugin_platform::select_plugin_context,
            plugin_platform::list_plugin_data_backups,
            plugin_platform::restore_plugin_data_backup,
            list_entries,
            refresh_index,
            save_preferences,
            set_entry_state,
            inspect_shortcut_drop,
            add_shortcuts,
            save_shortcut,
            delete_shortcut,
            clear_history,
            hide_main,
            show_main,
            resize_main,
            frontend_ready,
            open_settings,
            quit,
            quit_flushed
        ])
        .build(tauri::generate_context!())
        .expect("Qtools 无法启动");
    app.run(|app, event| {
        // Native close/OS shutdown can bypass the tray quit flow. Ensure
        // independent backends are stopped before Tauri tears down windows.
        if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
            plugin_runtime::stop_all_blocking(app);
        }
    });
}

#[cfg(test)]
mod launcher_visibility_tests {
    use super::{launcher_is_always_on_top, plugin, should_hide_launcher_on_blur};
    use std::collections::{HashMap, HashSet, VecDeque};

    fn embedded_session() -> plugin::Session {
        plugin::Session {
            plugin_id: "dev.example.tool".into(),
            command_id: "convert".into(),
            granted_permissions: HashSet::new(),
            requests: VecDeque::new(),
            last_request_id: 0,
            ready: false,
            owner_label: "main".into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        }
    }

    #[test]
    fn blur_without_embedded_sessions_respects_preference_and_ignores_other_windows() {
        let mut sessions = HashMap::new();
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));
        assert!(!should_hide_launcher_on_blur(false, &sessions));

        for owner in ["plugin-detached", "settings", "another-main"] {
            let mut session = embedded_session();
            session.owner_label = owner.into();
            sessions.insert(owner.into(), session);
        }
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));
        assert!(!should_hide_launcher_on_blur(false, &sessions));
    }

    #[test]
    fn embedded_startup_and_ready_views_stay_visible_until_the_session_ends() {
        let mut sessions = HashMap::from([("tool".into(), embedded_session())]);
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));

        sessions
            .get_mut("tool")
            .unwrap()
            .mark_ready("main")
            .unwrap();
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));
        assert!(!should_hide_launcher_on_blur(false, &sessions));

        sessions.remove("tool");
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));
        assert!(!should_hide_launcher_on_blur(false, &sessions));
    }

    #[test]
    fn detaching_keeps_the_embedded_view_visible_until_ownership_commits() {
        let mut sessions = HashMap::from([("tool".into(), embedded_session())]);
        let session = sessions.get_mut("tool").unwrap();
        session.mark_ready("main").unwrap();
        let generation = session
            .begin_transfer("main", "plugin-tool".into(), None)
            .unwrap();
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));

        sessions
            .get_mut("tool")
            .unwrap()
            .cancel_transfer(generation)
            .unwrap();
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));

        let session = sessions.get_mut("tool").unwrap();
        session
            .begin_transfer("main", "plugin-tool".into(), None)
            .unwrap();
        session.mark_ready("plugin-tool").unwrap();
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));
        assert!(!should_hide_launcher_on_blur(false, &sessions));
    }

    #[test]
    fn attaching_a_detached_session_protects_the_launcher_only_after_ownership_commits() {
        let mut session = embedded_session();
        session.owner_label = "plugin-tool".into();
        session.mark_ready("plugin-tool").unwrap();
        let mut sessions = HashMap::from([("tool".into(), session)]);
        let generation = sessions
            .get_mut("tool")
            .unwrap()
            .begin_transfer("plugin-tool", "main".into(), None)
            .unwrap();
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));

        sessions
            .get_mut("tool")
            .unwrap()
            .cancel_transfer(generation)
            .unwrap();
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));

        let session = sessions.get_mut("tool").unwrap();
        session
            .begin_transfer("plugin-tool", "main".into(), None)
            .unwrap();
        session.mark_ready("main").unwrap();
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));
    }

    #[test]
    fn ending_or_revoking_another_session_cannot_pin_an_embedded_tool() {
        let first = embedded_session();
        let mut second = embedded_session();
        second.plugin_id = "dev.example.another-tool".into();
        let mut detached = embedded_session();
        detached.owner_label = "plugin-detached".into();
        let mut sessions = HashMap::from([
            ("first".into(), first),
            ("second".into(), second),
            ("detached".into(), detached),
        ]);
        sessions.remove("detached");
        assert!(!launcher_is_always_on_top(&sessions));
        sessions.retain(|_, session| session.plugin_id != "dev.example.tool");
        assert!(!launcher_is_always_on_top(&sessions));
        assert!(!should_hide_launcher_on_blur(true, &sessions));
        sessions.remove("second");
        assert!(launcher_is_always_on_top(&sessions));
        assert!(should_hide_launcher_on_blur(true, &sessions));
    }
}

#[cfg(test)]
mod visible_file_entries_tests {
    use super::{
        everything, Entry, LaunchTarget, SearchDispatch, SearchTicket, VisibleFileEntries,
    };

    fn file_entry(id: &str) -> Entry {
        Entry {
            id: id.into(),
            title: format!("{id}.txt"),
            subtitle: r"C:\Files".into(),
            kind: "file".into(),
            source: "everything".into(),
            target: LaunchTarget::Shell {
                path: format!(r"C:\Files\{id}.txt"),
            },
            icon: None,
            aliases: Vec::new(),
            hidden: false,
        }
    }

    #[test]
    fn stale_completion_cannot_replace_the_visible_executable_batch() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let old = dispatch.begin(session, 1).unwrap();
        let current = dispatch.begin(session, 2).unwrap();
        let mut cache = VisibleFileEntries::default();
        dispatch.commit(current, || cache.replace(current, &[file_entry("visible")]));
        assert!(dispatch
            .commit(old, || cache.replace(old, &[file_entry("obsolete")]))
            .is_none());
        assert!(cache.get(current, "visible").is_some());
        assert!(cache.get(old, "obsolete").is_none());
    }

    #[test]
    fn most_recent_copy_of_a_result_is_used() {
        let mut cache = VisibleFileEntries::default();
        let old = SearchTicket {
            session_id: 1,
            request_id: 1,
            generation: 1,
        };
        let current = SearchTicket {
            request_id: 2,
            generation: 2,
            ..old
        };
        let original = file_entry("shared-result");
        cache.replace(old, &[original.clone()]);
        let mut updated = original;
        updated.title = "renamed.txt".into();
        cache.replace(current, &[updated]);

        assert!(cache.get(old, "shared-result").is_none());
        assert_eq!(
            cache.get(current, "shared-result").unwrap().title,
            "renamed.txt"
        );
    }

    #[test]
    fn empty_current_results_remove_old_files_and_cancellation_prevents_execution() {
        let dispatch = SearchDispatch::<()>::new();
        let session = dispatch.start_session();
        let ticket = dispatch.begin(session, 1).unwrap();
        let mut cache = VisibleFileEntries::default();
        cache.replace(ticket, &[file_entry("visible")]);
        assert!(dispatch
            .with_current(session, 1, |current| cache.get(current, "visible"))
            .flatten()
            .is_some());
        dispatch.cancel(session, 1);
        assert!(dispatch
            .with_current(session, 1, |current| cache.get(current, "visible"))
            .is_none());
        let next = dispatch.begin(session, 2).unwrap();
        cache.replace(next, &[]);
        assert!(cache.entries.is_empty());
        assert!(cache.get(ticket, "visible").is_none());
    }

    #[test]
    fn each_cached_batch_obeys_the_display_result_limit() {
        let mut cache = VisibleFileEntries::default();
        let ticket = SearchTicket {
            session_id: 1,
            request_id: 1,
            generation: 1,
        };
        let entries: Vec<_> = (0..everything::MAX_RESULTS + 5)
            .map(|index| file_entry(&format!("result-{index}")))
            .collect();
        cache.replace(ticket, &entries);

        assert_eq!(cache.entries.len(), everything::MAX_RESULTS);
        assert!(cache.get(ticket, "result-0").is_some());
        assert!(cache
            .get(ticket, &format!("result-{}", everything::MAX_RESULTS))
            .is_none());
    }
}

#[cfg(test)]
mod window_size_tests {
    use super::{clamp_window_size, plugin_command_title, plugin_window_icon, BASE64};
    use crate::model::WindowSize;
    use crate::plugin::{Activation, PluginLaunch, RuntimeBundle};
    use base64::Engine as _;
    use std::io::Cursor;

    fn test_launch(command_id: &str) -> PluginLaunch {
        let manifest = serde_json::from_value(serde_json::json!({
            "manifestVersion": 1,
            "id": "dev.example.test",
            "version": "1.0.0",
            "name": "示例插件",
            "engines": { "qtools": "*" },
            "entry": "index.html",
            "contributes": { "commands": [{ "id": "convert", "title": "JSON 格式化", "keywords": [] }] }
        }))
        .unwrap();
        PluginLaunch {
            activation: Activation {
                session_id: "test-session".into(),
                command_id: command_id.into(),
                invocation: "search".into(),
                query: String::new(),
                context: None,
                theme: "light".into(),
                accent_color: "#695CDB".into(),
            },
            runtime: RuntimeBundle {
                manifest,
                package_hash: String::new(),
                icon: None,
                entry_html: String::new(),
                files: Vec::new(),
            },
            runtime_url: String::new(),
            granted_permissions: Vec::new(),
            view_state: None,
        }
    }

    #[test]
    fn detached_window_uses_active_command_title_with_plugin_name_fallback() {
        assert_eq!(plugin_command_title(&test_launch("convert")), "JSON 格式化");
        assert_eq!(plugin_command_title(&test_launch("missing")), "示例插件");
    }

    #[test]
    fn native_window_icon_decodes_supported_raster_data_and_ignores_unsupported_images() {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(2, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let data_url = format!("data:image/png;base64,{}", BASE64.encode(png.into_inner()));
        assert!(plugin_window_icon(&data_url).is_some());
        assert!(plugin_window_icon("data:image/svg+xml;base64,PHN2Zy8+").is_none());
        assert!(plugin_window_icon("data:image/png;base64,not-base64!").is_none());
    }

    #[test]
    fn restored_window_size_is_bounded_by_work_area_and_minimums() {
        assert_eq!(
            clamp_window_size(
                WindowSize {
                    width: 1800.0,
                    height: 900.0,
                },
                1200.0,
                700.0,
                360.0,
                240.0,
            ),
            (1200.0, 700.0)
        );
        assert_eq!(
            clamp_window_size(
                WindowSize {
                    width: 100.0,
                    height: 100.0,
                },
                300.0,
                200.0,
                360.0,
                240.0,
            ),
            (300.0, 200.0)
        );
    }
}
