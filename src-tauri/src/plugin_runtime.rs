//! Independent Node backends and their authenticated local RPC transport.

use crate::{
    plugin,
    plugin_host::{Identity, PluginError},
    plugin_platform, AppState,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    future::Future,
    io::{Read, Write},
    path::PathBuf,
    pin::Pin,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    task::{AbortHandle, JoinSet},
    time::{timeout, Duration, Instant},
};

mod backend;
pub(crate) use backend::dispatch_backend;

const MAX_FRAME: usize = 1024 * 1024;
const MAX_PENDING: usize = 128;
const MAX_UI_SESSIONS: usize = 128;
const LOG_BYTES: u64 = 2 * 1024 * 1024;
const START_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRuntimeStatus {
    pub plugin_id: String,
    pub status: String,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
    pub started_at: Option<u64>,
}

struct StatusData {
    status: String,
    pid: Option<u32>,
    last_error: Option<String>,
    started_at: Option<u64>,
}

/// Owns the process tree even when the root process exits before its children.
struct BackendProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<crate::plugin_host::Job>,
    log_threads: Vec<std::thread::JoinHandle<()>>,
}

impl BackendProcess {
    fn spawn(command: &mut Command, log_path: PathBuf) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000 | 0x4);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("无法启动 Node 后台：{e}"))?;
        #[cfg(windows)]
        let job = match crate::plugin_host::Job::attach_and_resume(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error.message);
            }
        };
        let log = Arc::new(Mutex::new(BackendLog::new(log_path)));
        let mut log_threads = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            log_threads.push(capture_log(stdout, log.clone()));
        }
        if let Some(stderr) = child.stderr.take() {
            log_threads.push(capture_log(stderr, log));
        }
        Ok(Self {
            child,
            #[cfg(windows)]
            job: Some(job),
            log_threads,
        })
    }

    fn exited(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)))
    }
}

impl Drop for BackendProcess {
    fn drop(&mut self) {
        #[cfg(windows)]
        drop(self.job.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
        #[cfg(windows)]
        for thread in self.log_threads.drain(..) {
            let _ = thread.join();
        }
    }
}

struct BackendLog {
    path: PathBuf,
    file: Option<File>,
    size: u64,
}

impl BackendLog {
    fn new(path: PathBuf) -> Self {
        let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .ok();
        Self { path, file, size }
    }

    fn append(&mut self, bytes: &[u8]) {
        if self.size + bytes.len() as u64 > LOG_BYTES {
            self.file.take();
            let previous = self.path.with_file_name("runtime.previous.log");
            let _ = fs::remove_file(&previous);
            let _ = fs::rename(&self.path, previous);
            self.file = OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .open(&self.path)
                .ok();
            self.size = 0;
        }
        if let Some(file) = self.file.as_mut() {
            if file.write_all(bytes).is_ok() {
                self.size += bytes.len() as u64;
            }
        }
    }
}

fn capture_log(
    mut reader: impl Read + Send + 'static,
    log: Arc<Mutex<BackendLog>>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buffer = [0; 4096];
        while let Ok(length) = reader.read(&mut buffer) {
            if length == 0 {
                break;
            }
            if let Ok(mut log) = log.lock() {
                log.append(&buffer[..length]);
            }
        }
    })
}

struct RuntimeEntry {
    plugin_id: String,
    manifest: plugin::ManifestV1,
    identity: Identity,
    activation: Mutex<plugin::Activation>,
    auth_token: String,
    root: PathBuf,
    entry_path: PathBuf,
    data_path: PathBuf,
    status: Mutex<StatusData>,
    sender: Mutex<Option<mpsc::Sender<String>>>,
    pending: Mutex<HashMap<String, Option<oneshot::Sender<Result<Value, PluginError>>>>>,
    ui_sessions: Mutex<UiSessions>,
    sequence: AtomicU64,
    process: Mutex<Option<BackendProcess>>,
    workers: Mutex<Vec<AbortHandle>>,
    dispatch_gate: tokio::sync::Mutex<()>,
    finish_gate: Mutex<()>,
    stopping: AtomicBool,
    finished: AtomicBool,
}

#[derive(Default)]
struct UiSessions {
    active: HashMap<String, u64>,
    closing: HashMap<String, u64>,
    next_generation: u64,
}

/// Fences one plugin's package or enabled-state change without holding the
/// asynchronous start lock across synchronous filesystem/database work.
pub struct RuntimeMutation {
    plugin_id: String,
    mutations: Arc<Mutex<HashSet<String>>>,
}

impl Drop for RuntimeMutation {
    fn drop(&mut self) {
        if let Ok(mut mutations) = self.mutations.lock() {
            mutations.remove(&self.plugin_id);
        }
    }
}

#[derive(Clone)]
pub struct PluginRuntimeManager {
    entries: Arc<Mutex<HashMap<String, Arc<RuntimeEntry>>>>,
    start_gate: Arc<tokio::sync::Mutex<()>>,
    mutations: Arc<Mutex<HashSet<String>>>,
    shutdown: Arc<AtomicBool>,
}

impl PluginRuntimeManager {
    pub fn new() -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            start_gate: Arc::new(tokio::sync::Mutex::new(())),
            mutations: Arc::new(Mutex::new(HashSet::new())),
            shutdown: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn tray_event(&self, id: &str, event: Value) -> bool {
        self.entries
            .lock()
            .ok()
            .and_then(|e| e.get(id).cloned())
            .is_some_and(|e| e.try_send(json!({"kind":"tray","event":event})))
    }
    pub fn statuses(&self) -> Vec<PluginRuntimeStatus> {
        let mut result: Vec<_> = self
            .entries
            .lock()
            .map(|entries| entries.values().map(|entry| status(entry)).collect())
            .unwrap_or_default();
        result.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        result
    }

    fn check_start_allowed(&self, plugin_id: &str) -> Result<(), String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Err("Qtools 正在退出。".into());
        }
        if self
            .mutations
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .contains(plugin_id)
        {
            return Err("插件正在安装、卸载或变更状态，请稍后重试。".into());
        }
        Ok(())
    }

    fn mutation_active(&self, plugin_id: &str) -> bool {
        self.mutations
            .lock()
            .map(|mutations| mutations.contains(plugin_id))
            .unwrap_or(true)
    }

    /// Wait briefly for a package/state mutation to release its fence. This is
    /// used only by automatic persistent-runtime restoration; interactive
    /// starts continue to fail fast while a mutation is in progress.
    async fn wait_for_mutation_clear(&self, plugin_id: &str) {
        for _ in 0..40 {
            if !self.mutation_active(plugin_id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub async fn begin_mutation(&self, plugin_id: &str) -> Result<RuntimeMutation, String> {
        let _gate = self.start_gate.lock().await;
        self.check_start_allowed(plugin_id)?;
        self.mutations
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .insert(plugin_id.into());
        Ok(RuntimeMutation {
            plugin_id: plugin_id.into(),
            mutations: self.mutations.clone(),
        })
    }

    async fn ensure(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        activation: Option<plugin::Activation>,
    ) -> Result<Arc<RuntimeEntry>, String> {
        let _gate = self.start_gate.lock().await;
        self.ensure_locked(app, plugin_id, activation).await
    }

    // The caller holds start_gate while resolving package identity and starting
    // the process. Mutations acquire that same gate before setting their fence.
    async fn ensure_locked(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        activation: Option<plugin::Activation>,
    ) -> Result<Arc<RuntimeEntry>, String> {
        self.check_start_allowed(plugin_id)?;
        let (manifest, package_hash, root, data_path) = plugin_info(app, plugin_id)?;
        if let Some(activation) = &activation {
            validate_activation(app, plugin_id, &package_hash, activation)?;
        }
        let existing = self
            .entries
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .get(plugin_id)
            .cloned();
        if let Some(entry) = existing {
            let running = entry
                .status
                .lock()
                .map_err(|_| "后台状态锁不可用。")?
                .status
                == "running";
            if running
                && !entry.stopping.load(Ordering::SeqCst)
                && entry.identity.package_hash == package_hash
            {
                return Ok(entry);
            }
            self.stop_entry(app, &entry).await;
        }
        let backend = manifest
            .backend
            .as_ref()
            .ok_or("此插件没有 Node 后台入口。")?;
        let entry_path = root.join(backend);
        if !entry_path.is_file() {
            return Err("Node 后台入口文件不存在。".into());
        }
        let session_id = format!("node-{}", secure_token()?);
        let activation = activation.unwrap_or_else(|| plugin::Activation {
            session_id: session_id.clone(),
            activation_id: None,
            command_id: String::new(),
            invocation: "background".into(),
            query: String::new(),
            context: None,
            theme: "system".into(),
            accent_color: "#5b8def".into(),
        });
        let identity = Identity {
            plugin_id: plugin_id.into(),
            package_hash,
            session_id,
            declared_permissions: manifest
                .declared_capabilities()
                .into_iter()
                .map(|p| p.id)
                .collect(),
        };
        let entry = Arc::new(RuntimeEntry {
            plugin_id: plugin_id.into(),
            manifest,
            identity,
            activation: Mutex::new(activation),
            auth_token: secure_token()?,
            root,
            entry_path,
            data_path,
            status: Mutex::new(StatusData {
                status: "starting".into(),
                pid: None,
                last_error: None,
                started_at: Some(now()),
            }),
            sender: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            ui_sessions: Mutex::new(UiSessions::default()),
            sequence: AtomicU64::new(0),
            process: Mutex::new(None),
            workers: Mutex::new(Vec::new()),
            dispatch_gate: tokio::sync::Mutex::new(()),
            stopping: AtomicBool::new(false),
            finish_gate: Mutex::new(()),
            finished: AtomicBool::new(false),
        });
        self.entries
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .insert(plugin_id.into(), entry.clone());
        let mut startup = StartupGuard {
            app: app.clone(),
            entry: entry.clone(),
            armed: true,
        };
        emit_status(app, &entry);
        if let Err(error) = self.start_entry(app, entry.clone()).await {
            finish_entry(app, &entry, Some(error.clone()));
            return Err(error);
        }
        if self.shutdown.load(Ordering::SeqCst) {
            self.stop_entry(app, &entry).await;
            return Err("Qtools 正在退出。".into());
        }
        if let Some(t) = &entry.manifest.tray {
            let _ = crate::desktop::register(app, &entry.manifest, t.clone(), false);
        }
        startup.armed = false;
        Ok(entry)
    }

    async fn start_entry(
        &self,
        app: &tauri::AppHandle,
        entry: Arc<RuntimeEntry>,
    ) -> Result<(), String> {
        let pipe = pipe_name()?;
        let server = make_server(&pipe).await?;
        let _pipe_cleanup = PipeCleanup::new(pipe.clone());
        fs::create_dir_all(&entry.data_path).map_err(|e| e.to_string())?;
        let mut command = Command::new(node_executable(app)?);
        let bootstrap = bootstrap_path(app)?;
        let entry_for_node = entry.entry_path.to_string_lossy().replace('\\', "/");
        // Tauri returns extended-length Windows paths (`\\?\\D:\\...`) for
        // bundled resources. Node's command-line entrypoint parser treats the
        // `//?/D:/` form as the drive prefix `D:`; remove the extended prefix
        // before passing the bootstrap script as a normal absolute path.
        let bootstrap_text = bootstrap.to_string_lossy();
        let bootstrap_text = bootstrap_text
            .strip_prefix(r"\\?\")
            .unwrap_or(&bootstrap_text);
        let bootstrap_for_node = bootstrap_text.replace('\\', "/");
        let development_project = crate::dev::projects::project_for_plugin(app, &entry.plugin_id);
        let source_plugin_id = development_project
            .as_ref()
            .map(|project| project.source_plugin_id())
            .unwrap_or(&entry.plugin_id);
        command
            .arg(bootstrap_for_node)
            .current_dir(&entry.root)
            .env("QTOOLS_PLUGIN_PIPE", &pipe)
            .env("QTOOLS_PLUGIN_TOKEN", &entry.auth_token)
            .env("QTOOLS_PLUGIN_ID", &entry.plugin_id)
            .env("QTOOLS_PLUGIN_SOURCE_ID", source_plugin_id)
            .env(
                "QTOOLS_PLUGIN_PROJECT_ID",
                development_project
                    .as_ref()
                    .map(|project| project.id.as_str())
                    .unwrap_or(""),
            )
            .env("QTOOLS_PLUGIN_VERSION", &entry.manifest.version)
            .env("QTOOLS_PLUGIN_SESSION", &entry.identity.session_id)
            .env("QTOOLS_PLUGIN_DATA", &entry.data_path)
            .env("QTOOLS_PLUGIN_ENTRY", entry_for_node)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let process = BackendProcess::spawn(&mut command, entry.data_path.join("runtime.log"))?;
        let pid = process.child.id();
        *entry.process.lock().map_err(|_| "后台进程锁不可用。")? = Some(process);
        entry.status.lock().map_err(|_| "后台状态锁不可用。")?.pid = Some(pid);
        emit_status(app, &entry);
        let connection = timeout(START_TIMEOUT, accept_server(server, pid)).await;
        let stream = connection.map_err(|_| "Node 后台连接超时。")??;
        let (reader, writer) = tokio::io::split(stream);
        let (sender, receiver) = mpsc::channel::<String>(64);
        *entry.sender.lock().map_err(|_| "后台通道锁不可用。")? = Some(sender.clone());
        let writer_task = tokio::spawn(writer_loop(writer, receiver));
        let (ready_tx, ready_rx) = oneshot::channel();
        let reader_task = tokio::spawn(reader_loop(
            app.clone(),
            entry.clone(),
            reader,
            sender,
            ready_tx,
        ));
        track_workers(
            &entry,
            [writer_task.abort_handle(), reader_task.abort_handle()],
        )?;
        let activation = entry
            .activation
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .clone();
        send_frame(&entry, json!({"kind":"init","activation":activation})).await?;
        timeout(START_TIMEOUT, ready_rx)
            .await
            .map_err(|_| "Node 后台未报告就绪。")?
            .map_err(|_| "Node 后台未报告就绪。")??;
        {
            let mut state = entry.status.lock().map_err(|_| "后台状态锁不可用。")?;
            if entry.stopping.load(Ordering::SeqCst) {
                return Err("Node 后台在启动时退出。".into());
            }
            state.status = "running".into();
            state.last_error = None;
        }
        let process_monitor = tokio::spawn(monitor_process(app.clone(), entry.clone()));
        track_workers(&entry, [process_monitor.abort_handle()])?;
        emit_status(app, &entry);
        Ok(())
    }

    async fn stop_entry(&self, app: &tauri::AppHandle, entry: &Arc<RuntimeEntry>) {
        entry.stopping.store(true, Ordering::SeqCst);
        plugin_platform::cleanup_session(&app.state::<AppState>(), &entry.identity.session_id);
        let _ = timeout(
            Duration::from_millis(100),
            send_frame(entry, json!({"kind":"stop"})),
        )
        .await;
        let deadline = Instant::now() + STOP_TIMEOUT;
        loop {
            let exited = entry
                .process
                .lock()
                .map(|mut process| {
                    process
                        .as_mut()
                        .map(|process| process.exited())
                        .unwrap_or(true)
                })
                .unwrap_or(true);
            if exited || Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        finish_entry(app, entry, None);
    }

    pub async fn stop(&self, app: &tauri::AppHandle, plugin_id: &str) -> Result<(), String> {
        let _gate = self.start_gate.lock().await;
        let entry = self
            .entries
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .get(plugin_id)
            .cloned();
        if let Some(entry) = entry {
            self.stop_entry(app, &entry).await;
        }
        Ok(())
    }

    pub async fn stop_all(&self, app: &tauri::AppHandle) {
        self.shutdown.store(true, Ordering::SeqCst);
        let _gate = self.start_gate.lock().await;
        let entries: Vec<_> = self
            .entries
            .lock()
            .map(|entries| entries.values().cloned().collect())
            .unwrap_or_default();
        let mut tasks = JoinSet::new();
        for entry in entries {
            let app = app.clone();
            let manager = self.clone();
            tasks.spawn(async move {
                manager.stop_entry(&app, &entry).await;
            });
        }
        while tasks.join_next().await.is_some() {}
    }

    pub fn resume_after_update_failure(&self) {
        self.shutdown.store(false, Ordering::SeqCst);
    }

    pub async fn restart(&self, app: &tauri::AppHandle, plugin_id: &str) -> Result<(), String> {
        let _gate = self.start_gate.lock().await;
        self.check_start_allowed(plugin_id)?;
        let entry = self
            .entries
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .get(plugin_id)
            .cloned();
        if let Some(entry) = entry {
            self.stop_entry(app, &entry).await;
        }
        self.ensure_locked(app, plugin_id, None).await.map(|_| ())
    }

    pub async fn activate(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        activation: Option<plugin::Activation>,
    ) -> Result<(), String> {
        let entry = self.ensure(app, plugin_id, activation.clone()).await?;
        let _gate = entry.dispatch_gate.lock().await;
        update_activation(&entry, activation).await
    }

    pub async fn invoke(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        activation: Option<plugin::Activation>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        if method.is_empty()
            || method.len() > 80
            || !params.is_object()
            || serde_json::to_vec(&params)
                .map_err(|e| e.to_string())?
                .len()
                > plugin::MAX_MESSAGE_BYTES
        {
            return Err("后台调用参数无效。".into());
        }
        let entry = self.ensure(app, plugin_id, activation.clone()).await?;
        let gate = entry.dispatch_gate.lock().await;
        update_activation(&entry, activation).await?;
        entry
            .call(json!({"kind":"invoke","method":method,"params":params,"sessionId":entry.identity.session_id}), Some(gate), None)
            .await
            .map_err(|error| error.message)
    }

    pub async fn invoke_existing(
        &self,
        _app: &tauri::AppHandle,
        plugin_id: &str,
        package_hash: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        self.invoke_existing_internal(plugin_id, package_hash, None, method, params)
            .await
    }

    pub fn current_instance(&self, plugin_id: &str, package_hash: &str) -> Result<String, String> {
        if self.shutdown.load(Ordering::SeqCst) || self.mutation_active(plugin_id) {
            return Err("插件后台正在变更或已停止。".into());
        }
        let entry = self
            .entries
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .get(plugin_id)
            .cloned()
            .ok_or("Node 后台尚未运行。")?;
        validate_runtime_instance(&entry, package_hash, None)?;
        Ok(entry.identity.session_id.clone())
    }

    pub async fn invoke_existing_instance(
        &self,
        _app: &tauri::AppHandle,
        plugin_id: &str,
        package_hash: &str,
        expected_instance: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        self.invoke_existing_internal(
            plugin_id,
            package_hash,
            Some(expected_instance),
            method,
            params,
        )
        .await
    }

    async fn invoke_existing_internal(
        &self,
        plugin_id: &str,
        package_hash: &str,
        expected_instance: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        if method.is_empty()
            || method.len() > 80
            || method.chars().any(char::is_control)
            || !params.is_object()
            || serde_json::to_vec(&params)
                .map_err(|error| error.to_string())?
                .len()
                > plugin::MAX_MESSAGE_BYTES
        {
            return Err("后台调用参数无效。".into());
        }
        let entry = {
            let _gate = self.start_gate.lock().await;
            self.check_start_allowed(plugin_id)?;
            self.entries
                .lock()
                .map_err(|_| "后台状态锁不可用。")?
                .get(plugin_id)
                .cloned()
                .ok_or("Node 后台尚未运行。")?
        };
        validate_runtime_instance(&entry, package_hash, None)?;
        self.check_start_allowed(plugin_id)?;
        let gate = entry.dispatch_gate.lock().await;
        if self.shutdown.load(Ordering::SeqCst) || self.mutation_active(plugin_id) {
            return Err("插件后台正在变更或已停止。".into());
        }
        validate_runtime_instance(&entry, package_hash, expected_instance)?;
        let mut frame = json!({"kind":"invoke","method":method,"params":params});
        frame["sessionId"] = Value::String(entry.identity.session_id.clone());
        entry
            .call(frame, Some(gate), None)
            .await
            .map_err(|error| error.message)
    }

    pub async fn invoke_command(
        &self,
        app: &tauri::AppHandle,
        plugin_id: &str,
        command_id: &str,
        params: Value,
    ) -> Result<Value, String> {
        let (manifest, package_hash, _, _) = plugin_info(app, plugin_id)?;
        let command = manifest
            .contributes
            .commands
            .iter()
            .find(|command| command.id == command_id)
            .ok_or("插件命令不存在。")?;
        if command.mode.unwrap_or_default() == plugin::CommandMode::View {
            return Err("界面命令不能通过 Node 命令处理器执行。".into());
        }
        if manifest.backend.is_none() {
            return Err("此插件没有 Node 后台入口。".into());
        }
        if command_id.is_empty()
            || command_id.len() > 48
            || !command_id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            return Err("插件命令 ID 无效。".into());
        }
        if !params.is_object()
            || serde_json::to_vec(&params)
                .map_err(|error| error.to_string())?
                .len()
                > plugin::MAX_MESSAGE_BYTES
        {
            return Err("插件命令参数无效。".into());
        }
        self.ensure(app, plugin_id, None).await?;
        self.invoke_existing(
            app,
            plugin_id,
            &package_hash,
            &format!("command.{command_id}"),
            params,
        )
        .await
    }

    pub(crate) fn cancel_session(&self, session_id: &str) {
        if let Ok(entries) = self.entries.lock() {
            for entry in entries.values() {
                if entry.stopping.load(Ordering::SeqCst) {
                    continue;
                }
                let generation = entry.ui_sessions.lock().ok().and_then(|mut sessions| {
                    let generation = sessions.active.remove(session_id)?;
                    sessions.closing.insert(session_id.into(), generation);
                    Some(generation)
                });
                if let Some(generation) = generation {
                    let entry = entry.clone();
                    let session_id = session_id.to_owned();
                    tauri::async_runtime::spawn(async move {
                        if enqueue_reliably(
                            &entry,
                            json!({
                                "kind":"cancelSession",
                                "sessionId":session_id,
                                "sessionGeneration":generation.to_string(),
                            }),
                        )
                        .await
                        .is_ok()
                        {
                            if let Ok(mut sessions) = entry.ui_sessions.lock() {
                                if sessions.closing.get(&session_id) == Some(&generation) {
                                    sessions.closing.remove(&session_id);
                                }
                            }
                        }
                    });
                }
            }
        }
    }
}

impl RuntimeEntry {
    fn try_send(&self, frame: Value) -> bool {
        let Ok(frame) = encode_frame(&self.auth_token, frame) else {
            return false;
        };
        self.sender.lock().is_ok_and(|sender| {
            sender
                .as_ref()
                .is_some_and(|channel| channel.try_send(frame).is_ok())
        })
    }

    async fn call(
        self: &Arc<Self>,
        mut frame: Value,
        gate: Option<tokio::sync::MutexGuard<'_, ()>>,
        ui_session: Option<(&crate::plugin_host::PluginHost, &Identity, bool)>,
    ) -> Result<Value, PluginError> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed).to_string();
        frame["id"] = Value::String(id.clone());
        let (tx, rx) = oneshot::channel();
        let sender = if ui_session.is_some() {
            Some(
                self.sender
                    .lock()
                    .map_err(|_| PluginError::new("E_INTERNAL", "后台通道锁不可用。"))?
                    .clone()
                    .ok_or_else(|| PluginError::new("E_RUNTIME", "后台通道未就绪。"))?,
            )
        } else {
            None
        };
        let permit = if let Some(sender) = sender.as_ref() {
            Some(
                timeout(Duration::from_secs(5), sender.reserve())
                    .await
                    .map_err(|_| PluginError::new("E_RATE_LIMITED", "后台通道繁忙。"))?
                    .map_err(|_| PluginError::new("E_RUNTIME", "后台通道已关闭。"))?,
            )
        } else {
            None
        };
        {
            let mut ui_sessions = if ui_session.is_some() {
                Some(
                    self.ui_sessions
                        .lock()
                        .map_err(|_| PluginError::new("E_INTERNAL", "插件会话锁不可用。"))?,
                )
            } else {
                None
            };
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| PluginError::new("E_INTERNAL", "后台请求锁不可用。"))?;
            if self.stopping.load(Ordering::SeqCst) {
                return Err(PluginError::new("E_CONTEXT_EXPIRED", "Node 后台已停止。"));
            }
            if pending.len() >= MAX_PENDING {
                return Err(PluginError::new("E_RATE_LIMITED", "后台并发调用过多。"));
            }
            if let Some((host, identity, allow_open)) = ui_session {
                let sessions = ui_sessions.as_mut().expect("UI session lock acquired");
                let open = sessions.active.get(&identity.session_id).copied();
                if sessions.closing.contains_key(&identity.session_id) {
                    return Err(PluginError::new("E_CONTEXT_EXPIRED", "插件会话已结束。"));
                }
                if open.is_none() && !allow_open {
                    return Err(PluginError::new(
                        "E_CONTEXT_EXPIRED",
                        "插件会话尚未打开或已结束。",
                    ));
                }
                if open.is_none()
                    && sessions.active.len() + sessions.closing.len() >= MAX_UI_SESSIONS
                {
                    return Err(PluginError::new("E_RATE_LIMITED", "插件界面会话过多。"));
                }
                let generation = match open {
                    Some(generation) => generation,
                    None => sessions.next_generation.checked_add(1).ok_or_else(|| {
                        PluginError::new("E_RATE_LIMITED", "插件会话数量已达上限。")
                    })?,
                };
                frame["sessionId"] = Value::String(identity.session_id.clone());
                frame["uiSession"] = Value::Bool(true);
                frame["sessionGeneration"] = json!(generation.to_string());
                if open.is_none() {
                    frame["openSession"] = Value::Bool(true);
                }
                let encoded = encode_frame(&self.auth_token, std::mem::take(&mut frame))
                    .map_err(|message| PluginError::new("E_TOO_LARGE", message))?;
                host.authorize(identity, "", &Value::Null)?.check()?;
                if open.is_none() {
                    sessions.next_generation = generation;
                    sessions
                        .active
                        .insert(identity.session_id.clone(), generation);
                }
                pending.insert(id.clone(), Some(tx));
                permit.expect("UI channel permit available").send(encoded);
            } else {
                pending.insert(id.clone(), Some(tx));
            }
        }
        let _pending = PendingCall {
            entry: self.clone(),
            id,
        };
        if ui_session.is_none() {
            send_frame(self, frame)
                .await
                .map_err(|message| PluginError::new("E_RUNTIME", message))?;
        }
        drop(gate);
        match timeout(Duration::from_secs(60), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(PluginError::new("E_CANCELLED", "后台请求已取消。")),
            Err(_) => Err(PluginError::new("E_TIMEOUT", "后台调用超时。")),
        }
    }
}

struct PipeCleanup(String);

impl PipeCleanup {
    fn new(path: String) -> Self {
        Self(path)
    }
}

impl Drop for PipeCleanup {
    fn drop(&mut self) {
        #[cfg(unix)]
        let _ = fs::remove_file(&self.0);
        #[cfg(windows)]
        let _ = &self.0;
    }
}

struct StartupGuard {
    app: tauri::AppHandle,
    entry: Arc<RuntimeEntry>,
    armed: bool,
}

impl Drop for StartupGuard {
    fn drop(&mut self) {
        if self.armed {
            finish_entry(&self.app, &self.entry, Some("Node 后台启动已中断。".into()));
        }
    }
}

fn track_workers<const N: usize>(
    entry: &RuntimeEntry,
    handles: [AbortHandle; N],
) -> Result<(), String> {
    let mut workers = entry.workers.lock().map_err(|_| "后台任务锁不可用。")?;
    if entry.stopping.load(Ordering::SeqCst) {
        for handle in handles {
            handle.abort();
        }
        return Err("Node 后台已停止。".into());
    }
    workers.extend(handles);
    Ok(())
}

async fn monitor_process(app: tauri::AppHandle, entry: Arc<RuntimeEntry>) {
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if entry.stopping.load(Ordering::SeqCst) {
            return;
        }
        let exited = entry
            .process
            .lock()
            .map(|mut process| process.as_mut().map(BackendProcess::exited).unwrap_or(true))
            .unwrap_or(true);
        if exited {
            finish_entry(
                &app,
                &entry,
                Some("Node 后台进程已退出，请检查 runtime.log。".into()),
            );
            return;
        }
    }
}

struct PendingCall {
    entry: Arc<RuntimeEntry>,
    id: String,
}

fn validate_runtime_instance(
    entry: &RuntimeEntry,
    package_hash: &str,
    expected_instance: Option<&str>,
) -> Result<(), String> {
    if entry.identity.package_hash != package_hash {
        return Err("插件已更新，请重新打开插件命令。".into());
    }
    if expected_instance.is_some_and(|expected| expected != entry.identity.session_id) {
        return Err("插件后台已重启，请重新搜索。".into());
    }
    if entry.stopping.load(Ordering::SeqCst)
        || entry
            .status
            .lock()
            .map_err(|_| "后台状态锁不可用。")?
            .status
            != "running"
    {
        return Err("Node 后台当前不可用。".into());
    }
    Ok(())
}
impl Drop for PendingCall {
    fn drop(&mut self) {
        if self.entry.pending.lock().is_ok_and(|mut pending| {
            pending
                .get_mut(&self.id)
                .is_some_and(|waiter| waiter.take().is_some())
        }) {
            let entry = self.entry.clone();
            let id = self.id.clone();
            tauri::async_runtime::spawn(async move {
                if enqueue_reliably(&entry, json!({"kind":"cancelRequest","id":id}))
                    .await
                    .is_ok()
                {
                    if let Ok(mut pending) = entry.pending.lock() {
                        pending.remove(&id);
                    }
                }
            });
        }
    }
}

async fn update_activation(
    entry: &RuntimeEntry,
    activation: Option<plugin::Activation>,
) -> Result<(), String> {
    if entry.stopping.load(Ordering::SeqCst) {
        return Err("Node 后台已停止。".into());
    }
    if let Some(activation) = activation {
        let changed = {
            let current = entry.activation.lock().map_err(|_| "后台状态锁不可用。")?;
            serde_json::to_value(&*current).map_err(|e| e.to_string())?
                != serde_json::to_value(&activation).map_err(|e| e.to_string())?
        };
        if changed {
            send_frame(entry, json!({"kind":"activate","activation":activation})).await?;
            *entry.activation.lock().map_err(|_| "后台状态锁不可用。")? = activation;
        }
    }
    Ok(())
}

fn status(entry: &RuntimeEntry) -> PluginRuntimeStatus {
    let state = entry
        .status
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    PluginRuntimeStatus {
        plugin_id: entry.plugin_id.clone(),
        status: state.status.clone(),
        pid: state.pid,
        last_error: state.last_error.clone(),
        started_at: state.started_at,
    }
}

fn emit_status(app: &tauri::AppHandle, entry: &RuntimeEntry) {
    let _ = app.emit("plugin-runtime-changed", status(entry));
}

fn finish_entry(app: &tauri::AppHandle, entry: &RuntimeEntry, error: Option<String>) {
    let _gate = entry
        .finish_gate
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if entry.finished.load(Ordering::SeqCst) {
        return;
    }
    entry.stopping.store(true, Ordering::SeqCst);
    crate::desktop::stopped(app, &entry.plugin_id);
    plugin_platform::cleanup_session(&app.state::<AppState>(), &entry.identity.session_id);
    if let Ok(mut sender) = entry.sender.lock() {
        sender.take();
    }
    if let Ok(mut pending) = entry.pending.lock() {
        for waiter in pending.drain().filter_map(|(_, waiter)| waiter) {
            let _ = waiter.send(Err(PluginError::new(
                "E_CONTEXT_EXPIRED",
                "Node 后台已停止。",
            )));
        }
    }
    if let Ok(mut process) = entry.process.lock() {
        process.take();
    }
    if let Ok(mut state) = entry.status.lock() {
        state.status = if error.is_some() {
            "crashed"
        } else {
            "stopped"
        }
        .into();
        state.pid = None;
        state.last_error = error;
    }
    emit_status(app, entry);
    if let Ok(mut workers) = entry.workers.lock() {
        for worker in workers.drain(..) {
            worker.abort();
        }
    }
    entry.finished.store(true, Ordering::SeqCst);
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn secure_token() -> Result<String, String> {
    let mut bytes = [0_u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| "无法生成后台安全令牌。".to_string())?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn pipe_name() -> Result<String, String> {
    let token = secure_token()?;
    #[cfg(windows)]
    {
        Ok(format!(r"\\.\pipe\qtools-node-{token}"))
    }
    #[cfg(unix)]
    {
        Ok(std::env::temp_dir()
            .join(format!("qtools-node-{token}.sock"))
            .to_string_lossy()
            .into_owned())
    }
}

fn plugin_info(
    app: &tauri::AppHandle,
    plugin_id: &str,
) -> Result<(plugin::ManifestV1, String, PathBuf, PathBuf), String> {
    let state = app.state::<AppState>();
    let row = state
        .database
        .lock()
        .map_err(|_| "数据库锁不可用。")?
        .plugin(plugin_id)?
        .ok_or("插件未安装。")?;
    if !row.enabled {
        return Err("插件已停用。".into());
    }
    let manifest = serde_json::from_str(&row.manifest).map_err(|e| e.to_string())?;
    let data_path = state
        .plugin_directory
        .parent()
        .ok_or("插件数据目录不可用。")?
        .join("plugin-data")
        .join(plugin_id);
    Ok((
        manifest,
        row.package_hash,
        crate::dev::projects::source_root(app, plugin_id)
            .unwrap_or_else(|| state.plugin_directory.join(plugin_id)),
        data_path,
    ))
}

fn validate_activation(
    app: &tauri::AppHandle,
    plugin_id: &str,
    package_hash: &str,
    activation: &plugin::Activation,
) -> Result<(), String> {
    let state = app.state::<AppState>();
    let launches = state
        .plugin_launches
        .lock()
        .map_err(|_| "插件会话锁不可用。")?;
    let launch = launches
        .get(&activation.session_id)
        .ok_or("插件启动上下文已结束。")?;
    if launch.runtime.manifest.id != plugin_id || launch.runtime.package_hash != package_hash {
        return Err("插件已更新，请重新打开插件命令。".into());
    }
    Ok(())
}

fn node_executable(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let resource = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("node")
        .join(name);
    if resource.is_file() {
        return Ok(resource);
    }
    let fallback = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("vendor/node")
        .join(name);
    fallback
        .is_file()
        .then_some(fallback)
        .ok_or_else(|| "Qtools Node 运行时未准备好，请运行 runtime:prepare。".into())
}

fn bootstrap_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resource = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("node/node_bootstrap.cjs");
    if resource.is_file() {
        return Ok(resource);
    }
    let fallback = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/node_bootstrap.cjs");
    fallback
        .is_file()
        .then_some(fallback)
        .ok_or_else(|| "Node 后台启动脚本缺失。".into())
}

fn encode_frame(token: &str, mut frame: Value) -> Result<String, String> {
    frame["auth"] = Value::String(token.into());
    let mut frame = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
    if frame.len() > MAX_FRAME {
        return Err("后台消息过大。".into());
    }
    frame.push('\n');
    Ok(frame)
}

async fn send_frame(entry: &RuntimeEntry, frame: Value) -> Result<(), String> {
    let sender = entry
        .sender
        .lock()
        .map_err(|_| "后台通道锁不可用。")?
        .clone()
        .ok_or("后台通道未就绪。")?;
    enqueue_frame(&sender, &entry.auth_token, frame).await
}

async fn enqueue_frame(
    sender: &mpsc::Sender<String>,
    token: &str,
    frame: Value,
) -> Result<(), String> {
    let frame = encode_frame(token, frame)?;
    timeout(Duration::from_secs(5), sender.send(frame))
        .await
        .map_err(|_| "后台通道繁忙。")?
        .map_err(|_| "后台通道已关闭。".into())
}

async fn enqueue_reliably(entry: &RuntimeEntry, frame: Value) -> Result<(), String> {
    let sender = entry
        .sender
        .lock()
        .map_err(|_| "后台通道锁不可用。")?
        .clone()
        .ok_or("后台通道未就绪。")?;
    let frame = encode_frame(&entry.auth_token, frame)?;
    sender
        .send(frame)
        .await
        .map_err(|_| "后台通道已关闭。".into())
}

async fn writer_loop<W: AsyncWrite + Unpin>(mut writer: W, mut receiver: mpsc::Receiver<String>) {
    while let Some(frame) = receiver.recv().await {
        if writer.write_all(frame.as_bytes()).await.is_err() {
            break;
        }
    }
    let _ = writer.shutdown().await;
}

async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, String> {
    let mut frame = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| "后台连接读取失败。".to_string())?;
        if available.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err("后台消息缺少结束符。".into())
            };
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let length = end.unwrap_or(available.len());
        if frame.len() + length > MAX_FRAME {
            return Err("后台消息过大。".into());
        }
        frame.extend_from_slice(&available[..length]);
        reader.consume(length + usize::from(end.is_some()));
        if end.is_some() {
            return Ok(Some(frame));
        }
    }
}

async fn reader_loop<R: AsyncRead + Unpin + Send + 'static>(
    app: tauri::AppHandle,
    entry: Arc<RuntimeEntry>,
    reader: R,
    sender: mpsc::Sender<String>,
    ready: oneshot::Sender<Result<(), String>>,
) {
    let mut ready = Some(ready);
    let mut reader = BufReader::new(reader);
    let mut requests = JoinSet::new();
    let mut active_ids = HashMap::new();
    let failure = loop {
        reap_requests(&mut requests, &mut active_ids);
        let line = match read_bounded_line(&mut reader).await {
            Ok(Some(line)) => line,
            Ok(None) => break "Node 后台连接已关闭。".to_string(),
            Err(error) => break error,
        };
        // Requests may finish while the read is pending. Release their slots
        // before evaluating the next frame's ID and concurrency allowance.
        reap_requests(&mut requests, &mut active_ids);
        let message: Value = match serde_json::from_slice(&line) {
            Ok(message) => message,
            Err(_) => break "后台消息格式无效。".into(),
        };
        if message.get("auth").and_then(Value::as_str) != Some(entry.auth_token.as_str()) {
            break "后台身份校验失败。".into();
        }
        match message.get("kind").and_then(Value::as_str) {
            Some("ready") => {
                if let Some(tx) = ready.take() {
                    let _ = tx.send(Ok(()));
                }
            }
            Some("fatal") => break "Node 后台入口加载失败，请检查 runtime.log。".into(),
            Some("result") => {
                let id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if let Some(waiter) = entry.pending.lock().ok().and_then(|mut pending| {
                    let waiter = pending.get_mut(id)?.take();
                    if waiter.is_some() {
                        pending.remove(id);
                    }
                    waiter
                }) {
                    let result = if message.get("ok").and_then(Value::as_bool) == Some(true) {
                        let value = message.get("result").cloned().unwrap_or(Value::Null);
                        if serde_json::to_vec(&value)
                            .map(|bytes| bytes.len() > plugin::MAX_MESSAGE_BYTES)
                            .unwrap_or(true)
                        {
                            Err(PluginError::new("E_TOO_LARGE", "后台响应超过256 KiB。"))
                        } else {
                            Ok(value)
                        }
                    } else {
                        Err(PluginError::new(
                            message["error"]["code"].as_str().unwrap_or("E_PLUGIN"),
                            message["error"]["message"]
                                .as_str()
                                .unwrap_or("后台调用失败。")
                                .chars()
                                .take(1000)
                                .collect::<String>(),
                        ))
                    };
                    let _ = waiter.send(result);
                }
            }
            Some("host") => {
                let id = message["id"].as_str().unwrap_or_default().to_string();
                let method = message["method"].as_str().unwrap_or_default().to_string();
                if id.is_empty()
                    || id.len() > 128
                    || method.is_empty()
                    || method.len() > 80
                    || active_ids.contains_key(&id)
                {
                    break "后台请求编号或方法无效。".into();
                }
                // Keep cancellation requests moving when ordinary requests are full.
                let cancellation = matches!(
                    method.as_str(),
                    "dialog.abort" | "tasks.abort" | "network.abort" | "process.abort"
                );
                if requests.len() >= MAX_PENDING + if cancellation { 16 } else { 0 } {
                    let frame = json!({"kind":"result","id":id,"ok":false,"error":{"code":"E_RATE_LIMITED","message":"Too many host requests."}});
                    if let Err(error) = enqueue_frame(&sender, &entry.auth_token, frame).await {
                        break error;
                    }
                    continue;
                }
                let request_id = id.clone();
                let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
                let app = app.clone();
                let entry = entry.clone();
                let sender = sender.clone();
                let task = requests.spawn(async move {
                    let result = dispatch_host(
                        app,
                        entry.identity.clone(),
                        entry.manifest.clone(),
                        method,
                        params,
                    )
                    .await;
                    let frame = match result {
                        Ok(value) => json!({"kind":"result","id":id,"ok":true,"result":value}),
                        Err(error) => json!({"kind":"result","id":id,"ok":false,"error":error}),
                    };
                    let _ = enqueue_frame(&sender, &entry.auth_token, frame).await;
                    id
                });
                active_ids.insert(request_id, task.id());
            }
            _ => break "后台消息类型无效。".into(),
        }
    };
    if let Some(tx) = ready.take() {
        let _ = tx.send(Err(failure.clone()));
    }
    if !entry.stopping.load(Ordering::SeqCst) {
        finish_entry(&app, &entry, Some(failure));
    }
    // The JoinSet aborts async requests; session cleanup also cancels the
    // blocking host operations that they own, including transfers and dialogs.
}

fn reap_requests(
    requests: &mut JoinSet<String>,
    active_ids: &mut HashMap<String, tokio::task::Id>,
) {
    while let Some(completed) = requests.try_join_next() {
        match completed {
            Ok(id) => {
                active_ids.remove(&id);
            }
            Err(error) => {
                active_ids.retain(|_, task_id| *task_id != error.id());
            }
        }
    }
}

fn dispatch_host(
    app: tauri::AppHandle,
    identity: Identity,
    manifest: plugin::ManifestV1,
    method: String,
    params: Value,
) -> Pin<Box<dyn Future<Output = Result<Value, PluginError>> + Send>> {
    Box::pin(plugin_platform::host_request(
        app, identity, manifest, method, params, "node", None,
    ))
}

#[cfg(windows)]
async fn make_server(
    path: &str,
) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .reject_remote_clients(true)
        .create(path)
        .map_err(|e| e.to_string())
}

#[cfg(windows)]
async fn accept_server(
    server: tokio::net::windows::named_pipe::NamedPipeServer,
    expected_pid: u32,
) -> Result<tokio::net::windows::named_pipe::NamedPipeServer, String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{Foundation::HANDLE, System::Pipes::GetNamedPipeClientProcessId};
    loop {
        server.connect().await.map_err(|e| e.to_string())?;
        let mut pid = 0;
        unsafe { GetNamedPipeClientProcessId(HANDLE(server.as_raw_handle()), &mut pid) }
            .map_err(|e| e.to_string())?;
        if pid == expected_pid {
            return Ok(server);
        }
        server.disconnect().map_err(|e| e.to_string())?;
    }
}

#[cfg(unix)]
async fn make_server(path: &str) -> Result<tokio::net::UnixListener, String> {
    tokio::net::UnixListener::bind(path).map_err(|e| e.to_string())
}

#[cfg(unix)]
async fn accept_server(
    server: tokio::net::UnixListener,
    _expected_pid: u32,
) -> Result<tokio::net::UnixStream, String> {
    server
        .accept()
        .await
        .map(|(stream, _)| stream)
        .map_err(|e| e.to_string())
}

pub async fn activate(
    app: &tauri::AppHandle,
    plugin_id: &str,
    activation: Option<plugin::Activation>,
) -> Result<(), String> {
    app.state::<AppState>()
        .plugin_runtime
        .activate(app, plugin_id, activation)
        .await
}

pub fn activate_blocking(
    app: &tauri::AppHandle,
    plugin_id: &str,
    activation: plugin::Activation,
) -> Result<(), String> {
    tauri::async_runtime::block_on(activate(app, plugin_id, Some(activation)))
}

pub fn begin_mutation_blocking(
    app: &tauri::AppHandle,
    plugin_id: &str,
) -> Result<RuntimeMutation, String> {
    let manager = app.state::<AppState>().plugin_runtime.clone();
    tauri::async_runtime::block_on(manager.begin_mutation(plugin_id))
}

pub fn restore_persistent(app: &tauri::AppHandle) {
    let ids = {
        let state = app.state::<AppState>();
        let rows = state
            .database
            .lock()
            .ok()
            .and_then(|database| database.plugins().ok())
            .unwrap_or_default();
        rows.into_iter()
            .filter(|row| {
                row.enabled
                    && serde_json::from_str::<plugin::ManifestV1>(&row.manifest)
                        .is_ok_and(|manifest| manifest.persistent())
            })
            .map(|row| row.id)
            .collect::<Vec<_>>()
    };
    let app = app.clone();
    let manager = app.state::<AppState>().plugin_runtime.clone();
    tauri::async_runtime::spawn(async move {
        for id in ids {
            // The caller drops its mutation guard before scheduling this task.
            // A second operation can still acquire the guard before the task
            // runs, so retry the automatic restore after that fence clears.
            let mut failures_without_fence = 0;
            loop {
                match activate(&app, &id, None).await {
                    Ok(()) => break,
                    Err(_) if manager.mutation_active(&id) => {
                        failures_without_fence = 0;
                        manager.wait_for_mutation_clear(&id).await;
                    }
                    Err(_) => {
                        // The fence can end immediately after a failed start;
                        // allow one retry even when the follow-up check sees
                        // no active mutation. Stop after a second ordinary
                        // failure so persistent startup errors do not loop.
                        failures_without_fence += 1;
                        if failures_without_fence >= 2 {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                }
            }
        }
    });
}

pub async fn invoke(
    app: &tauri::AppHandle,
    plugin_id: &str,
    activation: Option<plugin::Activation>,
    method: &str,
    params: Value,
) -> Result<Value, PluginError> {
    app.state::<AppState>()
        .plugin_runtime
        .invoke(app, plugin_id, activation, method, params)
        .await
        .map_err(|message| PluginError::new("E_RUNTIME", message))
}

pub fn stop_blocking(app: &tauri::AppHandle, plugin_id: &str) {
    let manager = app.state::<AppState>().plugin_runtime.clone();
    tauri::async_runtime::block_on(manager.stop(app, plugin_id)).ok();
}

pub fn stop_all_blocking(app: &tauri::AppHandle) {
    let manager = app.state::<AppState>().plugin_runtime.clone();
    tauri::async_runtime::block_on(manager.stop_all(app));
}

#[tauri::command]
pub async fn list_plugin_runtimes(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<PluginRuntimeStatus>, String> {
    crate::host(&window)?;
    Ok(app.state::<AppState>().plugin_runtime.statuses())
}

#[tauri::command]
pub async fn stop_plugin_runtime(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    plugin_id: String,
) -> Result<(), String> {
    crate::host(&window)?;
    app.state::<AppState>()
        .plugin_runtime
        .stop(&app, &plugin_id)
        .await
}

#[tauri::command]
pub async fn restart_plugin_runtime(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    plugin_id: String,
) -> Result<(), String> {
    crate::host(&window)?;
    app.state::<AppState>()
        .plugin_runtime
        .restart(&app, &plugin_id)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime_entry(session_id: &str) -> (Arc<RuntimeEntry>, mpsc::Receiver<String>) {
        let manifest: plugin::ManifestV1 = serde_json::from_value(json!({
            "manifestVersion":3,
            "id":"dev.example.runtime",
            "name":"Runtime fixture",
            "version":"1.0.0",
            "engines":{"qtools":"*","node":"*"},
            "backend":"index.mjs",
            "contributes":{"commands":[{"id":"run","title":"Run","keywords":[],"mode":"action"}]}
        }))
        .unwrap();
        let (sender, receiver) = mpsc::channel(1);
        let entry = Arc::new(RuntimeEntry {
            plugin_id: manifest.id.clone(),
            identity: Identity {
                plugin_id: manifest.id.clone(),
                session_id: session_id.into(),
                package_hash: "same-package".into(),
                declared_permissions: Vec::new(),
            },
            manifest,
            activation: Mutex::new(plugin::Activation {
                session_id: "ui-last-activation".into(),
                activation_id: None,
                command_id: "run".into(),
                invocation: "search".into(),
                query: String::new(),
                context: None,
                theme: "system".into(),
                accent_color: "#5b8def".into(),
            }),
            auth_token: "fixture-secret".into(),
            root: PathBuf::new(),
            entry_path: PathBuf::new(),
            data_path: PathBuf::new(),
            status: Mutex::new(StatusData {
                status: "running".into(),
                pid: None,
                last_error: None,
                started_at: Some(now()),
            }),
            sender: Mutex::new(Some(sender)),
            pending: Mutex::new(HashMap::new()),
            ui_sessions: Mutex::new(UiSessions::default()),
            sequence: AtomicU64::new(0),
            process: Mutex::new(None),
            workers: Mutex::new(Vec::new()),
            dispatch_gate: tokio::sync::Mutex::new(()),
            finish_gate: Mutex::new(()),
            stopping: AtomicBool::new(false),
            finished: AtomicBool::new(false),
        });
        (entry, receiver)
    }

    async fn wait_until(mut ready: impl FnMut() -> bool) {
        timeout(Duration::from_secs(2), async {
            while !ready() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cancelled_request_retains_its_bounded_slot_until_cancellation_is_enqueued() {
        let (entry, mut receiver) = runtime_entry("node-first");
        assert!(entry.try_send(json!({"kind":"occupied"})));
        let (waiter, response) = oneshot::channel();
        entry
            .pending
            .lock()
            .unwrap()
            .insert("cancelled".into(), Some(waiter));
        drop(PendingCall {
            entry: entry.clone(),
            id: "cancelled".into(),
        });
        assert!(response.await.is_err());
        assert!(entry
            .pending
            .lock()
            .unwrap()
            .get("cancelled")
            .unwrap()
            .is_none());
        drop(PendingCall {
            entry: entry.clone(),
            id: "cancelled".into(),
        });
        assert_eq!(entry.pending.lock().unwrap().len(), 1);
        for index in 1..MAX_PENDING {
            entry
                .pending
                .lock()
                .unwrap()
                .insert(format!("waiting-{index}"), None);
        }
        let error = entry
            .call(json!({"kind":"invoke"}), None, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, "E_RATE_LIMITED");
        let occupied: Value = serde_json::from_str(&receiver.recv().await.unwrap()).unwrap();
        assert_eq!(occupied["kind"], "occupied");
        let cancel: Value = serde_json::from_str(
            &timeout(Duration::from_secs(2), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(cancel["kind"], "cancelRequest");
        assert_eq!(cancel["id"], "cancelled");
        assert_eq!(cancel["auth"], "fixture-secret");
        wait_until(|| !entry.pending.lock().unwrap().contains_key("cancelled")).await;
        assert_eq!(entry.pending.lock().unwrap().len(), MAX_PENDING - 1);
    }

    #[tokio::test]
    async fn session_cancellation_waits_for_full_transport_and_releases_only_its_generation() {
        let manager = PluginRuntimeManager::new();
        let (entry, mut receiver) = runtime_entry("node-first");
        entry
            .ui_sessions
            .lock()
            .unwrap()
            .active
            .insert("ui-closing".into(), 7);
        entry
            .ui_sessions
            .lock()
            .unwrap()
            .active
            .insert("ui-other".into(), 8);
        manager
            .entries
            .lock()
            .unwrap()
            .insert(entry.plugin_id.clone(), entry.clone());
        assert!(entry.try_send(json!({"kind":"occupied"})));
        manager.cancel_session("ui-closing");
        manager.cancel_session("ui-closing");
        {
            let sessions = entry.ui_sessions.lock().unwrap();
            assert!(!sessions.active.contains_key("ui-closing"));
            assert_eq!(sessions.closing.get("ui-closing"), Some(&7));
            assert_eq!(sessions.active.get("ui-other"), Some(&8));
        }
        receiver.recv().await.unwrap();
        let cancel: Value = serde_json::from_str(
            &timeout(Duration::from_secs(2), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(cancel["kind"], "cancelSession");
        assert_eq!(cancel["sessionId"], "ui-closing");
        assert_eq!(cancel["sessionGeneration"], "7");
        wait_until(|| entry.ui_sessions.lock().unwrap().closing.is_empty()).await;
        assert!(receiver.try_recv().is_err());
        assert_eq!(
            entry.ui_sessions.lock().unwrap().active.get("ui-other"),
            Some(&8)
        );
    }

    #[tokio::test]
    async fn ui_calls_open_once_and_cannot_reopen_after_host_session_ends() {
        let manager = PluginRuntimeManager::new();
        let (entry, mut receiver) = runtime_entry("node-first");
        let directory = tempfile::tempdir().unwrap();
        let host =
            crate::plugin_host::PluginHost::new(directory.path().to_path_buf(), vec![]).unwrap();
        let identity = Identity {
            plugin_id: entry.plugin_id.clone(),
            session_id: "ui-current".into(),
            package_hash: "same-package".into(),
            declared_permissions: Vec::new(),
        };
        manager
            .entries
            .lock()
            .unwrap()
            .insert(entry.plugin_id.clone(), entry.clone());
        for expected_open in [true, false] {
            let call = entry.call(
                json!({"kind":"invoke","method":"probe"}),
                None,
                Some((&host, &identity, true)),
            );
            let respond = async {
                let frame: Value = serde_json::from_str(&receiver.recv().await.unwrap()).unwrap();
                assert_eq!(frame["sessionId"], "ui-current");
                assert_eq!(frame["uiSession"], true);
                assert_eq!(frame["sessionGeneration"], "1");
                assert_eq!(
                    frame["openSession"].as_bool().unwrap_or(false),
                    expected_open
                );
                let id = frame["id"].as_str().unwrap();
                entry
                    .pending
                    .lock()
                    .unwrap()
                    .remove(id)
                    .unwrap()
                    .unwrap()
                    .send(Ok(json!(true)))
                    .unwrap();
            };
            let (result, ()) = tokio::join!(call, respond);
            assert_eq!(result.unwrap(), json!(true));
        }
        host.end_session(&identity.session_id);
        manager.cancel_session(&identity.session_id);
        let closed: Value = serde_json::from_str(
            &timeout(Duration::from_secs(2), receiver.recv())
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(closed["kind"], "cancelSession");
        assert_eq!(closed["sessionId"], "ui-current");
        assert_eq!(closed["sessionGeneration"], "1");
        let error = entry
            .clone()
            .call(
                json!({"kind":"invoke","method":"probe"}),
                None,
                Some((&host, &identity, true)),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "E_CONTEXT_EXPIRED");
        assert!(entry.ui_sessions.lock().unwrap().active.is_empty());
        assert!(receiver.try_recv().is_err());
    }

    #[tokio::test]
    async fn same_package_restart_and_reenable_reject_previous_runtime_instances() {
        let manager = PluginRuntimeManager::new();
        let (original, _) = runtime_entry("node-original");
        manager
            .entries
            .lock()
            .unwrap()
            .insert(original.plugin_id.clone(), original.clone());
        assert_eq!(
            manager
                .current_instance(&original.plugin_id, "same-package")
                .unwrap(),
            "node-original"
        );
        let mut previous = original;
        for session_id in ["node-restarted", "node-reenabled"] {
            previous.stopping.store(true, Ordering::SeqCst);
            previous.status.lock().unwrap().status = "stopped".into();
            assert!(manager
                .current_instance(&previous.plugin_id, "same-package")
                .is_err());
            let mutation = manager.begin_mutation(&previous.plugin_id).await.unwrap();
            assert!(manager
                .current_instance(&previous.plugin_id, "same-package")
                .is_err());
            drop(mutation);
            let (replacement, mut receiver) = runtime_entry(session_id);
            manager
                .entries
                .lock()
                .unwrap()
                .insert(replacement.plugin_id.clone(), replacement.clone());
            assert_eq!(
                manager
                    .current_instance(&replacement.plugin_id, "same-package")
                    .unwrap(),
                session_id
            );
            let error = manager
                .invoke_existing_internal(
                    &replacement.plugin_id,
                    "same-package",
                    Some(&previous.identity.session_id),
                    "search",
                    json!({}),
                )
                .await
                .unwrap_err();
            assert!(error.contains("后台已重启"));
            assert!(receiver.try_recv().is_err());
            assert!(manager
                .current_instance(&replacement.plugin_id, "different-package")
                .is_err());
            previous = replacement;
        }
    }

    #[tokio::test]
    async fn existing_invocations_use_the_runtime_identity_not_the_last_ui_activation() {
        let manager = PluginRuntimeManager::new();
        let (entry, mut receiver) = runtime_entry("node-current");
        manager
            .entries
            .lock()
            .unwrap()
            .insert(entry.plugin_id.clone(), entry.clone());
        let invocation = manager.invoke_existing_internal(
            &entry.plugin_id,
            "same-package",
            Some("node-current"),
            "search",
            json!({"query":"test"}),
        );
        let respond = async {
            let frame: Value = serde_json::from_str(&receiver.recv().await.unwrap()).unwrap();
            assert_eq!(frame["sessionId"], "node-current");
            assert_eq!(frame["params"]["query"], "test");
            let id = frame["id"].as_str().unwrap();
            entry
                .pending
                .lock()
                .unwrap()
                .remove(id)
                .unwrap()
                .unwrap()
                .send(Ok(json!("done")))
                .unwrap();
        };
        let (result, ()) = tokio::join!(invocation, respond);
        assert_eq!(result.unwrap(), json!("done"));
        assert!(entry.pending.lock().unwrap().is_empty());
        assert!(receiver.try_recv().is_err());
    }

    #[tokio::test]
    async fn frames_are_bounded_even_without_a_newline() {
        let bytes = vec![b'x'; MAX_FRAME + 1];
        assert!(read_bounded_line(&mut BufReader::new(bytes.as_slice()))
            .await
            .is_err());
        assert!(read_bounded_line(&mut BufReader::new(&b"partial"[..]))
            .await
            .is_err());
        let mut reader = BufReader::new(&b"one\ntwo\n"[..]);
        assert_eq!(
            read_bounded_line(&mut reader).await.unwrap(),
            Some(b"one".to_vec())
        );
        assert_eq!(
            read_bounded_line(&mut reader).await.unwrap(),
            Some(b"two".to_vec())
        );
        assert_eq!(read_bounded_line(&mut reader).await.unwrap(), None);
    }

    #[tokio::test]
    async fn mutation_fence_blocks_starts_until_its_guard_is_dropped() {
        let manager = PluginRuntimeManager::new();
        let mutation = manager.begin_mutation("dev.example.plugin").await.unwrap();
        assert!(manager.check_start_allowed("dev.example.plugin").is_err());
        assert!(manager.begin_mutation("dev.example.plugin").await.is_err());
        assert!(manager.check_start_allowed("dev.example.other").is_ok());
        drop(mutation);
        assert!(manager.check_start_allowed("dev.example.plugin").is_ok());
    }

    #[test]
    fn update_failure_allows_plugin_runtimes_to_start_again() {
        let manager = PluginRuntimeManager::new();
        manager.shutdown.store(true, Ordering::SeqCst);

        manager.resume_after_update_failure();

        assert!(manager.check_start_allowed("dev.example.plugin").is_ok());
    }

    #[test]
    fn backend_logs_rotate_at_a_bounded_size() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("runtime.log");
        let mut log = BackendLog::new(path.clone());
        for _ in 0..1026 {
            log.append(&[b'x'; 4096]);
        }
        assert!(fs::metadata(&path).unwrap().len() <= LOG_BYTES);
        assert!(
            fs::metadata(path.with_file_name("runtime.previous.log"))
                .unwrap()
                .len()
                <= LOG_BYTES
        );
    }

    #[test]
    fn transport_frames_are_authenticated_and_have_a_size_limit() {
        let frame = encode_frame("secret", json!({"kind":"init"})).unwrap();
        assert!(frame.ends_with('\n'));
        assert_eq!(
            serde_json::from_str::<Value>(&frame).unwrap()["auth"],
            "secret"
        );
        assert!(encode_frame("secret", json!({"value":"x".repeat(MAX_FRAME)})).is_err());
        assert_ne!(pipe_name().unwrap(), pipe_name().unwrap());
    }
}
