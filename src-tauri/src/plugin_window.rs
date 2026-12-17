use crate::{model::WindowSize, plugin_host::PluginError, AppState};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager, WebviewWindow};

type Result<T> = std::result::Result<T, PluginError>;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginWindowOptions {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub open_mode: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub opacity: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub shape: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub backdrop: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub close_behavior: Option<String>,

    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub frame: Option<Frame>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub width: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub height: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub min_width: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub min_height: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub max_width: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub max_height: Option<f64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub resizable: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub maximizable: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub transparent: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub shadow: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_option"
    )]
    pub position: Option<PositionPolicy>,
}

fn non_null_option<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Frame {
    #[default]
    Host,
    Custom,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PositionPolicy {
    #[default]
    Center,
    Remember,
}

#[derive(Clone, Copy)]
pub(crate) struct FrameOverride {
    frame: Frame,
    custom_size: WindowSize,
}

#[derive(Clone, Copy, Debug)]
pub struct ResolvedOptions {
    pub frame: Frame,
    pub width: f64,
    pub height: f64,
    pub min_width: f64,
    pub min_height: f64,
    pub max_width: f64,
    pub max_height: f64,
    pub resizable: bool,
    pub maximizable: bool,
    pub transparent: bool,
    pub shadow: bool,
    pub position: PositionPolicy,
}

impl PluginWindowOptions {
    pub fn resolve(&self) -> ResolvedOptions {
        let frame = self.frame.unwrap_or_default();
        let custom = frame == Frame::Custom;
        let min_width = self.min_width.unwrap_or(if custom { 64.0 } else { 520.0 });
        let min_height = self.min_height.unwrap_or(if custom { 64.0 } else { 380.0 });
        let max_width = self.max_width.unwrap_or(8192.0);
        let max_height = self.max_height.unwrap_or(8192.0);
        // Validation precedes resolution; avoid clamp panics on corrupt legacy rows.
        let bounded = |value: f64, min: f64, max: f64| value.max(min).min(max.max(min));
        ResolvedOptions {
            frame,
            width: self
                .width
                .unwrap_or_else(|| bounded(800.0, min_width, max_width)),
            height: self
                .height
                .unwrap_or_else(|| bounded(640.0, min_height, max_height)),
            min_width,
            min_height,
            max_width,
            max_height,
            resizable: self.resizable.unwrap_or(true),
            maximizable: self.maximizable.unwrap_or(true),
            transparent: self.transparent.unwrap_or(!custom),
            shadow: self.shadow.unwrap_or(!custom),
            position: self.position.unwrap_or_default(),
        }
    }

    pub fn validate(&self) -> std::result::Result<(), String> {
        for value in [
            self.width,
            self.height,
            self.min_width,
            self.min_height,
            self.max_width,
            self.max_height,
        ]
        .into_iter()
        .flatten()
        {
            if !value.is_finite() || !(64.0..=8192.0).contains(&value) {
                return Err("窗口尺寸须为 64–8192 的有限数值。".into());
            }
        }
        let options = self.resolve();
        if options.frame == Frame::Host && (options.min_width < 520.0 || options.min_height < 380.0)
        {
            return Err("宿主外框的最小尺寸不能低于 520 × 380。".into());
        }
        if options.min_width > options.max_width || options.min_height > options.max_height {
            return Err("窗口最小尺寸不能超过最大尺寸。".into());
        }
        if !(options.min_width..=options.max_width).contains(&options.width)
            || !(options.min_height..=options.max_height).contains(&options.height)
        {
            return Err("窗口初始尺寸须位于最小和最大尺寸之间。".into());
        }
        Ok(())
    }
}

pub const METHODS: &[&str] = &[
    "window.getState",
    "window.show",
    "window.hide",
    "window.focus",
    "window.setOpacity",
    "window.setShape",
    "window.setBackdrop",
    "window.setHitTest",
    "window.detach",
    "window.watchClose",
    "window.resolveClose",
    "window.startDragging",
    "window.startResize",
    "window.minimize",
    "window.maximize",
    "window.restore",
    "window.close",
    "window.setSize",
    "window.setPosition",
    "window.setTitle",
    "window.setAlwaysOnTop",
];

fn internal(error: impl std::fmt::Display) -> PluginError {
    PluginError::new("E_INTERNAL", error.to_string())
}

fn invalid(message: &str) -> PluginError {
    PluginError::new("E_INVALID_PARAMS", message)
}

fn validate_fields(params: &Value, fields: &[&str]) -> Result<()> {
    if !params
        .as_object()
        .is_some_and(|object| object.keys().all(|key| fields.contains(&key.as_str())))
    {
        return Err(invalid("窗口参数包含不支持的字段。"));
    }
    Ok(())
}

fn number(params: &Value, key: &str) -> Result<f64> {
    params
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| invalid("窗口参数缺少有限数值。"))
}

fn options_for_window(
    state: &AppState,
    label: &str,
    session_id: &str,
    allow_pending: bool,
) -> Result<ResolvedOptions> {
    let session = state
        .plugin_sessions
        .lock()
        .map_err(internal)?
        .get(session_id)
        .cloned()
        .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"))?;
    if !if allow_pending {
        session.can_load_window(label)
    } else {
        session.owns_window(label) && session.ready
    } {
        return Err(PluginError::new(
            "E_PERMISSION_DENIED",
            "插件窗口身份不匹配。",
        ));
    }
    let launches = state.plugin_launches.lock().map_err(internal)?;
    let launch = launches
        .get(session_id)
        .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "插件启动上下文已结束。"))?;
    let options = launch.runtime.manifest.window.clone().unwrap_or_default();
    options.validate().map_err(|message| invalid(&message))?;
    Ok(options.resolve())
}

pub fn state_for_window(
    window: &WebviewWindow,
    session_id: &str,
    allow_pending: bool,
) -> Result<Value> {
    let state = window.state::<AppState>();
    let options = options_for_window(&state, window.label(), session_id, allow_pending)?;
    let embedded = window.label() == "main";
    let frame = if embedded {
        Frame::Host
    } else {
        state
            .plugin_window_frames
            .lock()
            .map_err(internal)?
            .get(window.label())
            .map_or(options.frame, |value| value.frame)
    };
    let scale = window.scale_factor().map_err(internal)?;
    let size = window.inner_size().map_err(internal)?;
    let position = window.outer_position().map_err(internal)?;
    if !scale.is_finite() || scale <= 0.0 {
        return Err(internal("窗口缩放比例无效。"));
    }
    let mut result = json!({
        "mode": if embedded { "embedded" } else { "detached" }, "frame": frame,
        "width": size.width as f64 / scale, "height": size.height as f64 / scale,
        "x": position.x as f64 / scale, "y": position.y as f64 / scale, "scaleFactor": scale,
        "minimized": window.is_minimized().map_err(internal)?, "maximized": window.is_maximized().map_err(internal)?,
        "alwaysOnTop": window.is_always_on_top().map_err(internal)?,
        "resizable": options.resizable, "maximizable": options.maximizable,
        "transparent": options.transparent, "shadow": options.shadow,
    });
    crate::desktop::describe(window, &mut result);
    Ok(result)
}

#[tauri::command]
pub fn get_plugin_window_state(window: WebviewWindow, session_id: String) -> Result<Value> {
    state_for_window(&window, &session_id, true)
}

fn logical_size(window: &WebviewWindow) -> Result<WindowSize> {
    let scale = window.scale_factor().map_err(internal)?;
    if !scale.is_finite() || scale <= 0.0 {
        return Err(internal("窗口缩放比例无效。"));
    }
    let size = window.inner_size().map_err(internal)?;
    Ok(WindowSize {
        width: size.width as f64 / scale,
        height: size.height as f64 / scale,
    })
}

fn apply_geometry(
    window: &WebviewWindow,
    options: ResolvedOptions,
    size: WindowSize,
) -> tauri::Result<()> {
    // Remove the old upper bound before changing the lower one, since recovering
    // a small custom window can require a larger minimum than its original maximum.
    window.set_max_size(None::<tauri::LogicalSize<f64>>)?;
    window.set_min_size(Some(tauri::LogicalSize::new(
        options.min_width,
        options.min_height,
    )))?;
    window.set_max_size(Some(tauri::LogicalSize::new(
        options.max_width,
        options.max_height,
    )))?;
    window.set_size(tauri::LogicalSize::new(size.width, size.height))
}

fn recovery_options(mut options: ResolvedOptions) -> ResolvedOptions {
    options.min_width = options.min_width.max(520.0);
    options.min_height = options.min_height.max(380.0);
    options.max_width = options.max_width.max(520.0);
    options.max_height = options.max_height.max(380.0);
    options
}

#[tauri::command]
pub fn set_plugin_window_frame(
    window: WebviewWindow,
    session_id: String,
    frame: Frame,
) -> Result<Value> {
    let state = window.state::<AppState>();
    // Host recovery must also work while a source view is still starting.
    let options = options_for_window(&state, window.label(), &session_id, frame == Frame::Host)?;
    if !window.label().starts_with("plugin-") {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "嵌入主窗口时不能切换外框。",
        ));
    }
    if frame == Frame::Custom && options.frame != Frame::Custom {
        return Err(PluginError::new("E_UNSUPPORTED", "插件未声明自绘外框。"));
    }
    if options.frame == Frame::Custom {
        let previous = state
            .plugin_window_frames
            .lock()
            .map_err(internal)?
            .get(window.label())
            .copied();
        if frame == Frame::Host && previous.is_none() {
            let custom_size = logical_size(&window)?;
            // Suppress geometry persistence while the recovery frame is active,
            // including native events generated by the following size change.
            state.plugin_window_frames.lock().map_err(internal)?.insert(
                window.label().to_owned(),
                FrameOverride { frame, custom_size },
            );
            let recovered = WindowSize {
                width: custom_size.width.max(520.0),
                height: custom_size.height.max(380.0),
            };
            if let Err(error) = apply_geometry(&window, recovery_options(options), recovered) {
                let _ = apply_geometry(&window, options, custom_size);
                state
                    .plugin_window_frames
                    .lock()
                    .map_err(internal)?
                    .remove(window.label());
                return Err(internal(error));
            }
        } else if let Some(previous) = previous.filter(|_| frame == Frame::Custom) {
            let recovered = logical_size(&window)?;
            let (width, height) = initial_size(options, Some(previous.custom_size), None);
            if let Err(error) = apply_geometry(&window, options, WindowSize { width, height }) {
                let _ = apply_geometry(&window, recovery_options(options), recovered);
                return Err(internal(error));
            }
            state
                .plugin_window_frames
                .lock()
                .map_err(internal)?
                .remove(window.label());
        }
    }
    crate::desktop::frame_changed(&window, frame);
    window
        .emit(
            "plugin-window-frame-changed",
            json!({"sessionId":session_id,"frame":frame}),
        )
        .map_err(internal)?;
    state_for_window(&window, &session_id, frame == Frame::Host)
}

fn resize_direction(params: &Value) -> Result<&str> {
    match params.get("direction").and_then(Value::as_str) {
        Some(
            direction @ ("North" | "NorthEast" | "East" | "SouthEast" | "South" | "SouthWest"
            | "West" | "NorthWest"),
        ) => Ok(direction),
        _ => Err(invalid("窗口缩放方向无效。")),
    }
}

pub fn dispatch(
    window: Option<&WebviewWindow>,
    session_id: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    let window =
        window.ok_or_else(|| PluginError::new("E_NO_VIEW", "当前后台没有关联的插件窗口。"))?;
    let state = window.state::<AppState>();
    let mut options = options_for_window(&state, window.label(), session_id, false)?;
    if state
        .plugin_window_frames
        .lock()
        .map_err(internal)?
        .get(window.label())
        .is_some_and(|value| value.frame == Frame::Host)
    {
        options = recovery_options(options);
    }
    if method == "window.getState" {
        validate_fields(&params, &[])?;
        return state_for_window(window, session_id, false);
    }
    if !window.label().starts_with("plugin-") {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "窗口操作仅支持插件独立窗口。",
        ));
    }
    match method {
        "window.startDragging" => {
            validate_fields(&params, &[])?;
            window.start_dragging().map_err(internal)?;
        }
        "window.startResize" => {
            validate_fields(&params, &["direction"])?;
            if !options.resizable {
                return Err(PluginError::new("E_UNSUPPORTED", "此插件窗口不允许缩放。"));
            }
            let direction =
                serde_json::from_value(json!(resize_direction(&params)?)).map_err(internal)?;
            window
                .as_ref()
                .window()
                .start_resize_dragging(direction)
                .map_err(internal)?;
        }
        "window.minimize" => {
            validate_fields(&params, &[])?;
            window.minimize().map_err(internal)?;
        }
        "window.maximize" => {
            validate_fields(&params, &[])?;
            if !options.maximizable {
                return Err(PluginError::new(
                    "E_UNSUPPORTED",
                    "此插件窗口不允许最大化。",
                ));
            }
            window.maximize().map_err(internal)?;
        }
        "window.restore" => {
            validate_fields(&params, &[])?;
            window.unminimize().map_err(internal)?;
            window.unmaximize().map_err(internal)?;
        }
        "window.close" => {
            validate_fields(&params, &[])?;
            window.close().map_err(internal)?;
            // Closing can synchronously end the session and destroy the target.
            // Its success must not depend on emitting to that removed window.
            return Ok(Value::Null);
        }
        "window.setSize" => {
            validate_fields(&params, &["width", "height"])?;
            if !options.resizable {
                return Err(PluginError::new("E_UNSUPPORTED", "此插件窗口不允许缩放。"));
            }
            let width = number(&params, "width")?;
            let height = number(&params, "height")?;
            if !(options.min_width..=options.max_width).contains(&width)
                || !(options.min_height..=options.max_height).contains(&height)
            {
                return Err(invalid("窗口尺寸超出清单声明的范围。"));
            }
            window
                .set_size(tauri::LogicalSize::new(width, height))
                .map_err(internal)?;
        }
        "window.setPosition" => {
            validate_fields(&params, &["x", "y"])?;
            let x = number(&params, "x")?;
            let y = number(&params, "y")?;
            if x.abs() > 1_000_000.0 || y.abs() > 1_000_000.0 {
                return Err(invalid("窗口位置超出范围。"));
            }
            window
                .set_position(tauri::LogicalPosition::new(x, y))
                .map_err(internal)?;
        }
        "window.setTitle" => {
            validate_fields(&params, &["title"])?;
            let title = params
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| {
                    !title.trim().is_empty()
                        && title.chars().count() <= 128
                        && !title.chars().any(char::is_control)
                })
                .ok_or_else(|| invalid("窗口标题须为 1–128 个字符。"))?;
            window.set_title(title).map_err(internal)?;
        }
        "window.setAlwaysOnTop" => {
            validate_fields(&params, &["alwaysOnTop"])?;
            let value = params
                .get("alwaysOnTop")
                .and_then(Value::as_bool)
                .ok_or_else(|| invalid("置顶参数须为布尔值。"))?;
            if value && crate::desktop::safe(window) {
                return Err(PluginError::new("E_UNSUPPORTED", "安全布局已锁定"));
            }
            window.set_always_on_top(value).map_err(internal)?;
        }
        _ => crate::desktop::operate(window, method, &params, options.frame == Frame::Custom)?,
    }
    window
        .emit(
            "plugin-window-state-changed",
            json!({"sessionId":session_id}),
        )
        .map_err(internal)?;
    Ok(Value::Null)
}

pub fn emit_state_changed(window: &tauri::Window) {
    let Some(state) = window.app_handle().try_state::<AppState>() else {
        return;
    };
    let session_id = state.plugin_sessions.lock().ok().and_then(|sessions| {
        sessions
            .iter()
            .find(|(_, session)| session.ready && session.owns_window(window.label()))
            .map(|(id, _)| id.clone())
    });
    if let Some(session_id) = session_id {
        let _ = window.emit(
            "plugin-window-state-changed",
            json!({"sessionId":session_id}),
        );
    }
}

pub fn initial_size(
    options: ResolvedOptions,
    saved: Option<WindowSize>,
    available: Option<(f64, f64)>,
) -> (f64, f64) {
    let requested = saved.unwrap_or(WindowSize {
        width: options.width,
        height: options.height,
    });
    let (available_width, available_height) = available.unwrap_or((8192.0, 8192.0));
    // If a monitor is smaller than a declared minimum, native constraints still
    // preserve the plugin's minimum. Never produce an invalid builder range.
    (
        requested
            .width
            .max(options.min_width)
            .min(options.max_width)
            .min(available_width.max(options.min_width)),
        requested
            .height
            .max(options.min_height)
            .min(options.max_height)
            .min(available_height.max(options.min_height)),
    )
}

pub fn remember_geometry(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
        return;
    }
    let Some(state) = window.app_handle().try_state::<AppState>() else {
        return;
    };
    let session = state.plugin_sessions.lock().ok().and_then(|sessions| {
        sessions
            .iter()
            .find(|(_, session)| session.can_load_window(window.label()))
            .map(|(id, session)| (id.clone(), session.plugin_id.clone()))
    });
    let Some((session_id, plugin_id)) = session else {
        return;
    };
    let options = state.plugin_launches.lock().ok().and_then(|launches| {
        launches.get(&session_id).map(|launch| {
            launch
                .runtime
                .manifest
                .window
                .clone()
                .unwrap_or_default()
                .resolve()
        })
    });
    let Some(options) = options else {
        return;
    };
    if options.frame == Frame::Custom
        && state
            .plugin_window_frames
            .lock()
            .ok()
            .is_some_and(|frames| frames.contains_key(window.label()))
    {
        return;
    }
    if let (Ok(size), Ok(scale), Ok(database)) = (
        window.inner_size(),
        window.scale_factor(),
        state.database.lock(),
    ) {
        if scale.is_finite() && scale > 0.0 {
            let size = WindowSize {
                width: size.width as f64 / scale,
                height: size.height as f64 / scale,
            };
            if size.width >= options.min_width && size.height >= options.min_height {
                let _ = database.save_plugin_window_size(&plugin_id, size);
            }
        }
        if options.position == PositionPolicy::Remember {
            if let Ok(position) = window.outer_position() {
                let _ = database.save_plugin_window_position(&plugin_id, position.x, position.y);
            }
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_shadow_defaults_follow_the_frame_and_explicit_preferences_win() {
        let host = PluginWindowOptions::default().resolve();
        assert_eq!(host.frame, Frame::Host);
        assert!(host.shadow);
        let custom = PluginWindowOptions {
            frame: Some(Frame::Custom),
            ..Default::default()
        };
        assert!(!custom.resolve().shadow);
        assert!(
            !PluginWindowOptions {
                shadow: Some(false),
                ..Default::default()
            }
            .resolve()
            .shadow
        );
        assert!(
            PluginWindowOptions {
                shadow: Some(true),
                ..custom
            }
            .resolve()
            .shadow
        );
    }

    #[test]
    fn custom_windows_support_small_sizes_and_bound_omitted_defaults() {
        let options: PluginWindowOptions = serde_json::from_value(
            json!({"frame":"custom","width":128,"height":96,"maxWidth":256,"maxHeight":256}),
        )
        .unwrap();
        options.validate().unwrap();
        let resolved = options.resolve();
        assert_eq!(resolved.min_width, 64.0);
        assert!(!resolved.transparent);
        assert_eq!(initial_size(resolved, None, None), (128.0, 96.0));
        let options: PluginWindowOptions =
            serde_json::from_value(json!({"frame":"custom","maxWidth":128,"maxHeight":96}))
                .unwrap();
        options.validate().unwrap();
        assert_eq!(initial_size(options.resolve(), None, None), (128.0, 96.0));
    }

    #[test]
    fn invalid_window_ranges_and_host_minimum_are_rejected() {
        for input in [
            json!({"width":128}),
            json!({"minWidth":64}),
            json!({"maxHeight":128}),
            json!({"frame":"custom","minWidth":256,"maxWidth":128}),
            json!({"frame":"custom","width":9000}),
            json!({"frame":"custom","height":63}),
        ] {
            let options: PluginWindowOptions = serde_json::from_value(input.clone()).unwrap();
            assert!(options.validate().is_err(), "accepted {input}");
        }
        for input in [
            json!({"frame":"other"}),
            json!({"resizable":"true"}),
            json!({"unknown":true}),
        ] {
            assert!(serde_json::from_value::<PluginWindowOptions>(input).is_err());
        }
        for field in [
            "frame",
            "width",
            "height",
            "minWidth",
            "minHeight",
            "maxWidth",
            "maxHeight",
            "resizable",
            "maximizable",
            "transparent",
            "shadow",
            "position",
        ] {
            assert!(serde_json::from_value::<PluginWindowOptions>(json!({(field):null})).is_err());
        }
    }

    #[test]
    fn host_frame_recovery_makes_controls_accessible_even_with_smaller_custom_maximums() {
        let options: PluginWindowOptions = serde_json::from_value(json!({
            "frame":"custom", "width":128, "height":96, "maxWidth":256, "maxHeight":256,
            "resizable":false, "maximizable":false,
        }))
        .unwrap();
        options.validate().unwrap();
        let recovered = recovery_options(options.resolve());
        assert_eq!((recovered.min_width, recovered.min_height), (520.0, 380.0));
        assert_eq!((recovered.max_width, recovered.max_height), (520.0, 380.0));
        assert!(!recovered.resizable);
        assert!(!recovered.maximizable);
        assert_eq!(initial_size(options.resolve(), None, None), (128.0, 96.0));
    }

    #[test]
    fn reopening_clamps_saved_sizes_and_monitor_bounds() {
        let options = PluginWindowOptions::default().resolve();
        assert_eq!(
            initial_size(
                options,
                Some(WindowSize {
                    width: 9000.0,
                    height: 12.0
                }),
                Some((1200.0, 900.0))
            ),
            (1200.0, 380.0)
        );
        assert_eq!(
            initial_size(options, None, Some((320.0, 200.0))),
            (520.0, 380.0)
        );
    }

    #[test]
    fn resize_directions_and_request_shapes_are_strict() {
        assert!(resize_direction(&json!({"direction":"NorthWest"})).is_ok());
        assert!(resize_direction(&json!({"direction":"left"})).is_err());
        assert!(number(&json!({"x":"12"}), "x").is_err());
        assert!(validate_fields(&json!({"x":12,"sessionId":"other"}), &["x"]).is_err());
    }
}
