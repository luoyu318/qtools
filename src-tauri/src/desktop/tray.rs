use super::*;
fn items(t: &V) -> impl Iterator<Item = &V> {
    t["menu"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|a| std::iter::once(a).chain(a["items"].as_array().into_iter().flatten()))
}
fn menu_actions(t: &V) -> impl Iterator<Item = &V> {
    items(t).chain(t.get("click")).chain(t.get("doubleClick"))
}
pub fn validate_tray(t: &V, m: &ManifestV1) -> Result<(), String> {
    if m.manifest_version != 3
        || !t.is_object()
        || t.get("menu").is_some_and(|x| !x.is_array())
        || t.get("tooltip")
            .is_some_and(|x| x.as_str().is_none_or(|s| s.len() > 256))
    {
        return Err("invalid tray".into());
    }
    if let Some(icon) = t.get("icon") {
        let path = icon.as_str().ok_or("invalid icon")?;
        if !path.starts_with("data:image/png;base64,") {
            crate::plugin::validate_package_path(path)?;
        }
    }
    if items(t).count() > 64 {
        return Err("too many menu items".into());
    }
    for item in items(t) {
        if item["type"] == "separator" {
            continue;
        }
        if !item["label"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 512)
            || !item["id"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 128)
        {
            return Err("invalid menu item".into());
        }
        if item["type"] == "submenu"
            && !item["items"]
                .as_array()
                .is_some_and(|v| !v.is_empty() && v.iter().all(|x| x["type"] != "submenu"))
        {
            return Err("invalid submenu".into());
        }
    }
    let mut ids = HashSet::new();
    for a in menu_actions(t) {
        if a["type"] == "separator" {
            continue;
        }
        if !matches!(
            a["type"].as_str(),
            Some("show" | "command" | "event" | "submenu")
        ) {
            return Err("invalid tray action".into());
        }
        if let Some(id) = a.get("id") {
            if !ids.insert(id.as_str().ok_or("invalid id")?) {
                return Err("duplicate menu id".into());
            }
        }
        if a["type"] != "event"
            && a["type"] != "submenu"
            && !m.contributes.commands.iter().any(|c| {
                a["commandId"] == c.id
                    && (a["type"] != "show"
                        || matches!(c.mode.unwrap_or_default(), crate::plugin::CommandMode::View))
            })
        {
            return Err("unknown tray command".into());
        }
    }
    Ok(())
}
pub(super) fn windows(app: &AppHandle, id: &str) -> Vec<(String, Panel)> {
    desktop(app)
        .windows
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, p)| p.id == id)
        .map(|(k, p)| (k.clone(), p.clone()))
        .collect()
}
fn show(app: &AppHandle, id: &str, c: &str) -> Result<(), String> {
    if let Some((k, _)) = windows(app, id)
        .iter()
        .find(|(_, p)| c.is_empty() || p.command == c)
    {
        let w = app.get_webview_window(k).ok_or("window closed")?;
        w.unminimize().map_err(error)?;
        w.show().map_err(error)?;
        return w.set_focus().map_err(error);
    }
    if c.is_empty() {
        return Err("no UI".into());
    }
    run(app, id, c);
    Ok(())
}
fn run(app: &AppHandle, id: &str, c: &str) {
    let app = app.clone();
    let input = crate::plugin::StartSessionInput {
        plugin_id: id.into(),
        command_id: c.into(),
        invocation: "shortcut".into(),
        query: String::new(),
        context: None,
    };
    tauri::async_runtime::spawn(async move {
        let Some(main) = app.get_webview_window("main") else {
            return;
        };
        let state = app.state::<AppState>();
        let _guard = state.plugin_activation_lock.lock().await;
        if windows(&app, &input.plugin_id)
            .iter()
            .any(|(_, p)| p.command == input.command_id)
        {
            return;
        }
        match crate::start_plugin_session_from(app.clone(), main.clone(), input, crate::PluginLaunchSource::Plugin).await {
            Ok(l) => {
                if let Err(e) = launch(app.clone(), main, &l).await {
                    eprintln!("{e}")
                }
            }
            Err(e) => eprintln!("{e}"),
        }
    });
}
fn action(app: &AppHandle, id: &str, a: &V, trigger: &str) {
    let c = a["commandId"].as_str().unwrap_or("");
    match a["type"].as_str() {
        Some("event") => {
            let event = json!({"eventId":next(),"trigger":trigger,"iconId":id,"id":a["id"]});
            if !app
                .state::<AppState>()
                .plugin_runtime
                .tray_event(id, event.clone())
            {
                if let Some((label, _)) = windows(app, id).first() {
                    let _ = app.emit_to(label.as_str(), "plugin-tray-event", event);
                }
            }
        }
        Some("command") => crate::plugin_commands::dispatch_shortcut(
            app.clone(),
            crate::plugin_shortcuts::Binding {
                plugin_id: id.into(),
                command_id: c.into(),
                shortcut: String::new(),
            },
        ),
        Some("recover") => {
            for (k, _) in windows(app, id) {
                if let Some(w) = app.get_webview_window(&k) {
                    recover(&w)
                }
            }
        }
        Some("exit") => {
            let handle = app.clone();
            let id = id.to_owned();
            tauri::async_runtime::spawn(async move {
                let _ = crate::revoke_plugin_sessions(&handle, &id).await;
            });
        }
        _ => {
            let _ = show(app, id, c);
        }
    }
}
pub fn running_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Submenu<tauri::Wry>> {
    let menu = tauri::menu::Submenu::new(app, "运行中的插件", true)?;
    *desktop(app).running.lock().unwrap() = Some(menu.clone());
    refresh(app);
    Ok(menu)
}
pub(super) fn refresh(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        use tauri::menu::{MenuItem, Submenu};
        let app = &handle;
        let d = desktop(app);
        let Some(root) = d.running.lock().unwrap().clone() else {
            return;
        };
        let mut names: std::collections::BTreeMap<String, String> = d
            .trays
            .lock()
            .unwrap()
            .keys()
            .map(|id| (id.clone(), id.clone()))
            .collect();
        for p in d.windows.lock().unwrap().values() {
            names.insert(p.id.clone(), p.name.clone());
        }
        for s in app.state::<AppState>().plugin_runtime.statuses() {
            if s.status == "running" {
                names.entry(s.plugin_id.clone()).or_insert(s.plugin_id);
            }
        }
        if let Ok(items) = root.items() {
            for _ in items {
                let _ = root.remove_at(0);
            }
        }
        for (id, name) in names {
            let label = if crate::dev::projects::is_development_plugin(app, &id) {
                format!("开发 · {name}")
            } else {
                name
            };
            let Ok(sub) = Submenu::new(app, label, true) else {
                continue;
            };
            for (key, title) in [
                ("show", "显示窗口"),
                ("recover", "恢复可操作窗口"),
                ("exit", "退出插件"),
            ] {
                let enabled = key == "exit" || !windows(app, &id).is_empty();
                if let Ok(item) = MenuItem::with_id(
                    app,
                    format!("running:{key}:{id}"),
                    title,
                    enabled,
                    None::<&str>,
                ) {
                    let _ = sub.append(&item);
                }
            }
            let _ = root.append(&sub);
        }
        if let Ok(item) = MenuItem::with_id(
            app,
            "restore-plugins",
            "恢复所有插件窗口",
            true,
            None::<&str>,
        ) {
            let _ = root.append(&item);
        }
    });
}
pub fn menu(app: &AppHandle, key: &str) {
    if let Some((kind, id)) = key.strip_prefix("running:").and_then(|k| k.split_once(':')) {
        action(app, id, &json!({"type":kind}), "menu");
        return;
    }

    if key == "restore-plugins" {
        let labels: Vec<_> = desktop(app)
            .windows
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for k in labels {
            if let Some(w) = app.get_webview_window(&k) {
                recover(&w)
            }
        }
        return;
    }
    let Some((rev, index)) = key
        .strip_prefix("plugin-tray-")
        .and_then(|k| k.split_once('-'))
    else {
        return;
    };
    let found = desktop(app)
        .trays
        .lock()
        .unwrap()
        .iter()
        .find(|(_, i)| i.revision.to_string() == rev)
        .map(|(id, i)| {
            (
                id.clone(),
                match index {
                    "recover" | "exit" => json!({"type":index}),
                    _ => items(&i.config)
                        .nth(index.parse::<usize>().unwrap_or(999))
                        .cloned()
                        .unwrap_or_default(),
                },
            )
        });
    if let Some((id, a)) = found {
        action(app, &id, &a, "menu")
    }
}
pub fn stopped(app: &AppHandle, id: &str) {
    if windows(app, id).is_empty() {
        remove(app, id)
    }
}
pub fn remove(app: &AppHandle, id: &str) {
    let old = desktop(app).trays.lock().unwrap().remove(id);
    if let Some(old) = old {
        app.remove_tray_by_id(old._tray.id());
    }
    refresh(app);
}
pub fn register(app: &AppHandle, m: &ManifestV1, t: V, replace: bool) -> Result<(), String> {
    register_at(app, m, t, replace, None)
}
fn register_at(
    app: &AppHandle,
    m: &ManifestV1,
    t: V,
    replace: bool,
    expected: Option<u64>,
) -> Result<(), String> {
    use tauri::{
        menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    if !replace && desktop(app).trays.lock().unwrap().contains_key(&m.id) {
        return Ok(());
    }
    validate_tray(&t, m)?;
    let rev = next();
    let key = |idx: &str| format!("plugin-tray-{rev}-{idx}");
    let menu = Menu::new(app).map_err(error)?;
    let mut sub = None;
    let mut remaining = 0;
    for (i, a) in items(&t).enumerate() {
        let k = key(&i.to_string());
        let enabled = a["enabled"] != false;
        let label = a["label"].as_str().unwrap_or("");
        if a["type"] == "submenu" {
            let child = tauri::menu::Submenu::new(app, label, enabled).map_err(error)?;
            menu.append(&child).map_err(error)?;
            sub = Some(child);
            remaining = a["items"].as_array().unwrap().len();
            continue;
        }
        let target = sub.as_ref().filter(|_| remaining > 0);
        remaining = remaining.saturating_sub(1);
        let append = |item: &dyn tauri::menu::IsMenuItem<tauri::Wry>| {
            match target {
                Some(s) => s.append(item),
                None => menu.append(item),
            }
            .map_err(error)
        };
        if a["type"] == "separator" {
            append(&PredefinedMenuItem::separator(app).map_err(error)?)?;
        } else if let Some(checked) = a["checked"].as_bool() {
            append(
                &CheckMenuItem::with_id(app, k, label, enabled, checked, None::<&str>)
                    .map_err(error)?,
            )?;
        } else {
            append(&MenuItem::with_id(app, k, label, enabled, None::<&str>).map_err(error)?)?;
        }
    }
    for (id, title) in [("recover", "恢复可操作窗口"), ("exit", "退出插件")] {
        menu.append(&MenuItem::with_id(app, key(id), title, true, None::<&str>).map_err(error)?)
            .map_err(error)?;
    }
    let id = m.id.clone();
    let cfg = t.clone();
    let mut builder = TrayIconBuilder::with_id(key("icon"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(t["tooltip"].as_str().unwrap_or(&m.name));
    let mut icon = app.default_window_icon().cloned();
    if let Some(path) = t["icon"].as_str().or(m.icon.as_deref()) {
        if path.starts_with("data:") {
            icon = crate::plugin_window_icon(path)
        } else {
            crate::plugin::validate_package_path(path)?;
            let dir = crate::dev::projects::source_root(app, &id)
                .unwrap_or_else(|| app.state::<AppState>().plugin_directory.join(&id));
            if let Ok(file) = dir.join(path).canonicalize() {
                if file.starts_with(dir.canonicalize().map_err(error)?)
                    && file.metadata().map_err(error)?.len() <= 262144
                {
                    use base64::Engine;
                    icon = crate::plugin_window_icon(&format!(
                        "data:image/png;base64,{}",
                        crate::BASE64.encode(std::fs::read(file).map_err(error)?)
                    ));
                }
            }
        }
    }
    if let Some(image) = icon {
        builder = builder.icon(image)
    }
    #[cfg(windows)]
    let interval =
        unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() } as u64;
    #[cfg(not(windows))]
    let interval = 500;
    let clicked = std::sync::Arc::new(AtomicU64::new(0));
    let tray = builder
        .on_tray_icon_event(move |tray, event| {
            let app = tray.app_handle();
            if !desktop(app)
                .trays
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|i| i.revision == rev)
            {
                return;
            }
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if cfg.get("doubleClick").is_none() {
                    action(app, &id, &cfg["click"], "click");
                    return;
                }
                let ticket = next();
                if clicked.swap(ticket, Ordering::SeqCst) != 0 {
                    clicked.store(0, Ordering::SeqCst);
                    action(app, &id, &cfg["doubleClick"], "doubleClick");
                    return;
                }
                let handle = app.clone();
                let id = id.clone();
                let a = cfg["click"].clone();
                let clicked = clicked.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(interval)).await;
                    if clicked
                        .compare_exchange(ticket, 0, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                        && desktop(&handle)
                            .trays
                            .lock()
                            .unwrap()
                            .get(&id)
                            .is_some_and(|i| i.revision == rev)
                    {
                        action(&handle, &id, &a, "click")
                    }
                });
            }
        })
        .build(app)
        .map_err(error)?;
    let d = desktop(app);
    let mut icons = d.trays.lock().unwrap();
    let current = icons.get(&m.id).map(|icon| icon.revision);
    if (!replace && current.is_some()) || (expected.is_some() && current != expected) {
        drop(icons);
        app.remove_tray_by_id(tray.id());
        return if replace {
            Err("stale revision".into())
        } else {
            Ok(())
        };
    }
    let old = icons.insert(
        m.id.clone(),
        Icon {
            config: t,
            revision: rev,
            _tray: tray,
        },
    );
    drop(icons);
    if let Some(old) = old {
        app.remove_tray_by_id(old._tray.id());
    }
    refresh(app);
    Ok(())
}
pub fn request(app: &AppHandle, m: &ManifestV1, method: &str, v: V) -> Result<V, String> {
    let id = &m.id;
    match method {
        "window.show" => {
            let c = v["commandId"].as_str().ok_or("missing commandId")?;
            if !m.contributes.commands.iter().any(|x| {
                x.id == c && matches!(x.mode.unwrap_or_default(), crate::plugin::CommandMode::View)
            }) {
                return Err("unknown UI command".into());
            }
            show(app, id, c)?;
        }
        "tray.create" => register(app, m, v, true)?,
        "tray.update" => {
            let (mut t, revision) = {
                let d = desktop(app);
                let icons = d.trays.lock().unwrap();
                let i = icons.get(id).ok_or("tray missing")?;
                if v.get("revision").is_some_and(|r| r != i.revision) {
                    return Err("stale revision".into());
                }
                (i.config.clone(), i.revision)
            };
            for (k, x) in v.as_object().ok_or("invalid update")? {
                if k != "revision" {
                    t[k] = x.clone()
                }
            }
            register_at(app, m, t, true, Some(revision))?
        }
        "tray.remove" => remove(app, id),
        "tray.getState" => (),
        _ => return Err("unsupported".into()),
    }
    Ok(desktop(app)
        .trays
        .lock()
        .unwrap()
        .get(id)
        .map(|i| json!({"revision":i.revision,"config":i.config}))
        .unwrap_or(V::Null))
}
