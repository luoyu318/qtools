//! Host-owned capability broker. A plugin declaration never constitutes a grant.
mod files;
mod network;
mod process;
mod secrets;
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
const MAX_GRANTS: usize = 512;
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

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GrantFile {
    version: u8,
    revision: u64,
    grants: Vec<Grant>,
}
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
    method: String,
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
    grants: Vec<Grant>,
    revision: u64,
    once_claims: HashMap<String, String>,
    ended_sessions: HashSet<String>,
    suspended_sessions: HashSet<String>,
    tasks: HashMap<String, Task>,
    transfers: HashMap<String, files::Transfer>,
    watches: HashMap<String, files::Watch>,
    audit: VecDeque<Audit>,
    reports: VecDeque<RuntimeReport>,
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

struct Lease {
    grant_id: String,
    revision: u64,
    claim_id: String,
}
struct AuthorizationInner {
    core: Arc<Core>,
    identity: Identity,
    leases: Vec<Lease>,
}
/// Holds a one-use grant until the complete operation (including stream chunks) ends.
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
        for lease in &self.inner.leases {
            let grant = state
                .grants
                .iter()
                .find(|grant| grant.grant_id == lease.grant_id)
                .filter(|grant| {
                    grant.revision == lease.revision && grant_active(grant, &self.inner.identity)
                })
                .ok_or_else(|| {
                    PluginError::new("E_PERMISSION_EXPIRED", "操作的授权已撤销或过期。")
                })?;
            if grant.lifetime == "once"
                && state.once_claims.get(&grant.grant_id) != Some(&lease.claim_id)
            {
                return Err(PluginError::new("E_PERMISSION_EXPIRED", "本次授权已使用。"));
            }
        }
        Ok(())
    }
}
impl Drop for AuthorizationInner {
    fn drop(&mut self) {
        if let Ok(mut state) = self.core.state.lock() {
            for lease in &self.leases {
                if state.once_claims.get(&lease.grant_id) == Some(&lease.claim_id) {
                    state.once_claims.remove(&lease.grant_id);
                    state
                        .grants
                        .retain(|grant| grant.grant_id != lease.grant_id);
                }
            }
        }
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
fn grant_active(grant: &Grant, identity: &Identity) -> bool {
    grant.plugin_id == identity.plugin_id
        && grant.package_hash == identity.package_hash
        && grant.expires_at.is_none_or(|expiry| now() < expiry)
        && grant
            .session_id
            .as_ref()
            .is_none_or(|session| session == &identity.session_id)
        && identity.declared_permissions.contains(&grant.permission)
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
        let path = directory.join("grants.json");
        let mut saved = if path.exists() {
            let bytes = fs::read(&path).map_err(PluginError::io)?;
            if bytes.len() > 1024 * 1024 {
                return Err(PluginError::new("E_INTERNAL", "授权记录超过限制。"));
            }
            use base64::Engine;
            let protected: ProtectedGrantFile = serde_json::from_slice(&bytes)
                .map_err(|_| PluginError::new("E_INTERNAL", "授权记录损坏，已停止加载权限。"))?;
            if protected.version != 2 {
                return Err(PluginError::new("E_UNSUPPORTED", "授权记录版本不受支持。"));
            }
            let encrypted = base64::engine::general_purpose::STANDARD
                .decode(protected.protected)
                .map_err(|_| PluginError::new("E_INTERNAL", "授权记录编码损坏。"))?;
            let decrypted = secrets::unprotect(&encrypted)?;
            let saved: GrantFile = serde_json::from_slice(&decrypted)
                .map_err(|_| PluginError::new("E_INTERNAL", "授权记录损坏，已停止加载权限。"))?;
            if saved.version != 1 {
                return Err(PluginError::new("E_UNSUPPORTED", "授权记录版本不受支持。"));
            }
            saved
        } else {
            GrantFile {
                version: 1,
                ..Default::default()
            }
        };
        saved.grants.retain(|grant| {
            grant.grant_id.len() == 48
                && grant.grant_id.bytes().all(|byte| byte.is_ascii_hexdigit())
                && crate::plugin::valid_plugin_id(&grant.plugin_id)
                && crate::plugin::V2_PERMISSIONS.contains(&grant.permission.as_str())
                && grant.package_hash.len() == 64
                && grant
                    .package_hash
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit())
                && grant.lifetime == "persistent"
                && grant.session_id.is_none()
                && grant.scope.is_object()
                && grant.revision <= saved.revision
        });
        if saved.grants.len() > MAX_GRANTS {
            return Err(PluginError::new("E_TOO_LARGE", "授权记录项目超过限制。"));
        }
        let host = Self {
            core: Arc::new(Core {
                directory,
                reserved_roots: roots,
                credential_lock: Mutex::new(()),
                state: Mutex::new(HostState {
                    grants: saved
                        .grants
                        .into_iter()
                        .filter(|grant| {
                            grant.lifetime == "persistent"
                                && grant.expires_at.is_none_or(|expiry| expiry > now())
                        })
                        .collect(),
                    revision: saved.revision,
                    once_claims: HashMap::new(),
                    ended_sessions: HashSet::new(),
                    suspended_sessions: HashSet::new(),
                    tasks: HashMap::new(),
                    transfers: HashMap::new(),
                    watches: HashMap::new(),
                    audit: VecDeque::new(),
                    reports: VecDeque::new(),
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
        let before = state.grants.len();
        state
            .grants
            .retain(|grant| grant.expires_at.is_none_or(|expiry| expiry > now()));
        if before != state.grants.len() {
            let _ = self.save_grants(&state);
        }
        drop(state);
        drop(removed);
        drop(removed_watches);
    }

    fn save_grants(&self, state: &HostState) -> Result<()> {
        use base64::Engine;
        let data = GrantFile {
            version: 1,
            revision: state.revision,
            grants: state
                .grants
                .iter()
                .filter(|grant| grant.lifetime == "persistent")
                .cloned()
                .collect(),
        };
        let data = serde_json::to_vec(&data)
            .map_err(|_| PluginError::new("E_INTERNAL", "无法保存授权。"))?;
        let encrypted = secrets::protect(&data)?;
        let bytes = serde_json::to_vec_pretty(&ProtectedGrantFile {
            version: 2,
            protected: base64::engine::general_purpose::STANDARD.encode(encrypted),
        })
        .map_err(|_| PluginError::new("E_INTERNAL", "无法保存授权。"))?;
        let temporary = self
            .core
            .directory
            .join(format!(".grants-{}.tmp", token()?));
        use std::io::Write;
        let mut file = files::private_file(&temporary)?;
        file.write_all(&bytes).map_err(PluginError::io)?;
        file.sync_all().map_err(PluginError::io)?;
        drop(file);
        let result = files::replace_file(&temporary, &self.core.directory.join("grants.json"));
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }

    pub fn grant(&self, identity: &Identity, mut spec: GrantSpec) -> Result<Grant> {
        if !identity.declared_permissions.contains(&spec.permission) {
            return Err(PluginError::denied("插件未声明此权限。"));
        }
        if !matches!(spec.lifetime.as_str(), "once" | "session" | "persistent")
            || spec.expires_at.is_some_and(|expiry| expiry <= now())
        {
            return Err(PluginError::invalid("授权有效期无效。"));
        }
        if spec.scope.is_null() {
            spec.scope = json!({});
        }
        match spec.permission.as_str() {
            "fs.read" | "fs.write" | "fs.delete" | "fs.watch" => {
                files::validate_scope(&self.core, &mut spec.scope)?
            }
            "network.request" => network::validate_scope(&mut spec.scope)?,
            "network.private" => network::validate_private_scope(&spec.scope)?,
            "fs.network" => {
                network::string_array(&spec.scope, "hosts", 64)?;
            }
            "process.execute" => process::validate_scope(&self.core, &mut spec.scope)?,
            "credentials.use" => {
                network::string_array(&spec.scope, "credentialIds", 64)?;
            }
            "context.text"
            | "context.image"
            | "context.files.selected"
            | "storage"
            | "clipboard.readText"
            | "clipboard.writeText"
            | "clipboard.readImage"
            | "clipboard.writeImage"
            | "ui.notify"
            | "ui.resize"
            | "shell.openUrl" => {
                if spec.scope.as_object().is_none_or(|scope| !scope.is_empty()) {
                    return Err(PluginError::invalid("此权限的范围必须为空对象。"));
                }
            }
            _ => return Err(PluginError::new("E_UNSUPPORTED", "未支持的插件权限。")),
        }
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?;
        if state.grants.len() >= MAX_GRANTS {
            return Err(PluginError::new(
                "E_TOO_LARGE",
                "授权条目已满，请先撤销旧授权。",
            ));
        }
        state.revision = state.revision.saturating_add(1);
        let grant = Grant {
            grant_id: token()?,
            plugin_id: identity.plugin_id.clone(),
            package_hash: identity.package_hash.clone(),
            permission: spec.permission,
            scope: spec.scope,
            lifetime: spec.lifetime.clone(),
            session_id: (spec.lifetime != "persistent").then(|| identity.session_id.clone()),
            created_at: now(),
            expires_at: spec.expires_at,
            revision: state.revision,
        };
        state.grants.push(grant.clone());
        if let Err(error) = self.save_grants(&state) {
            state.grants.pop();
            return Err(error);
        }
        Ok(grant)
    }

    pub fn grants(&self, plugin_id: &str) -> Vec<Grant> {
        self.core
            .state
            .lock()
            .map(|state| {
                state
                    .grants
                    .iter()
                    .filter(|grant| {
                        grant.plugin_id == plugin_id
                            && grant.expires_at.is_none_or(|expiry| expiry > now())
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }
    pub fn revoke(&self, grant_id: &str) -> Result<()> {
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?;
        let affected = state
            .grants
            .iter()
            .find(|grant| grant.grant_id == grant_id)
            .map(|grant| grant.plugin_id.clone())
            .ok_or_else(|| PluginError::new("E_NOT_FOUND", "授权不存在。"))?;
        state.grants.retain(|grant| grant.grant_id != grant_id);
        state.revision = state.revision.saturating_add(1);
        let persist_result = self.save_grants(&state);
        for task in state
            .tasks
            .values()
            .filter(|task| task.plugin_id == affected)
        {
            task.cancel.store(true, Ordering::SeqCst);
        }
        // Remove owned leases outside this lock: dropping an Authorization also locks state.
        let transfers: Vec<_> = state
            .transfers
            .iter()
            .filter(|(_, transfer)| transfer.plugin_id == affected)
            .map(|(id, _)| id.clone())
            .collect();
        let removed: Vec<_> = transfers
            .iter()
            .filter_map(|id| state.transfers.remove(id))
            .collect();
        let watches: Vec<_> = state
            .watches
            .iter()
            .filter(|(_, watch)| watch.plugin_id == affected)
            .map(|(id, _)| id.clone())
            .collect();
        let removed_watches: Vec<_> = watches
            .iter()
            .filter_map(|id| state.watches.remove(id))
            .collect();
        drop(state);
        drop(removed);
        drop(removed_watches);
        if let Err(error) = persist_result {
            return Err(PluginError::new(
                &error.code,
                "授权已在当前运行中撤销，但记录未能写入磁盘，请修复数据目录后重试。",
            ));
        }
        Ok(())
    }

    pub fn end_session(&self, session_id: &str) {
        let Ok(mut state) = self.core.state.lock() else {
            return;
        };
        state.ended_sessions.insert(session_id.into());
        state.suspended_sessions.remove(session_id);
        state
            .grants
            .retain(|grant| grant.session_id.as_deref() != Some(session_id));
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
    }
    pub fn resume_session(&self, session_id: &str) {
        if let Ok(mut state) = self.core.state.lock() {
            state.suspended_sessions.remove(session_id);
        }
    }
    /// Called after old sessions end and the reviewed package is committed.
    pub fn inherit_install_grants(
        &self,
        plugin_id: &str,
        previous_hash: Option<&str>,
        package_hash: &str,
        permissions: &[String],
    ) -> Result<()> {
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?;
        let previous_grants = state.grants.clone();
        let previous_revision = state.revision;
        state.revision = state.revision.saturating_add(1);
        let revision = state.revision;
        let timestamp = now();
        state.grants.retain_mut(|grant| {
            if grant.plugin_id != plugin_id {
                return true;
            }
            if previous_hash != Some(grant.package_hash.as_str())
                || grant.lifetime != "persistent"
                || grant.session_id.is_some()
                || grant.expires_at.is_some_and(|expiry| expiry <= timestamp)
                || !permissions.contains(&grant.permission)
            {
                return false;
            }
            grant.package_hash = package_hash.into();
            grant.revision = revision;
            true
        });
        if let Err(error) = self.save_grants(&state) {
            state.grants = previous_grants;
            state.revision = previous_revision;
            return Err(error);
        }
        Ok(())
    }

    pub fn revoke_plugin_grants(&self, plugin_id: &str) {
        let grants = self.grants(plugin_id);
        for grant in grants {
            let _ = self.revoke(&grant.grant_id);
        }
    }
    pub fn remove_plugin(&self, plugin_id: &str) {
        self.revoke_plugin_grants(plugin_id);
        let _ = self.remove_credentials(plugin_id);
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
        permission: &str,
        grant_id: Option<&str>,
        accepts: impl Fn(&Value) -> bool,
    ) -> Result<Authorization> {
        if !identity
            .declared_permissions
            .iter()
            .any(|declared| declared == permission)
        {
            return Err(PluginError::denied(format!("插件未声明 {permission}。")));
        }
        let mut state = self
            .core
            .state
            .lock()
            .map_err(|_| PluginError::new("E_INTERNAL", "授权锁不可用。"))?;
        if state.ended_sessions.contains(&identity.session_id) {
            return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
        }
        if state.suspended_sessions.contains(&identity.session_id) {
            return Err(PluginError::new("E_SUSPENDED", "插件会话已暂停。"));
        }
        let grant = state
            .grants
            .iter()
            .rev()
            .find(|grant| {
                grant_id.is_none_or(|id| id == grant.grant_id)
                    && grant.permission == permission
                    && grant_active(grant, identity)
                    && !state.once_claims.contains_key(&grant.grant_id)
                    && accepts(&grant.scope)
            })
            .cloned()
            .ok_or_else(|| {
                PluginError::denied(format!("此操作尚未获得 {permission} 对应资源范围的授权。"))
            })?;
        let claim_id = token()?;
        if grant.lifetime == "once" {
            state
                .once_claims
                .insert(grant.grant_id.clone(), claim_id.clone());
        }
        Ok(Authorization {
            inner: Arc::new(AuthorizationInner {
                core: self.core.clone(),
                identity: identity.clone(),
                leases: vec![Lease {
                    grant_id: grant.grant_id,
                    revision: grant.revision,
                    claim_id,
                }],
            }),
        })
    }
    pub fn authorize(
        &self,
        identity: &Identity,
        permission: &str,
        params: &Value,
    ) -> Result<Authorization> {
        if permission.starts_with("fs.")
            || permission.starts_with("network.")
            || matches!(permission, "process.execute" | "credentials.use")
        {
            return Err(PluginError::invalid("资源权限必须通过对应能力接口校验。"));
        }
        self.acquire_matching(
            identity,
            permission,
            params.get("grantId").and_then(Value::as_str),
            |_| true,
        )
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
            "grants":state.grants.iter().filter(|grant| grant.plugin_id == plugin_id).collect::<Vec<_>>(),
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
    pub fn dispatch(&self, identity: &Identity, method: &str, params: Value) -> Result<Value> {
        if serde_json::to_vec(&params)
            .map_err(|_| PluginError::invalid("消息无效。"))?
            .len()
            > 256 * 1024
        {
            return Err(PluginError::new("E_TOO_LARGE", "消息超过 256 KB。"));
        }
        let start = now();
        let result = match method {
            "permissions.query" => Ok(
                json!({"grants":self.grants(&identity.plugin_id).into_iter().filter(|grant|grant_active(grant, identity)).collect::<Vec<_>>()}),
            ),
            "network.abort" | "process.abort" | "tasks.abort" => self.abort(identity, &params),
            "runtime.report" => self.runtime_report(identity, &params),
            method if method.starts_with("fs.") => self.files_dispatch(identity, method, &params),
            method if method.starts_with("network.") => {
                self.network_dispatch(identity, method, &params)
            }
            "process.execute" => self.execute(identity, &params),
            _ => Err(PluginError::new("E_UNSUPPORTED", "未支持的插件能力接口。")),
        };
        if let Ok(mut state) = self.core.state.lock() {
            state.audit.push_back(Audit {
                time: now(),
                plugin_id: identity.plugin_id.clone(),
                method: method.chars().take(80).collect(),
                code: result
                    .as_ref()
                    .err()
                    .map_or("OK", |error| &error.code)
                    .into(),
                duration_ms: now().saturating_sub(start),
            });
            while state.audit.len() > 512 {
                state.audit.pop_front();
            }
        }
        result
    }
}
