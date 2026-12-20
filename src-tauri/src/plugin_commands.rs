use crate::{plugin, plugin_shortcuts::Binding, AppState};
use serde_json::{json, Value};
use tauri::{Emitter, Manager, WebviewWindow};

fn validate_action_input(input: &plugin::StartSessionInput) -> Result<(), String> {
    if input.query.len() > 1024
        || !matches!(
            input.invocation.as_str(),
            "search" | "superPanel" | "shortcut"
        )
    {
        return Err("插件命令输入无效。".into());
    }
    if input.invocation == "superPanel" && input.context.is_none() {
        return Err("超级面板命令需要上下文。".into());
    }
    if input
        .context
        .as_ref()
        .is_some_and(|context| !matches!(context, crate::plugin_context::Input::Text { .. }))
    {
        return Err("无界面命令暂不接受文件或图片，请使用界面命令处理。".into());
    }
    Ok(())
}

async fn execute_action(
    app: &tauri::AppHandle,
    input: plugin::StartSessionInput,
) -> Result<Value, String> {
    validate_action_input(&input)?;
    let state = app.state::<AppState>();
    let prepared = input
        .context
        .as_ref()
        .map(|context| context.prepare(&state.plugin_host))
        .transpose()?;
    {
        let database = state.database.lock().map_err(crate::error)?;
        let installed = crate::installed_plugins(&database, &state.plugin_directory)?
            .into_iter()
            .find(|installed| installed.manifest.id == input.plugin_id)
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
        if command.mode.unwrap_or_default() == plugin::CommandMode::View {
            return Err("界面命令不能通过无界面入口执行。".into());
        }
        if let Some(context) = &prepared {
            if !command
                .accepts
                .as_ref()
                .is_some_and(|accepts| context.matches(accepts))
            {
                return Err("此命令不接受当前上下文。".into());
            }
        }
        let mut entry = plugin::command_entries(std::slice::from_ref(&installed))
            .into_iter()
            .find(|entry| entry.id == format!("plugin:{}/{}", input.plugin_id, input.command_id))
            .ok_or("插件命令当前不可用。")?;
        database.apply_states(std::slice::from_mut(&mut entry))?;
        if entry.hidden {
            return Err("此插件命令已隐藏。".into());
        }
    }
    let result = state.plugin_runtime.invoke_command(app, &input.plugin_id, &input.command_id, json!({
        "commandId": input.command_id, "query": input.query, "invocation": input.invocation, "context": input.context,
    })).await?;
    state
        .database
        .lock()
        .map_err(crate::error)?
        .record_use(&format!("plugin:{}/{}", input.plugin_id, input.command_id))?;
    let _ = app.emit("entries-changed", ());
    Ok(result)
}

#[tauri::command]
pub async fn execute_plugin_command(
    app: tauri::AppHandle,
    window: WebviewWindow,
    input: plugin::StartSessionInput,
) -> Result<Value, String> {
    crate::host(&window)?;
    if window.label() != "main" {
        return Err("只能从主窗口执行插件快捷命令。".into());
    }
    execute_action(&app, input).await
}

pub(crate) fn dispatch_shortcut(app: tauri::AppHandle, binding: Binding) {
    tauri::async_runtime::spawn(async move {
        if let Err(message) = dispatch(&app, binding).await {
            let _ = app.emit_to("main", "launch-error", message);
        }
    });
}

async fn dispatch(app: &tauri::AppHandle, binding: Binding) -> Result<(), String> {
    let command = {
        let state = app.state::<AppState>();
        let database = state.database.lock().map_err(crate::error)?;
        let installed = crate::installed_plugins(&database, &state.plugin_directory)?
            .into_iter()
            .find(|installed| installed.manifest.id == binding.plugin_id)
            .ok_or("插件未安装。")?;
        if !installed.descriptor.enabled {
            return Err("插件已停用。".into());
        }
        installed
            .manifest
            .contributes
            .commands
            .into_iter()
            .find(|command| command.id == binding.command_id)
            .ok_or("插件命令不存在。")?
    };

    crate::PluginLaunchSource::Host.validate(&command)?;
    match command.mode.unwrap_or_default() {
        plugin::CommandMode::View => {
            let window = app
                .get_webview_window("main")
                .ok_or("Qtools 主窗口不可用。")?;
            let input = plugin::StartSessionInput {
                plugin_id: binding.plugin_id.clone(),
                command_id: binding.command_id.clone(),
                invocation: "shortcut".into(),
                query: String::new(),
                context: None,
            };
            if crate::focus_existing_plugin_window(
                app.clone(),
                window.clone(),
                binding.plugin_id.clone(),
                binding.command_id.clone(),
                Some(input.clone()),
            )
            .await?
            {
                return Ok(());
            }
            let launch = crate::prepare_plugin_session_for_window(app, &window, input)?;
            if launch.runtime.manifest.backend.is_some() {
                if let Err(message) = crate::plugin_runtime::activate(
                    app,
                    &binding.plugin_id,
                    Some(launch.activation.clone()),
                )
                .await
                {
                    let state = app.state::<AppState>();
                    if let Ok(mut launches) = state.plugin_launches.lock() {
                        launches.remove(&launch.activation.session_id);
                    }
                    if let Ok(mut sessions) = state.plugin_sessions.lock() {
                        sessions.remove(&launch.activation.session_id);
                    }
                    crate::plugin_context::discard(&state, &launch.activation.context);
                    crate::plugin_platform::cleanup_session(&state, &launch.activation.session_id);
                    crate::sync_launcher_window_level(app);
                    return Err(message);
                }
                crate::dev::notify_runtime_ready(app, &launch.activation.session_id);
            }
            crate::show_launcher(app)?;
            app.emit_to(
                "main",
                "plugin-command-shortcut",
                json!({ "launch": launch }),
            )
            .map_err(crate::error)?;
            Ok(())
        }
        plugin::CommandMode::Action | plugin::CommandMode::Background => execute_action(
            app,
            plugin::StartSessionInput {
                plugin_id: binding.plugin_id,
                command_id: binding.command_id,
                query: String::new(),
                invocation: "shortcut".into(),
                context: None,
            },
        )
        .await
        .map(|_| ()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(context: Value) -> plugin::StartSessionInput {
        serde_json::from_value(json!({"pluginId":"dev.example.tools","commandId":"quick","query":"hello","invocation":"search","context":context})).unwrap()
    }

    #[test]
    fn headless_commands_accept_only_empty_or_text_context() {
        assert!(validate_action_input(&input(Value::Null)).is_ok());
        assert!(validate_action_input(&input(
            json!({"kind":"text","source":"paste","mimeType":"text/plain","text":"hello"})
        ))
        .is_ok());
        assert!(validate_action_input(&input(
            json!({"kind":"files","source":"file","dropId":"a".repeat(48)})
        ))
        .is_err());
        assert!(validate_action_input(&input(json!({"kind":"image","source":"paste","name":"image.png","mimeType":"image/png","data":"AA=="}))).is_err());
    }

    #[test]
    fn headless_commands_reject_invalid_invocations_and_unbounded_queries() {
        let mut value = input(Value::Null);
        value.query = "x".repeat(1025);
        assert!(validate_action_input(&value).is_err());
        value.query.clear();
        value.invocation = "background".into();
        assert!(validate_action_input(&value).is_err());
        value.invocation = "superPanel".into();
        assert!(validate_action_input(&value).is_err());
    }
}
