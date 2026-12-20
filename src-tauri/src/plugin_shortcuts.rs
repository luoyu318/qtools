use crate::{plugin, AppState};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
};
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

pub(crate) const MAX_BINDINGS: usize = 128;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    pub(crate) plugin_id: String,
    pub(crate) command_id: String,
    pub(crate) shortcut: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    #[serde(flatten)]
    binding: Binding,
    active: bool,
    error: Option<String>,
}

#[derive(Default, PartialEq, Eq)]
struct Registry {
    configured: Vec<Binding>,
    active: HashMap<u32, Binding>,
    errors: HashMap<(String, String), String>,
}

#[derive(Default)]
pub(crate) struct Shortcuts {
    gate: Mutex<()>,
    registry: Mutex<Registry>,
}

pub(crate) struct Change<'a> {
    shortcuts: &'a Shortcuts,
    _guard: MutexGuard<'a, ()>,
}

impl Shortcuts {
    pub(crate) fn begin_change(&self) -> Result<Change<'_>, String> {
        Ok(Change {
            shortcuts: self,
            _guard: self.gate.lock().map_err(crate::error)?,
        })
    }

    pub(crate) fn target(&self, shortcut: &Shortcut) -> Option<Binding> {
        self.registry
            .lock()
            .ok()?
            .active
            .get(&shortcut.id())
            .cloned()
    }
}

impl Change<'_> {
    pub(crate) fn check_host(&self, shortcut: &Shortcut) -> Result<(), String> {
        let registry = self.shortcuts.registry.lock().map_err(crate::error)?;
        if registry.configured.iter().any(|binding| {
            binding
                .shortcut
                .parse::<Shortcut>()
                .is_ok_and(|key| key.id() == shortcut.id())
        }) {
            return Err("此组合键已用于插件命令，请先在插件详情中解除绑定。".into());
        }
        Ok(())
    }
}

fn identity(binding: &Binding) -> (String, String) {
    (binding.plugin_id.clone(), binding.command_id.clone())
}

fn same_target(left: &Binding, right: &Binding) -> bool {
    left.plugin_id == right.plugin_id && left.command_id == right.command_id
}

fn parse_shortcut(value: &str) -> Result<Shortcut, String> {
    if value.len() > 128 {
        return Err("快捷键过长。".into());
    }
    let shortcut = value
        .parse::<Shortcut>()
        .map_err(|_| "快捷键无效，请使用如 Ctrl+Alt+K 的组合。")?;
    if shortcut.mods.is_empty() {
        return Err("请至少使用 Ctrl、Alt、Shift 或 Win 中的一个修饰键。".into());
    }
    Ok(shortcut)
}

fn validate_conflict(
    bindings: &[Binding],
    replacement: &Binding,
    host_shortcut: &Shortcut,
) -> Result<Shortcut, String> {
    let shortcut = parse_shortcut(&replacement.shortcut)?;
    if shortcut.id() == host_shortcut.id() {
        return Err("此组合键已用于呼出 Qtools，请选择其他组合。".into());
    }
    if bindings.iter().any(|binding| {
        identity(binding) != identity(replacement)
            && binding
                .shortcut
                .parse::<Shortcut>()
                .is_ok_and(|key| key.id() == shortcut.id())
    }) {
        return Err("此组合键已用于其他插件命令，请先解除原绑定。".into());
    }
    Ok(shortcut)
}

fn validate_shortcut_command(command: &plugin::PluginCommand) -> Result<(), String> {
    if command.internal {
        return Err("内部子窗不能绑定全局快捷键。".into());
    }
    Ok(())
}

fn retain_existing(bindings: &mut Vec<Binding>, plugins: &[plugin::InstalledPlugin]) {
    bindings.retain(|binding| {
        plugins.iter().any(|installed| {
            installed.manifest.id == binding.plugin_id
                && installed
                    .manifest
                    .contributes
                    .commands
                    .iter()
                    .any(|command| command.id == binding.command_id && !command.internal)
        })
    });
}

fn enabled(bindings: &[Binding], plugins: &[plugin::InstalledPlugin]) -> Vec<Binding> {
    bindings
        .iter()
        .filter(|binding| {
            plugins.iter().any(|installed| {
                installed.manifest.id == binding.plugin_id && installed.descriptor.enabled
            })
        })
        .cloned()
        .collect()
}

fn statuses(registry: &Registry) -> Vec<Status> {
    registry
        .configured
        .iter()
        .map(|binding| Status {
            binding: binding.clone(),
            active: binding
                .shortcut
                .parse::<Shortcut>()
                .is_ok_and(|key| registry.active.get(&key.id()) == Some(binding)),
            error: registry.errors.get(&identity(binding)).cloned(),
        })
        .collect()
}

pub(crate) fn refresh(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let _change = state.plugin_shortcuts.begin_change()?;
    let preferences = state.preferences.read().map_err(crate::error)?;
    let (mut configured, plugins) = {
        let database = state.database.lock().map_err(crate::error)?;
        (
            database.plugin_shortcuts()?,
            crate::installed_plugins(&database, &state.plugin_directory)?,
        )
    };
    let previous = configured.clone();
    retain_existing(&mut configured, &plugins);
    if configured != previous {
        state
            .database
            .lock()
            .map_err(crate::error)?
            .save_plugin_shortcuts(&configured)?;
    }
    let host_shortcut = preferences
        .hotkey
        .parse::<Shortcut>()
        .map_err(|_| "呼出快捷键无效。")?;
    let mut errors = HashMap::new();
    let mut desired = HashMap::new();
    for binding in enabled(&configured, &plugins) {
        match validate_conflict(&configured, &binding, &host_shortcut) {
            Ok(shortcut) => {
                desired.insert(shortcut.id(), binding);
            }
            Err(error) => {
                errors.insert(identity(&binding), error);
            }
        }
    }
    let mut active = state
        .plugin_shortcuts
        .registry
        .lock()
        .map_err(crate::error)?
        .active
        .clone();
    for (id, binding) in active.clone() {
        if desired.get(&id) != Some(&binding) {
            match binding
                .shortcut
                .parse::<Shortcut>()
                .map_err(crate::error)
                .and_then(|shortcut| {
                    app.global_shortcut()
                        .unregister(shortcut)
                        .map_err(crate::error)
                }) {
                Ok(()) => {
                    active.remove(&id);
                }
                Err(error) => {
                    errors.insert(identity(&binding), format!("快捷键未能释放：{error}"));
                }
            }
        }
    }
    for (id, binding) in desired {
        if active.get(&id) == Some(&binding) {
            continue;
        }
        let shortcut = parse_shortcut(&binding.shortcut)?;
        match app.global_shortcut().register(shortcut) {
            Ok(()) => {
                active.insert(id, binding);
            }
            Err(error) => {
                errors.insert(
                    identity(&binding),
                    format!("组合键被系统或其他应用占用：{error}"),
                );
            }
        }
    }
    let mut registry = state
        .plugin_shortcuts
        .registry
        .lock()
        .map_err(crate::error)?;
    let next = Registry {
        configured,
        active,
        errors,
    };
    let changed = *registry != next;
    *registry = next;
    drop(registry);
    if changed {
        let _ = app.emit("plugin-shortcuts-changed", ());
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn list_plugin_shortcuts(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<Status>, String> {
    crate::host(&window)?;
    refresh(&app)?;
    let state = app.state::<AppState>();
    let registry = state
        .plugin_shortcuts
        .registry
        .lock()
        .map_err(crate::error)?;
    Ok(statuses(&registry))
}

#[tauri::command]
pub(crate) fn set_plugin_shortcut(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    plugin_id: String,
    command_id: String,
    shortcut: Option<String>,
) -> Result<Vec<Status>, String> {
    crate::host(&window)?;
    let state = app.state::<AppState>();
    let _change = state.plugin_shortcuts.begin_change()?;
    let preferences = state.preferences.read().map_err(crate::error)?;
    let database = state.database.lock().map_err(crate::error)?;
    let plugins = crate::installed_plugins(&database, &state.plugin_directory)?;
    let installed = plugins
        .iter()
        .find(|installed| installed.manifest.id == plugin_id)
        .ok_or("插件未安装。")?;
    let command = installed.manifest.contributes.commands.iter()
        .find(|command| command.id == command_id)
        .ok_or("插件命令不存在。")?;
    if shortcut.is_some() {
        validate_shortcut_command(command)?;
    }
    let mut bindings = database.plugin_shortcuts()?;
    let mut active = state
        .plugin_shortcuts
        .registry
        .lock()
        .map_err(crate::error)?
        .active
        .clone();
    let previous = bindings
        .iter()
        .find(|binding| binding.plugin_id == plugin_id && binding.command_id == command_id)
        .cloned();
    let host_shortcut = preferences
        .hotkey
        .parse::<Shortcut>()
        .map_err(|_| "呼出快捷键无效。")?;
    let replacement = shortcut.map(|shortcut| Binding {
        plugin_id,
        command_id,
        shortcut,
    });
    let parsed = replacement
        .as_ref()
        .map(|binding| validate_conflict(&bindings, binding, &host_shortcut))
        .transpose()?;
    if bindings.len() >= MAX_BINDINGS && previous.is_none() && replacement.is_some() {
        return Err("插件快捷键数量已达 128 个，请先移除其他绑定。".into());
    }
    let old_shortcut = previous
        .as_ref()
        .map(|binding| parse_shortcut(&binding.shortcut))
        .transpose()?;
    let already_active = parsed.as_ref().is_some_and(|key| {
        replacement.as_ref().is_some_and(|binding| {
            active
                .get(&key.id())
                .is_some_and(|active| same_target(active, binding))
        })
    });
    let register_new = installed.descriptor.enabled && parsed.is_some() && !already_active;
    if register_new {
        app.global_shortcut()
            .register(parsed.ok_or("快捷键无效。")?)
            .map_err(|error| format!("组合键被系统或其他应用占用，原绑定保持不变：{error}"))?;
    }
    bindings.retain(|binding| {
        previous
            .as_ref()
            .is_none_or(|previous| identity(binding) != identity(previous))
    });
    if let Some(binding) = &replacement {
        bindings.push(binding.clone());
    }
    if let Err(error) = database.save_plugin_shortcuts(&bindings) {
        if register_new {
            if let Some(shortcut) = parsed {
                let _ = app.global_shortcut().unregister(shortcut);
            }
        }
        return Err(error);
    }
    if let Some(old) = old_shortcut {
        if parsed.is_none_or(|new| new.id() != old.id()) && active.contains_key(&old.id()) {
            if let Err(error) = app.global_shortcut().unregister(old) {
                let mut rollback = bindings.clone();
                if let Some(binding) = &replacement {
                    rollback.retain(|item| identity(item) != identity(binding));
                }
                if let Some(binding) = &previous {
                    rollback.push(binding.clone());
                }
                let _ = database.save_plugin_shortcuts(&rollback);
                if register_new {
                    if let Some(shortcut) = parsed {
                        let _ = app.global_shortcut().unregister(shortcut);
                    }
                }
                return Err(format!("原快捷键未能释放，绑定保持不变：{error}"));
            }
            active.remove(&old.id());
        }
    }
    if register_new || already_active {
        if let (Some(key), Some(binding)) = (parsed, replacement) {
            active.insert(key.id(), binding);
        }
    }
    let mut registry = state
        .plugin_shortcuts
        .registry
        .lock()
        .map_err(crate::error)?;
    registry.configured = bindings;
    registry.active = active;
    let Registry {
        configured, errors, ..
    } = &mut *registry;
    errors.retain(|key, _| configured.iter().any(|binding| identity(binding) == *key));
    if let Some(binding) = previous {
        registry.errors.remove(&identity(&binding));
    }
    let result = statuses(&registry);
    drop(registry);
    let _ = app.emit("plugin-shortcuts-changed", ());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn binding(plugin: &str, command: &str, shortcut: &str) -> Binding {
        Binding {
            plugin_id: plugin.into(),
            command_id: command.into(),
            shortcut: shortcut.into(),
        }
    }

    #[test]
    fn shortcut_conflicts_use_normalized_keys_and_allow_same_command_replacement() {
        let original = binding("dev.test.one", "run", "Ctrl+Alt+K");
        let host = "Alt+Space".parse::<Shortcut>().unwrap();
        assert!(validate_conflict(
            &[original.clone()],
            &binding("dev.test.two", "run", "alt+control+KeyK"),
            &host
        )
        .is_err());
        assert!(validate_conflict(
            &[original.clone()],
            &binding("dev.test.one", "run", "Alt+Space"),
            &host
        )
        .is_err());
        assert!(validate_conflict(
            &[original.clone()],
            &binding("dev.test.one", "run", "Ctrl+Alt+J"),
            &host
        )
        .is_ok());
        assert!(validate_conflict(&[], &binding("dev.test.one", "run", "K"), &host).is_err());
        assert!(
            validate_conflict(&[], &binding("dev.test.one", "run", "not-a-key"), &host).is_err()
        );
    }

    #[test]
    fn host_shortcut_checks_configured_bindings_including_inactive_ones() {
        let shortcuts = Shortcuts::default();
        shortcuts.registry.lock().unwrap().configured.push(binding(
            "dev.test.one",
            "run",
            "Ctrl+Alt+K",
        ));
        let change = shortcuts.begin_change().unwrap();
        assert!(change
            .check_host(&"control+alt+KeyK".parse().unwrap())
            .is_err());
        assert!(change.check_host(&"Alt+Space".parse().unwrap()).is_ok());
    }

    #[test]
    fn normalized_same_command_rebinding_preserves_active_target() {
        let previous = binding("dev.test.one", "run", "Ctrl+Alt+K");
        let replacement = binding("dev.test.one", "run", "control+alt+KeyK");
        assert_eq!(
            previous.shortcut.parse::<Shortcut>().unwrap().id(),
            replacement.shortcut.parse::<Shortcut>().unwrap().id()
        );
        assert!(same_target(&previous, &replacement));
        assert!(!same_target(
            &previous,
            &binding("dev.test.one", "other", "Ctrl+Alt+K")
        ));
        assert!(!same_target(
            &previous,
            &binding("dev.test.two", "run", "Ctrl+Alt+K")
        ));
    }
}

#[cfg(test)]
mod internal_shortcut_tests {
    use super::*;

    #[test]
    fn internal_commands_reject_new_bindings_and_drop_old_bindings() {
        let manifest: plugin::ManifestV1 = serde_json::from_value(serde_json::json!({
            "manifestVersion": 3, "id": "dev.test.internal", "name": "Test",
            "version": "1.0.0", "description": "", "publisher": "Test",
            "entry": "index.html", "engines": {"qtools": ">=0.9.2"},
            "contributes": {"commands": [
                {"id": "main", "title": "Main", "keywords": []},
                {"id": "child", "title": "Child", "keywords": [], "internal": true, "openMode": "detached"}
            ]}
        })).unwrap();
        assert!(validate_shortcut_command(&manifest.contributes.commands[0]).is_ok());
        assert!(validate_shortcut_command(&manifest.contributes.commands[1]).is_err());
        let installed = plugin::InstalledPlugin {
            descriptor: plugin::descriptor(manifest.clone(), "test".into(), true, vec![]), manifest,
        };
        let mut bindings: Vec<Binding> = ["main", "child", "removed"].into_iter().map(|command| Binding {
            plugin_id: "dev.test.internal".into(), command_id: command.into(), shortcut: "Ctrl+Alt+K".into(),
        }).collect();
        retain_existing(&mut bindings, &[installed]);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].command_id, "main");
    }
}
