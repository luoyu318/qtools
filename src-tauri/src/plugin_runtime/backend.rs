use super::*;

fn invalid(message: &str) -> PluginError {
    PluginError::new("E_INVALID_PARAMS", message)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name.as_bytes()[0].is_ascii_alphanumeric()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:-".contains(&byte))
}

fn business_event(params: &Value) -> Result<Value, PluginError> {
    let name = params["name"].as_str().unwrap_or_default();
    if !valid_name(name) || name.starts_with("host.") || name.starts_with("backend.") {
        return Err(invalid("后台事件名称无效或使用了保留前缀。"));
    }
    Ok(json!({"name":name,"data":params["data"]}))
}

fn runtime_entry(state: &AppState, plugin_id: &str) -> Option<Arc<RuntimeEntry>> {
    state
        .plugin_runtime
        .entries
        .lock()
        .ok()?
        .get(plugin_id)
        .cloned()
}

fn event_identity(
    manifest: &plugin::ManifestV1,
    package_hash: &str,
    session_id: &str,
    session: &plugin::Session,
    target: Option<&str>,
) -> Option<Identity> {
    if !session.ready
        || session.plugin_id != manifest.id
        || target.is_some_and(|target| target != session_id)
        || !manifest
            .contributes
            .commands
            .iter()
            .any(|command| command.id == session.command_id)
    {
        return None;
    }
    Some(Identity {
        plugin_id: manifest.id.clone(),
        session_id: session_id.into(),
        package_hash: package_hash.into(),
        declared_permissions: manifest
            .declared_capabilities()
            .into_iter()
            .map(|capability| capability.id)
            .collect(),
    })
}

fn event_targets(
    state: &AppState,
    plugin_id: &str,
    target: Option<&str>,
) -> Vec<(Identity, String)> {
    let Ok(database) = state.database.lock() else {
        return Vec::new();
    };
    let Ok(Some(row)) = database.plugin(plugin_id) else {
        return Vec::new();
    };
    if !row.enabled {
        return Vec::new();
    }
    let Ok(manifest) = serde_json::from_str::<plugin::ManifestV1>(&row.manifest) else {
        return Vec::new();
    };
    let Ok(sessions) = state.plugin_sessions.lock() else {
        return Vec::new();
    };
    sessions
        .iter()
        .filter_map(|(session_id, session)| {
            event_identity(&manifest, &row.package_hash, session_id, session, target)
                .map(|identity| (identity, session.owner_label.clone()))
        })
        .collect()
}

fn emit_ui(
    app: &tauri::AppHandle,
    plugin_id: &str,
    target: Option<&str>,
    event: &str,
    payload: &Value,
) -> usize {
    let state = app.state::<AppState>();
    event_targets(&state, plugin_id, target)
        .into_iter()
        .filter(|(identity, label)| {
            state
                .plugin_host
                .authorize(identity, "", &Value::Null)
                .and_then(|authorization| authorization.check())
                .is_ok()
                && app
                    .emit_to(
                        label.as_str(),
                        "plugin-runtime-event",
                        json!({"sessionId":identity.session_id,"event":event,"payload":payload}),
                    )
                    .is_ok()
        })
        .count()
}

fn ui_task(params: &Value, method: &str) -> Result<Value, PluginError> {
    let task_id = params.get("taskId");
    if task_id.is_none() && method == "backend.invoke" {
        return Ok(Value::Null);
    }
    let task_id = task_id
        .and_then(Value::as_str)
        .filter(|name| valid_name(name))
        .ok_or_else(|| invalid("后台任务编号无效。"))?;
    Ok(Value::String(task_id.into()))
}

fn backend_frame(method: &str, params: &Value, session_id: &str) -> Result<Value, PluginError> {
    let mut frame = match method {
        "backend.emit" => json!({"kind":"backendEvent","payload":business_event(params)?}),
        "backend.cancel" => json!({"kind":"cancel","taskId":ui_task(params, method)?}),
        "backend.next" => json!({"kind":"next","taskId":ui_task(params, method)?}),
        "backend.invoke" | "backend.stream" => {
            let name = params["method"]
                .as_str()
                .filter(|name| !name.is_empty() && name.len() <= 80)
                .ok_or_else(|| invalid("后台方法名称无效。"))?;
            let arguments = params.get("params").cloned().unwrap_or_else(|| json!({}));
            if !arguments.is_object() {
                return Err(invalid("后台方法参数必须是对象。"));
            }
            let kind = if method == "backend.stream" {
                "stream"
            } else {
                "invoke"
            };
            json!({"kind":kind,"taskId":ui_task(params, method)?,"method":name,"params":arguments})
        }
        _ => return Err(PluginError::new("E_UNSUPPORTED", "后台接口未实现。")),
    };
    frame["sessionId"] = Value::String(session_id.into());
    Ok(frame)
}

pub(crate) async fn dispatch_backend(
    app: &tauri::AppHandle,
    identity: &Identity,
    method: &str,
    params: Value,
    source: &str,
) -> Result<Value, PluginError> {
    let state = app.state::<AppState>();
    let plugin_id = &identity.plugin_id;
    state
        .plugin_host
        .authorize(identity, "", &Value::Null)?
        .check()?;
    if method == "backend.getStatus" {
        return Ok(match runtime_entry(&state, plugin_id) {
            Some(entry) => json!(status(&entry)),
            None => {
                json!({"pluginId":plugin_id,"status":"stopped","pid":null,"startedAt":null,"lastError":null})
            }
        });
    }
    if method == "backend.broadcast" || (source == "node" && method == "backend.emit") {
        let payload = business_event(&params)?;
        let target = if method == "backend.emit" {
            Some(
                params["sessionId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 128)
                    .ok_or_else(|| invalid("后台单播缺少目标会话。"))?,
            )
        } else {
            None
        };
        return Ok(json!(emit_ui(
            app,
            plugin_id,
            target,
            "backend.event",
            &payload
        )));
    }
    if source != "ui" {
        return Err(PluginError::new(
            "E_UNSUPPORTED",
            "此后台接口只允许界面调用。",
        ));
    }
    let session_id = &identity.session_id;
    let frame = backend_frame(method, &params, session_id)?;
    let runtime_error = |message| PluginError::new("E_RUNTIME", message);
    let (entry, activation) = if matches!(method, "backend.next" | "backend.cancel") {
        match runtime_entry(&state, plugin_id) {
            Some(entry) if !entry.stopping.load(Ordering::SeqCst) => (entry, None),
            _ if method == "backend.cancel" => return Ok(Value::Bool(false)),
            _ => return Err(PluginError::new("E_CONTEXT_EXPIRED", "后台流已结束。")),
        }
    } else {
        let activation = state
            .plugin_launches
            .lock()
            .ok()
            .and_then(|launches| {
                launches
                    .get(session_id)
                    .map(|launch| launch.activation.clone())
            })
            .ok_or_else(|| PluginError::new("E_CONTEXT_EXPIRED", "插件启动上下文已结束。"))?;
        let entry = state
            .plugin_runtime
            .ensure(app, plugin_id, Some(activation.clone()))
            .await
            .map_err(runtime_error)?;
        (entry, Some(activation))
    };
    let gate = entry.dispatch_gate.lock().await;
    if entry.identity.package_hash != identity.package_hash {
        return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件已更新。"));
    }
    update_activation(&entry, activation)
        .await
        .map_err(runtime_error)?;
    entry
        .call(
            frame,
            Some(gate),
            Some((
                &state.plugin_host,
                identity,
                !matches!(method, "backend.next" | "backend.cancel"),
            )),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_delivery_preserves_installed_identity_and_checks_target_sessions() {
        let manifest: plugin::ManifestV1 = serde_json::from_value(json!({
            "manifestVersion":3,
            "id":"dev.example.events",
            "version":"1.0.0",
            "name":"Events",
            "engines":{"qtools":"*","node":"*"},
            "entry":"index.html",
            "backend":"index.mjs",
            "capabilities":[{"id":"storage","reason":"Retain state"}],
            "contributes":{"commands":[{"id":"main","title":"Events","keywords":[]}]}
        }))
        .unwrap();
        let session = plugin::Session {
            plugin_id: manifest.id.clone(),
            command_id: "main".into(),
            granted_permissions: HashSet::new(),
            requests: std::collections::VecDeque::new(),
            request_sequence: Default::default(),
            ready: true,
            owner_label: "plugin-events".into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        };
        let identity = event_identity(
            &manifest,
            "installed-package-hash",
            "ui-events",
            &session,
            Some("ui-events"),
        )
        .unwrap();
        assert_eq!(identity.plugin_id, manifest.id);
        assert_eq!(identity.session_id, "ui-events");
        assert_eq!(identity.package_hash, "installed-package-hash");
        assert_eq!(identity.declared_permissions, vec!["storage"]);
        assert!(event_identity(&manifest, "hash", "ui-events", &session, None).is_some());
        assert!(
            event_identity(&manifest, "hash", "ui-events", &session, Some("other-view")).is_none()
        );
        for invalid in [
            plugin::Session {
                ready: false,
                ..session.clone()
            },
            plugin::Session {
                plugin_id: "dev.example.other".into(),
                ..session.clone()
            },
            plugin::Session {
                command_id: "removed".into(),
                ..session.clone()
            },
        ] {
            assert!(event_identity(&manifest, "hash", "ui-events", &invalid, None).is_none());
        }
        let root = std::env::temp_dir().join(format!(
            "qtools-events-test-{}-{}",
            std::process::id(),
            now()
        ));
        let host = crate::plugin_host::PluginHost::new(root.clone(), vec![]).unwrap();
        host.authorize(&identity, "", &Value::Null)
            .unwrap()
            .check()
            .unwrap();
        host.suspend_session(&identity.session_id);
        assert_eq!(
            host.authorize(&identity, "", &Value::Null)
                .unwrap_err()
                .code,
            "E_SUSPENDED"
        );
        host.resume_session(&identity.session_id);
        host.end_session(&identity.session_id);
        assert_eq!(
            host.authorize(&identity, "", &Value::Null)
                .unwrap_err()
                .code,
            "E_CONTEXT_EXPIRED"
        );
        drop(host);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn frontend_cannot_select_event_namespace_or_task_owner() {
        for name in [
            "host.activate",
            "host.dispose",
            "backend.event",
            "",
            "line\nbreak",
        ] {
            assert!(business_event(&json!({"name":name})).is_err());
        }
        let frame = backend_frame(
            "backend.emit",
            &json!({"sessionId":"other","name":"job.progress","data":42,"kind":"hostEvent"}),
            "own",
        )
        .unwrap();
        assert_eq!(
            frame,
            json!({"kind":"backendEvent","sessionId":"own","payload":{"name":"job.progress","data":42}})
        );
        for method in ["backend.stream", "backend.next", "backend.cancel"] {
            assert!(backend_frame(method, &json!({"method":"run"}), "own").is_err());
            let frame = backend_frame(
                method,
                &json!({"method":"run","taskId":"job","sessionId":"other"}),
                "own",
            )
            .unwrap();
            assert_eq!(frame["sessionId"], "own");
        }
    }

    #[test]
    fn legacy_invoke_accepts_omitted_task_and_arguments() {
        let frame = backend_frame("backend.invoke", &json!({"method":"run"}), "view").unwrap();
        assert_eq!(frame["params"], json!({}));
        assert_eq!(frame["taskId"], Value::Null);
        assert!(backend_frame(
            "backend.invoke",
            &json!({"method":"run","params":false}),
            "view"
        )
        .is_err());
    }
}
