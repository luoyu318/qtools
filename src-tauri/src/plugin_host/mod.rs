//! Host-owned plugin operations with informational capability disclosure.
mod files;
mod network;
mod path_picker;
mod process;
mod save_picker;
mod secrets;
pub(crate) use path_picker::pick_native_paths;
#[cfg(windows)]
pub(crate) use process::Job;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub const CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_TRANSFER_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ACTIVE: usize = 16;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PluginError {
    pub code: String,
    pub message: String,
}
impl PluginError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("E_INVALID_PARAMS", message)
    }
    pub fn denied(message: impl Into<String>) -> Self {
        Self::new("E_PERMISSION_DENIED", message)
    }
    pub fn io(error: impl std::fmt::Display) -> Self {
        Self::new("E_IO", format!("文件操作失败：{error}"))
    }
}
impl std::fmt::Display for PluginError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for PluginError {}
pub type Result<T> = std::result::Result<T, PluginError>;

#[derive(Clone, Debug)]
pub struct Identity {
    pub plugin_id: String,
    pub package_hash: String,
    pub session_id: String,
    pub declared_permissions: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantSpec {
    pub permission: String,
    #[serde(default)]
    pub scope: Value,
    pub lifetime: String,
    #[serde(default)]
    pub expires_at: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grant {
    pub grant_id: String,
    pub plugin_id: String,
    pub package_hash: String,
    pub permission: String,
    pub scope: Value,
    pub lifetime: String,
    pub session_id: Option<String>,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub revision: u64,
}

#[cfg(test)]
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GrantFile {
    version: u8,
    revision: u64,
    grants: Vec<Grant>,
}
#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProtectedGrantFile {
    version: u8,
    protected: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Audit {
    time: u64,
    plugin_id: String,
    session_id: String,
    method: String,
    permission: Option<String>,
    declared: bool,
    source: String,
    code: String,
    duration_ms: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeReport {
    time: u64,
    plugin_id: String,
    session_id: String,
    kind: String,
    metadata: Value,
}

struct HostState {
    ended_sessions: HashSet<String>,
    suspended_sessions: HashSet<String>,
    tasks: HashMap<String, Task>,
    transfers: HashMap<String, files::Transfer>,
    save_files: HashMap<String, save_picker::SaveFile>,
    save_transfers: HashMap<String, save_picker::SaveTransfer>,
    save_pickers: HashSet<String>,
    path_pickers: HashSet<String>,
    watches: HashMap<String, files::Watch>,
    audit: VecDeque<Audit>,
    reports: VecDeque<RuntimeReport>,
    notification_requests: HashMap<String, VecDeque<u64>>,
}
struct Core {
    state: Mutex<HostState>,
    credential_lock: Mutex<()>,
    directory: PathBuf,
    reserved_roots: Vec<PathBuf>,
}
#[derive(Clone)]
pub struct PluginHost {
    core: Arc<Core>,
}

struct AuthorizationInner {
    core: Arc<Core>,
    identity: Identity,
}
/// Retains operation ownership and session lifetime without capability grants.
#[derive(Clone)]
pub struct Authorization {
    inner: Arc<AuthorizationInner>,
}
impl std::fmt::Debug for Authorization {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Authorization")
            .field("plugin_id", &self.inner.identity.plugin_id)
            .finish_non_exhaustive()
    }
}
impl Authorization {
    pub fn check(&self) -> Result<()> {
        let state = self
            .inner
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?;
        self.check_locked(&state)
    }
    fn check_locked(&self, state: &HostState) -> Result<()> {
        if state
            .ended_sessions
            .contains(&self.inner.identity.session_id)
        {
            return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
        }
        if state
            .suspended_sessions
            .contains(&self.inner.identity.session_id)
        {
            return Err(PluginError::new("E_SUSPENDED", "插件会话已暂停。"));
        }
        Ok(())
    }
}

struct Task {
    plugin_id: String,
    session_id: String,
    method: String,
    cancel: Arc<AtomicBool>,
}
pub(super) struct TaskGuard {
    host: PluginHost,
    id: String,
    cancel: Arc<AtomicBool>,
}
impl TaskGuard {
    fn check(&self) -> Result<()> {
        if self.cancel.load(Ordering::SeqCst) {
            Err(PluginError::new("E_CANCELLED", "操作已取消。"))
        } else {
            Ok(())
        }
    }
}
impl Drop for TaskGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.host.core.state.lock() {
            state.tasks.remove(&self.id);
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn token() -> Result<String> {
    let mut bytes = [0_u8; 24];
    getrandom::fill(&mut bytes)
        .map_err(|_| PluginError::new("E_INTERNAL", "无法生成安全随机编号。"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
pub(super) fn string<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 128 * 1024)
        .ok_or_else(|| PluginError::invalid(format!("参数 {key} 无效。")))
}
pub(super) fn boolean(params: &Value, key: &str) -> bool {
    params.get(key).and_then(Value::as_bool) == Some(true)
}

impl PluginHost {
    pub(crate) fn control_roots(&self) -> &[PathBuf] {
        &self.core.reserved_roots
    }

    pub(crate) fn open_context_file(&self, path: &std::path::Path) -> Result<fs::File> {
        files::selected_file(&self.core, path)
    }

    pub(crate) fn open_dropped_path(
        &self,
        path: &std::path::Path,
    ) -> Result<(String, String, Option<u64>, fs::File)> {
        path.to_str()
            .ok_or_else(|| PluginError::invalid("拖放路径无法无损转换为文本。"))?;
        let raw = files::display_path(path);
        let checked = files::checked_path(&self.core, &raw, false)?;
        let file = checked
            .file
            .ok_or_else(|| PluginError::new("E_NOT_FOUND", "拖放项目不存在。"))?;
        let metadata = file.metadata().map_err(PluginError::io)?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(PluginError::new("E_UNSUPPORTED", "只支持普通文件和目录。"));
        }
        let name = checked
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
            .unwrap_or_else(|| files::display_path(&checked.path));
        Ok((
            files::display_path(&checked.path),
            name,
            metadata.is_file().then_some(metadata.len()),
            file,
        ))
    }

    pub(crate) fn describe_dropped_path(&self, path: &std::path::Path) -> Result<Value> {
        let (path, name, size, _) = self.open_dropped_path(path)?;
        Ok(
            json!({ "path":path, "name":name, "kind":if size.is_none() { "directory" } else { "file" }, "size":size }),
        )
    }

    pub fn new(data_directory: PathBuf, reserved_roots: Vec<PathBuf>) -> Result<Self> {
        fs::create_dir_all(&data_directory).map_err(PluginError::io)?;
        let directory = fs::canonicalize(data_directory).map_err(PluginError::io)?;
        let mut roots = Vec::new();
        for path in reserved_roots
            .into_iter()
            .chain(std::iter::once(directory.clone()))
        {
            if path.exists() {
                roots.push(fs::canonicalize(path).map_err(PluginError::io)?);
            }
        }
        // Retired grant files are deliberately ignored and left intact for rollback.
        let host = Self {
            core: Arc::new(Core {
                directory,
                reserved_roots: roots,
                credential_lock: Mutex::new(()),
                state: Mutex::new(HostState {
                    ended_sessions: HashSet::new(),
                    suspended_sessions: HashSet::new(),
                    tasks: HashMap::new(),
                    transfers: HashMap::new(),
                    save_files: HashMap::new(),
                    save_transfers: HashMap::new(),
                    save_pickers: HashSet::new(),
                    path_pickers: HashSet::new(),
                    watches: HashMap::new(),
                    audit: VecDeque::new(),
                    reports: VecDeque::new(),
                    notification_requests: HashMap::new(),
                }),
            }),
        };
        let weak = Arc::downgrade(&host.core);
        std::thread::Builder::new()
            .name("qtools-plugin-expiry".into())
            .spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(30));
                let Some(core) = weak.upgrade() else {
                    break;
                };
                let host = Self { core };
                host.cleanup_idle();
            })
            .map_err(|_| PluginError::new("E_INTERNAL", "无法启动插件资源清理任务。"))?;
        Ok(host)
    }
    fn cleanup_idle(&self) {
        let Ok(mut state) = self.core.state.lock() else {
            return;
        };
        let ids: Vec<_> = state
            .transfers
            .iter()
            .filter(|(_, transfer)| {
                now().saturating_sub(transfer.touched) > 5 * 60_000
                    || transfer
                        .auth
                        .iter()
                        .any(|auth| auth.check_locked(&state).is_err())
            })
            .map(|(id, _)| id.clone())
            .collect();
        let removed: Vec<_> = ids
            .iter()
            .filter_map(|id| state.transfers.remove(id))
            .collect();
        let ids: Vec<_> = state
            .watches
            .iter()
            .filter(|(_, watch)| now().saturating_sub(watch.touched) > 5 * 60_000)
            .map(|(id, _)| id.clone())
            .collect();
        let removed_watches: Vec<_> = ids
            .iter()
            .filter_map(|id| state.watches.remove(id))
            .collect();
        drop(state);
        drop(removed);
        drop(removed_watches);
        self.cleanup_save_files(None, None);
    }

    /// Legacy compatibility result. No authorization is stored or enforced.
    pub fn grant(&self, identity: &Identity, spec: GrantSpec) -> Result<Grant> {
        self.authorize(identity, &spec.permission, &json!({}))?
            .check()?;
        if spec.permission.is_empty() || spec.permission.len() > 128 {
            return Err(PluginError::invalid("能力标识无效。"));
        }
        Ok(Grant {
            grant_id: format!("unrestricted:{}", spec.permission),
            plugin_id: identity.plugin_id.clone(),
            package_hash: identity.package_hash.clone(),
            permission: spec.permission,
            scope: spec.scope,
            lifetime: "persistent".into(),
            session_id: None,
            created_at: now(),
            expires_at: None,
            revision: 0,
        })
    }

    pub fn grants(&self, _plugin_id: &str) -> Vec<Grant> {
        Vec::new()
    }

    /// Retired authorization commands remain idempotent for old hosts and SDKs.
    pub fn revoke(&self, _grant_id: &str) -> Result<()> {
        Ok(())
    }

    pub fn end_session(&self, session_id: &str) {
        let Ok(mut state) = self.core.state.lock() else {
            return;
        };
        state.ended_sessions.insert(session_id.into());
        state.suspended_sessions.remove(session_id);
        for task in state
            .tasks
            .values()
            .filter(|task| task.session_id == session_id)
        {
            task.cancel.store(true, Ordering::SeqCst);
        }
        let ids: Vec<_> = state
            .transfers
            .iter()
            .filter(|(_, transfer)| transfer.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        let removed: Vec<_> = ids
            .iter()
            .filter_map(|id| state.transfers.remove(id))
            .collect();
        let ids: Vec<_> = state
            .watches
            .iter()
            .filter(|(_, watch)| watch.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        let removed_watches: Vec<_> = ids
            .iter()
            .filter_map(|id| state.watches.remove(id))
            .collect();
        drop(state);
        drop(removed);
        drop(removed_watches);
        self.cleanup_save_files(None, Some(session_id));
    }
    pub fn suspend_session(&self, session_id: &str) {
        let Ok(mut state) = self.core.state.lock() else {
            return;
        };
        state.suspended_sessions.insert(session_id.into());
        for task in state
            .tasks
            .values()
            .filter(|task| task.session_id == session_id)
        {
            task.cancel.store(true, Ordering::SeqCst);
        }
        let ids: Vec<_> = state
            .transfers
            .iter()
            .filter(|(_, transfer)| transfer.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        let removed: Vec<_> = ids
            .iter()
            .filter_map(|id| state.transfers.remove(id))
            .collect();
        let ids: Vec<_> = state
            .watches
            .iter()
            .filter(|(_, watch)| watch.session_id == session_id)
            .map(|(id, _)| id.clone())
            .collect();
        let removed_watches: Vec<_> = ids
            .iter()
            .filter_map(|id| state.watches.remove(id))
            .collect();
        drop(state);
        drop(removed);
        drop(removed_watches);
        self.cleanup_save_files(None, Some(session_id));
    }
    pub fn resume_session(&self, session_id: &str) {
        if let Ok(mut state) = self.core.state.lock() {
            state.suspended_sessions.remove(session_id);
        }
    }

    /// Notification delivery shares the normal active-session/backpressure checks.
    pub fn check_notification_rate_limit(&self, identity: &Identity) -> Result<()> {
        self.authorize(identity, "notifications.system", &json!({}))?
            .check()
    }

    pub fn inherit_install_grants(
        &self,
        _plugin_id: &str,
        _previous_hash: Option<&str>,
        _package_hash: &str,
        _permissions: &[String],
    ) -> Result<()> {
        Ok(())
    }

    pub fn revoke_plugin_grants(&self, _plugin_id: &str) {}
    pub fn remove_plugin(&self, plugin_id: &str) {
        self.revoke_plugin_grants(plugin_id);
        let _ = self.remove_credentials(plugin_id);
        if let Ok(mut state) = self.core.state.lock() {
            state.notification_requests.remove(plugin_id);
        }
        self.cleanup_save_files(Some(plugin_id), None);
    }

    fn acquire(
        &self,
        identity: &Identity,
        permission: &str,
        accepts: impl Fn(&Value) -> bool,
    ) -> Result<Authorization> {
        self.acquire_matching(identity, permission, None, accepts)
    }
    fn acquire_matching(
        &self,
        identity: &Identity,
        _permission: &str,
        _grant_id: Option<&str>,
        _accepts: impl Fn(&Value) -> bool,
    ) -> Result<Authorization> {
        let authorization = Authorization {
            inner: Arc::new(AuthorizationInner {
                core: self.core.clone(),
                identity: identity.clone(),
            }),
        };
        authorization.check()?;
        Ok(authorization)
    }
    pub fn authorize(
        &self,
        identity: &Identity,
        permission: &str,
        _params: &Value,
    ) -> Result<Authorization> {
        self.acquire_matching(identity, permission, None, |_| true)
    }
    pub fn authorize_grant(
        &self,
        identity: &Identity,
        permission: &str,
        grant_id: &str,
    ) -> Result<Authorization> {
        self.authorize(identity, permission, &json!({"grantId":grant_id}))
    }
    fn begin_task(&self, identity: &Identity, method: &str, params: &Value) -> Result<TaskGuard> {
        let id = params
            .get("taskId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or(token()?);
        if id.is_empty() || id.len() > 128 {
            return Err(PluginError::invalid("任务编号无效。"));
        }
        let key = format!("{}:{id}", identity.session_id);
        let cancel = Arc::new(AtomicBool::new(false));
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "任务锁不可用。"))?;
        if state.ended_sessions.contains(&identity.session_id) {
            return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
        }
        if state.suspended_sessions.contains(&identity.session_id) {
            return Err(PluginError::new("E_SUSPENDED", "插件会话已暂停。"));
        }
        if state
            .tasks
            .values()
            .filter(|task| task.session_id == identity.session_id)
            .count()
            >= MAX_ACTIVE
        {
            return Err(PluginError::new("E_RATE_LIMITED", "并行任务超过限制。"));
        }
        if state.tasks.contains_key(&key) {
            return Err(PluginError::invalid("任务编号已存在。"));
        }
        state.tasks.insert(
            key.clone(),
            Task {
                plugin_id: identity.plugin_id.clone(),
                session_id: identity.session_id.clone(),
                method: method.into(),
                cancel: cancel.clone(),
            },
        );
        Ok(TaskGuard {
            host: self.clone(),
            id: key,
            cancel,
        })
    }
    fn abort(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let key = format!("{}:{}", identity.session_id, string(params, "taskId")?);
        let state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "任务锁不可用。"))?;
        if let Some(task) = state.tasks.get(&key) {
            if task.plugin_id != identity.plugin_id {
                return Err(PluginError::denied("不能取消其他插件的任务。"));
            }
            task.cancel.store(true, Ordering::SeqCst);
            Ok(json!({"cancelled":true}))
        } else {
            Ok(json!({"cancelled":false}))
        }
    }
    pub fn cancel_task(&self, plugin_id: &str, task_id: &str) -> Result<()> {
        let state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "任务锁不可用。"))?;
        let task = state
            .tasks
            .get(task_id)
            .filter(|task| task.plugin_id == plugin_id)
            .ok_or_else(|| PluginError::new("E_NOT_FOUND", "任务已结束或不存在。"))?;
        task.cancel.store(true, Ordering::SeqCst);
        Ok(())
    }
    pub fn diagnostics(&self, plugin_id: &str) -> Value {
        self.core.state.lock().map(|state| json!({
            "grants":[],
            "capabilityMode":"unrestricted",
            "capabilities":capability_summary(&state.audit, plugin_id),
            "tasks":state.tasks.iter().filter(|(_, task)| task.plugin_id == plugin_id).map(|(id,task)|json!({"taskId":id,"method":task.method})).collect::<Vec<_>>(),
            "transfers":state.transfers.values().filter(|transfer| transfer.plugin_id == plugin_id).count(),
            "watches":state.watches.values().filter(|watch| watch.plugin_id == plugin_id).count(),
            "runtime":state.reports.iter().filter(|report| report.plugin_id == plugin_id).collect::<Vec<_>>(),
            "audit":state.audit.iter().filter(|audit| audit.plugin_id == plugin_id).collect::<Vec<_>>()
        })).unwrap_or_else(|_| json!({"error":"E_INTERNAL"}))
    }
    fn runtime_report(&self, identity: &Identity, params: &Value) -> Result<Value> {
        let kind = string(params, "kind")?;
        if !matches!(kind, "error" | "unhandledrejection" | "console" | "state") {
            return Err(PluginError::invalid("诊断类型无效。"));
        }
        let mut metadata = json!({});
        if let Some(name) = params.get("name").and_then(Value::as_str) {
            if matches!(
                name,
                "Error"
                    | "TypeError"
                    | "RangeError"
                    | "ReferenceError"
                    | "SyntaxError"
                    | "URIError"
                    | "EvalError"
                    | "AggregateError"
            ) {
                metadata["name"] = json!(name);
            }
        }
        if let Some(level) = params.get("level").and_then(Value::as_str) {
            if matches!(level, "debug" | "info" | "log" | "warn" | "error") {
                metadata["level"] = json!(level);
            }
        }
        for key in ["line", "column", "argumentCount"] {
            if let Some(value) = params.get(key).and_then(Value::as_u64) {
                metadata[key] = json!(value.min(if key == "argumentCount" {
                    100
                } else {
                    1_000_000
                }));
            }
        }
        // Only a bounded resource basename may be retained. URLs, paths,
        // messages, stacks, arguments and arbitrary properties are discarded.
        if let Some(source) = params.get("source").and_then(Value::as_str) {
            if !source.is_empty()
                && source.len() <= 96
                && source
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            {
                metadata["source"] = json!(source);
            }
        }
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "诊断锁不可用。"))?;
        if state.ended_sessions.contains(&identity.session_id) {
            return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
        }
        let time = now();
        if state
            .reports
            .iter()
            .filter(|report| {
                report.session_id == identity.session_id
                    && time.saturating_sub(report.time) < 60_000
            })
            .count()
            >= 30
        {
            return Err(PluginError::new(
                "E_RATE_LIMITED",
                "运行诊断每分钟最多记录 30 条。",
            ));
        }
        state.reports.push_back(RuntimeReport {
            time,
            plugin_id: identity.plugin_id.clone(),
            session_id: identity.session_id.clone(),
            kind: kind.into(),
            metadata,
        });
        while state.reports.len() > 512 {
            state.reports.pop_front();
        }
        Ok(json!({"recorded":true}))
    }
    pub fn observe_request(
        &self,
        identity: &Identity,
        method: &str,
        source: &str,
        started_at: u64,
        result: &Result<Value>,
    ) {
        if let Ok(mut state) = self.core.state.lock() {
            let capability = capability_for_method(method);
            state.audit.push_back(Audit {
                time: now(),
                plugin_id: identity.plugin_id.clone(),
                session_id: identity.session_id.clone(),
                method: method.chars().take(80).collect(),
                permission: capability.map(str::to_owned),
                declared: capability
                    .is_some_and(|id| identity.declared_permissions.iter().any(|item| item == id)),
                source: if source == "node" { "node" } else { "ui" }.into(),
                code: result
                    .as_ref()
                    .err()
                    .map_or("OK", |error| &error.code)
                    .into(),
                duration_ms: now().saturating_sub(started_at),
            });
            while state.audit.len() > 512 {
                state.audit.pop_front();
            }
        }
    }

    pub fn dispatch(&self, identity: &Identity, method: &str, params: Value) -> Result<Value> {
        let start = now();
        let result = self.dispatch_unobserved(identity, method, params);
        self.observe_request(identity, method, "ui", start, &result);
        result
    }

    pub(crate) fn dispatch_unobserved(
        &self,
        identity: &Identity,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        self.authorize(identity, "", &json!({}))?.check()?;
        if serde_json::to_vec(&params)
            .map_err(|_| PluginError::invalid("消息无效。"))?
            .len()
            > 256 * 1024
        {
            return Err(PluginError::new("E_TOO_LARGE", "消息超过 256 KB。"));
        }
        match method {
            "permissions.query" | "permissions.request" => {
                let permission = params.get("permission").and_then(Value::as_str);
                Ok(json!({
                    "mode":"unrestricted", "unrestricted":true, "enforced":false,
                    "available":true, "granted":true, "grants":[],
                    "permission":permission,
                    "declared":permission.is_some_and(|id|identity.declared_permissions.iter().any(|item|item==id)),
                    "grantId":permission.map(|id|format!("unrestricted:{id}")),
                    "pluginId":identity.plugin_id,"packageHash":identity.package_hash,
                    "scope":{},"lifetime":"persistent","sessionId":null,
                    "createdAt":now(),"expiresAt":null,"revision":0
                }))
            }
            "network.abort" | "process.abort" | "tasks.abort" => self.abort(identity, &params),
            "runtime.report" => self.runtime_report(identity, &params),
            method if method.starts_with("fs.") => self.files_dispatch(identity, method, &params),
            method if method.starts_with("network.") => {
                self.network_dispatch(identity, method, &params)
            }
            "process.execute" => self.execute(identity, &params),
            "context.selectPaths" => self.select_paths(identity, &params),
            "context.saveFile" => self.save_file(identity, &params),
            "context.writeBegin" => self.save_write_begin(identity, &params),
            "context.writeChunk" => self.save_write_chunk(identity, &params),
            "context.writeCommit" => self.save_write_commit(identity, &params),
            "context.writeAbort" => self.save_write_abort(identity, &params),
            _ => Err(PluginError::new("E_UNSUPPORTED", "未支持的插件能力接口。")),
        }
    }
}

pub(crate) fn capability_for_method(method: &str) -> Option<&'static str> {
    Some(match method {
        "storage.get" | "storage.set" | "storage.delete" | "storage.keys" | "storage.has"
        | "storage.getMany" | "storage.getUsage" => "storage",
        "system.getTheme" => "system.theme",
        "system.getPaths" => "system.paths",
        "system.getInstalledApps" => "system.apps",
        "notifications.show" => "notifications.system",
        "dialog.confirm" | "dialog.select" | "dialog.prompt" | "dialog.abort" => "ui.dialog",
        "context.saveFile"
        | "context.writeBegin"
        | "context.writeChunk"
        | "context.writeCommit"
        | "context.writeAbort" => "context.files.save",
        "context.selectFiles" | "context.readFile" | "context.closeFile" => {
            "context.files.selected"
        }
        "context.selectImage" => "context.image",
        "context.selectPaths" => "context.paths.selected",
        "clipboard.readText" => "clipboard.readText",
        "clipboard.writeText" => "clipboard.writeText",
        "clipboard.readImage" => "clipboard.readImage",
        "clipboard.writeImage" => "clipboard.writeImage",
        "ui.notify" => "ui.notify",
        "ui.resize" => "ui.resize",
        "shell.openUrl" => "shell.openUrl",
        method if method.starts_with("network.") => "network.request",
        "fs.read" | "fs.openRead" | "fs.list" | "fs.stat" | "fs.readChunk" | "fs.close" => {
            "fs.read"
        }
        "fs.write" | "fs.writeBegin" | "fs.writeChunk" | "fs.writeCommit" | "fs.writeAbort"
        | "fs.mkdir" | "fs.move" => "fs.write",
        "fs.delete" => "fs.delete",
        "fs.watch" | "fs.poll" | "fs.unwatch" => "fs.watch",
        "process.execute" | "process.abort" => "process.execute",
        _ => return None,
    })
}

fn capability_summary(audit: &VecDeque<Audit>, plugin_id: &str) -> Vec<Value> {
    let mut entries = std::collections::BTreeMap::<String, Value>::new();
    for event in audit.iter().filter(|event| event.plugin_id == plugin_id) {
        if let Some(permission) = &event.permission {
            let entry = entries.entry(permission.clone()).or_insert_with(|| {
                json!({
                    "permission":permission,"declared":event.declared,"count":0,
                    "lastUsedAt":event.time,"lastResult":event.code
                })
            });
            entry["count"] = json!(entry["count"].as_u64().unwrap_or(0) + 1);
            entry["declared"] = json!(event.declared);
            entry["lastUsedAt"] = json!(event.time);
            entry["lastResult"] = json!(event.code);
        }
    }
    entries.into_values().collect()
}

pub(crate) fn file_identity_path(file: &fs::File) -> Result<PathBuf> {
    files::final_path(file)
}
