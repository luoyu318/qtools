//! Native file drops are resolved once by the current, ready plugin owner.
use crate::{plugin_host::PluginError, AppState};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State, WebviewWindow};

const DROP_LIFETIME: Duration = Duration::from_secs(30);
const MAX_ITEMS: usize = 64;

#[derive(Default)]
pub(crate) struct NativeDrops {
    pending: HashMap<String, PendingDrop>,
}

struct PendingDrop {
    id: String,
    session_id: String,
    paths: Vec<PathBuf>,
    oversized: bool,
    created: Instant,
}

impl NativeDrops {
    fn record(
        &mut self,
        label: &str,
        session_id: &str,
        paths: &[PathBuf],
    ) -> Result<String, PluginError> {
        self.pending
            .retain(|_, drop| drop.created.elapsed() <= DROP_LIFETIME);
        let mut random = [0_u8; 24];
        getrandom::fill(&mut random)
            .map_err(|_| PluginError::new("E_INTERNAL", "无法生成拖放事件编号。"))?;
        let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        self.pending.insert(
            label.into(),
            PendingDrop {
                id: id.clone(),
                session_id: session_id.into(),
                paths: if paths.len() > MAX_ITEMS {
                    Vec::new()
                } else {
                    paths.to_vec()
                },
                oversized: paths.len() > MAX_ITEMS,
                created: Instant::now(),
            },
        );
        Ok(id)
    }

    fn claim(
        &mut self,
        label: &str,
        session_id: &str,
        id: &str,
    ) -> Result<PendingDrop, PluginError> {
        self.pending
            .retain(|_, drop| drop.created.elapsed() <= DROP_LIFETIME);
        let matches = self
            .pending
            .get(label)
            .is_some_and(|drop| drop.session_id == session_id && drop.id == id);
        if !matches {
            return Err(PluginError::new(
                "E_CONTEXT_EXPIRED",
                "拖放事件已结束或不属于当前插件。",
            ));
        }
        self.pending
            .remove(label)
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "拖放事件已结束。"))
    }

    fn peek(
        &mut self,
        label: &str,
        session_id: &str,
        id: &str,
    ) -> Result<Vec<PathBuf>, PluginError> {
        self.pending
            .retain(|_, drop| drop.created.elapsed() <= DROP_LIFETIME);
        self.pending
            .get(label)
            .filter(|drop| drop.session_id == session_id && drop.id == id && !drop.oversized)
            .map(|drop| drop.paths.clone())
            .ok_or_else(|| {
                PluginError::new("E_CONTEXT_EXPIRED", "拖放事件已结束或不属于当前窗口。")
            })
    }

    pub(crate) fn clear_window(&mut self, label: &str) {
        self.pending.remove(label);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeDrag {
    session_id: String,
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<tauri::PhysicalPosition<f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    drop_id: Option<String>,
}

fn active_session(state: &AppState, label: &str) -> Option<String> {
    let sessions = state.plugin_sessions.lock().ok()?;
    let launches = state.plugin_launches.lock().ok()?;
    let mut candidates = sessions.iter().filter_map(|(id, session)| {
        if !session.owns_window(label) || !session.ready || session.pending_transfer.is_some() {
            return None;
        }
        let launch = launches.get(id)?;
        (launch.runtime.manifest.manifest_version >= 2 && !launch.runtime.manifest.entry.is_empty())
            .then_some(id)
    });
    let id = candidates.next()?;
    // A native event must have exactly one current UI recipient.
    if candidates.next().is_some() {
        return None;
    }
    Some(id.clone())
}

pub(crate) fn on_native_drag(app: &tauri::AppHandle, label: &str, event: &tauri::DragDropEvent) {
    if label != "main" && !label.starts_with("plugin-") {
        return;
    }
    let state = app.state::<AppState>();
    let Some(session_id) = active_session(&state, label) else {
        if label == "main" {
            if let tauri::DragDropEvent::Enter { .. } = event {
                if let Ok(mut drops) = state.plugin_file_drops.lock() {
                    drops.clear_window(label);
                }
            }
            if let tauri::DragDropEvent::Drop { paths, .. } = event {
                let id = state
                    .plugin_file_drops
                    .lock()
                    .ok()
                    .and_then(|mut drops| drops.record(label, "launcher", paths).ok());
                if let Some(drop_id) = id {
                    #[derive(Clone, Serialize)]
                    #[serde(rename_all = "camelCase")]
                    struct LauncherDrop {
                        drop_id: String,
                    }
                    let _ = app.emit_to(label, "launcher-context-drop", LauncherDrop { drop_id });
                }
            }
        }
        return;
    };
    let (phase, position, drop_id) = match event {
        tauri::DragDropEvent::Enter { position, .. } => {
            if let Ok(mut drops) = state.plugin_file_drops.lock() {
                drops.clear_window(label);
            }
            ("enter", Some(*position), None)
        }
        tauri::DragDropEvent::Over { position } => ("over", Some(*position), None),
        tauri::DragDropEvent::Drop { paths, position } => {
            let id = state
                .plugin_file_drops
                .lock()
                .ok()
                .and_then(|mut drops| drops.record(label, &session_id, paths).ok());
            if id.is_none() {
                return;
            }
            ("drop", Some(*position), id)
        }
        tauri::DragDropEvent::Leave => ("leave", None, None),
        _ => return,
    };
    let _ = app.emit_to(
        label,
        "plugin-native-file-drag",
        NativeDrag {
            session_id,
            phase,
            position,
            drop_id,
        },
    );
}

pub(crate) fn peek_launcher_paths(
    state: &AppState,
    label: &str,
    drop_id: &str,
) -> Result<Vec<PathBuf>, PluginError> {
    if label != "main"
        || drop_id.len() != 48
        || !drop_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(PluginError::invalid("拖放事件编号无效。"));
    }
    state
        .plugin_file_drops
        .lock()
        .map_err(|_| PluginError::new("E_INTERNAL", "无法读取拖放事件。"))?
        .peek(label, "launcher", drop_id)
}

pub(crate) fn claim_launcher_paths(
    state: &AppState,
    label: &str,
    drop_id: &str,
) -> Result<Vec<PathBuf>, PluginError> {
    if label != "main"
        || drop_id.len() != 48
        || !drop_id.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(PluginError::invalid("拖放事件编号无效。"));
    }
    let drop = state
        .plugin_file_drops
        .lock()
        .map_err(|_| PluginError::new("E_INTERNAL", "无法读取拖放事件。"))?
        .claim(label, "launcher", drop_id)?;
    if drop.oversized {
        return Err(PluginError::new(
            "E_TOO_LARGE",
            "一次最多拖入 64 个文件或目录。",
        ));
    }
    if drop.paths.is_empty() {
        return Err(PluginError::new("E_UNSUPPORTED", "请拖入真实文件或目录。"));
    }
    Ok(drop.paths)
}

#[tauri::command]
pub(crate) fn describe_launcher_context(
    window: WebviewWindow,
    state: State<'_, AppState>,
    drop_id: String,
) -> Result<Value, PluginError> {
    let paths = peek_launcher_paths(&state, window.label(), &drop_id)?;
    let mut items = Vec::new();
    for path in paths {
        let (_, name, size, _) = state.plugin_host.open_dropped_path(&path)?;
        items.push(json!({ "name":name, "kind":if size.is_none() { "directory" } else { "file" }, "size":size }));
    }
    Ok(json!({"items":items}))
}

#[tauri::command]
pub(crate) fn read_launcher_clipboard_files(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("只能从主搜索窗口粘贴文件。".into());
    }
    let Some(paths) = crate::platform::clipboard_files()? else {
        return Ok(None);
    };
    state
        .plugin_file_drops
        .lock()
        .map_err(|_| "无法读取剪贴板文件上下文。".to_owned())?
        .record("main", "launcher", &paths)
        .map(Some)
        .map_err(|error| error.to_string())
}

fn current_owner(
    state: &AppState,
    window: &WebviewWindow,
    session_id: &str,
) -> Result<(), PluginError> {
    let (_, manifest, _) = crate::plugin_platform::identity(state, window, session_id, true)?;
    if manifest.manifest_version < 2 || manifest.entry.is_empty() {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "此插件界面不支持文件拖放。",
        ));
    }
    let sessions = state
        .plugin_sessions
        .lock()
        .map_err(|_| PluginError::new("E_INTERNAL", "无法读取插件会话。"))?;
    let valid = sessions.get(session_id).is_some_and(|session| {
        session.owns_window(window.label()) && session.ready && session.pending_transfer.is_none()
    });
    if !valid {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已切换。"));
    }
    Ok(())
}

fn describe_paths(host: &crate::plugin_host::PluginHost, drop: PendingDrop) -> Value {
    if drop.oversized {
        return json!({"items":[], "errors":[{"index":MAX_ITEMS,"code":"E_TOO_LARGE","message":"一次最多拖入 64 个文件或目录。"}]});
    }
    if drop.paths.is_empty() {
        return json!({"items":[], "errors":[{"index":0,"code":"E_UNSUPPORTED","message":"请拖入真实文件或目录。"}]});
    }
    let mut items = Vec::new();
    let mut errors = Vec::new();
    for (index, path) in drop.paths.iter().enumerate() {
        match host.describe_dropped_path(path) {
            Ok(item) => items.push(item),
            Err(error) => errors.push(json!({
                "index":index,"code":error.code,
                "message":match error.code.as_str() {
                    "E_PERMISSION_DENIED" | "E_SCOPE_DENIED" => "该项目不能交给插件处理。",
                    "E_NOT_FOUND" => "该项目已不存在。",
                    _ => "该项目无法读取，请重新拖入真实文件或目录。",
                }
            })),
        }
    }
    json!({"items":items,"errors":errors})
}

#[tauri::command]
pub(crate) async fn resolve_plugin_file_drop(
    app: tauri::AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
    drop_id: String,
) -> Result<Value, PluginError> {
    if drop_id.len() != 48 || !drop_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(PluginError::invalid("拖放事件编号无效。"));
    }
    current_owner(&state, &window, &session_id)?;
    let drop = state
        .plugin_file_drops
        .lock()
        .map_err(|_| PluginError::new("E_INTERNAL", "无法读取拖放事件。"))?
        .claim(window.label(), &session_id, &drop_id)?;
    let host = state.plugin_host.clone();
    let result = tauri::async_runtime::spawn_blocking(move || describe_paths(&host, drop))
        .await
        .map_err(|_| PluginError::new("E_INTERNAL", "读取拖放文件信息失败。"))?;
    current_owner(&app.state::<AppState>(), &window, &session_id)?;
    if serde_json::to_vec(&result)
        .map_err(|_| PluginError::new("E_INTERNAL", "无法编码拖放文件信息。"))?
        .len()
        > crate::plugin::MAX_MESSAGE_BYTES
    {
        return Err(PluginError::new(
            "E_TOO_LARGE",
            "拖放文件信息超过 256 KiB，请分批拖入。",
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_drop_can_only_be_claimed_once_by_its_window_and_session() {
        let mut drops = NativeDrops::default();
        let id = drops
            .record("plugin-a", "session-a", &[PathBuf::from("a.txt")])
            .unwrap();
        assert!(drops.claim("plugin-b", "session-a", &id).is_err());
        assert!(drops.claim("plugin-a", "session-b", &id).is_err());
        assert!(drops
            .claim("plugin-a", "session-a", &"0".repeat(48))
            .is_err());
        assert_eq!(
            drops.claim("plugin-a", "session-a", &id).unwrap().paths,
            [PathBuf::from("a.txt")]
        );
        assert!(drops.claim("plugin-a", "session-a", &id).is_err());
    }

    #[test]
    fn new_drop_expiry_and_window_close_invalidate_previous_records() {
        let mut drops = NativeDrops::default();
        let old = drops.record("main", "a", &[]).unwrap();
        let fresh = drops.record("main", "a", &[]).unwrap();
        assert!(drops.claim("main", "a", &old).is_err());
        drops.pending.get_mut("main").unwrap().created =
            Instant::now() - DROP_LIFETIME - Duration::from_secs(1);
        assert!(drops.claim("main", "a", &fresh).is_err());
        let id = drops.record("main", "a", &[]).unwrap();
        drops.clear_window("main");
        assert!(drops.claim("main", "a", &id).is_err());
    }

    #[test]
    fn metadata_keeps_empty_files_directories_and_large_files_without_reading_content() {
        let root = tempfile::tempdir().unwrap();
        let host =
            crate::plugin_host::PluginHost::new(root.path().join("control"), vec![]).unwrap();
        let directory = root.path().join("目录");
        std::fs::create_dir(&directory).unwrap();
        let empty = root.path().join("空文件.txt");
        std::fs::write(&empty, b"").unwrap();
        let large = root.path().join("large.bin");
        let file = std::fs::File::create(&large).unwrap();
        file.set_len(300 * 1024 * 1024).unwrap();
        drop(file);
        let mut drops = NativeDrops::default();
        let id = drops
            .record("main", "a", &[empty, directory, large])
            .unwrap();
        let value = describe_paths(&host, drops.claim("main", "a", &id).unwrap());
        assert_eq!(value["errors"], json!([]));
        assert_eq!(value["items"][0]["size"], 0);
        assert_eq!(value["items"][1]["kind"], "directory");
        assert!(value["items"][1]["size"].is_null());
        assert_eq!(value["items"][2]["size"], 300 * 1024 * 1024_u64);
    }

    #[test]
    fn invalid_items_do_not_discard_valid_items_or_reveal_rejected_paths() {
        let root = tempfile::tempdir().unwrap();
        let private = root.path().join("control");
        let host = crate::plugin_host::PluginHost::new(private.clone(), vec![]).unwrap();
        let valid = root.path().join("valid.txt");
        std::fs::write(&valid, b"hello").unwrap();
        let missing = root.path().join("missing-secret.txt");
        let mut drops = NativeDrops::default();
        let id = drops
            .record("main", "a", &[valid, private, missing])
            .unwrap();
        let value = describe_paths(&host, drops.claim("main", "a", &id).unwrap());
        assert_eq!(value["items"].as_array().unwrap().len(), 1);
        assert_eq!(value["errors"].as_array().unwrap().len(), 2);
        assert_eq!(value["errors"][0]["index"], 1);
        assert_eq!(value["errors"][1]["index"], 2);
        assert!(!value["errors"].to_string().contains("secret"));
        assert!(!value["errors"].to_string().contains("control"));
        let id = drops
            .record("main", "a", &vec![PathBuf::from("ignored"); 65])
            .unwrap();
        let value = describe_paths(&host, drops.claim("main", "a", &id).unwrap());
        assert_eq!(value["items"], json!([]));
        assert_eq!(value["errors"][0]["code"], "E_TOO_LARGE");
        let id = drops.record("main", "a", &[]).unwrap();
        let value = describe_paths(&host, drops.claim("main", "a", &id).unwrap());
        assert_eq!(value["items"], json!([]));
        assert_eq!(value["errors"][0]["code"], "E_UNSUPPORTED");
    }
}
