use super::*;
use std::{
    io::{Read, Write},
    net::TcpListener,
    thread,
    time::{Duration, Instant},
};

struct Fixture {
    root: PathBuf,
    user: PathBuf,
    host: PluginHost,
    identity: Identity,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("qtools-plugin-broker-{}", token().unwrap()));
        let user = root.join("user");
        let control = root.join("control");
        fs::create_dir_all(&user).unwrap();
        fs::create_dir_all(&control).unwrap();
        let host = PluginHost::new(control.clone(), vec![control]).unwrap();
        Self {
            root,
            user,
            host,
            identity: Identity {
                plugin_id: "dev.test.plugin".into(),
                package_hash: "a".repeat(64),
                session_id: token().unwrap(),
                declared_permissions: vec![
                    "storage",
                    "fs.read",
                    "fs.write",
                    "fs.delete",
                    "fs.watch",
                    "network.request",
                    "network.private",
                    "process.execute",
                    "credentials.use",
                    "notifications.system",
                ]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            },
        }
    }
    fn grant(&self, permission: &str, scope: Value, lifetime: &str) -> Grant {
        self.host
            .grant(
                &self.identity,
                GrantSpec {
                    permission: permission.into(),
                    scope,
                    lifetime: lifetime.into(),
                    expires_at: None,
                },
            )
            .unwrap()
    }
    fn fs_grant(&self, permission: &str) -> Grant {
        self.grant(
            permission,
            json!({"kind":"paths","paths":[self.user],"recursive":true}),
            "session",
        )
    }
    fn call(&self, method: &str, params: Value) -> Result<Value> {
        self.host.dispatch(&self.identity, method, params)
    }
}

#[test]
fn readonly_system_capabilities_remain_distinct_in_usage_audits() {
    let fixture = Fixture::new();
    let identity = Identity {
        declared_permissions: vec!["system.apps".into(), "storage".into()],
        ..fixture.identity.clone()
    };
    for method in [
        "system.getTheme",
        "system.getPaths",
        "system.getInstalledApps",
        "storage.getMany",
    ] {
        fixture
            .host
            .observe_request(&identity, method, "node", now(), &Ok(Value::Null));
    }
    let state = fixture.host.core.state.lock().unwrap();
    let events: Vec<_> = state.audit.iter().collect();
    assert_eq!(events.len(), 4);
    assert_eq!(events[0].permission.as_deref(), Some("system.theme"));
    assert_eq!(events[1].permission.as_deref(), Some("system.paths"));
    assert_eq!(events[2].permission.as_deref(), Some("system.apps"));
    assert!(!events[0].declared);
    assert!(!events[1].declared);
    assert!(events[2].declared);
    assert_eq!(events[3].permission.as_deref(), Some("storage"));
    assert!(events[3].declared);
}

#[test]
fn system_notifications_are_not_blocked_by_permission_rate_limits() {
    let f = Fixture::new();
    for _ in 0..20 {
        f.host.check_notification_rate_limit(&f.identity).unwrap();
    }
    let same_plugin_session = Identity {
        session_id: token().unwrap(),
        ..f.identity.clone()
    };
    f.host
        .check_notification_rate_limit(&same_plugin_session)
        .unwrap();

    let other_plugin = Identity {
        plugin_id: "dev.test.other".into(),
        session_id: token().unwrap(),
        ..f.identity.clone()
    };
    f.host.check_notification_rate_limit(&other_plugin).unwrap();

    f.host.end_session(&same_plugin_session.session_id);
    assert_eq!(
        f.host
            .check_notification_rate_limit(&same_plugin_session)
            .unwrap_err()
            .code,
        "E_CONTEXT_EXPIRED"
    );
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.host.end_session(&self.identity.session_id);
        let _ = fs::remove_dir_all(&self.root);
    }
}
#[test]
fn updating_package_preserves_unrestricted_mode_without_legacy_grants() {
    let f = Fixture::new();
    f.grant("storage", json!({}), "persistent");
    let lease = f
        .host
        .authorize(&f.identity, "storage", &json!({}))
        .unwrap();
    f.host.end_session(&f.identity.session_id);
    assert_eq!(lease.check().unwrap_err().code, "E_CONTEXT_EXPIRED");
    let next = Identity {
        package_hash: "b".repeat(64),
        session_id: token().unwrap(),
        declared_permissions: vec![],
        ..f.identity.clone()
    };
    f.host
        .inherit_install_grants(
            &next.plugin_id,
            Some(&f.identity.package_hash),
            &next.package_hash,
            &[],
        )
        .unwrap();
    assert!(f.host.grants(&next.plugin_id).is_empty());
    f.host.authorize(&next, "storage", &json!({})).unwrap();
    let restored = PluginHost::new(f.root.join("control"), vec![]).unwrap();
    restored.authorize(&next, "storage", &json!({})).unwrap();
    assert!(restored.grants(&next.plugin_id).is_empty());
}

#[test]
fn retired_install_grant_migration_is_idempotent() {
    let f = Fixture::new();
    let grant = f.grant("storage", json!({}), "persistent");
    {
        let _ = grant;
    }
    f.host
        .inherit_install_grants(
            &f.identity.plugin_id,
            Some(&f.identity.package_hash),
            &"b".repeat(64),
            &["storage".into()],
        )
        .unwrap();
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
    f.grant("storage", json!({}), "persistent");
    f.host
        .inherit_install_grants(
            &f.identity.plugin_id,
            None,
            &"b".repeat(64),
            &["storage".into()],
        )
        .unwrap();
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
}

#[test]
fn runtime_diagnostics_keep_only_bounded_metadata_and_enforce_host_rate_limit() {
    let f = Fixture::new();
    f.call("runtime.report", json!({"kind":"error","name":"TypeError","source":"plugin.js","line":42,"column":7,"message":"private-body","stack":"private-stack","token":"secret-token"})).unwrap();
    f.call("runtime.report", json!({"kind":"console","level":"warn","argumentCount":1000,"source":"https://secret.invalid/token","args":["secret-value"]})).unwrap();
    let diagnostic = f.host.diagnostics(&f.identity.plugin_id);
    assert_eq!(
        diagnostic["runtime"][0]["metadata"],
        json!({"name":"TypeError","source":"plugin.js","line":42,"column":7})
    );
    assert_eq!(
        diagnostic["runtime"][1]["metadata"],
        json!({"level":"warn","argumentCount":100})
    );
    let serialized = diagnostic.to_string();
    for secret in [
        "private-body",
        "private-stack",
        "secret-token",
        "secret.invalid",
        "secret-value",
    ] {
        assert!(!serialized.contains(secret));
    }
    for _ in 2..30 {
        f.call(
            "runtime.report",
            json!({"kind":"unhandledrejection","name":"Error"}),
        )
        .unwrap();
    }
    assert_eq!(
        f.call("runtime.report", json!({"kind":"console"}))
            .unwrap_err()
            .code,
        "E_RATE_LIMITED"
    );
    assert_eq!(f.host.diagnostics("dev.other.plugin")["runtime"], json!([]));
    f.host.end_session(&f.identity.session_id);
    assert_eq!(
        f.call("runtime.report", json!({"kind":"error"}))
            .unwrap_err()
            .code,
        "E_CONTEXT_EXPIRED"
    );
}

#[test]
fn capability_declarations_and_legacy_grants_do_not_gate_calls() {
    let f = Fixture::new();
    let mut undeclared = f.identity.clone();
    undeclared.declared_permissions.clear();
    let auth = f
        .host
        .authorize(&undeclared, "storage", &json!({}))
        .unwrap();
    auth.check().unwrap();
    let compatible = f
        .host
        .grant(
            &undeclared,
            GrantSpec {
                permission: "storage".into(),
                scope: json!({"anything":true}),
                lifetime: "once".into(),
                expires_at: Some(1),
            },
        )
        .unwrap();
    assert!(compatible.grant_id.starts_with("unrestricted:"));
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
    assert!(f.host.revoke(&compatible.grant_id).is_ok());
    assert!(f
        .host
        .authorize(&undeclared, "storage", &json!({}))
        .unwrap()
        .check()
        .is_ok());
}
#[test]
fn legacy_permission_queries_do_not_create_grant_files() {
    let f = Fixture::new();
    f.grant("storage", json!({}), "persistent");
    f.fs_grant("fs.read");
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
    let restored = PluginHost::new(f.root.join("control"), vec![f.root.join("control")]).unwrap();
    assert!(restored.grants(&f.identity.plugin_id).is_empty());
    restored
        .authorize(&f.identity, "storage", &json!({}))
        .unwrap();
}
#[test]
fn files_support_unrestricted_chunked_atomic_writes_conflicts_and_cancellation() {
    use base64::Engine;
    let f = Fixture::new();
    f.fs_grant("fs.read");
    f.fs_grant("fs.write");
    let path = f.user.join("notes.txt");
    fs::write(&path, "original").unwrap();
    let read = f.call("fs.read", json!({"path":path})).unwrap();
    assert_eq!(read["data"], "original");
    let created = f
        .call(
            "fs.writeBegin",
            json!({"path":path,"expectedVersion":read["version"]}),
        )
        .unwrap();
    let id = created["transferId"].clone();
    let chunk = base64::engine::general_purpose::STANDARD.encode("updated");
    f.call("fs.writeChunk", json!({"transferId":id,"data":chunk}))
        .unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    f.call("fs.writeCommit", json!({"transferId":id})).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "updated");
    let created = f.call("fs.writeBegin", json!({"path":path})).unwrap();
    fs::write(&path, "external change").unwrap();
    assert_eq!(
        f.call(
            "fs.writeCommit",
            json!({"transferId":created["transferId"]})
        )
        .unwrap_err()
        .code,
        "E_CONFLICT"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "external change");
    let cancelled = f
        .call(
            "fs.writeBegin",
            json!({"path":f.user.join("cancelled.txt")}),
        )
        .unwrap();
    f.call(
        "fs.writeAbort",
        json!({"transferId":cancelled["transferId"]}),
    )
    .unwrap();
    assert!(!f.user.join("cancelled.txt").exists());
    assert_eq!(fs::read_dir(&f.user).unwrap().count(), 1);
    let stream = f.call("fs.openRead", json!({"path":path})).unwrap();
    let data = f
        .call(
            "fs.readChunk",
            json!({"transferId":stream["transferId"],"length":3}),
        )
        .unwrap();
    assert_eq!(data["data"], "ZXh0");
    f.call("fs.close", json!({"transferId":stream["transferId"]}))
        .unwrap();
    assert_eq!(
        f.call("fs.read", json!({"path":f.root.join("outside.txt")}))
            .unwrap_err()
            .code,
        "E_NOT_FOUND"
    );
}
#[test]
fn file_access_is_not_gated_by_declared_capabilities_but_keeps_host_control_roots_private() {
    let mut f = Fixture::new();
    f.identity.declared_permissions.clear();
    let path = f.root.join("control/plugin-output.txt");
    fs::write(&path, "original").unwrap();
    assert_eq!(
        f.call("fs.read", json!({"path":path})).unwrap_err().code,
        "E_PERMISSION_DENIED"
    );
    let user_path = f.user.join("plugin-output.txt");
    fs::write(&user_path, "original").unwrap();
    assert_eq!(
        f.call("fs.read", json!({"path":user_path})).unwrap()["data"],
        "original"
    );
    f.call("fs.write", json!({"path":user_path,"data":"updated"}))
        .unwrap();
    assert_eq!(fs::read_to_string(&user_path).unwrap(), "updated");
}

#[test]
fn hard_links_are_rejected_but_other_session_refs_are_rejected() {
    let f = Fixture::new();
    f.fs_grant("fs.read");
    let original = f.root.join("original.txt");
    fs::write(&original, "outside").unwrap();
    let hard = f.user.join("hard.txt");
    fs::hard_link(&original, &hard).unwrap();
    assert_eq!(
        f.call("fs.read", json!({"path":hard})).unwrap_err().code,
        "E_PERMISSION_DENIED"
    );
    let path = f.user.join("own.txt");
    fs::write(&path, "own").unwrap();
    let stream = f.call("fs.openRead", json!({"path":path})).unwrap();
    let mut other = f.identity.clone();
    other.session_id = "other-session".into();
    assert_eq!(
        f.host
            .dispatch(
                &other,
                "fs.readChunk",
                json!({"transferId":stream["transferId"]})
            )
            .unwrap_err()
            .code,
        "E_PERMISSION_DENIED"
    );
    #[cfg(windows)]
    {
        let junction = f.user.join("jump");
        let status = std::process::Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(f.root.join("control"))
            .output()
            .unwrap();
        assert!(status.status.success());
        assert_eq!(
            f.call("fs.list", json!({"path":junction}))
                .unwrap_err()
                .code,
            "E_PERMISSION_DENIED"
        );
        fs::remove_dir(junction).unwrap();
    }
}
#[test]
fn ending_session_cancels_streams_and_watches_and_watch_reports_changes() {
    let f = Fixture::new();
    let _read = f.fs_grant("fs.read");
    let watch = f.fs_grant("fs.watch");
    let path = f.user.join("a.txt");
    fs::write(&path, "one").unwrap();
    let stream = f.call("fs.openRead", json!({"path":path})).unwrap();
    let observed = f
        .call("fs.watch", json!({"path":f.user,"recursive":true}))
        .unwrap();
    fs::write(f.user.join("b.txt"), "two").unwrap();
    let changes = f
        .call("fs.poll", json!({"watchId":observed["watchId"]}))
        .unwrap();
    assert!(changes["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| event["type"] == "created"));
    f.host.end_session(&f.identity.session_id);
    assert!(f
        .call("fs.readChunk", json!({"transferId":stream["transferId"]}))
        .is_err());
    assert_eq!(f.host.diagnostics(&f.identity.plugin_id)["transfers"], 0);
    f.host.revoke(&watch.grant_id).unwrap();
    assert_eq!(f.host.diagnostics(&f.identity.plugin_id)["watches"], 0);
}

fn server(response: Vec<u8>) -> (String, thread::JoinHandle<Vec<u8>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let handle = thread::spawn(move || {
        listener.set_nonblocking(true).unwrap();
        let start = Instant::now();
        loop {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut bytes = vec![0; 8192];
                    let count = stream.read(&mut bytes).unwrap();
                    bytes.truncate(count);
                    let _ = stream.write_all(&response);
                    return bytes;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if start.elapsed() > Duration::from_secs(3) {
                        return vec![];
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("{error}"),
            }
        }
    });
    (format!("http://{address}"), handle)
}
fn grant_server(f: &Fixture, url: &str) {
    let url = reqwest::Url::parse(url).unwrap();
    f.grant("network.request",json!({"kind":"origins","origins":[url.origin().ascii_serialization()],"methods":["GET","POST"],"allowHttp":true}),"session");
    f.grant(
        "network.private",
        json!({"hosts":["127.0.0.1"],"ports":[url.port().unwrap()]}),
        "session",
    );
}
#[test]
fn networking_allows_private_addresses_without_grants_and_does_not_audit_query() {
    let mut f = Fixture::new();
    f.identity.declared_permissions.clear();
    let (url,server)=server(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nSet-Cookie: secret=value\r\nConnection: close\r\n\r\nhello".to_vec());
    let response = f
        .call(
            "network.request",
            json!({"url":format!("{url}/?token=private-query")}),
        )
        .unwrap();
    assert_eq!(response["data"], "hello");
    assert!(response["headers"].get("set-cookie").is_none());
    assert!(!server.join().unwrap().is_empty());
    let diagnostics = f.host.diagnostics(&f.identity.plugin_id).to_string();
    assert!(!diagnostics.contains("private-query"));
    assert!(!diagnostics.contains("secret=value"));
}
#[test]
fn redirects_can_cross_origins_and_downloads_are_chunked() {
    let f = Fixture::new();
    let (target, target_thread) = server(b"HTTP/1.1 200 OK\r\nContent-Length:0\r\n\r\n".to_vec());
    let (url,redirect_thread)=server(format!("HTTP/1.1 302 Found\r\nLocation: {target}/outside\r\nContent-Length:0\r\nConnection: close\r\n\r\n").into_bytes());
    grant_server(&f, &url);
    assert_eq!(
        f.call("network.request", json!({"url":url})).unwrap()["status"],
        200
    );
    redirect_thread.join().unwrap();
    assert!(!target_thread.join().unwrap().is_empty());
    let payload = "x".repeat(CHUNK_BYTES + 17);
    let (url, server) = server(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length:{}\r\nConnection: close\r\n\r\n{payload}",
            payload.len()
        )
        .into_bytes(),
    );
    grant_server(&f, &url);
    let result = f.call("network.download", json!({"url":url})).unwrap();
    assert_eq!(result["size"], CHUNK_BYTES + 17);
    let chunk = f
        .call(
            "network.readChunk",
            json!({"transferId":result["transferId"],"offset":CHUNK_BYTES,"length":CHUNK_BYTES}),
        )
        .unwrap();
    assert_eq!(chunk["eof"], true);
    f.call("network.close", json!({"transferId":result["transferId"]}))
        .unwrap();
    server.join().unwrap();
}
#[test]
fn credentials_are_host_only_hash_pinned_and_bound_to_https_origin() {
    let f = Fixture::new();
    f.host
        .set_credential(
            &f.identity,
            "service",
            "https://example.com",
            "Authorization",
            "Bearer test-secret",
        )
        .unwrap();
    let stored = fs::read_to_string(f.root.join("control/credentials.json")).unwrap();
    assert!(!stored.contains("test-secret"));
    assert!(f
        .host
        .credential_header(&f.identity, "service", "https://other.example")
        .is_err());
    let mut other = f.identity.clone();
    other.package_hash = "b".repeat(64);
    assert!(f
        .host
        .credential_header(&other, "service", "https://example.com")
        .is_err());
    let (_, value) = f
        .host
        .credential_header(&f.identity, "service", "https://example.com")
        .unwrap();
    assert_eq!(value, "Bearer test-secret");
    assert_eq!(
        f.call("credentials.get", json!({"credentialId":"service"}))
            .unwrap_err()
            .code,
        "E_UNSUPPORTED"
    );
    assert!(f
        .host
        .set_credential(
            &f.identity,
            "plain",
            "http://example.com",
            "Authorization",
            "secret"
        )
        .is_err());
}
#[cfg(windows)]
#[test]
fn trusted_native_checks_hash_and_captures_output_before_releasing_resources() {
    let f = Fixture::new();
    let executable = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/cmd.exe");
    let grant = f.grant(
        "process.execute",
        json!({"executable":executable,"args":["/C","echo","broker-native-output"],"trusted":true}),
        "session",
    );
    let params = json!({"executable":executable,"args":["/C","echo","broker-native-output"],"confirmed":true,"sha256":grant.scope["sha256"]});
    let result = f.call("process.execute", params.clone()).unwrap();
    assert_eq!(result["exitCode"], 0);
    assert!(result["stdout"]
        .as_str()
        .unwrap()
        .contains("broker-native-output"));
    assert_eq!(result["descendantsMayContinue"], false);
    let mut wrong = params;
    wrong["sha256"] = json!("b".repeat(64));
    assert_eq!(
        f.call("process.execute", wrong).unwrap_err().code,
        "E_CONFLICT"
    );
}
#[cfg(windows)]
#[test]
fn trusted_native_abort_terminates_the_job_and_frees_tasks() {
    let f = Fixture::new();
    let executable = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/cmd.exe");
    let args = json!(["/C", "ping -n 30 127.0.0.1 >nul"]);
    let grant = f.grant(
        "process.execute",
        json!({"executable":executable,"args":args,"trusted":true}),
        "session",
    );
    let host = f.host.clone();
    let identity = f.identity.clone();
    let sha = grant.scope["sha256"].clone();
    let worker = thread::spawn(move || {
        host.dispatch(&identity,"process.execute",json!({"executable":executable,"args":args,"confirmed":true,"sha256":sha,"taskId":"cancel-native","timeoutMs":60000}))
    });
    let start = Instant::now();
    loop {
        let cancelled = f
            .call("process.abort", json!({"taskId":"cancel-native"}))
            .unwrap();
        if cancelled["cancelled"] == true {
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(5));
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(worker.join().unwrap().unwrap_err().code, "E_CANCELLED");
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(f.host.diagnostics(&f.identity.plugin_id)["tasks"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn network_abort_cancels_a_server_that_never_sends_headers() {
    let f = Fixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    grant_server(&f, &url);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut buffer = [0; 8192];
        stream.read(&mut buffer).unwrap();
        ready_tx.send(()).unwrap();
        stream.read(&mut buffer).unwrap_or(1)
    });
    let host = f.host.clone();
    let identity = f.identity.clone();
    let worker = thread::spawn(move || {
        host.dispatch(
            &identity,
            "network.request",
            json!({"url":url,"timeoutMs":120000,"taskId":"stall"}),
        )
    });
    ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let start = Instant::now();
    assert_eq!(
        f.call("network.abort", json!({"taskId":"stall"})).unwrap()["cancelled"],
        true
    );
    assert_eq!(worker.join().unwrap().unwrap_err().code, "E_CANCELLED");
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(server.join().unwrap(), 0);
    assert!(f.host.diagnostics(&f.identity.plugin_id)["tasks"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn cross_origin_redirect_drops_custom_secret_headers() {
    let f = Fixture::new();
    let (target, target_thread) =
        server(b"HTTP/1.1 200 OK\r\nContent-Length:2\r\nConnection: close\r\n\r\nok".to_vec());
    let(url,first_thread)=server(format!("HTTP/1.1 302 Found\r\nLocation:{target}/final\r\nContent-Length:0\r\nConnection: close\r\n\r\n").into_bytes());
    grant_server(&f, &url);
    grant_server(&f, &target);
    let result=f.call("network.request",json!({"url":url,"headers":{"X-Api-Key":"must-not-cross-origins","Authorization":"Bearer confidential"}})).unwrap();
    assert_eq!(result["data"], "ok");
    first_thread.join().unwrap();
    let request = String::from_utf8(target_thread.join().unwrap())
        .unwrap()
        .to_lowercase();
    assert!(!request.contains("must-not-cross-origins"));
    assert!(!request.contains("confidential"));
    assert!(!request.contains("x-api-key"));
}
#[test]
fn suspend_stops_existing_leases_and_resume_keeps_session_grants() {
    let f = Fixture::new();
    f.fs_grant("fs.read");
    f.fs_grant("fs.watch");
    f.grant("storage", json!({}), "session");
    let path = f.user.join("one.txt");
    fs::write(&path, "one").unwrap();
    let stream = f.call("fs.openRead", json!({"path":path})).unwrap();
    let auth = f
        .host
        .authorize(&f.identity, "storage", &json!({}))
        .unwrap();
    f.host.suspend_session(&f.identity.session_id);
    assert_eq!(auth.check().unwrap_err().code, "E_SUSPENDED");
    assert_eq!(
        f.host
            .authorize(&f.identity, "storage", &json!({}))
            .unwrap_err()
            .code,
        "E_SUSPENDED"
    );
    assert!(f
        .call("fs.readChunk", json!({"transferId":stream["transferId"]}))
        .is_err());
    f.host.resume_session(&f.identity.session_id);
    auth.check().unwrap();
    assert_eq!(
        f.call("fs.read", json!({"path":path})).unwrap()["data"],
        "one"
    );
}
#[test]
fn file_moves_and_permanent_deletes_use_the_checked_resource() {
    let f = Fixture::new();
    for permission in ["fs.read", "fs.write", "fs.delete"] {
        f.fs_grant(permission);
    }
    let source = f.user.join("source.txt");
    let target = f.user.join("target.txt");
    fs::write(&source, "keep bytes").unwrap();
    f.call("fs.move", json!({"path":source,"destination":target}))
        .unwrap();
    assert!(!source.exists());
    assert_eq!(fs::read_to_string(&target).unwrap(), "keep bytes");
    assert!(f
        .call("fs.delete", json!({"path":target,"permanent":true}))
        .is_err());
    assert!(target.exists());
    f.call(
        "fs.delete",
        json!({"path":target,"permanent":true,"confirmed":true}),
    )
    .unwrap();
    assert!(!target.exists());
    let tree = f.user.join("tree");
    fs::create_dir_all(tree.join("sub")).unwrap();
    fs::write(tree.join("sub/file.txt"), "content").unwrap();
    f.call(
        "fs.delete",
        json!({"path":tree,"permanent":true,"recursive":true,"confirmed":true}),
    )
    .unwrap();
    assert!(!tree.exists());
}
#[cfg(windows)]
#[test]
fn active_write_locks_prevent_ancestor_replacement_and_idle_cleanup_releases_them() {
    let f = Fixture::new();
    f.fs_grant("fs.write");
    let directory = f.user.join("inside");
    fs::create_dir(&directory).unwrap();
    let result = f
        .call(
            "fs.writeBegin",
            json!({"path":directory.join("out.txt"),"createNew":true}),
        )
        .unwrap();
    assert!(fs::rename(&directory, f.user.join("moved")).is_err());
    {
        let mut state = f.host.core.state.lock().unwrap();
        state
            .transfers
            .get_mut(result["transferId"].as_str().unwrap())
            .unwrap()
            .touched = now().saturating_sub(6 * 60_000);
    }
    f.host.cleanup_idle();
    assert_eq!(f.host.diagnostics(&f.identity.plugin_id)["transfers"], 0);
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
    fs::rename(&directory, f.user.join("moved")).unwrap();
}

#[cfg(windows)]
#[test]
fn broad_file_grants_respect_windows_acl_without_elevation() {
    let f = Fixture::new();
    for permission in ["fs.read", "fs.write"] {
        f.grant(permission, json!({"kind":"all-user-accessible"}), "session");
    }
    let path = f.user.join("acl-denied.txt");
    fs::write(&path, "must remain unchanged").unwrap();
    let output = std::process::Command::new("whoami.exe")
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let output = String::from_utf8_lossy(&output.stdout);
    let sid = output.trim().rsplit(',').next().unwrap().trim_matches('"');
    assert!(sid.starts_with("S-1-"));
    let deny = std::process::Command::new("icacls.exe")
        .arg(&path)
        .args(["/deny", &format!("*{sid}:(R,W)")])
        .output()
        .unwrap();
    assert!(deny.status.success());
    let read = f.call("fs.read", json!({"path":path}));
    let write = f.call("fs.write", json!({"path":path,"data":"forbidden"}));
    let restore = std::process::Command::new("icacls.exe")
        .arg(&path)
        .args(["/remove:d", &format!("*{sid}")])
        .output()
        .unwrap();
    assert!(restore.status.success());
    assert_eq!(read.unwrap_err().code, "E_IO");
    assert_eq!(write.unwrap_err().code, "E_IO");
    assert_eq!(fs::read_to_string(path).unwrap(), "must remain unchanged");
}

#[cfg(windows)]
#[test]
fn network_paths_do_not_require_separate_permission() {
    let f = Fixture::new();
    let result = f
        .host
        .check_network_path(&f.identity, r"\\qtools-test.invalid\share\file.txt");
    assert!(result.is_ok());
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
}

#[cfg(windows)]
#[test]
fn windows_path_aliases_devices_ads_and_reserved_names_are_rejected() {
    let f = Fixture::new();
    f.grant("fs.read", json!({"kind":"all-user-accessible"}), "session");
    for raw in [
        r"\\?\C:\Windows\win.ini",
        r"\\.\PhysicalDrive0",
        r"\??\C:\Windows\win.ini",
        r"C:\foo\NUL.txt",
        r"C:\foo\COM1",
        r"C:\foo\file.txt:secret",
        r"C:\foo\..\secret",
        r"C:\foo\trailing.",
        r"C:\foo\trailing ",
        r"C:relative.txt",
    ] {
        assert_eq!(
            f.call("fs.read", json!({"path":raw})).unwrap_err().code,
            "E_INVALID_PARAMS",
            "{raw}"
        );
    }
}

#[test]
fn legacy_revoke_does_not_block_write_and_session_close_cleans_resources() {
    let f = Fixture::new();
    let grant = f.fs_grant("fs.write");
    f.fs_grant("fs.read");
    f.fs_grant("fs.watch");
    let path = f.user.join("original.txt");
    fs::write(&path, "original").unwrap();
    let write = f.call("fs.writeBegin", json!({"path":path})).unwrap();
    f.call(
        "fs.writeChunk",
        json!({"transferId":write["transferId"],"data":"bmV3"}),
    )
    .unwrap();
    f.host.revoke(&grant.grant_id).unwrap();
    assert!(f
        .call("fs.writeCommit", json!({"transferId":write["transferId"]}))
        .is_ok());
    assert_eq!(fs::read_to_string(&path).unwrap(), "new");
    assert_eq!(fs::read_dir(&f.user).unwrap().count(), 1);
    let read = f.call("fs.openRead", json!({"path":path})).unwrap();
    assert_eq!(
        f.call(
            "fs.readChunk",
            json!({"transferId":read["transferId"],"offset":100})
        )
        .unwrap_err()
        .code,
        "E_INVALID_PARAMS"
    );
    f.call("fs.watch", json!({"path":f.user})).unwrap();
    f.host.end_session(&f.identity.session_id);
    let diagnostic = f.host.diagnostics(&f.identity.plugin_id);
    assert_eq!(diagnostic["transfers"], 0);
    assert_eq!(diagnostic["watches"], 0);
    assert!(f
        .call("fs.readChunk", json!({"transferId":read["transferId"]}))
        .is_err());
}

#[test]
fn ending_session_during_download_closes_connection_and_removes_temporary_file() {
    let f = Fixture::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    grant_server(&f, &url);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut buffer = [0; 8192];
        stream.read(&mut buffer).unwrap();
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\nfirst-chunk")
            .unwrap();
        ready_tx.send(()).unwrap();
        stream.read(&mut buffer).unwrap_or(1)
    });
    let host = f.host.clone();
    let identity = f.identity.clone();
    let worker = thread::spawn(move || {
        host.dispatch(
            &identity,
            "network.download",
            json!({"url":url,"timeoutMs":10000}),
        )
    });
    ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    // Ensure the broker has begun spooling, rather than only cancelling before headers.
    let start = Instant::now();
    while !fs::read_dir(f.root.join("control")).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".download-")
    }) {
        assert!(start.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_millis(5));
    }
    f.host.end_session(&f.identity.session_id);
    assert!(matches!(
        worker.join().unwrap().unwrap_err().code.as_str(),
        "E_CANCELLED" | "E_CONTEXT_EXPIRED"
    ));
    assert_eq!(server.join().unwrap(), 0);
    assert!(!fs::read_dir(f.root.join("control"))
        .unwrap()
        .any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".download-")));
    assert_eq!(f.host.diagnostics(&f.identity.plugin_id)["transfers"], 0);
}

#[cfg(windows)]
#[test]
fn trusted_native_timeout_and_output_limits_release_the_job() {
    let f = Fixture::new();
    let executable = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32/cmd.exe");
    for (args, code) in [
        (json!(["/C", "ping -n 30 127.0.0.1 >nul"]), "E_TIMEOUT"),
        (
            json!([
                "/C",
                "for /L %i in (1,1,20000) do @echo output-limit-verification"
            ]),
            "E_TOO_LARGE",
        ),
    ] {
        let grant = f.grant(
            "process.execute",
            json!({"executable":executable,"args":args,"trusted":true}),
            "session",
        );
        let result=f.call("process.execute",json!({"executable":executable,"args":args,"confirmed":true,"sha256":grant.scope["sha256"],"timeoutMs":if code=="E_TIMEOUT" {100} else {10000}}));
        assert_eq!(result.unwrap_err().code, code);
        assert!(f.host.diagnostics(&f.identity.plugin_id)["tasks"]
            .as_array()
            .unwrap()
            .is_empty());
    }
}

#[test]
fn parallel_operations_do_not_consume_legacy_one_time_grants() {
    let f = Fixture::new();
    f.grant("storage", json!({}), "once");
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let host = f.host.clone();
            let identity = f.identity.clone();
            thread::spawn(move || host.authorize(&identity, "storage", &json!({})).is_ok())
        })
        .collect();
    assert_eq!(
        workers
            .into_iter()
            .map(|worker| usize::from(worker.join().unwrap()))
            .sum::<usize>(),
        8
    );
    let grant = f.grant("storage", json!({}), "persistent");
    let lease = f
        .host
        .authorize(&f.identity, "storage", &json!({}))
        .unwrap();
    f.host.revoke(&grant.grant_id).unwrap();
    assert!(lease.check().is_ok());
}

#[test]
fn upload_uses_file_and_session_end_stops_backpressured_upload() {
    let f = Fixture::new();
    let _read = f.fs_grant("fs.read");
    let path = f.user.join("upload.bin");
    fs::write(&path, b"actual uploaded bytes").unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    grant_server(&f, &url);
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut request = Vec::new();
        let mut buffer = [0; 8192];
        loop {
            let count = stream.read(&mut buffer).unwrap();
            assert!(count > 0);
            request.extend_from_slice(&buffer[..count]);
            if request
                .windows(21)
                .any(|window| window == b"actual uploaded bytes")
            {
                break;
            }
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .unwrap();
        request
    });
    assert_eq!(
        f.call("network.upload", json!({"url":url,"path":path}))
            .unwrap()["data"],
        "ok"
    );
    assert!(String::from_utf8_lossy(&server.join().unwrap()).starts_with("POST "));
    let size = 16 * 1024 * 1024;
    fs::File::create(&path).unwrap().set_len(size).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    grant_server(&f, &url);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let (continue_tx, continue_rx) = std::sync::mpsc::channel();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut buffer = [0; CHUNK_BYTES];
        let mut count = stream.read(&mut buffer).unwrap() as u64;
        ready_tx.send(()).unwrap();
        continue_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        loop {
            match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(length) => count += length as u64,
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => break,
                Err(error) => panic!("{error}"),
            }
        }
        count
    });
    let host = f.host.clone();
    let identity = f.identity.clone();
    let worker = thread::spawn(move || {
        host.dispatch(
            &identity,
            "network.upload",
            json!({"url":url,"path":path,"timeoutMs":10000}),
        )
    });
    ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    f.host.end_session(&f.identity.session_id);
    let code = worker.join().unwrap().unwrap_err().code;
    assert!(
        matches!(
            code.as_str(),
            "E_CANCELLED" | "E_NETWORK" | "E_CONTEXT_EXPIRED"
        ),
        "{code}"
    );
    continue_tx.send(()).unwrap();
    assert!(server.join().unwrap() < size);
    assert!(f.host.diagnostics(&f.identity.plugin_id)["tasks"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn stored_unknown_permissions_and_unknown_record_fields_cannot_restore_authority() {
    let f = Fixture::new();
    let mut grant = f.grant("storage", json!({}), "persistent");
    let mut unknown = serde_json::to_value(&grant).unwrap();
    unknown["futureAuthority"] = json!(true);
    assert!(serde_json::from_value::<Grant>(unknown).is_err());
    grant.permission = "future.unrestricted".into();
    let saved = GrantFile {
        version: 1,
        revision: grant.revision,
        grants: vec![grant],
    };
    use base64::Engine;
    fs::write(
        f.root.join("control/grants.json"),
        serde_json::to_vec(&ProtectedGrantFile {
            version: 2,
            protected: base64::engine::general_purpose::STANDARD
                .encode(secrets::protect(&serde_json::to_vec(&saved).unwrap()).unwrap()),
        })
        .unwrap(),
    )
    .unwrap();
    let restored = PluginHost::new(f.root.join("control"), vec![]).unwrap();
    assert!(restored.grants(&f.identity.plugin_id).is_empty());
    assert!(restored
        .authorize(&f.identity, "storage", &json!({}))
        .is_ok());
}

#[cfg(windows)]
#[test]
fn default_delete_places_the_fixture_in_recycle_bin_and_can_be_restored() {
    let f = Fixture::new();
    f.fs_grant("fs.delete");
    let path = f
        .user
        .join(format!("qtools-recycle-fixture-{}.txt", token().unwrap()));
    fs::write(&path, "recyclable fixture").unwrap();
    let result = f.call("fs.delete", json!({"path":path})).unwrap();
    assert_eq!(result["permanent"], false);
    assert!(!path.exists());
    // Only inspect/restore this uniquely named fixture; never export trash metadata.
    let owned: Vec<_> = trash::os_limited::list()
        .unwrap()
        .into_iter()
        .filter(|item| item.original_path() == path)
        .collect();
    assert_eq!(owned.len(), 1);
    trash::os_limited::restore_all(owned).unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "recyclable fixture");
}

#[test]
fn unrestricted_calls_record_declarations_source_and_only_method_metadata() {
    let mut f = Fixture::new();
    f.identity.declared_permissions.clear();
    let path = f.user.join("sensitive-file.txt");
    fs::write(&path, "private-body").unwrap();
    f.call("fs.read", json!({"path":path})).unwrap();
    let started = now();
    let query = f
        .host
        .dispatch_unobserved(&f.identity, "permissions.query", json!({}));
    f.host
        .observe_request(&f.identity, "permissions.query", "node", started, &query);
    let diagnostic = f.host.diagnostics(&f.identity.plugin_id);
    assert_eq!(diagnostic["capabilityMode"], "unrestricted");
    assert_eq!(diagnostic["capabilities"][0]["permission"], "fs.read");
    assert_eq!(diagnostic["capabilities"][0]["declared"], false);
    assert_eq!(diagnostic["capabilities"][0]["count"], 1);
    assert_eq!(diagnostic["audit"][1]["source"], "node");
    let serialized = diagnostic.to_string();
    assert!(!serialized.contains("private-body"));
    assert!(!serialized.contains("sensitive-file.txt"));
    assert_eq!(query.unwrap()["unrestricted"], true);
    let request = f
        .call(
            "permissions.request",
            json!({"permission":"new.unlisted","scope":{"path":"sensitive"}}),
        )
        .unwrap();
    assert_eq!(request["available"], true);
    assert_eq!(request["enforced"], false);
    assert_eq!(request["declared"], false);
    assert!(f.host.grants(&f.identity.plugin_id).is_empty());
}
