mod desktop;
mod dev;
mod everything;
mod install_drop;
mod model;
mod platform;
mod plugin;
mod plugin_commands;
mod plugin_context;
mod plugin_file_drop;
mod plugin_host;
mod plugin_icon;
mod plugin_install;
mod plugin_platform;
mod plugin_repository;
mod plugin_runtime;
mod plugin_search;
mod plugin_shortcuts;
mod plugin_window;
mod repository_commands;
mod search;
mod search_dispatch;
mod shortcut_drop;
mod storage;
pub mod update;
mod window_frame;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use model::*;
use search::IndexedEntry;
use search_dispatch::{SearchDispatch, SearchTicket};
use shortcut_drop::ShortcutInput;
use std::{
    collections::HashSet,
    fs,
    io::{BufRead, BufReader, Cursor, Read, Write},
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
use window_frame::ShadowMode;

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
    main_window_size_saved: AtomicBool,
    exit_pending: Mutex<Option<(u64, HashSet<String>)>>,
    icon_directory: PathBuf,
    plugin_directory: PathBuf,
    plugin_server_port: u16,
    plugin_sessions: Mutex<std::collections::HashMap<String, plugin::Session>>,
    plugin_launches: Mutex<std::collections::HashMap<String, plugin::PluginLaunch>>,
    plugin_activation_lock: tokio::sync::Mutex<()>,
    plugin_closing_windows: Mutex<HashSet<String>>,
    plugin_window_frames: Mutex<std::collections::HashMap<String, plugin_window::FrameOverride>>,
    plugin_file_drops: Mutex<plugin_file_drop::NativeDrops>,
    plugin_session_counter: AtomicU64,
    plugin_host: plugin_host::PluginHost,
    plugin_runtime: plugin_runtime::PluginRuntimeManager,
    plugin_search_results: plugin_search::Results,
    plugin_shortcuts: plugin_shortcuts::Shortcuts,
    plugin_context: Mutex<std::collections::HashMap<String, plugin_platform::SelectedFile>>,
    plugin_install_lock: tokio::sync::Mutex<()>,
    plugin_repository_directory: PathBuf,
    plugin_repository_jobs: plugin_repository::Jobs,
    plugin_repository_refreshes: Mutex<HashSet<String>>,
    data_directory: PathBuf,
    cache_directory: PathBuf,
    webview_directory: Option<PathBuf>,
    install_lease: Mutex<Option<update::InstallLease>>,
    install_root: PathBuf,
}

pub struct UpdateBackup {
    pub directory: PathBuf,
    pub profile_directory: PathBuf,
}

fn copy_tree_for_backup(source: &Path, destination: &Path) -> Result<(), String> {
    if !source.exists() {
        return Ok(());
    }
    fs::create_dir_all(destination).map_err(error)?;
    for entry in fs::read_dir(source).map_err(error)? {
        let entry = entry.map_err(error)?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(error)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let target = destination.join(entry.file_name());
        if metadata.is_dir() {
            copy_tree_for_backup(&entry.path(), &target)?;
        } else if metadata.is_file() {
            fs::copy(entry.path(), target).map_err(error)?;
        }
    }
    Ok(())
}

pub async fn prepare_update(app: &tauri::AppHandle) -> Result<UpdateBackup, String> {
    let state = app.state::<AppState>();
    state.plugin_runtime.stop_all(app).await;
    let profile = state.data_directory.clone();
    let cache = state.cache_directory.clone();
    let directory = cache.join(format!("update-transaction-{}", model::now_millis()));
    fs::create_dir_all(&directory).map_err(error)?;
    let database_backup = directory.join("qtools.db");
    state
        .database
        .lock()
        .map_err(error)?
        .backup_to(&database_backup)?;
    for name in ["plugins", "plugin-data", "plugin-host"] {
        copy_tree_for_backup(&profile.join(name), &directory.join(name))?;
    }
    let lease = state.install_lease.lock().map_err(error)?.take();
    drop(lease);
    Ok(UpdateBackup {
        directory,
        profile_directory: profile,
    })
}

pub fn resume_after_update(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    state.plugin_runtime.resume_after_update_failure();
    if let Ok(mut lease) = state.install_lease.lock() {
        if lease.is_none() {
            if let Ok(value) = update::acquire_install_lease(&state.install_root) {
                *lease = Some(value);
            }
        }
    };
    plugin_runtime::restore_persistent(app);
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

#[cfg(windows)]
fn filesystem_path(path: &Path) -> PathBuf {
    use std::path::{Component, Prefix};

    if !path.is_absolute() {
        return path.to_owned();
    }
    // Extended-length paths bypass Win32 normalization, so rebuild the path
    // with canonical separators and without `.` or `..` components first.
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(r"\"),
            Component::CurDir => {}
            Component::ParentDir => {
                if normalized.components().count() > 1 {
                    normalized.pop();
                }
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    let mut components = normalized.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return normalized;
    };
    match prefix.kind() {
        Prefix::Disk(_) => {
            let mut extended = std::ffi::OsString::from(r"\\?\");
            extended.push(normalized.as_os_str());
            PathBuf::from(extended)
        }
        Prefix::UNC(server, share) => {
            let mut extended = std::ffi::OsString::from(r"\\?\UNC\");
            extended.push(server);
            extended.push(r"\");
            extended.push(share);
            for component in components.filter(|component| !matches!(component, Component::RootDir))
            {
                extended.push(r"\");
                extended.push(component.as_os_str());
            }
            PathBuf::from(extended)
        }
        _ => normalized,
    }
}

#[cfg(not(windows))]
fn filesystem_path(path: &Path) -> PathBuf {
    path.to_owned()
}

fn copy_missing_tree(source: &Path, destination: &Path) -> Result<(), String> {
    let source = filesystem_path(source);
    let destination = filesystem_path(destination);
    copy_missing_tree_inner(&source, &destination)
}

fn copy_missing_tree_inner(source: &Path, destination: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "读取迁移源目录 {} 失败：{error}",
                source.display()
            ));
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Ok(());
    }
    match fs::symlink_metadata(destination) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(format!("迁移目标包含符号链接：{}", destination.display()));
        }
        Ok(metadata) if !metadata.is_dir() => {
            return Err(format!("迁移目标不是目录：{}", destination.display()));
        }
        Ok(_) => {}
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(destination).map_err(|failure| {
                format!("创建迁移目录 {} 失败：{failure}", destination.display())
            })?;
        }
        Err(error) => {
            return Err(format!(
                "读取迁移目标目录 {} 失败：{error}",
                destination.display()
            ));
        }
    }
    for item in fs::read_dir(source)
        .map_err(|failure| format!("读取迁移源目录 {} 失败：{failure}", source.display()))?
    {
        let item = item
            .map_err(|failure| format!("读取迁移源条目 {} 失败：{failure}", source.display()))?;
        let source_path = item.path();
        let destination_path = destination.join(item.file_name());
        let metadata = fs::symlink_metadata(&source_path).map_err(|failure| {
            format!("读取迁移源条目 {} 失败：{failure}", source_path.display())
        })?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            copy_missing_tree_inner(&source_path, &destination_path)?;
        } else if metadata.is_file() && !destination_path.exists() {
            let mut target = tempfile::NamedTempFile::new_in(destination).map_err(|failure| {
                format!("在迁移目录 {} 创建临时文件失败：{failure}", destination.display())
            })?;
            let mut source = fs::File::open(&source_path).map_err(|failure| {
                format!("打开迁移源文件 {} 失败：{failure}", source_path.display())
            })?;
            std::io::copy(&mut source, &mut target).map_err(|failure| {
                format!(
                    "复制迁移文件 {} → {} 失败：{failure}",
                    source_path.display(),
                    destination_path.display()
                )
            })?;
            target.as_file().sync_all().map_err(|failure| {
                format!("同步迁移文件 {} 失败：{failure}", destination_path.display())
            })?;
            match target.persist_noclobber(&destination_path) {
                Ok(_) => {}
                Err(failure) if failure.error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(failure) => {
                    return Err(format!(
                        "提交迁移文件 {} 失败：{}",
                        destination_path.display(),
                        failure.error
                    ));
                }
            }
        }
    }
    Ok(())
}

fn copy_missing_plugin_directories(
    source: &Path,
    destination: &Path,
    source_database: &storage::Database,
    destination_database: &storage::Database,
) -> Result<(), String> {
    let source = filesystem_path(source);
    let destination = filesystem_path(destination);
    copy_missing_plugin_directories_inner(
        &source,
        &destination,
        source_database,
        destination_database,
    )
}

fn copy_missing_plugin_directories_inner(
    source: &Path,
    destination: &Path,
    source_database: &storage::Database,
    destination_database: &storage::Database,
) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Ok(());
    }
    match fs::symlink_metadata(destination) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(format!("迁移目标包含符号链接：{}", destination.display()));
        }
        Ok(metadata) if !metadata.is_dir() => {
            return Err(format!("迁移目标不是目录：{}", destination.display()));
        }
        Ok(_) => {}
        Err(failure) if failure.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(destination).map_err(error)?;
        }
        Err(error) => return Err(error.to_string()),
    }
    for item in fs::read_dir(source).map_err(error)? {
        let item = item.map_err(error)?;
        let source_path = item.path();
        let metadata = fs::symlink_metadata(&source_path).map_err(error)?;
        if !plugin::valid_plugin_id(&item.file_name().to_string_lossy())
            || metadata.file_type().is_symlink()
            || !metadata.is_dir()
        {
            continue;
        }
        let id = item.file_name().to_string_lossy().into_owned();
        let Some(legacy_plugin) = source_database.plugin(&id)? else {
            continue;
        };
        // An existing registration owns its complete package. Importing files
        // from the legacy version could mix two versions of the same plugin.
        if destination_database.plugin(&id)?.is_some() {
            continue;
        }
        let destination_path = destination.join(item.file_name());
        let destination_exists = match fs::symlink_metadata(&destination_path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(format!(
                    "插件迁移目标包含符号链接：{}",
                    destination_path.display()
                ));
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(format!(
                    "插件迁移目标不是目录：{}",
                    destination_path.display()
                ));
            }
            Ok(_) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(error.to_string()),
        };
        if destination_exists
            && fs::read_to_string(destination_path.join(".qtools-package-sha256"))
                .ok()
                .as_deref()
                == Some(legacy_plugin.package_hash.as_str())
        {
            // A previous attempt copied the package before its database
            // transaction committed. It can be reused on the next attempt.
            continue;
        }
        let staging = tempfile::tempdir_in(destination).map_err(error)?;
        copy_missing_tree_inner(&source_path, staging.path())?;
        let backup = if destination_exists {
            // Keep unregistered leftovers intact instead of registering the
            // legacy manifest against unrelated or partially copied files.
            let backup = tempfile::Builder::new()
                .prefix(".migration-backup-")
                .tempdir_in(destination)
                .map_err(error)?;
            fs::rename(&destination_path, backup.path().join(&id)).map_err(error)?;
            Some(backup.keep().join(&id))
        } else {
            None
        };
        if let Err(failure) = fs::rename(staging.path(), &destination_path) {
            if let Some(backup) = backup {
                fs::rename(&backup, &destination_path).map_err(|rollback| {
                    format!(
                        "插件迁移失败：{failure}；原目录保留在 {}：{rollback}",
                        backup.display()
                    )
                })?;
            }
            return Err(failure.to_string());
        }
    }
    Ok(())
}

fn migrate_portable_profile(
    old_data: &Path,
    old_cache: &Path,
    new_data: &Path,
    new_cache: &Path,
    database: &mut storage::Database,
) -> Result<bool, String> {
    let old_database_path = old_data.join("qtools.db");
    if database.legacy_profile_migrated()? || !old_database_path.is_file() || old_data == new_data {
        return Ok(false);
    }
    let mut source = storage::Database::snapshot(&old_database_path)
        .map_err(|failure| format!("旧版数据库快照失败：{failure}"))?;
    // Copy plugin assets and caches first. If the database merge fails, these
    // copies are safe to retry because existing destination files are kept.
    let old_plugins = old_data.join("plugins");
    if old_plugins.is_dir() {
        // Recover interrupted installs in an isolated copy so the legacy
        // profile remains available if importing the database fails.
        let snapshot = tempfile::tempdir_in(new_data).map_err(error)?;
        copy_missing_tree(&old_plugins, snapshot.path())
            .map_err(|failure| format!("旧版插件目录复制失败：{failure}"))?;
        plugin_install::recover(snapshot.path(), &source)
            .map_err(|failure| format!("旧版插件安装恢复失败：{failure}"))?;
        copy_missing_plugin_directories(
            snapshot.path(),
            &new_data.join("plugins"),
            &source,
            database,
        )
        .map_err(|failure| format!("旧版插件目录导入失败：{failure}"))?;
    }
    for directory in ["plugin-data", "plugin-host"] {
        copy_missing_tree(&old_data.join(directory), &new_data.join(directory))
            .map_err(|failure| format!("旧版 {directory} 目录复制失败：{failure}"))?;
    }
    for directory in ["icons", "plugin-repositories"] {
        copy_missing_tree(&old_cache.join(directory), &new_cache.join(directory))
            .map_err(|failure| format!("旧版缓存 {directory} 目录复制失败：{failure}"))?;
    }
    database
        .merge_legacy_profile(
            &mut source,
            &old_cache.join("icons"),
            &new_cache.join("icons"),
        )
        .map_err(|failure| format!("旧版数据库合并失败：{failure}"))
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
    let root = dev::projects::source_root(app, &plugin_id)
        .unwrap_or_else(|| plugin_directory.join(&plugin_id));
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

fn session_id_for_window(
    sessions: &std::collections::HashMap<String, plugin::Session>,
    window_label: &str,
) -> Option<String> {
    sessions
        .iter()
        .find(|(_, session)| session.can_load_window(window_label))
        .map(|(session_id, _)| session_id.clone())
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
    dev::set_launch_window(&mut launch, label);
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
        desktop::abort_cold(app, session_id);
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

async fn revoke_plugin_sessions(app: &tauri::AppHandle, plugin_id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    state.plugin_runtime.stop(app, plugin_id).await?;
    desktop::remove(app, plugin_id);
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
    plugin_shortcuts::refresh(app)?;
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
                if platform::valid_cached_icon(&icon) {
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
            repair_custom_icons(
                &state.database,
                &state.icon_directory,
                |entry, directory| {
                    platform::cache_icon(entry, directory);
                },
            )?;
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

fn repair_custom_icons(
    database: &Mutex<storage::Database>,
    icon_directory: &Path,
    mut cache_icon: impl FnMut(&mut Entry, &Path),
) -> Result<(), String> {
    let entries = database.lock().map_err(error)?.entries()?;
    for mut entry in entries.into_iter().filter(|entry| {
        entry.source == "custom" && matches!(entry.target, LaunchTarget::Shell { .. })
    }) {
        if entry.icon.as_deref().is_some_and(|icon| {
            Path::new(icon).starts_with(icon_directory)
                && platform::valid_cached_icon(Path::new(icon))
        }) {
            continue;
        }
        let previous = entry.icon.clone();
        cache_icon(&mut entry, icon_directory);
        if entry.icon == previous {
            continue;
        }
        // The extraction runs without holding the database mutex. Update only
        // the current icon field so a simultaneous edit/removal stays intact.
        database.lock().map_err(error)?.update_entry_icon(
            &entry.id,
            &entry.target,
            previous.as_deref(),
            entry.icon.as_deref(),
        )?;
    }
    Ok(())
}

const LAUNCHER_MIN_HEIGHT: f64 = 200.0;

fn remember_host_window_size(window: &tauri::Window, physical: tauri::PhysicalSize<u32>) {
    let Some(state) = window.app_handle().try_state::<AppState>() else {
        return;
    };
    let minimum = match window.label() {
        "settings" => (680.0, 500.0),
        "main" => {
            if !state
                .plugin_sessions
                .try_lock()
                .is_ok_and(|sessions| launcher_is_always_on_top(&sessions))
            {
                return;
            }
            (360.0, LAUNCHER_MIN_HEIGHT)
        }
        _ => return,
    };
    let Ok(scale) = window.scale_factor() else {
        return;
    };
    if !scale.is_finite() || scale <= 0.0 {
        return;
    }
    let size = WindowSize {
        width: physical.width as f64 / scale,
        height: physical.height as f64 / scale,
    };
    if size.width < minimum.0 || size.height < minimum.1 {
        return;
    }
    if window.label() == "main" {
        state.main_window_size_saved.store(true, Ordering::Relaxed);
        let _ = window.emit("launcher-manually-resized", ());
    }
    if let Ok(database) = state.database.lock() {
        let _ = database.save_window_size(window.label(), size);
    };
}

fn launcher_startup_size(
    manual: Option<WindowSize>,
    legacy: Option<WindowSize>,
    work_height: f64,
) -> Option<(WindowSize, bool)> {
    if let Some(size) = manual {
        return Some((size, true));
    }
    let mut size = legacy?;
    let capped_height = 620.0_f64.min(work_height * 0.7);
    let automatic = [240.0, 281.0, 312.0, 620.0, capped_height]
        .iter()
        .any(|height| (size.height - height).abs() < 1.0);
    if automatic {
        size.height = LAUNCHER_MIN_HEIGHT;
    }
    Some((size, !automatic))
}

fn restore_launcher_size(
    window: &WebviewWindow,
    database: &storage::Database,
) -> tauri::Result<bool> {
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(false);
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let work_height = area.size.height as f64 / scale;
    let Some((size, manual)) = launcher_startup_size(
        database.window_size("main"),
        database.legacy_launcher_size(),
        work_height,
    ) else {
        return Ok(false);
    };
    let (width, height) = clamp_window_size(
        size,
        area.size.width as f64 / scale - 24.0,
        work_height - 24.0,
        360.0,
        LAUNCHER_MIN_HEIGHT,
    );
    window.set_size(tauri::LogicalSize::new(width, height))?;
    Ok(manual)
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
        let requested = WindowSize {
            width: current.width as f64 / current_scale,
            height: current.height as f64 / current_scale,
        };
        let (width, height) = clamp_window_size(
            requested,
            area.size.width as f64 / scale - 24.0,
            area.size.height as f64 / scale - 24.0,
            360.0,
            LAUNCHER_MIN_HEIGHT,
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

fn should_hide_launcher_after_transfer(
    previous_owner: Option<&str>,
    target_label: &str,
    sessions: &std::collections::HashMap<String, plugin::Session>,
) -> bool {
    previous_owner == Some("main") && target_label != "main" && launcher_is_always_on_top(sessions)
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
    Ok(Bootstrap {
        preferences: state.preferences.read().map_err(error)?.clone(),
        status: state.status.lock().map_err(error)?.clone(),
        version: env!("CARGO_PKG_VERSION").into(),
        native_window_shadow: ShadowMode::current().native(),
        main_window_size_saved: state.main_window_size_saved.load(Ordering::Relaxed),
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
    commands_only: Option<bool>,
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
        let commands_only = commands_only.unwrap_or(false);
        let mut items = if commands_only {
            search::search_commands(
                &entries,
                &usage,
                &query,
                if query.trim().is_empty() {
                    usize::MAX
                } else {
                    APP_SEARCH_RESULT_LIMIT
                },
                preferences.pinyin,
            )
        } else {
            search::search(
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
            )
        };
        let query_target = if commands_only {
            None
        } else {
            search::query_target_entry(&query)
        };
        if let Some(target) = query_target.as_ref() {
            items.insert(0, target.clone());
        }
        drop(entries);
        if !state.search_dispatch.is_current(ticket) {
            return Err("搜索请求已过期".into());
        }
        // Empty/history and application queries never wait for the SDK mutex.
        let files_pending = !commands_only
            && query_target.is_none()
            && preferences.file_search_enabled
            && !query.trim().is_empty();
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
fn open_project_repository(window: WebviewWindow, platform: Option<String>) -> Result<(), String> {
    host(&window)?;
    let url = match platform.as_deref().unwrap_or("gitee") {
        "gitee" => "https://gitee.com/luoyu318/qtools",
        "github" => "https://github.com/luoyu318/qtools",
        _ => return Err("不支持的项目仓库平台。".into()),
    };
    #[cfg(windows)]
    {
        return platform::launch(url);
    }
    #[cfg(not(windows))]
    {
        Err("项目仓库链接仅支持 Windows 桌面版。".into())
    }
}

#[tauri::command]
fn execute_entry(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: String,
    query: Option<String>,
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
        .or_else(|| {
            search::query_target_entry(query.as_deref()?)
                .filter(|entry| entry.source == "query" && entry.id == id)
        })
        .ok_or("入口已失效，请重新搜索")?;
    if app
        .state::<AppState>()
        .executing
        .swap(true, Ordering::SeqCst)
    {
        return Err("正在打开，请稍候".into());
    }
    let record_usage = entry.source != "query";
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
            if record_usage {
                handle
                    .state::<AppState>()
                    .database
                    .lock()
                    .map_err(error)?
                    .record_use(&id)?;
            }
            Ok(())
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

/// Read a package that was dropped from the native desktop shell.  Native
/// drag/drop events provide paths instead of browser `File` objects, so keep
/// the same size checks as the base64 transport before handing bytes to the
/// package validator.
fn read_plugin_package_path(package_path: &str) -> Result<Vec<u8>, String> {
    let path = Path::new(package_path);
    if !path.is_absolute() {
        return Err("插件包路径必须是绝对路径。".into());
    }
    if !path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("qplugin"))
    {
        return Err("请选择 .qplugin 插件包。".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Inspect the selected file itself, without following a replacement
        // symlink between a path check and the open. Keep writers out while
        // this handle is read; install still checks the inspected hash again.
        options.custom_flags(0x00200000).share_mode(1);
    }
    let file = options.open(path).map_err(error)?;
    let metadata = file.metadata().map_err(error)?;
    #[cfg(windows)]
    let reparse_point = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let reparse_point = fs::symlink_metadata(path)
        .map_err(error)?
        .file_type()
        .is_symlink();
    if !metadata.is_file() || reparse_point {
        return Err("拖入的插件包不是普通文件。".into());
    }
    if metadata.len() > plugin::MAX_PACKAGE_BYTES as u64 {
        return Err("插件包必须小于 256 MiB。".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(plugin::MAX_PACKAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() > plugin::MAX_PACKAGE_BYTES {
        return Err("插件包必须小于 256 MiB。".into());
    }
    Ok(bytes)
}

fn plugin_package_bytes(
    package_base64: Option<String>,
    package_path: Option<String>,
) -> Result<Vec<u8>, String> {
    match (package_base64, package_path) {
        (Some(encoded), None) => decode_plugin_package(&encoded),
        (None, Some(path)) => read_plugin_package_path(&path),
        (Some(_), Some(_)) => Err("插件包来源参数不能同时提供。".into()),
        (None, None) => Err("缺少插件包。".into()),
    }
}

#[tauri::command]
fn inspect_plugin(
    window: WebviewWindow,
    state: State<AppState>,
    package_base64: Option<String>,
    package_path: Option<String>,
) -> Result<plugin::InspectedPackage, String> {
    host(&window)?;
    let bytes = plugin_package_bytes(package_base64, package_path)?;
    let mut inspected = plugin::inspect(&bytes, env!("CARGO_PKG_VERSION"))?;
    require_packaged_plugin_operation(window.app_handle(), &inspected.manifest.id)?;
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
async fn install_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    package_base64: Option<String>,
    package_path: Option<String>,
    expected_hash: String,
    granted_permissions: Vec<String>,
    allow_downgrade: Option<bool>,
    dev_reinstall: Option<bool>,
    reset_data: Option<bool>,
) -> Result<plugin::PluginDescriptor, String> {
    host(&window)?;
    let bytes = plugin_package_bytes(package_base64, package_path)?;
    install_plugin_bytes(
        app,
        &bytes,
        expected_hash,
        granted_permissions,
        allow_downgrade,
        dev_reinstall,
        reset_data,
        None,
        false,
    )
    .await
}

pub(crate) async fn install_plugin_bytes(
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
    let _installation = state.plugin_install_lock.lock().await;
    let package = plugin::validate_package(bytes, env!("CARGO_PKG_VERSION"))?;
    if package.package_hash != expected_hash {
        return Err("插件包在检查后发生变化，请重新检查。".into());
    }
    require_packaged_plugin_operation(&app, &package.manifest.id)?;
    // Keep this legacy argument for command compatibility. Capabilities are
    // declared by the package and shown in the descriptor; installation does
    // not gate them on an approval list.
    let _ = granted_permissions;
    let (previous, previous_source) = {
        let database = state.database.lock().map_err(error)?;
        let previous = database.plugin(&package.manifest.id)?;
        let previous_source = database.plugin_sources()?.remove(&package.manifest.id);
        if let Some(url) = repository_url {
            let candidate = repository_commands::cached_candidate(
                &database,
                url,
                &package.manifest.id,
                &expected_hash,
            )?;
            if candidate.manifest.version != package.manifest.version {
                return Err("仓库插件版本与检查结果不一致，请重新检查。".into());
            }
            if repository_commands::requires_source_confirmation(
                previous.is_some(),
                previous_source.as_deref(),
                url,
            ) && !confirm_source_change
            {
                return Err("请先确认将此插件的更新来源关联到所选仓库。".into());
            }
        }
        (previous, previous_source)
    };
    let associating_same_package = repository_url.is_some_and(|url| {
        previous_source.as_deref() != Some(url)
            && confirm_source_change
            && previous
                .as_ref()
                .is_some_and(|row| row.package_hash == package.package_hash)
    });
    if !associating_same_package {
        plugin_install::compare_version(
            previous.as_ref(),
            &package,
            allow_downgrade.unwrap_or(false),
            dev_reinstall.unwrap_or(false),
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
    let mutation = state
        .plugin_runtime
        .begin_mutation(&package.manifest.id)
        .await?;
    revoke_plugin_sessions(&app, &package.manifest.id).await?;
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
            if enabled
                && previous.as_ref().is_some_and(|row| {
                    serde_json::from_str::<plugin::ManifestV1>(&row.manifest)
                        .is_ok_and(|manifest| manifest.persistent())
                })
            {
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
        if enabled
            && previous.as_ref().is_some_and(|row| {
                serde_json::from_str::<plugin::ManifestV1>(&row.manifest)
                    .is_ok_and(|manifest| manifest.persistent())
            })
        {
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
    packaged_plugin_descriptors(&database, &state.plugin_directory, |plugin_id| {
        dev::projects::is_development_plugin(window.app_handle(), plugin_id)
    })
}

fn packaged_plugin_descriptors(
    database: &storage::Database,
    plugin_directory: &Path,
    is_development_project: impl Fn(&str) -> bool,
) -> Result<Vec<plugin::PluginDescriptor>, String> {
    Ok(installed_plugins(database, plugin_directory)?
        .into_iter()
        .filter(|plugin| !is_development_project(&plugin.manifest.id))
        .map(|plugin| plugin.descriptor)
        .collect())
}

fn require_packaged_plugin_operation(
    app: &tauri::AppHandle,
    plugin_id: &str,
) -> Result<(), String> {
    if dev::projects::is_development_plugin(app, plugin_id) {
        return Err("此插件已登记为本地开发项目，请在开发者中心管理。安装正式插件包前，请先移除开发登记；移除登记会保留源码和插件数据。".into());
    }
    Ok(())
}

#[tauri::command]
async fn set_plugin_enabled(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    enabled: bool,
) -> Result<(), String> {
    host(&window)?;
    let state = app.state::<AppState>();
    let _installation = state.plugin_install_lock.lock().await;
    require_packaged_plugin_operation(&app, &plugin_id)?;
    let mutation = state.plugin_runtime.begin_mutation(&plugin_id).await?;
    if !enabled {
        app.state::<AppState>()
            .database
            .lock()
            .map_err(error)?
            .set_plugin_enabled(&plugin_id, false)?;
        revoke_plugin_sessions(&app, &plugin_id).await?;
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
    let state = app.state::<AppState>();
    let _installation = state
        .plugin_install_lock
        .try_lock()
        .map_err(|_| "插件管理正在处理其他操作，请稍后重试。".to_string())?;
    require_packaged_plugin_operation(&app, &plugin_id)?;
    // Retain the command for older clients, but make it an idempotent
    // compatibility operation. The stored capability list always comes from
    // the installed manifest and cannot be used to revoke runtime access.
    let _ = granted_permissions;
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
async fn uninstall_plugin(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
) -> Result<(), String> {
    host(&window)?;
    if !plugin::valid_plugin_id(&plugin_id) {
        return Err("插件 ID 无效。".into());
    }
    let state = app.state::<AppState>();
    let _installation = state.plugin_install_lock.lock().await;
    require_packaged_plugin_operation(&app, &plugin_id)?;
    let _mutation = state.plugin_runtime.begin_mutation(&plugin_id).await?;
    // Stop runtime and UI sessions before moving the package directory. A
    // backend may still hold files or create resources under its install root.
    revoke_plugin_sessions(&app, &plugin_id).await?;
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

#[tauri::command]
fn match_plugin_context(
    window: WebviewWindow,
    state: State<AppState>,
    context: plugin_context::Input,
) -> Result<Vec<Entry>, String> {
    host(&window)?;
    let prepared = plugin_context::prepare(&state, window.label(), &context)?;
    let database = state.database.lock().map_err(error)?;
    let mut candidates = plugin::accepting_commands(
        &installed_plugins(&database, &state.plugin_directory)?,
        |accepts| prepared.matches(accepts),
    );
    database.apply_states(&mut candidates)?;
    candidates.retain(|entry| !entry.hidden);
    prepared.prepend_query_target(&mut candidates);
    Ok(candidates)
}

#[tauri::command]
async fn start_plugin_session(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<plugin::PluginLaunch, String> {
    start_plugin_session_from(app, window, input, PluginLaunchSource::Host).await
}

#[derive(Clone, Copy)]
pub(crate) enum PluginLaunchSource {
    Host,
    Plugin,
}

impl PluginLaunchSource {
    fn validate(self, command: &plugin::PluginCommand) -> Result<(), String> {
        if command.internal && !matches!(self, Self::Plugin) {
            return Err("内部子窗只能由插件打开。".into());
        }
        Ok(())
    }
}

pub(crate) async fn start_plugin_session_from(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: plugin::StartSessionInput,
    source: PluginLaunchSource,
) -> Result<plugin::PluginLaunch, String> {
    if window.label() != "main" {
        return Err("只能从主窗口启动插件。".into());
    }
    let launch = prepare_plugin_session_from(&app, &window, input, source)?;
    if launch.runtime.manifest.backend.is_some() {
        if let Err(message) = plugin_runtime::activate(
            &app,
            &launch.runtime.manifest.id,
            Some(launch.activation.clone()),
        )
        .await
        {
            let state = app.state::<AppState>();
            let session_id = &launch.activation.session_id;
            state
                .plugin_launches
                .lock()
                .map_err(error)?
                .remove(session_id);
            state
                .plugin_sessions
                .lock()
                .map_err(error)?
                .remove(session_id);
            plugin_platform::cleanup_session(&state, session_id);
            sync_launcher_window_level(&app);
            return Err(message);
        }
        dev::notify_runtime_ready(&app, &launch.activation.session_id);
    }
    let _ = app.emit("entries-changed", ());
    Ok(launch)
}

pub(crate) fn prepare_dev_plugin_session(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<plugin::PluginLaunch, String> {
    // The caller validates the current owner before replacing its session.
    prepare_plugin_session_for_window(app, window, input)
}

fn ensure_development_session_owner(
    sessions: &std::collections::HashMap<String, plugin::Session>,
    plugin_id: &str,
    owner_label: &str,
) -> Result<(), String> {
    if sessions
        .values()
        .any(|session| session.plugin_id == plugin_id && session.owner_label != owner_label)
    {
        return Err("此开发插件已在其他窗口运行，请先切换到已有界面。".into());
    }
    Ok(())
}

pub(crate) fn prepare_plugin_session_for_window(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<plugin::PluginLaunch, String> {
    prepare_plugin_session_from(app, window, input, PluginLaunchSource::Host)
}

fn prepare_plugin_session_from(
    app: &tauri::AppHandle,
    window: &WebviewWindow,
    input: plugin::StartSessionInput,
    source: PluginLaunchSource,
) -> Result<plugin::PluginLaunch, String> {
    if input.query.len() > 1024
        || !matches!(
            input.invocation.as_str(),
            "search" | "superPanel" | "shortcut"
        )
    {
        return Err("插件启动参数无效。".into());
    }
    if input.invocation == "superPanel" && input.context.is_none() {
        return Err("超级面板启动需要提供上下文。".into());
    }
    let state = app.state::<AppState>();
    let prepared_context = input
        .context
        .as_ref()
        .map(|context| plugin_context::prepare(&state, window.label(), context))
        .transpose()?;
    let development_project = dev::projects::project_for_plugin(app, &input.plugin_id);
    if development_project.is_some() {
        let sessions = state.plugin_sessions.lock().map_err(error)?;
        ensure_development_session_owner(&sessions, &input.plugin_id, window.label())?;
    }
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
    if let Some(context) = &prepared_context {
        let accepts = command.accepts.as_ref().ok_or("此命令不接受上下文。")?;
        if !context.matches(accepts) {
            return Err("此命令不接受当前上下文。".into());
        }
    }
    let mut entry = plugin::command_entries_with_internal(std::slice::from_ref(installed))
        .into_iter()
        .find(|entry| entry.id == format!("plugin:{}/{}", input.plugin_id, input.command_id))
        .ok_or("插件命令当前不可用。")?;
    database.apply_states(std::slice::from_mut(&mut entry))?;
    source.validate(command)?;
    if entry.hidden && !command.internal {
        return Err("此插件命令已在设置中隐藏。".into());
    }
    let runtime = match dev::projects::resolve_runtime(app, installed)? {
        Some(runtime) => runtime,
        None => plugin::load_runtime(installed, &state.plugin_directory)?,
    };
    drop(database);
    let permissions: HashSet<String> = installed
        .descriptor
        .granted_permissions
        .iter()
        .cloned()
        .collect();
    let counter = state.plugin_session_counter.fetch_add(1, Ordering::Relaxed);
    let session_id = plugin::make_session_id(counter);
    let context = if let Some(prepared) = prepared_context {
        let paths = input
            .context
            .as_ref()
            .map(|value| plugin_context::claim_paths(&state, window.label(), value))
            .transpose()?
            .flatten();
        let prepared = match (prepared, paths.as_deref()) {
            (plugin_context::Prepared::Files { .. }, Some(paths)) => input
                .context
                .as_ref()
                .ok_or("拖放上下文已结束。")?
                .prepare_files(paths, &state.plugin_host)?,
            (prepared, _) => prepared,
        };
        let accepts = command.accepts.as_ref().ok_or("此命令不接受上下文。")?;
        if !prepared.matches(accepts) {
            return Err("此命令不接受当前上下文。".into());
        }
        Some(prepared.materialize(
            &state,
            &session_id,
            &input.plugin_id,
            &installed.descriptor.package_hash,
        )?)
    } else {
        None
    };
    if let Err(message) = state
        .database
        .lock()
        .map_err(error)?
        .record_use(&format!("plugin:{}/{}", input.plugin_id, input.command_id))
    {
        plugin_context::discard(&state, &context);
        return Err(message);
    }
    let mut sessions = state.plugin_sessions.lock().map_err(error)?;
    if development_project.is_some() {
        ensure_development_session_owner(&sessions, &input.plugin_id, window.label())?;
    }
    sessions.insert(
        session_id.clone(),
        plugin::Session {
            plugin_id: input.plugin_id.clone(),
            command_id: input.command_id.clone(),
            granted_permissions: permissions,
            requests: std::collections::VecDeque::new(),
            request_sequence: Default::default(),
            ready: false,
            owner_label: window.label().to_owned(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        },
    );
    drop(sessions);
    sync_launcher_window_level(&app);
    let preferences = state.preferences.read().map_err(error)?.clone();
    let activation = plugin::Activation {
        session_id: session_id.clone(),
        activation_id: Some(plugin::make_session_id(
            state.plugin_session_counter.fetch_add(1, Ordering::Relaxed),
        )),
        command_id: input.command_id.clone(),
        invocation: input.invocation,
        query: input.query,
        context,
        theme: preferences.theme,
        accent_color: preferences.accent_color,
    };
    let mut runtime_url = format!(
        "http://127.0.0.1:{}/{}/{}",
        state.plugin_server_port, session_id, runtime.manifest.entry
    );
    if let Some(project) = &development_project {
        if project.mode == "server" {
            runtime_url = dev::server::start(
                app,
                &session_id,
                project
                    .development_entry
                    .as_deref()
                    .ok_or("开发服务地址为空。")?,
            )?;
        }
    }
    let mut launch = plugin::PluginLaunch {
        activation,
        runtime,
        runtime_url,
        granted_permissions: installed.descriptor.granted_permissions.clone(),
        view_state: None,
        development: None,
    };
    if let Some(project) = &development_project {
        launch = dev::bind_project_session(app, project, &launch, window.label())?;
    }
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
async fn focus_plugin_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    command_id: String,
    input: Option<plugin::StartSessionInput>,
) -> Result<bool, String> {
    focus_existing_plugin_window(app, window, plugin_id, command_id, input).await
}

pub(crate) async fn focus_existing_plugin_window(
    app: tauri::AppHandle,
    window: WebviewWindow,
    plugin_id: String,
    command_id: String,
    input: Option<plugin::StartSessionInput>,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("只能从主窗口查找插件窗口。".into());
    }
    if let Some(input) = &input {
        if input.plugin_id != plugin_id
            || input.command_id != command_id
            || input.query.len() > 1024
            || !matches!(
                input.invocation.as_str(),
                "search" | "superPanel" | "shortcut"
            )
            || input.invocation == "superPanel" && input.context.is_none()
        {
            return Err("插件启动参数无效。".into());
        }
    }
    let state = app.state::<AppState>();
    let _activation_guard = state.plugin_activation_lock.lock().await;
    let development_project = dev::projects::is_development_plugin(&app, &plugin_id);
    let (candidates, opening_session) = {
        let sessions = state.plugin_sessions.lock().map_err(error)?;
        let mut candidates = Vec::new();
        let mut opening_session = None;
        for (session_id, session) in sessions.iter() {
            if development_project && session.plugin_id == plugin_id {
                candidates.push((session_id.clone(), session.owner_label.clone()));
                if let Some(transfer) = &session.pending_transfer {
                    opening_session = Some(session_id.clone());
                    candidates.push((session_id.clone(), transfer.target_label.clone()));
                }
                continue;
            }
            if session.is_open_detached_tool(&plugin_id, &command_id) {
                if session.pending_transfer.is_some() {
                    opening_session = Some(session_id.clone());
                }
                candidates.push((session_id.clone(), format!("plugin-{session_id}")));
            }
        }
        (candidates, opening_session)
    };
    let selected = candidates
        .into_iter()
        .find(|(_, label)| app.get_webview_window(label).is_some());
    let (session_id, label) = if let Some((session_id, label)) = selected {
        (session_id, Some(label))
    } else if let Some(session_id) = opening_session {
        (session_id, None)
    } else {
        if let Some(input) = input {
            let detached = {
                let db = state.database.lock().map_err(error)?;
                installed_plugins(&db, &state.plugin_directory)?
                    .iter()
                    .any(|p| {
                        p.manifest.id == plugin_id
                            && desktop::detached(&app, &p.manifest, &command_id)
                    })
            };
            if detached {
                let launch = start_plugin_session(app.clone(), window.clone(), input).await?;
                desktop::launch(app.clone(), window, &launch).await?;
                return Ok(true);
            }
        }
        return Ok(false);
    };

    let mut activation_event = None;
    if let Some(input) = input {
        let mut launch = state
            .plugin_launches
            .lock()
            .map_err(error)?
            .get(&session_id)
            .cloned()
            .ok_or("插件启动数据已失效。")?;
        let command = launch
            .runtime
            .manifest
            .contributes
            .commands
            .iter()
            .find(|command| command.id == input.command_id)
            .ok_or("插件命令不存在。")?;
        if command
            .mode
            .is_some_and(|mode| mode != plugin::CommandMode::View)
        {
            return Ok(false);
        }
        let accepts = command.accepts.clone();
        let prepared_context = input
            .context
            .as_ref()
            .map(|context| plugin_context::prepare(&state, window.label(), context))
            .transpose()?;
        if let Some(prepared) = &prepared_context {
            let accepts = accepts.as_ref().ok_or("此命令不接受上下文。")?;
            if !prepared.matches(accepts) {
                return Err("此命令不接受当前上下文。".into());
            }
        }
        let context = if let Some(prepared) = prepared_context {
            let paths = input
                .context
                .as_ref()
                .map(|value| plugin_context::claim_paths(&state, window.label(), value))
                .transpose()?
                .flatten();
            let prepared = match (prepared, paths.as_deref()) {
                (plugin_context::Prepared::Files { .. }, Some(paths)) => input
                    .context
                    .as_ref()
                    .ok_or("拖放上下文已结束。")?
                    .prepare_files(paths, &state.plugin_host)?,
                (prepared, _) => prepared,
            };
            let accepts = accepts.as_ref().ok_or("此命令不接受上下文。")?;
            if !prepared.matches(accepts) {
                return Err("此命令不接受当前上下文。".into());
            }
            Some(prepared.materialize(
                &state,
                &session_id,
                &plugin_id,
                &launch.runtime.package_hash,
            )?)
        } else {
            None
        };
        let preferences = state.preferences.read().map_err(error)?.clone();
        let activation = plugin::Activation {
            session_id: session_id.clone(),
            activation_id: Some(plugin::make_session_id(
                state.plugin_session_counter.fetch_add(1, Ordering::Relaxed),
            )),
            command_id: input.command_id.clone(),
            invocation: input.invocation,
            query: input.query,
            context,
            theme: preferences.theme,
            accent_color: preferences.accent_color,
        };
        if let Err(message) = state
            .database
            .lock()
            .map_err(error)?
            .record_use(&format!("plugin:{plugin_id}/{command_id}"))
        {
            plugin_context::discard(&state, &activation.context);
            return Err(message);
        }
        let previous_activation = launch.activation.clone();
        launch.activation = activation.clone();
        state
            .plugin_launches
            .lock()
            .map_err(error)?
            .insert(session_id.clone(), launch.clone());
        if let Some(session) = state
            .plugin_sessions
            .lock()
            .map_err(error)?
            .get_mut(&session_id)
        {
            session.command_id = command_id.clone();
        }
        if launch.runtime.manifest.backend.is_some() {
            if let Err(message) =
                plugin_runtime::activate(&app, &plugin_id, Some(activation.clone())).await
            {
                if let Some(launch) = state
                    .plugin_launches
                    .lock()
                    .map_err(error)?
                    .get_mut(&session_id)
                {
                    launch.activation = previous_activation.clone();
                }
                plugin_context::discard(&state, &activation.context);
                return Err(message);
            }
        }
        plugin_context::discard(&state, &previous_activation.context);
        activation_event = Some(activation);
    } else {
        state
            .database
            .lock()
            .map_err(error)?
            .record_use(&format!("plugin:{plugin_id}/{command_id}"))?;
    }

    if let Some(label) = label {
        let existing = app.get_webview_window(&label).ok_or("插件窗口已关闭。")?;
        if let Some(activation) = activation_event {
            let _ = existing.emit("plugin-reactivated", activation);
        }
        // A pending target shows itself only after its handshake has succeeded.
        if state
            .plugin_sessions
            .lock()
            .map_err(error)?
            .get(&session_id)
            .is_some_and(|session| {
                session
                    .pending_transfer
                    .as_ref()
                    .is_some_and(|target| target.target_label == label)
            })
        {
            return Ok(true);
        }
        existing.show().map_err(error)?;
        let _ = existing.unminimize();
        plugin_platform::set_window_activity(&state, &label, false);
        existing.set_focus().map_err(error)?;
        if label != "main" {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.emit("launcher-hidden", ());
                plugin_platform::set_window_activity(&state, "main", true);
                let _ = main.hide();
            }
        }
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
    let options = state
        .plugin_launches
        .lock()
        .map_err(error)?
        .get(&session_id)
        .ok_or("插件启动上下文已结束。")?
        .runtime
        .manifest
        .window
        .clone()
        .unwrap_or_default();
    options.validate()?;
    let shadow_mode = ShadowMode::current();
    let explicit_transparency = options.transparent;
    let options = options.resolve();
    let transparent =
        shadow_mode.plugin_transparency(explicit_transparency, options.transparent, options.shadow);
    let (requested, saved_position) = {
        let database = state.database.lock().map_err(error)?;
        (
            database.plugin_window_size(&plugin_id),
            database.plugin_window_position(&plugin_id),
        )
    };
    let monitor = window
        .current_monitor()
        .map_err(error)?
        .or(app.primary_monitor().map_err(error)?);
    let available = if let Some(monitor) = monitor {
        let work_area = monitor.work_area();
        let scale = monitor.scale_factor();
        Some((
            work_area.size.width as f64 / scale - 24.0,
            work_area.size.height as f64 / scale - 24.0,
        ))
    } else {
        None
    };
    let (width, height) = plugin_window::initial_size(options, requested, available);
    let plugin_data_directory = if let Some(directory) = state.webview_directory.as_ref() {
        let directory = directory.join("plugins");
        std::fs::create_dir_all(&directory).map_err(error)?;
        Some(directory)
    } else {
        None
    };
    let (generation, launch) = begin_plugin_transfer(
        &state,
        &session_id,
        window.label(),
        label.clone(),
        view_state,
    )?;
    // A cancelled target may be recreated for the same live session.
    state
        .plugin_closing_windows
        .lock()
        .map_err(error)?
        .remove(&label);
    let title = plugin_command_title(&launch);
    let icon = launch.runtime.icon.as_deref().and_then(plugin_window_icon);
    let mut plugin_window_builder = WebviewWindowBuilder::new(
        &app,
        label,
        WebviewUrl::App(format!("index.html?pluginSession={session_id}").into()),
    );
    if let Some(directory) = plugin_data_directory {
        plugin_window_builder = plugin_window_builder.data_directory(directory);
    }
    let plugin_window = match plugin_window_builder
        .title(title)
        .inner_size(width, height)
        .min_inner_size(options.min_width, options.min_height)
        .max_inner_size(options.max_width, options.max_height)
        .resizable(options.resizable)
        .maximizable(options.maximizable)
        .decorations(false)
        // Native shadows stay outside the client area; custom frames opt in.
        .transparent(transparent)
        .background_color(tauri::webview::Color(
            0,
            0,
            0,
            if transparent { 0 } else { 255 },
        ))
        .shadow(options.shadow && shadow_mode.tauri_shadow())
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
    if options.shadow {
        shadow_mode.apply(&plugin_window);
    }
    if options.position == plugin_window::PositionPolicy::Remember {
        if let Some((x, y)) = saved_position {
            // A removed monitor must never strand a restored window offscreen.
            let visible = app
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .any(|monitor| {
                    let area = monitor.work_area();
                    let right = area.position.x as i64 + area.size.width as i64;
                    let bottom = area.position.y as i64 + area.size.height as i64;
                    x as i64 + 64 > area.position.x as i64
                        && y as i64 + 32 > area.position.y as i64
                        && (x as i64) < right - 32
                        && (y as i64) < bottom - 32
                });
            if visible {
                let _ = plugin_window.set_position(PhysicalPosition::new(x, y));
            }
        }
    }
    if let Some(icon) = icon {
        // The browser header can render SVG too; native window icons use the
        // decodable raster artwork when available and otherwise keep Qtools' icon.
        let _ = plugin_window.set_icon(icon);
    }
    desktop::initialize(&plugin_window, &launch.runtime.manifest);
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
    dev::view_ready(app, &session_id, window.label());
    desktop::ready(&window, &session_id);
    if previous_owner.as_deref() == Some("main") && window.label() != "main" {
        let _ = app.emit_to("main", "plugin-detached", &session_id);
        let handle = app.clone();
        let target_label = window.label().to_owned();
        // A different plugin may have opened in main while this target loaded.
        // Check current ownership immediately before applying native visibility.
        let _ = app.run_on_main_thread(move || {
            let should_hide = handle
                .state::<AppState>()
                .plugin_sessions
                .lock()
                .map(|sessions| {
                    should_hide_launcher_after_transfer(Some("main"), &target_label, &sessions)
                })
                .unwrap_or(false);
            if should_hide {
                if let Some(main) = handle.get_webview_window("main") {
                    let _ = main.hide();
                }
            }
        });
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
    dev::view_closed(window.app_handle(), &session_id);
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
    let shortcut_change = state.plugin_shortcuts.begin_change()?;
    let mut current = state.preferences.write().map_err(error)?;
    let search_changed = current.file_search_enabled != preferences.file_search_enabled
        || current.pinyin != preferences.pinyin;
    let shortcut: Shortcut = preferences
        .hotkey
        .parse()
        .map_err(|_| "快捷键无效，请使用如 Alt+Space 的组合")?;
    let changed_key = current
        .hotkey
        .parse::<Shortcut>()
        .map(|key| key.id() != shortcut.id())
        .unwrap_or(true);
    if changed_key {
        shortcut_change.check_host(&shortcut)?;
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
    drop(shortcut_change);
    plugin_shortcuts::refresh(&app)?;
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
    height: Option<f64>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("窗口身份不匹配".into());
    }
    if state.frontend_ready.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    #[cfg(debug_assertions)]
    eprintln!("Qtools startup: frontend ready");
    if let Some(height) = height {
        if let Err(message) = resize_main(app.clone(), window, height) {
            eprintln!("Qtools 主窗口初始测高失败：{message}");
        }
    }
    if !std::env::args().any(|arg| arg == "--background") {
        show_launcher(&app)?;
    }
    Ok(())
}
#[tauri::command]
fn resize_main(app: tauri::AppHandle, window: WebviewWindow, height: f64) -> Result<(), String> {
    if window.label() != "main" || !height.is_finite() {
        return Err("窗口参数无效".into());
    }
    #[cfg(windows)]
    if window_frame::launcher_is_resizing() {
        return Ok(());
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
    let requested_height = height.clamp(LAUNCHER_MIN_HEIGHT, max.max(LAUNCHER_MIN_HEIGHT));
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
        let mut settings_builder = WebviewWindowBuilder::new(
            &app,
            "settings",
            WebviewUrl::App("index.html?settings".into()),
        );
        if let Some(directory) = app.state::<AppState>().webview_directory.as_ref() {
            let directory = directory.join("settings");
            std::fs::create_dir_all(&directory).map_err(error)?;
            settings_builder = settings_builder.data_directory(directory);
        }
        let shadow_mode = ShadowMode::current();
        let settings = settings_builder
            .title("Qtools 设置")
            .inner_size(width, height)
            .min_inner_size(680.0, 500.0)
            .decorations(false)
            // The shared frontend frame fills the client area inside the native shadow.
            .transparent(shadow_mode.transparent_host())
            .shadow(shadow_mode.tauri_shadow())
            .visible(false)
            .center()
            .build()
            .map_err(error)?;
        shadow_mode.apply(&settings);
        settings.show().map_err(error)?;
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
    let install_root = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_owned));
    if let Some(root) = install_root.as_ref() {
        if let Err(message) = update::startup_preflight(root) {
            eprintln!("Qtools 更新恢复失败：{message}");
            return;
        }
    }
    let builder = tauri::Builder::default();
    // Explicit profile roots support isolated desktop verification and
    // portable deployments without touching the default user profile.
    let explicit_data_directory = std::env::var_os("QTOOLS_DATA_DIR")
        .filter(|directory| !directory.is_empty())
        .map(PathBuf::from);
    let portable_directory = explicit_data_directory
        .is_none()
        .then(|| {
            let executable = std::env::current_exe().ok()?;
            let directory = executable.parent()?;
            directory
                .join(".qtools-portable")
                .is_file()
                .then(|| directory.to_owned())
        })
        .flatten();
    let portable_migration = portable_directory.clone();
    let data_directory = explicit_data_directory.or_else(|| {
        portable_directory
            .clone()
            .map(|directory| directory.join("data"))
    });
    #[cfg(debug_assertions)]
    let data_directory = data_directory.or_else(|| {
        std::env::var_os("QTOOLS_TEST_DATA_DIR")
            .filter(|directory| !directory.is_empty())
            .map(PathBuf::from)
    });
    let webview_directory = data_directory
        .as_ref()
        .map(|directory| directory.join("webview"));
    if let Some(directory) = webview_directory.as_ref() {
        if let Err(error) = std::fs::create_dir_all(directory) {
            eprintln!(
                "Qtools could not create the WebView data directory {}: {error}",
                directory.display()
            );
            return;
        }
    }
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
    let mut context = tauri::generate_context!();
    let shadow_mode = ShadowMode::current();
    let mut isolated_main = None;
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        main.shadow = shadow_mode.tauri_shadow();
        main.transparent = shadow_mode.transparent_host();
        if webview_directory.is_some() {
            main.create = false;
            isolated_main = Some(main.clone());
        }
    }
    let app = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        if let Some(state) = app.try_state::<AppState>() {
                            if let Some(binding) = state.plugin_shortcuts.target(shortcut) {
                                plugin_commands::dispatch_shortcut(app.clone(), binding);
                            } else if state.preferences.read().ok().is_some_and(|preferences| {
                                preferences.hotkey.parse::<Shortcut>().is_ok_and(|host| host.id() == shortcut.id())
                            }) {
                                toggle_launcher(app);
                            }
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            if let Some(main) = isolated_main.as_ref() {
                let mut window = WebviewWindowBuilder::from_config(app, main)?;
                if let Some(directory) = webview_directory.as_ref() {
                    window = window.data_directory(directory.clone());
                }
                window.build()?;
            }
            if let Some(main) = app.get_webview_window("main") {
                shadow_mode.apply(&main);
                #[cfg(windows)]
                window_frame::watch_launcher_resize(&main);
            }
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
            std::fs::create_dir_all(&cache_directory)?;
            update::confirm_pending_sequence(
                &directory,
                &cache_directory,
                env!("CARGO_PKG_VERSION"),
            )
            .map_err(std::io::Error::other)?;
            std::fs::create_dir_all(&icon_directory)?;
            std::fs::create_dir_all(&plugin_directory)?;
            app.asset_protocol_scope()
                .allow_directory(&icon_directory, true)?;
            let (plugin_listener, plugin_server_port) =
                bind_plugin_asset_server().map_err(std::io::Error::other)?;
            let mut database = storage::Database::open(&directory.join("qtools.db"))?;
            if let Some(portable_directory) = portable_migration.as_ref() {
                let old_data = app.path().app_data_dir()?;
                let old_cache = app.path().app_cache_dir()?;
                let migrated = migrate_portable_profile(
                    &old_data,
                    &old_cache,
                    &directory,
                    &cache_directory,
                    &mut database,
                )?;
                if migrated {
                    eprintln!("Qtools migrated the existing user profile into the portable data directory: {}", portable_directory.display());
                }
            }
            plugin_install::recover(&plugin_directory, &database)?;
            let main_window_size_saved = if let Some(main) = app.get_webview_window("main") {
                restore_launcher_size(&main, &database)?
            } else {
                false
            };
            let mut reserved_roots = vec![directory.clone(), cache_directory.clone()];
            if let Some(parent) = std::env::current_exe()?.parent() {
                reserved_roots.push(parent.to_owned());
            }
            let plugin_host =
                plugin_host::PluginHost::new(directory.join("plugin-host"), reserved_roots)
                    .map_err(std::io::Error::other)?;
            let preferences = database.preferences();
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: loading application entries");
            let mut entries = database.entries().unwrap_or_default();
            entries.extend(plugin::command_entries(&installed_plugins(
                &database,
                &plugin_directory,
            )?));
            database.apply_states(&mut entries)?;
            let count = entries.iter().filter(|entry| entry.kind == "app").count();
            let install_lease = install_root
                .as_ref()
                .map(|root| update::acquire_install_lease(root))
                .transpose()
                .map_err(std::io::Error::other)?;
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: registering application state");
            app.manage(desktop::Desktop::default());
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
                main_window_size_saved: AtomicBool::new(main_window_size_saved),
                exit_pending: Mutex::new(None),
                icon_directory,
                plugin_directory: plugin_directory.clone(),
                plugin_server_port,
                plugin_sessions: Mutex::new(std::collections::HashMap::new()),
                plugin_launches: Mutex::new(std::collections::HashMap::new()),
                plugin_activation_lock: tokio::sync::Mutex::new(()),
                plugin_closing_windows: Mutex::new(HashSet::new()),
                plugin_window_frames: Mutex::new(std::collections::HashMap::new()),
                plugin_file_drops: Mutex::new(plugin_file_drop::NativeDrops::default()),
                plugin_session_counter: AtomicU64::new(1),
                plugin_host,
                plugin_runtime: plugin_runtime::PluginRuntimeManager::new(),
                plugin_search_results: plugin_search::Results::default(),
                plugin_shortcuts: plugin_shortcuts::Shortcuts::default(),
                plugin_context: Mutex::new(std::collections::HashMap::new()),
                plugin_install_lock: tokio::sync::Mutex::new(()),
                plugin_repository_directory,
                plugin_repository_jobs: plugin_repository::Jobs::default(),
                plugin_repository_refreshes: Mutex::new(HashSet::new()),
                data_directory: directory.clone(),
                cache_directory: cache_directory.clone(),
                webview_directory: webview_directory.clone(),
                install_lease: Mutex::new(install_lease),
                install_root: install_root.clone().unwrap_or_else(|| directory.clone()),
            });
            let distribution = if portable_directory.is_some() { update::DistributionKind::Portable } else { update::DistributionKind::Nsis };
            update::setup(app.handle(), update::UpdateConfig {
                current_version: env!("CARGO_PKG_VERSION").into(),
                distribution,
                profile_directory: directory.clone(),
                cache_directory: cache_directory.clone(),
                executable: std::env::current_exe()?,
                development: false,
            });
            dev::projects::setup(app.handle()).map_err(std::io::Error::other)?;
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: publishing application index");
            publish_index(app.handle()).map_err(std::io::Error::other)?;
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: completing update startup");
            if let Some(root) = install_root.as_ref() {
                update::complete_portable_startup(app.handle(), root, env!("CARGO_PKG_VERSION"))
                    .map_err(std::io::Error::other)?;
            }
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
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: creating system tray");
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
            desktop::load(app.handle());
            let restore=desktop::running_menu(app.handle())?;
            let menu = Menu::with_items(app, &[&open, &settings, &refresh,&restore, &exit])?;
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
                    key => desktop::menu(app,key)
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            install_drop::setup(app.handle());
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: restoring persistent backends");
            // Restore enabled persistent backends after the application state,
            // asset server, and plugin host are fully initialized.
            plugin_runtime::restore_persistent(app.handle());
            start_index(app.handle().clone());
            #[cfg(debug_assertions)]
            eprintln!("Qtools startup: setup complete");
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(600));
                start_index(handle.clone());
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(event) = event {
                plugin_file_drop::on_native_drag(window.app_handle(), window.label(), event);
            }
            if let tauri::WindowEvent::Destroyed = event {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    if let Ok(mut drops) = state.plugin_file_drops.lock() { drops.clear_window(window.label()); }
                    desktop::destroyed(window);
                    if let Ok(mut frames) = state.plugin_window_frames.lock() { frames.remove(window.label()); }
                }
            }
            if window.label() == "settings" {
                if let tauri::WindowEvent::Resized(size) = event {
                    remember_host_window_size(window, *size);
                }
            }
            if window.label().starts_with("plugin-") {
                if matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)) {
                    plugin_window::remember_geometry(window);
                }
                if matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. }) {
                    if !matches!(event,tauri::WindowEvent::Moved(_)){desktop::resize(window);}
                    plugin_window::emit_state_changed(window);
                }
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if desktop::intercept(window){return;}
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        if let Ok(mut closing) = state.plugin_closing_windows.lock() {
                            closing.insert(window.label().to_owned());
                        }
                        // A final close can arrive before the last native resize event is
                        // delivered. Capture the current logical size while the session
                        // identity is still available so reopening the same plugin restores it.
                        let plugin_id = state.plugin_sessions.lock().ok().and_then(|sessions| {
                            sessions
                                .values()
                                .find(|session| session.can_load_window(window.label()))
                                .map(|session| session.plugin_id.clone())
                        });
                        plugin_window::remember_geometry(window);
                        let mut ended_session = None;
                        let mut cancelled_transfer = None;
                        let mut pending_target = None;
                        if let Ok(mut sessions) = state.plugin_sessions.lock() {
                            if let Some(session_id) = session_id_for_window(&sessions, window.label()) {
                                if let Some(session) = sessions.get(&session_id) {
                                    if session.owns_window(window.label()) {
                                        pending_target = session
                                            .pending_transfer
                                            .as_ref()
                                            .map(|transfer| (session_id.clone(), transfer.target_label.clone()));
                                        ended_session = Some(session_id.clone());
                                    } else if let Some(transfer) = &session.pending_transfer {
                                        if transfer.target_label == window.label() {
                                            cancelled_transfer = Some((session_id.clone(), transfer.generation));
                                        }
                                    }
                                }
                                if ended_session.is_some() {
                                    sessions.remove(&session_id);
                                }
                            }
                        }
                        if let Some(session_id) = ended_session {
                            dev::view_closed(window.app_handle(), &session_id);
                            sync_launcher_window_level(window.app_handle());
                            plugin_platform::cleanup_session(&state, &session_id);
                            if let Ok(mut launches) = state.plugin_launches.lock() {
                                launches.remove(&session_id);
                            }
                            if let Some(plugin_id) = plugin_id.as_deref() {
                                dev::projects::stop_closed_project_runtime(
                                    window.app_handle(),
                                    plugin_id,
                                );
                            }
                        }
                        if let Some((session_id, target_label)) = pending_target {
                            let _ = window.app_handle().emit_to(
                                target_label.as_str(),
                                "plugin-transfer-cancelled",
                                &session_id,
                            );
                            if let Some(target) = window.app_handle().get_webview_window(&target_label) {
                                let _ = target.destroy();
                            }
                        }
                        if let Some((session_id, generation)) = cancelled_transfer {
                            let _ = rollback_plugin_transfer(
                                window.app_handle(),
                                &session_id,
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
            plugin_search::query_plugin_search,
            plugin_search::execute_plugin_search_result,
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
            plugin_shortcuts::list_plugin_shortcuts,
            plugin_shortcuts::set_plugin_shortcut,
            plugin_commands::execute_plugin_command,
            match_plugin_context,
            start_plugin_session,
            desktop::desktop_control,
            focus_plugin_window,
            open_plugin_window,
            cancel_plugin_transfer,
            get_plugin_session_launch,
            plugin_window::get_plugin_window_state,
            plugin_window::set_plugin_window_frame,
            plugin_file_drop::resolve_plugin_file_drop,
            plugin_file_drop::describe_launcher_context,
            plugin_file_drop::read_launcher_clipboard_files,
            cancel_plugin_session,
            plugin_session_ready,
            end_plugin_session,
            dev::dev_status,
            dev::dev_control,
            dev::dev_bridge_reply,
            dev::projects::dev_list_projects,
            dev::projects::dev_import_project,
            dev::projects::dev_create_project,
            dev::projects::dev_run_project,
            dev::projects::dev_open_project,
            dev::projects::dev_remove_project,
            dev::projects::dev_update_project,
            dev::projects::dev_stop_project,
            dev::projects::dev_project_logs,
            dev::projects::dev_open_project_directory,
            dev::projects::dev_choose_project_directory,
            dev::projects::dev_open_devtools,
            dev::projects::dev_pack_project,
            update::get_update_status,
            update::check_for_updates,
            update::download_update,
            update::cancel_update,
            update::ignore_update,
            update::install_update,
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
            install_drop::take_install_drop,
            quit,
            quit_flushed
        ])
        .build(context)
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
mod packaged_plugin_management_tests {
    use super::{installed_plugins, packaged_plugin_descriptors, plugin, storage};

    #[test]
    fn development_projects_remain_searchable_and_keep_data_outside_the_package_list() {
        let directory = tempfile::tempdir().unwrap();
        let database = storage::Database::open(std::path::Path::new(":memory:")).unwrap();
        let development_id = "dev.example.local-project";
        let packaged_id = "dev.example.installed-package";
        for id in [development_id, packaged_id] {
            let manifest = serde_json::json!({
                "manifestVersion": 3,
                "id": id,
                "name": id,
                "version": "0.1.0",
                "engines": { "qtools": "*" },
                "entry": "index.html",
                "contributes": { "commands": [{
                    "id": "main", "title": id, "keywords": ["example"]
                }] }
            });
            database
                .install_plugin(id, &manifest.to_string(), &format!("hash-{id}"), &[])
                .unwrap();
        }
        database
            .plugin_storage_set(development_id, "preference", "saved")
            .unwrap();
        database
            .backup_plugin_data(development_id, "0.1.0")
            .unwrap();

        let visible =
            packaged_plugin_descriptors(&database, directory.path(), |id| id == development_id)
                .unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, packaged_id);

        let installed = installed_plugins(&database, directory.path()).unwrap();
        let entries = plugin::command_entries(&installed);
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|entry| entry.id == format!("plugin:{development_id}/main")));
        assert!(database.plugin(development_id).unwrap().is_some());
        assert_eq!(
            database
                .plugin_storage_get(development_id, "preference")
                .unwrap()
                .as_deref(),
            Some("saved")
        );
        assert_eq!(
            database.plugin_data_backups(development_id).unwrap().len(),
            1
        );
    }
}

#[cfg(test)]
mod development_project_session_tests {
    use super::{ensure_development_session_owner, plugin, session_id_for_window};
    use std::collections::{HashMap, HashSet, VecDeque};

    fn session(plugin_id: &str, owner: &str, command_id: &str) -> plugin::Session {
        plugin::Session {
            plugin_id: plugin_id.into(),
            command_id: command_id.into(),
            granted_permissions: HashSet::new(),
            requests: VecDeque::new(),
            request_sequence: Default::default(),
            ready: true,
            owner_label: owner.into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        }
    }

    #[test]
    fn another_window_cannot_create_a_second_view_for_any_development_command() {
        let id = "dev.example.source";
        let mut sessions =
            HashMap::from([("settings-session".into(), session(id, "settings", "main"))]);
        assert!(ensure_development_session_owner(&sessions, id, "settings").is_ok());
        assert!(ensure_development_session_owner(&sessions, id, "main").is_err());
        assert!(ensure_development_session_owner(&sessions, "dev.example.other", "main").is_ok());

        sessions.clear();
        sessions.insert("main-session".into(), session(id, "main", "other-command"));
        assert!(ensure_development_session_owner(&sessions, id, "settings").is_err());
        assert!(ensure_development_session_owner(&sessions, id, "main").is_ok());
    }

    #[test]
    fn reloaded_detached_window_resolves_its_current_session() {
        let sessions = HashMap::from([
            (
                "replacement-session".into(),
                session("dev.example.source", "plugin-original-session", "main"),
            ),
            (
                "other-session".into(),
                session("dev.example.other", "plugin-other-session", "main"),
            ),
        ]);
        assert_eq!(
            session_id_for_window(&sessions, "plugin-original-session").as_deref(),
            Some("replacement-session")
        );
        assert_eq!(
            session_id_for_window(&sessions, "plugin-other-session").as_deref(),
            Some("other-session")
        );
        assert!(session_id_for_window(&sessions, "plugin-replacement-session").is_none());
    }

    #[test]
    fn pending_detached_target_resolves_before_the_transfer_is_committed() {
        let mut current = session("dev.example.source", "main", "main");
        current
            .begin_transfer("main", "plugin-target".into(), None)
            .unwrap();
        let sessions = HashMap::from([("session".into(), current)]);
        assert_eq!(
            session_id_for_window(&sessions, "plugin-target").as_deref(),
            Some("session")
        );
        assert_eq!(
            session_id_for_window(&sessions, "main").as_deref(),
            Some("session")
        );
    }
}

#[cfg(test)]
mod launcher_visibility_tests {
    use super::{
        launcher_is_always_on_top, plugin, should_hide_launcher_after_transfer,
        should_hide_launcher_on_blur,
    };
    use std::collections::{HashMap, HashSet, VecDeque};

    fn embedded_session() -> plugin::Session {
        plugin::Session {
            plugin_id: "dev.example.tool".into(),
            command_id: "convert".into(),
            granted_permissions: HashSet::new(),
            requests: VecDeque::new(),
            request_sequence: Default::default(),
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
    fn a_delayed_detach_cannot_hide_a_new_embedded_view() {
        let mut first = embedded_session();
        first.mark_ready("main").unwrap();
        first
            .begin_transfer("main", "plugin-first".into(), None)
            .unwrap();
        let mut sessions = HashMap::from([
            ("first".into(), first),
            ("replacement".into(), embedded_session()),
        ]);
        sessions
            .get_mut("first")
            .unwrap()
            .mark_ready("plugin-first")
            .unwrap();
        assert!(!should_hide_launcher_after_transfer(
            Some("main"),
            "plugin-first",
            &sessions,
        ));
        sessions
            .get_mut("replacement")
            .unwrap()
            .mark_ready("main")
            .unwrap();
        assert!(!should_hide_launcher_after_transfer(
            Some("main"),
            "plugin-first",
            &sessions,
        ));
        sessions.remove("replacement");
        assert!(should_hide_launcher_after_transfer(
            Some("main"),
            "plugin-first",
            &sessions,
        ));
        for previous in [None, Some("settings"), Some("plugin-another")] {
            assert!(!should_hide_launcher_after_transfer(
                previous,
                "plugin-first",
                &sessions,
            ));
        }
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
mod custom_icon_repair_tests {
    use super::{repair_custom_icons, Entry, LaunchTarget, Mutex, Path};
    use crate::storage::Database;

    fn entry(id: &str, icon: Option<String>) -> Entry {
        Entry {
            id: format!("custom:{id}"),
            title: id.into(),
            subtitle: String::new(),
            kind: "app".into(),
            source: "custom".into(),
            target: LaunchTarget::Shell {
                path: format!(r"C:\Tools\{id}.exe"),
            },
            icon,
            aliases: vec![],
            hidden: false,
        }
    }

    fn visible_png(path: &Path) {
        image::RgbaImage::from_pixel(2, 2, image::Rgba([20, 40, 60, 255]))
            .save(path)
            .unwrap();
    }

    #[test]
    fn refresh_repairs_custom_icons_and_preserves_valid_icons_and_other_entries() {
        let root = tempfile::tempdir().unwrap();
        let icons = root.path().join("icons");
        std::fs::create_dir_all(&icons).unwrap();
        let corrupt = icons.join("custom-corrupt.png");
        std::fs::write(&corrupt, b"incomplete PNG").unwrap();
        let valid = icons.join("custom-valid.png");
        visible_png(&valid);
        let outside = root.path().join("old-cache.png");
        visible_png(&outside);
        let database = Mutex::new(Database::open(Path::new(":memory:")).unwrap());
        let mut url = entry("url", None);
        url.target = LaunchTarget::Url {
            url: "https://example.com".into(),
        };
        let mut system_app = entry("system", None);
        system_app.source = "start-menu".into();
        {
            let mut db = database.lock().unwrap();
            db.replace_apps(&[system_app]).unwrap();
            for entry in [
                entry("missing", None),
                entry("corrupt", Some(corrupt.to_string_lossy().into_owned())),
                entry("valid", Some(valid.to_string_lossy().into_owned())),
                entry("outside", Some(outside.to_string_lossy().into_owned())),
                url,
            ] {
                db.save_entry(&entry).unwrap();
            }
        }
        let mut repaired = Vec::new();
        repair_custom_icons(&database, &icons, |entry, directory| {
            repaired.push(entry.id.clone());
            let path = directory.join(format!("{}.png", entry.id.replace(':', "-")));
            visible_png(&path);
            entry.icon = Some(path.to_string_lossy().into_owned());
        })
        .unwrap();
        repaired.sort();
        assert_eq!(
            repaired,
            ["custom:corrupt", "custom:missing", "custom:outside"]
        );
        let entries = database.lock().unwrap().entries().unwrap();
        for id in [
            "custom:corrupt",
            "custom:missing",
            "custom:outside",
            "custom:valid",
        ] {
            let icon = entries
                .iter()
                .find(|entry| entry.id == id)
                .unwrap()
                .icon
                .as_ref()
                .unwrap();
            assert!(Path::new(icon).starts_with(&icons));
            assert!(crate::platform::valid_cached_icon(Path::new(icon)));
        }
        for id in ["custom:url", "custom:system"] {
            assert!(entries
                .iter()
                .find(|entry| entry.id == id)
                .unwrap()
                .icon
                .is_none());
        }
    }

    #[test]
    fn icon_extraction_cannot_overwrite_an_edited_target_or_recreate_a_removed_shortcut() {
        let root = tempfile::tempdir().unwrap();
        let database = Mutex::new(Database::open(Path::new(":memory:")).unwrap());
        {
            let db = database.lock().unwrap();
            db.save_entry(&entry("edited", None)).unwrap();
            db.save_entry(&entry("removed", None)).unwrap();
        }
        repair_custom_icons(&database, root.path(), |entry, directory| {
            let db = database.lock().unwrap();
            if entry.id == "custom:removed" {
                db.delete_entry(&entry.id).unwrap();
            } else {
                let mut edited = entry.clone();
                edited.title = "User edit".into();
                edited.target = LaunchTarget::Shell {
                    path: r"C:\Other\new.exe".into(),
                };
                db.save_entry(&edited).unwrap();
            }
            entry.icon = Some(directory.join("stale.png").to_string_lossy().into_owned());
        })
        .unwrap();
        let entries = database.lock().unwrap().entries().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].title, "User edit");
        assert!(
            matches!(&entries[0].target, LaunchTarget::Shell { path } if path == r"C:\Other\new.exe")
        );
        assert!(entries[0].icon.is_none());
    }
}

#[cfg(test)]
mod plugin_package_input_tests {
    use super::{plugin_package_bytes, read_plugin_package_path, BASE64};
    use base64::Engine;

    #[test]
    fn native_package_paths_and_picker_bytes_use_the_same_transport_contract() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("插件测试.QPLUGIN");
        let bytes = b"\0\x01\x02\xffpackage";
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(
            plugin_package_bytes(None, Some(path.to_string_lossy().into_owned())).unwrap(),
            plugin_package_bytes(Some(BASE64.encode(bytes)), None).unwrap(),
        );
        assert!(plugin_package_bytes(None, None).is_err());
        assert!(plugin_package_bytes(
            Some(BASE64.encode(bytes)),
            Some(path.to_string_lossy().into_owned())
        )
        .is_err());
        assert!(read_plugin_package_path("relative.qplugin").is_err());
        assert!(read_plugin_package_path(root.path().join("wrong.zip").to_str().unwrap()).is_err());
        let directory = root.path().join("directory.qplugin");
        std::fs::create_dir(&directory).unwrap();
        assert!(read_plugin_package_path(directory.to_str().unwrap()).is_err());
    }

    #[test]
    fn native_package_paths_reject_oversized_files_before_reading() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("oversized.qplugin");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(crate::plugin::MAX_PACKAGE_BYTES as u64 + 1)
            .unwrap();
        assert!(read_plugin_package_path(path.to_str().unwrap()).is_err());
    }
}

#[cfg(test)]
mod portable_profile_migration_tests {
    use super::migrate_portable_profile;
    use crate::{
        model::{Entry, LaunchTarget, Preferences},
        storage::Database,
    };

    #[test]
    fn migration_copies_plugin_and_icon_files_and_only_runs_once() {
        let root = tempfile::tempdir().unwrap();
        let old_data = root.path().join("user-data");
        let old_cache = root.path().join("user-cache");
        let new_data = root.path().join("portable/data");
        let new_cache = root.path().join("portable/data/cache");
        for directory in [
            old_data.join("plugins/dev.example.legacy"),
            old_data.join("plugins/dev.example.fresh"),
            old_data.join("plugin-data/dev.example.legacy"),
            old_data.join("plugin-host"),
            old_cache.join("icons"),
        ] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(
            old_data.join("plugins/dev.example.legacy/index.html"),
            "plugin",
        )
        .unwrap();
        std::fs::write(
            old_data.join("plugins/dev.example.legacy/old-only.js"),
            "old asset",
        )
        .unwrap();
        std::fs::write(
            old_data.join("plugins/dev.example.fresh/index.html"),
            "legacy plugin",
        )
        .unwrap();
        std::fs::write(
            old_data.join("plugin-data/dev.example.legacy/state.json"),
            "data",
        )
        .unwrap();
        std::fs::write(old_data.join("plugin-host/credentials.json"), "[]").unwrap();
        std::fs::write(old_cache.join("icons/custom.png"), b"icon").unwrap();
        {
            let old = Database::open(&old_data.join("qtools.db")).unwrap();
            old.save_preferences(&Preferences {
                theme: "dark".into(),
                ..Default::default()
            })
            .unwrap();
            old.record_use("app:legacy").unwrap();
            old.install_plugin("dev.example.legacy", "{}", "legacy-hash", &[])
                .unwrap();
            old.install_plugin("dev.example.fresh", "{}", "fresh-hash", &[])
                .unwrap();
            old.plugin_storage_set("dev.example.legacy", "state", "kept")
                .unwrap();
            old.save_entry(&Entry {
                id: "custom:legacy".into(),
                title: "Legacy shortcut".into(),
                subtitle: String::new(),
                kind: "app".into(),
                source: "custom".into(),
                target: LaunchTarget::Shell {
                    path: "C:\\Tools\\legacy.exe".into(),
                },
                icon: Some(
                    old_cache
                        .join("icons/custom.png")
                        .to_string_lossy()
                        .into_owned(),
                ),
                aliases: vec![],
                hidden: false,
            })
            .unwrap();
        }
        std::fs::create_dir_all(&new_data).unwrap();
        std::fs::create_dir_all(&new_cache).unwrap();
        std::fs::create_dir_all(new_data.join("plugins/dev.example.legacy")).unwrap();
        std::fs::write(
            new_data.join("plugins/dev.example.legacy/index.html"),
            "newer plugin",
        )
        .unwrap();
        std::fs::create_dir_all(new_data.join("plugin-data/dev.example.legacy")).unwrap();
        std::fs::write(
            new_data.join("plugin-data/dev.example.legacy/state.json"),
            "newer data",
        )
        .unwrap();
        let mut target = Database::open(&new_data.join("qtools.db")).unwrap();
        target
            .install_plugin("dev.example.legacy", "{}", "new-hash", &[])
            .unwrap();

        assert!(migrate_portable_profile(
            &old_data,
            &old_cache,
            &new_data,
            &new_cache,
            &mut target
        )
        .unwrap());
        assert_eq!(target.preferences().theme, "dark");
        assert_eq!(target.usage().unwrap()["app:legacy"].count, 1);
        assert_eq!(
            target
                .plugin_storage_get("dev.example.legacy", "state")
                .unwrap()
                .as_deref(),
            Some("kept")
        );
        assert_eq!(
            target
                .plugin("dev.example.legacy")
                .unwrap()
                .unwrap()
                .package_hash,
            "new-hash"
        );
        assert_eq!(
            target
                .entries()
                .unwrap()
                .iter()
                .find(|entry| entry.id == "custom:legacy")
                .unwrap()
                .icon
                .as_deref(),
            Some(new_cache.join("icons").join("custom.png").to_str().unwrap())
        );
        assert_eq!(
            std::fs::read_to_string(new_data.join("plugins/dev.example.legacy/index.html"))
                .unwrap(),
            "newer plugin"
        );
        assert!(!new_data
            .join("plugins/dev.example.legacy/old-only.js")
            .exists());
        assert_eq!(
            std::fs::read_to_string(new_data.join("plugins/dev.example.fresh/index.html")).unwrap(),
            "legacy plugin"
        );
        assert_eq!(
            std::fs::read_to_string(new_data.join("plugin-data/dev.example.legacy/state.json"))
                .unwrap(),
            "newer data"
        );
        assert_eq!(
            std::fs::read_to_string(new_data.join("plugin-host/credentials.json")).unwrap(),
            "[]"
        );
        assert_eq!(
            std::fs::read(new_cache.join("icons/custom.png")).unwrap(),
            b"icon"
        );
        assert!(old_data.join("qtools.db").exists());

        std::fs::write(old_data.join("plugin-host/later.json"), "later").unwrap();
        assert!(!migrate_portable_profile(
            &old_data,
            &old_cache,
            &new_data,
            &new_cache,
            &mut target
        )
        .unwrap());
        assert!(!new_data.join("plugin-host/later.json").exists());
    }

    #[test]
    fn migration_recovers_interrupted_plugin_install_in_snapshot_without_mutating_legacy_profile() {
        let root = tempfile::tempdir().unwrap();
        let old_data = root.path().join("user-data");
        let old_cache = root.path().join("user-cache");
        let new_data = root.path().join("portable/data");
        let new_cache = root.path().join("portable/data/cache");
        let plugin_id = "dev.example.interrupted";
        let old_hash = "a".repeat(64);
        let new_hash = "b".repeat(64);
        let old_plugins = old_data.join("plugins");
        let old_backup = old_plugins.join(".backup-crash");
        let old_stage = old_plugins.join(".stage-crash");
        let old_journal = old_plugins.join(format!(".install-{plugin_id}.json"));
        std::fs::create_dir_all(old_backup.join("nested")).unwrap();
        std::fs::create_dir_all(&old_stage).unwrap();
        std::fs::create_dir_all(&new_data).unwrap();
        std::fs::create_dir_all(&new_cache).unwrap();
        std::fs::write(old_backup.join("index.html"), "old package").unwrap();
        std::fs::write(old_backup.join(".qtools-package-sha256"), &old_hash).unwrap();
        std::fs::write(old_backup.join("nested/data.txt"), "old data").unwrap();
        std::fs::write(old_stage.join("index.html"), "new package").unwrap();
        std::fs::write(old_stage.join(".qtools-package-sha256"), &new_hash).unwrap();
        std::fs::write(
            &old_journal,
            serde_json::json!({
                "pluginId": plugin_id,
                "packageHash": new_hash.clone(),
                "previousHash": old_hash.clone(),
                "stage": ".stage-crash",
                "backup": ".backup-crash"
            })
            .to_string(),
        )
        .unwrap();
        {
            let old = Database::open(&old_data.join("qtools.db")).unwrap();
            old.install_plugin(plugin_id, "{}", &old_hash, &[]).unwrap();
        }

        let mut target = Database::open(&new_data.join("qtools.db")).unwrap();
        assert!(migrate_portable_profile(
            &old_data,
            &old_cache,
            &new_data,
            &new_cache,
            &mut target,
        )
        .unwrap());

        let migrated_plugin = new_data.join("plugins").join(plugin_id);
        assert_eq!(
            std::fs::read_to_string(migrated_plugin.join("index.html")).unwrap(),
            "old package"
        );
        assert_eq!(
            std::fs::read_to_string(migrated_plugin.join("nested/data.txt")).unwrap(),
            "old data"
        );
        assert_eq!(
            std::fs::read_to_string(migrated_plugin.join(".qtools-package-sha256")).unwrap(),
            old_hash
        );
        assert_eq!(
            target.plugin(plugin_id).unwrap().unwrap().package_hash,
            old_hash
        );

        // Recovery runs against an isolated snapshot. The legacy profile is
        // retained byte-for-byte so a later retry or manual recovery remains
        // possible if the database import fails.
        assert!(!old_plugins.join(plugin_id).exists());
        assert_eq!(
            std::fs::read_to_string(old_backup.join("index.html")).unwrap(),
            "old package"
        );
        assert_eq!(
            std::fs::read_to_string(old_stage.join("index.html")).unwrap(),
            "new package"
        );
        assert!(old_journal.is_file());
    }

    #[test]
    fn migration_finishes_committed_plugin_install_in_snapshot_without_mutating_legacy_profile() {
        let root = tempfile::tempdir().unwrap();
        let old_data = root.path().join("user-data");
        let old_cache = root.path().join("user-cache");
        let new_data = root.path().join("portable/data");
        let new_cache = root.path().join("portable/data/cache");
        let plugin_id = "dev.example.committed";
        let old_hash = "a".repeat(64);
        let new_hash = "b".repeat(64);
        let old_plugins = old_data.join("plugins");
        let old_installed = old_plugins.join(plugin_id);
        let old_backup = old_plugins.join(".backup-crash");
        let old_stage = old_plugins.join(".stage-crash");
        let old_journal = old_plugins.join(format!(".install-{plugin_id}.json"));
        for directory in [
            &old_installed,
            &old_backup,
            &old_stage,
            &new_data,
            &new_cache,
        ] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(old_installed.join("index.html"), "new package").unwrap();
        std::fs::write(old_installed.join(".qtools-package-sha256"), &new_hash).unwrap();
        std::fs::write(old_backup.join("index.html"), "old package").unwrap();
        std::fs::write(old_backup.join(".qtools-package-sha256"), &old_hash).unwrap();
        std::fs::write(old_stage.join("index.html"), "new staged package").unwrap();
        std::fs::write(old_stage.join(".qtools-package-sha256"), &new_hash).unwrap();
        std::fs::write(
            &old_journal,
            serde_json::json!({
                "pluginId": plugin_id,
                "packageHash": new_hash.clone(),
                "previousHash": old_hash.clone(),
                "stage": ".stage-crash",
                "backup": ".backup-crash"
            })
            .to_string(),
        )
        .unwrap();
        {
            let old = Database::open(&old_data.join("qtools.db")).unwrap();
            old.install_plugin(plugin_id, "{}", &new_hash, &[]).unwrap();
        }

        let mut target = Database::open(&new_data.join("qtools.db")).unwrap();
        assert!(migrate_portable_profile(
            &old_data,
            &old_cache,
            &new_data,
            &new_cache,
            &mut target,
        )
        .unwrap());

        let migrated_plugin = new_data.join("plugins").join(plugin_id);
        assert_eq!(
            std::fs::read_to_string(migrated_plugin.join("index.html")).unwrap(),
            "new package"
        );
        assert_eq!(
            std::fs::read_to_string(migrated_plugin.join(".qtools-package-sha256")).unwrap(),
            new_hash
        );
        assert_eq!(
            target.plugin(plugin_id).unwrap().unwrap().package_hash,
            new_hash
        );
        assert!(old_installed.is_dir());
        assert!(old_backup.is_dir());
        assert!(old_stage.is_dir());
        assert!(old_journal.is_file());
    }

    #[test]
    fn migration_preserves_unregistered_leftovers_without_registering_the_wrong_package() {
        let root = tempfile::tempdir().unwrap();
        let old_data = root.path().join("user-data");
        let old_cache = root.path().join("user-cache");
        let new_data = root.path().join("portable/data");
        let new_cache = root.path().join("portable/data/cache");
        let plugin_id = "dev.example.leftover";
        let old_plugin = old_data.join("plugins").join(plugin_id);
        let new_plugin = new_data.join("plugins").join(plugin_id);
        for directory in [&old_plugin, &new_plugin] {
            std::fs::create_dir_all(directory).unwrap();
        }
        std::fs::write(old_plugin.join("index.html"), "legacy package").unwrap();
        std::fs::write(old_plugin.join(".qtools-package-sha256"), "legacy-hash").unwrap();
        std::fs::write(new_plugin.join("index.html"), "unregistered content").unwrap();
        {
            let old = Database::open(&old_data.join("qtools.db")).unwrap();
            old.install_plugin(plugin_id, "{}", "legacy-hash", &[])
                .unwrap();
        }
        let mut target = Database::open(&new_data.join("qtools.db")).unwrap();
        assert!(migrate_portable_profile(
            &old_data,
            &old_cache,
            &new_data,
            &new_cache,
            &mut target
        )
        .unwrap());
        assert_eq!(
            target.plugin(plugin_id).unwrap().unwrap().package_hash,
            "legacy-hash"
        );
        assert_eq!(
            std::fs::read_to_string(new_plugin.join("index.html")).unwrap(),
            "legacy package"
        );
        let backup = std::fs::read_dir(new_data.join("plugins"))
            .unwrap()
            .map(|item| item.unwrap().path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(".migration-backup-")
            })
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(backup.join(plugin_id).join("index.html")).unwrap(),
            "unregistered content"
        );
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
    use super::{
        clamp_window_size, launcher_startup_size, plugin_command_title, plugin_window_icon, BASE64,
        LAUNCHER_MIN_HEIGHT,
    };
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
                activation_id: None,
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
            development: None,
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
    fn automatic_launcher_heights_do_not_override_the_initial_content_measurement() {
        assert_eq!(launcher_startup_size(None, None, 1080.0), None);
        let compact = WindowSize {
            width: 932.0,
            height: LAUNCHER_MIN_HEIGHT,
        };
        for height in [240.0, 281.0, 312.0, 620.0, 509.6, 510.0] {
            let legacy = WindowSize { height, ..compact };
            assert_eq!(
                launcher_startup_size(None, Some(legacy), 728.0),
                Some((compact, false))
            );
        }
    }

    #[test]
    fn explicit_launcher_resize_takes_precedence_even_at_old_automatic_heights() {
        let legacy = WindowSize {
            width: 932.0,
            height: 500.0,
        };
        assert_eq!(
            launcher_startup_size(None, Some(legacy), 1080.0),
            Some((legacy, true))
        );
        for height in [200.0, 240.0, 281.0, 312.0, 620.0] {
            let manual = WindowSize {
                width: 880.0,
                height,
            };
            assert_eq!(
                launcher_startup_size(Some(manual), Some(legacy), 1080.0),
                Some((manual, true))
            );
        }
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

#[cfg(all(test, windows))]
mod windows_path_tests {
    use super::*;

    #[test]
    fn migration_copy_supports_destinations_beyond_max_path() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source");
        std::fs::create_dir_all(source.join("nested")).unwrap();
        std::fs::write(source.join("nested/payload.txt"), b"long-path-ok").unwrap();

        let mut destination = root.path().join("destination");
        while destination.to_string_lossy().len() < 280 {
            destination.push("long-path-segment");
        }

        copy_missing_tree(&source, &destination).unwrap();
        let copied =
            std::fs::read(filesystem_path(&destination).join("nested/payload.txt")).unwrap();
        assert_eq!(copied, b"long-path-ok");
    }
}

#[cfg(test)]
mod internal_launch_tests {
    use super::*;

    #[test]
    fn internal_launch_requires_plugin_source_instead_of_invocation_label() {
        let mut command: plugin::PluginCommand = serde_json::from_value(serde_json::json!({
            "id": "child", "title": "Child", "keywords": [],
            "internal": true, "openMode": "detached"
        })).unwrap();
        assert!(PluginLaunchSource::Host.validate(&command).is_err());
        assert!(PluginLaunchSource::Plugin.validate(&command).is_ok());
        command.internal = false;
        assert!(PluginLaunchSource::Host.validate(&command).is_ok());
        assert!(PluginLaunchSource::Plugin.validate(&command).is_ok());
    }
}
