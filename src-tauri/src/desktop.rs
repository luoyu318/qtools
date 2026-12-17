//! Independent plugin windows, close coordination and per-plugin desktop preferences.
mod effects;
mod tray;
use crate::{
    error,
    plugin::{ManifestV1, PluginLaunch},
    plugin_host::PluginError,
    plugin_window::{Frame, PluginWindowOptions},
    AppState,
};
use effects::*;
use serde_json::{json, Value as V};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow as Web, Window};
pub use tray::{menu, register, remove, request, running_menu, stopped, validate_tray};
use tray::{refresh, windows};
static NEXT: AtomicU64 = AtomicU64::new(1);
fn next() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}
#[derive(Default)]
pub struct Desktop {
    cold: Mutex<HashSet<String>>,
    windows: Mutex<HashMap<String, Panel>>,
    trays: Mutex<HashMap<String, Icon>>,
    prefs: Mutex<HashMap<String, V>>,
    running: Mutex<Option<tauri::menu::Submenu<tauri::Wry>>>,
}
#[derive(Clone, Default)]
struct Panel {
    id: String,
    name: String,
    command: String,
    hide: bool,
    watch: bool,
    force: bool,
    pending: u64,
    tracking: u64,
    safe: bool,
    shape: V,
    opacity: f64,
    hit: V,
    backdrop: String,
    failure: String,
    layered: bool,
}
struct Icon {
    config: V,
    revision: u64,
    _tray: tauri::tray::TrayIcon,
}
fn desktop(app: &AppHandle) -> tauri::State<'_, Desktop> {
    app.state::<Desktop>()
}
fn get(w: &Web) -> Option<Panel> {
    desktop(w.app_handle())
        .windows
        .lock()
        .ok()?
        .get(w.label())
        .cloned()
}
pub fn safe(w: &Web) -> bool {
    get(w).is_some_and(|p| p.safe)
}
fn change(app: &AppHandle, label: &str, f: impl FnOnce(&mut Panel)) {
    if let Some(p) = desktop(app).windows.lock().unwrap().get_mut(label) {
        f(p)
    }
}
fn open_mode(m: &ManifestV1, c: &str, p: &V) -> bool {
    p["commands"][c]
        .as_str()
        .or(p["openMode"].as_str())
        .or_else(|| {
            m.contributes
                .commands
                .iter()
                .find(|x| x.id == c)?
                .open_mode
                .as_deref()
        })
        .or_else(|| m.window.as_ref()?.open_mode.as_deref())
        == Some("detached")
}
pub fn detached(app: &AppHandle, m: &ManifestV1, c: &str) -> bool {
    let d = desktop(app);
    let prefs = d.prefs.lock().unwrap();
    open_mode(m, c, prefs.get(&m.id).unwrap_or(&V::Null))
}
pub async fn launch(app: AppHandle, w: Web, l: &PluginLaunch) -> Result<(), String> {
    let sid = l.activation.session_id.clone();
    let state = app.state::<AppState>();
    // Reserve the transfer without mounting an iframe in main.
    state
        .plugin_sessions
        .lock()
        .map_err(error)?
        .get_mut(&sid)
        .ok_or("session expired")?
        .ready = true;
    desktop(&app).cold.lock().unwrap().insert(sid.clone());
    let result = crate::open_plugin_window(app.clone(), w, sid.clone(), None).await;
    if result.is_err() {
        abort_cold(&app, &sid)
    }
    result
}
pub fn abort_cold(app: &AppHandle, id: &str) {
    if desktop(app).cold.lock().unwrap().remove(id) {
        let s = app.state::<AppState>();
        s.plugin_sessions.lock().unwrap().remove(id);
        s.plugin_launches.lock().unwrap().remove(id);
        crate::plugin_platform::cleanup_session(&s, id);
        crate::dev::view_closed(app, id);
    }
}
pub fn ready(w: &Web, id: &str) {
    if !w.label().starts_with("plugin-") {
        return;
    }
    desktop(w.app_handle()).cold.lock().unwrap().remove(id);
    let m = w
        .state::<AppState>()
        .plugin_launches
        .lock()
        .unwrap()
        .get(id)
        .map(|l| (l.runtime.manifest.clone(), l.activation.command_id.clone()));
    if let Some((m, c)) = m {
        change(w.app_handle(), w.label(), |p| p.command = c);
        refresh(w.app_handle());
        if let Some(t) = &m.tray {
            let _ = register(w.app_handle(), &m, t.clone(), false);
        }
    }
}
pub fn validate_options(o: &PluginWindowOptions) -> Result<(), String> {
    if !matches!(o.open_mode.as_deref(), None | Some("embedded" | "detached"))
        || !matches!(
            o.close_behavior.as_deref(),
            None | Some("close" | "hideToTray")
        )
        || !matches!(
            o.backdrop.as_deref(),
            None | Some("none" | "mica" | "blur" | "acrylic")
        )
        || !(0.0..=1.0).contains(&o.opacity.unwrap_or(1.0))
    {
        return Err("invalid window options".into());
    }
    if let Some(s) = &o.shape {
        if o.frame != Some(Frame::Custom) {
            return Err("shape requires custom frame".into());
        }
        geometry(s, false)?;
    }
    Ok(())
}
fn apply(w: &Web, p: &mut Panel, method: &str, v: &V, custom: bool) -> Result<(), String> {
    match method {
        "window.show" | "window.focus" => {
            w.unminimize().map_err(error)?;
            w.show().map_err(error)?;
            w.set_focus().map_err(error)?;
        }
        "window.hide" => w.hide().map_err(error)?,
        "window.setOpacity" => {
            let n = number(&v["opacity"])?;
            if !(0.0..=1.0).contains(&n) {
                return Err("invalid opacity".into());
            }
            let owned = native::opacity(w, n, p.layered)?;
            if let Err(e) = w.set_ignore_cursor_events(n == 0. || p.hit["mode"] == "passthrough") {
                let _ = native::opacity(w, p.opacity, owned);
                return Err(error(e));
            }
            p.layered = if n > 0. && n < 1. {
                native::opacity(w, n, owned)?
            } else {
                owned
            };
            p.opacity = n;
        }
        "window.setShape" => {
            geometry(&v["shape"], false)?;
            if !custom && v["shape"]["type"] != "rect" {
                return Err("requires custom frame".into());
            }
            native::shape(w, &v["shape"])?;
            p.shape = v["shape"].clone()
        }
        "window.setBackdrop" => {
            let name = v["backdrop"].as_str().ok_or("invalid backdrop")?;
            backdrop(w, name)?;
            p.backdrop = name.into()
        }
        "window.setHitTest" => {
            hit(v)?;
            if v["mode"] == "regions" && !custom {
                return Err("requires custom frame".into());
            }
            w.set_ignore_cursor_events(p.opacity == 0. || v["mode"] == "passthrough")
                .map_err(error)?;
            if p.opacity > 0. && p.opacity < 1. {
                p.layered = native::opacity(w, p.opacity, p.layered)?;
            }
            p.hit = v.clone()
        }
        "window.watchClose" => p.watch = v["enabled"].as_bool().ok_or("invalid enabled")?,
        "window.detach" => (),
        _ => return Err("unsupported".into()),
    }
    Ok(())
}
pub fn operate(w: &Web, method: &str, v: &V, custom: bool) -> Result<(), PluginError> {
    let mut p = get(w).ok_or_else(|| PluginError::new("E_NO_VIEW", "窗口已关闭"))?;
    if p.safe
        && matches!(
            method,
            "window.hide"
                | "window.setOpacity"
                | "window.setHitTest"
                | "window.setBackdrop"
                | "window.setShape"
        )
    {
        return Err(PluginError::new("E_UNSUPPORTED", "安全布局已锁定"));
    }
    if method == "window.resolveClose" {
        let token = v["requestId"].as_u64().unwrap_or(0);
        if token == 0 || p.pending != token {
            return Err(PluginError::new("E_INVALID_PARAMS", "关闭请求已失效"));
        }
        finish(w, token, v["action"].as_str().unwrap_or("cancel"));
        return Ok(());
    }
    if v["mode"] == "regions" && !region_enabled() {
        return Err(PluginError::new("E_UNSUPPORTED", "局部穿透不可用"));
    }
    apply(w, &mut p, method, v, custom).map_err(|e| PluginError::new("E_INVALID_PARAMS", &e))?;
    let generation = next();
    change(w.app_handle(), w.label(), |q| match method {
        "window.setOpacity" => {
            q.layered = p.layered;
            q.opacity = p.opacity
        }
        "window.setHitTest" => {
            q.layered = p.layered;
            q.hit = p.hit;
            q.tracking = generation
        }
        "window.setShape" => q.shape = p.shape,
        "window.setBackdrop" => q.backdrop = p.backdrop,
        "window.watchClose" => q.watch = p.watch,
        _ => (),
    });
    if method == "window.setHitTest" && v["mode"] == "regions" {
        track_regions(w.clone(), generation, v["regions"].clone())
    }
    Ok(())
}
pub fn describe(w: &Web, v: &mut V) {
    v["visible"] = json!(w.is_visible().unwrap_or(false));
    v["focused"] = json!(w.is_focused().unwrap_or(false));
    if let Some(p) = get(w) {
        v["opacity"] = json!(p.opacity);
        v["shape"] = p.shape;
        v["hitTest"] = if p.opacity == 0. {
            json!({"mode":"passthrough"})
        } else {
            p.hit
        };
        v["backdrop"] = json!(p.backdrop);
        v["fallbackReason"] = json!(p.failure);
        v["safeMode"] = json!(p.safe);
        v["supportsRegions"] = json!(region_enabled() && v["frame"] == "custom")
    }
}
pub fn initialize(w: &Web, m: &ManifestV1) {
    let o = m.window.clone().unwrap_or_default();
    let mut p = Panel {
        id: m.id.clone(),
        name: m.name.clone(),
        opacity: 1.,
        shape: json!({"type":"rect"}),
        hit: json!({"mode":"normal"}),
        backdrop: "none".into(),
        hide: o.close_behavior.as_deref() == Some("hideToTray"),
        ..Default::default()
    };
    for (method, v) in [
        ("window.setShape", o.shape.map(|s| json!({"shape":s}))),
        ("window.setOpacity", o.opacity.map(|n| json!({"opacity":n}))),
        (
            "window.setBackdrop",
            o.backdrop.map(|b| json!({"backdrop":b})),
        ),
    ] {
        if let Some(v) = v {
            if let Err(e) = apply(w, &mut p, method, &v, o.frame == Some(Frame::Custom)) {
                p.failure = e
            }
        }
    }
    desktop(w.app_handle())
        .windows
        .lock()
        .unwrap()
        .insert(w.label().into(), p);
}
pub fn frame_changed(w: &Web, frame: Frame) {
    if frame == Frame::Custom {
        change(w.app_handle(), w.label(), |q| q.safe = false);
        return;
    }
    if let Some(p) = get(w).filter(|p| !p.safe) {
        if p.shape["type"] != "rect" {
            let _ = operate(
                w,
                "window.setShape",
                &json!({"shape":{"type":"rect"}}),
                true,
            );
        }
        if p.hit["mode"] != "normal" {
            let _ = operate(w, "window.setHitTest", &json!({"mode":"normal"}), true);
        }
        if p.opacity == 0. {
            let _ = operate(w, "window.setOpacity", &json!({"opacity":1}), true);
        }
    }
}
pub fn resize(w: &Window) {
    let shape = desktop(w.app_handle())
        .windows
        .lock()
        .unwrap()
        .get(w.label())
        .map(|p| p.shape.clone());
    if let Some(s) = shape.filter(|s| s["type"] != "rect") {
        if let Some(web) = w.app_handle().get_webview_window(w.label()) {
            let _ = native::shape(&web, &s);
        }
    }
}
pub fn destroyed(w: &Window) {
    let d = desktop(w.app_handle());
    let panel = d.windows.lock().unwrap().remove(w.label());
    if let Some(p) = panel {
        refresh(w.app_handle());
        if !d.windows.lock().unwrap().values().any(|q| q.id == p.id)
            && !w
                .state::<AppState>()
                .plugin_runtime
                .statuses()
                .iter()
                .any(|s| s.plugin_id == p.id && s.status == "running")
        {
            remove(w.app_handle(), &p.id)
        }
    }
}
fn policy(app: &AppHandle, p: &Panel) -> bool {
    match desktop(app)
        .prefs
        .lock()
        .unwrap()
        .get(&p.id)
        .and_then(|v| v["closeBehavior"].as_str())
    {
        Some("close") => false,
        Some("hideToTray") => true,
        _ => p.hide,
    }
}
pub fn intercept(w: &Window) -> bool {
    let app = w.app_handle();
    let Some(web) = app.get_webview_window(w.label()) else {
        return false;
    };
    let Some(p) = get(&web) else { return false };
    if p.force
        || p.safe
        || !w
            .state::<AppState>()
            .plugin_sessions
            .lock()
            .unwrap()
            .values()
            .any(|s| s.owns_window(w.label()))
    {
        return false;
    }
    if p.pending != 0 {
        return true;
    }
    if !p.watch {
        return policy(app, &p) && w.hide().is_ok();
    }
    let id = next();
    change(app, w.label(), |q| q.pending = id);
    let default_action = if policy(app, &p) { "hide" } else { "close" };
    let _ = w.emit(
        "plugin-close-request",
        json!({
            "requestId":id,"reason":"close","defaultAction":default_action
        }),
    );
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        if get(&web).is_some_and(|p| p.pending == id) {
            finish(&web, id, "cancel");
            let _ = web.emit("plugin-close-timeout", ());
        }
    });
    true
}
fn finish(w: &Web, id: u64, a: &str) {
    let Some(p) = get(w).filter(|p| p.pending == id) else {
        return;
    };
    let hide = match a {
        "default" => policy(w.app_handle(), &p),
        "hide" | "close" => {
            if desktop(w.app_handle())
                .prefs
                .lock()
                .unwrap()
                .get(&p.id)
                .is_some_and(|v| v["closeBehavior"].is_string())
            {
                policy(w.app_handle(), &p)
            } else {
                a == "hide"
            }
        }
        _ => {
            change(w.app_handle(), w.label(), |q| q.pending = 0);
            return;
        }
    };
    change(w.app_handle(), w.label(), |q| {
        q.pending = 0;
        q.force = !hide
    });
    if hide {
        let _ = w.hide();
    } else {
        let _ = w.close();
    }
}
fn recover(w: &Web) {
    if let Some(mut p) = get(w) {
        p.safe = false;
        for (m, v) in [
            ("window.setHitTest", json!({"mode":"normal"})),
            ("window.setOpacity", json!({"opacity":1})),
            ("window.setShape", json!({"shape":{"type":"rect"}})),
            ("window.setBackdrop", json!({"backdrop":"none"})),
        ] {
            let _ = apply(w, &mut p, m, &v, true);
        }
        p.safe = true;
        p.pending = 0;
        p.tracking = 0;
        change(w.app_handle(), w.label(), |q| *q = p);
        let _ = w.set_always_on_top(false);
        let _ = w.unmaximize();
        let _ = w.center();
        let _ = crate::plugin_window::set_plugin_window_frame(
            w.clone(),
            w.label().trim_start_matches("plugin-").into(),
            Frame::Host,
        );
    }
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}
fn path(app: &AppHandle) -> std::path::PathBuf {
    app.state::<AppState>()
        .data_directory
        .join("plugin-desktop.json")
}
pub fn load(app: &AppHandle) {
    if let Ok(data) = std::fs::read(path(app)) {
        *desktop(app).prefs.lock().unwrap() = serde_json::from_slice(&data).unwrap_or_default()
    }
}
#[tauri::command]
pub async fn desktop_control(
    window: Web,
    plugin_id: String,
    action_name: String,
    value: V,
) -> Result<V, String> {
    if action_name == "forceCurrent" && get(&window).is_some_and(|p| p.id == plugin_id) {
        change(window.app_handle(), window.label(), |p| p.force = true);
        window.close().map_err(error)?;
        return Ok(V::Null);
    }
    crate::host(&window)?;
    let app = window.app_handle();
    let d = desktop(app);
    match action_name.as_str() {
        "save" => {
            let mut prefs = d.prefs.lock().unwrap();
            prefs.insert(plugin_id.clone(), value);
            std::fs::write(path(app), serde_json::to_vec(&*prefs).map_err(error)?)
                .map_err(error)?;
        }
        "exit" => crate::revoke_plugin_sessions(app, &plugin_id).await?,
        "show" | "recover" | "close" | "resetLayout" => {
            for (label, _) in windows(app, &plugin_id) {
                if let Some(w) = app.get_webview_window(&label) {
                    match action_name.as_str() {
                        "resetLayout" => {
                            let sid = label.trim_start_matches("plugin-");
                            let m = app
                                .state::<AppState>()
                                .plugin_launches
                                .lock()
                                .unwrap()
                                .get(sid)
                                .map(|l| l.runtime.manifest.clone());
                            if let Some(m) = m {
                                let frame =
                                    m.window.as_ref().and_then(|o| o.frame).unwrap_or_default();
                                crate::plugin_window::set_plugin_window_frame(
                                    w.clone(),
                                    sid.into(),
                                    frame,
                                )
                                .map_err(|e| e.message)?;
                                initialize(&w, &m);
                                ready(&w, sid);
                            }
                        }
                        "recover" => recover(&w),
                        "close" => {
                            change(app, &label, |p| p.force = true);
                            let _ = w.close();
                        }
                        _ => {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                }
            }
        }
        "get" => (),
        _ => return Err("unknown action".into()),
    }
    let panels:Vec<_>=windows(app,&plugin_id).into_iter().filter_map(|(k,p)|{let w=app.get_webview_window(&k)?;Some(json!({"command":p.command,"visible":w.is_visible().ok(),"minimized":w.is_minimized().ok(),"hit":p.hit,"safe":p.safe}))}).collect();
    let prefs = d
        .prefs
        .lock()
        .unwrap()
        .get(&plugin_id)
        .cloned()
        .unwrap_or(json!({}));
    let tray = d.trays.lock().unwrap().contains_key(&plugin_id);
    Ok(json!({"prefs":prefs,"windows":panels,"tray":tray}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn input_geometry_uses_dpi_independent_client_coordinates() {
        let s = json!({"type":"ellipse","unit":"ratio","x":0.25,"y":0.25,"width":0.5,"height":0.5});
        assert!(contains(&s, 400., 200., 800., 400.));
        assert!(!contains(&s, 201., 101., 800., 400.));
        let triangle =
            json!({"type":"polygon","points":[{"x":0,"y":0},{"x":40,"y":0},{"x":20,"y":40}]});
        assert!(contains(&triangle, 20., 30., 100., 100.));
        assert!(!contains(&triangle, 2., 30., 100., 100.));
    }
    #[test]
    fn coordinates_and_complexity() {
        let valid = json!({"type":"polygon","unit":"ratio","points":[{"x":0,"y":0},{"x":1,"y":0},{"x":0.5,"y":1}]});
        assert_eq!(geometry(&valid, false), Ok(3));
        let crossing = json!({"type":"polygon","points":[{"x":0,"y":0},{"x":6,"y":6},{"x":0,"y":5},{"x":4,"y":0}]});
        assert!(geometry(&crossing, false).is_err());
        assert!(hit(&json!({"mode":"regions","regions":[valid]})).is_ok());
        assert!(hit(&json!({"mode":"regions","regions":[{"type":"ellipse","x":0,"y":0,"width":2,"height":1,"unit":"ratio"}]})).is_err());
        assert!(hit(&json!({"mode":"regions","regions":vec![valid;65]})).is_err());
    }
    #[test]
    fn defaults_and_overrides() {
        let mut m:ManifestV1=serde_json::from_value(json!({"manifestVersion":3,"id":"dev.example.demo","name":"demo","version":"1.0.0","engines":{"qtools":">=0.8.3"},"entry":"index.html","contributes":{"commands":[{"id":"main","title":"Open","keywords":["open"]}]}})).unwrap();
        assert!(!open_mode(&m, "main", &V::Null));
        m.window = Some(serde_json::from_value(json!({"openMode":"detached"})).unwrap());
        assert!(open_mode(&m, "main", &V::Null));
        m.contributes.commands[0].open_mode = Some("embedded".into());
        assert!(!open_mode(&m, "main", &V::Null));
        assert!(open_mode(&m, "main", &json!({"openMode":"detached"})));
        assert!(!open_mode(
            &m,
            "main",
            &json!({"openMode":"detached","commands":{"main":"embedded"}})
        ));
        assert!(validate_tray(&json!({"click":{"type":"show","commandId":"main"}}), &m).is_ok());
        assert!(
            validate_tray(&json!({"click":{"type":"show","commandId":"missing"}}), &m).is_err()
        );
    }
    #[test]
    fn invalid_window_contracts() {
        for v in [
            json!({"opacity":null}),
            json!({"opacity":1.01}),
            json!({"openMode":"popup"}),
            json!({"shape":{"type":"ellipse"}}),
            json!({"backdrop":"fog"}),
        ] {
            assert!(serde_json::from_value::<PluginWindowOptions>(v)
                .map_or(true, |o| validate_options(&o).is_err()));
        }
    }
}
