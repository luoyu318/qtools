//! Signed update discovery/download primitives and the portable transaction
//! helper.  UI/exit orchestration intentionally lives in `lib.rs`; this module
//! only owns remote manifest validation and package replacement.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;
use zip::ZipArchive;

/// The update source is deliberately a stable raw file instead of the Gitee
/// releases listing.  The listing's order is not a stable SemVer contract.
pub const STABLE_ENDPOINT: &str = "https://gitee.com/luoyu318/qtools/raw/updates/stable.json";

/// This is replaced at release build time. An empty key is a hard error: the
/// client must never present an unsigned package as an available update.
pub const PUBLIC_KEY: &str = match option_env!("QTOOLS_UPDATER_PUBLIC_KEY") {
    Some(value) => value,
    None => "",
};

/// A process-wide lease for the installation directory. Every running Qtools
/// instance holds a shared lease; an updater must acquire the exclusive lease
/// before changing any release file. The lock file is intentionally persistent
/// so deleting/recreating it cannot split the lock across two file objects.
pub struct InstallLease {
    _file: File,
}

pub fn acquire_install_lease(root: &Path) -> Result<InstallLease, String> {
    if transaction_marker(root).exists() {
        let allowed = std::env::var_os("QTOOLS_UPDATE_TRANSACTION")
            .map(PathBuf::from)
            .and_then(|path| fs::canonicalize(path).ok())
            .is_some_and(|path| {
                fs::canonicalize(transaction_marker(root)).ok().as_ref() == Some(&path)
            });
        if !allowed {
            return Err("Qtools 正在应用便携更新，请稍后重试".into());
        }
    }
    let file = open_install_lease(root)?;
    file.lock_shared()
        .map_err(|error| format!("Qtools 安装目录正被更新，请稍后重试：{error}"))?;
    Ok(InstallLease { _file: file })
}

pub fn acquire_exclusive_install_lease(root: &Path) -> Result<InstallLease, String> {
    let file = open_install_lease(root)?;
    file.try_lock()
        .map_err(|error| format!("Qtools 仍在运行，无法取得更新锁：{error}"))?;
    Ok(InstallLease { _file: file })
}

fn open_install_lease(root: &Path) -> Result<File, String> {
    if !root.is_absolute() {
        return Err("安装目录必须是绝对路径".into());
    }
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(".qtools-update.lock"))
        .map_err(|error| format!("无法打开 Qtools 更新锁：{error}"))
}

impl InstallLease {
    pub fn release(self) {
        drop(self);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DistributionKind {
    Nsis,
    Portable,
    Unknown,
}

impl DistributionKind {
    pub fn target(self) -> Option<&'static str> {
        match self {
            Self::Nsis => Some("windows-x86_64-nsis"),
            Self::Portable => Some("windows-x86_64-portable"),
            Self::Unknown => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub bytes: Option<u64>,
    pub sha256: String,
    pub sequence: u64,
    pub target: String,
    pub raw_json: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshot {
    pub state: UpdateStatus,
    pub current_version: String,
    pub available_version: Option<String>,
    pub notes: Option<String>,
    pub bytes: Option<u64>,
    pub downloaded_bytes: Option<u64>,
    pub error: Option<String>,
    pub checked_at: Option<String>,
    pub ignored_version: Option<String>,
    pub distribution: DistributionKind,
}

#[derive(Debug, Clone)]
pub struct UpdateConfig {
    pub current_version: String,
    pub distribution: DistributionKind,
    pub profile_directory: PathBuf,
    pub cache_directory: PathBuf,
    pub executable: PathBuf,
    pub development: bool,
}

pub struct UpdateService {
    config: UpdateConfig,
    snapshot: Mutex<UpdateSnapshot>,
    available: Mutex<Option<UpdateInfo>>,
    downloaded: Mutex<Option<DownloadedUpdate>>,
    cancel: Mutex<Arc<AtomicBool>>,
}

impl UpdateService {
    pub fn new(config: UpdateConfig) -> Self {
        let current_version = config.current_version.clone();
        let distribution = config.distribution;
        Self {
            config,
            snapshot: Mutex::new(UpdateSnapshot {
                state: UpdateStatus::Idle,
                current_version,
                available_version: None,
                notes: None,
                bytes: None,
                downloaded_bytes: None,
                error: None,
                checked_at: None,
                ignored_version: None,
                distribution,
            }),
            available: Mutex::new(None),
            downloaded: Mutex::new(None),
            cancel: Mutex::default(),
        }
    }

    pub fn snapshot(&self) -> UpdateSnapshot {
        self.snapshot.lock().expect("update state poisoned").clone()
    }

    fn set_snapshot(&self, state: UpdateStatus, error: Option<String>) -> UpdateSnapshot {
        let mut snapshot = self.snapshot.lock().expect("update state poisoned");
        snapshot.state = state;
        snapshot.error = error;
        snapshot.clone()
    }

    fn begin_download(&self) -> Result<Arc<AtomicBool>, String> {
        let mut snapshot = self.snapshot.lock().expect("update state poisoned");
        if matches!(
            snapshot.state,
            UpdateStatus::Downloading | UpdateStatus::Verifying
        ) {
            return Err("更新包正在下载或校验中".into());
        }
        // A cancelled read can still be awaiting its next chunk when a retry starts.
        let cancel = Arc::new(AtomicBool::new(false));
        *self.cancel.lock().expect("update state poisoned") = cancel.clone();
        snapshot.state = UpdateStatus::Downloading;
        snapshot.downloaded_bytes = Some(0);
        snapshot.error = None;
        Ok(cancel)
    }

    fn cancel_download(&self) -> UpdateSnapshot {
        let mut snapshot = self.snapshot.lock().expect("update state poisoned");
        if matches!(snapshot.state, UpdateStatus::Downloading) {
            self.cancel
                .lock()
                .expect("update state poisoned")
                .store(true, Ordering::SeqCst);
            snapshot.state = UpdateStatus::Cancelled;
        }
        snapshot.clone()
    }

    fn record_download(&self, cancel: &AtomicBool, received: u64, complete: bool) -> bool {
        let mut snapshot = self.snapshot.lock().expect("update state poisoned");
        if cancel.load(Ordering::SeqCst) || !matches!(snapshot.state, UpdateStatus::Downloading) {
            return false;
        }
        snapshot.downloaded_bytes = Some(received);
        if complete {
            snapshot.state = UpdateStatus::Verifying;
        }
        true
    }

    fn emit<R: tauri::Runtime>(&self, app: &AppHandle<R>) {
        let _ = app.emit("update-status", self.snapshot());
    }
}

pub fn setup<R: tauri::Runtime>(app: &AppHandle<R>, config: UpdateConfig) {
    let service = UpdateService::new(config);
    if let Ok(version) = fs::read_to_string(
        service
            .config
            .profile_directory
            .join("update-ignored-version"),
    ) {
        service
            .snapshot
            .lock()
            .expect("update state poisoned")
            .ignored_version = Some(version.trim().to_owned());
    }
    app.manage(service);
}

/// Confirm a pending installer handoff after the new process has reached
/// application startup. If installation did not replace the old version, the
/// pending record is discarded so the same release remains retryable.
pub fn confirm_pending_sequence(
    profile_directory: &Path,
    cache_directory: &Path,
    current_version: &str,
) -> Result<(), String> {
    let path = profile_directory.join("update-pending.json");
    let pending = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<PendingUpdateSequence>(&bytes) {
            Ok(pending) => Some(pending),
            Err(_) => {
                clear_pending_sequence(profile_directory)?;
                None
            }
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("读取待确认更新记录失败：{error}")),
    };
    let Some(pending) = pending else {
        return Ok(());
    };
    if pending.sequence == 0 {
        if let Some(backup_directory) = pending.backup_directory.as_deref() {
            let backup = validate_nsis_backup_path(cache_directory, backup_directory)?;
            match fs::remove_dir_all(backup) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("清理更新恢复备份失败：{error}")),
            }
        }
        clear_pending_sequence(profile_directory)?;
        return Ok(());
    }
    let pending_version = semver::Version::parse(&pending.version)
        .map_err(|_| "待确认更新记录中的版本号无效".to_string())?;
    let current =
        semver::Version::parse(current_version).map_err(|_| "当前程序版本号无效".to_string())?;
    if current >= pending_version {
        write_sequence(profile_directory, pending.sequence)?;
    } else if let Some(backup_directory) = pending.backup_directory.as_deref() {
        let backup = validate_nsis_backup_path(cache_directory, backup_directory)?;
        let database = backup.join("qtools.db");
        if !database.is_file() {
            return Err("更新恢复备份中缺少数据库文件，已保留待确认记录和备份".into());
        }
        restore_profile_snapshot(profile_directory, &backup, &database)
            .map_err(|error| format!("恢复更新前用户数据失败：{error}"))?;
    }
    if let Some(backup_directory) = pending.backup_directory.as_deref() {
        let backup = validate_nsis_backup_path(cache_directory, backup_directory)?;
        match fs::remove_dir_all(backup) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("清理更新恢复备份失败：{error}")),
        }
    }
    clear_pending_sequence(profile_directory)
}

#[derive(Debug, Serialize, Deserialize)]
struct PendingUpdateSequence {
    version: String,
    sequence: u64,
    #[serde(default)]
    backup_directory: Option<PathBuf>,
}

fn write_pending_sequence(
    profile_directory: &Path,
    version: &str,
    sequence: u64,
    backup_directory: &Path,
) -> Result<(), String> {
    if semver::Version::parse(version).is_err() || sequence == 0 {
        return Err("待确认更新记录无效".into());
    }
    let backup_directory = fs::canonicalize(backup_directory)
        .map_err(|error| format!("更新恢复备份不存在：{error}"))?;
    fs::create_dir_all(profile_directory).map_err(|error| error.to_string())?;
    let temporary = profile_directory.join("update-pending.json.tmp");
    let destination = profile_directory.join("update-pending.json");
    let bytes = serde_json::to_vec(&PendingUpdateSequence {
        version: version.to_owned(),
        sequence,
        backup_directory: Some(backup_directory),
    })
    .map_err(|error| error.to_string())?;
    write_atomic(&temporary, &destination, &bytes).map_err(|error| error.to_string())
}

fn clear_pending_sequence(profile_directory: &Path) -> Result<(), String> {
    match fs::remove_file(profile_directory.join("update-pending.json")) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("清理待确认更新记录失败：{error}")),
    }
}

fn cleanup_update_backup(cache_directory: &Path, backup_directory: &Path) -> Result<(), String> {
    let backup = validate_nsis_backup_path(cache_directory, backup_directory)?;
    match fs::remove_dir_all(backup) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("清理更新恢复备份失败：{error}")),
    }
}

fn validate_nsis_backup_path(
    cache_directory: &Path,
    backup_directory: &Path,
) -> Result<PathBuf, String> {
    let cache =
        fs::canonicalize(cache_directory).map_err(|error| format!("更新缓存目录无效：{error}"))?;
    let backup_parent = backup_directory
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok());
    if !backup_directory.is_absolute()
        || backup_parent.as_deref() != Some(cache.as_path())
        || !backup_directory
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("update-transaction-"))
    {
        return Err("待确认更新记录中的恢复备份路径无效".into());
    }
    match fs::symlink_metadata(backup_directory) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            let canonical = fs::canonicalize(backup_directory)
                .map_err(|error| format!("检查更新恢复备份失败：{error}"))?;
            if canonical.parent() != Some(cache.as_path()) {
                return Err("更新恢复备份路径不在缓存目录中".into());
            }
            return Ok(canonical);
        }
        Ok(_) => return Err("更新恢复备份路径不是普通目录".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("检查更新恢复备份失败：{error}")),
    }
    Ok(backup_directory.to_owned())
}

#[tauri::command]
pub fn get_update_status<R: tauri::Runtime>(app: AppHandle<R>) -> Result<UpdateSnapshot, String> {
    Ok(app.state::<UpdateService>().snapshot())
}

#[tauri::command]
pub async fn check_for_updates<R: tauri::Runtime>(
    app: AppHandle<R>,
) -> Result<UpdateSnapshot, String> {
    let service = app.state::<UpdateService>();
    let distribution = service.config.distribution;
    if service.config.development {
        let snapshot =
            service.set_snapshot(UpdateStatus::Idle, Some("开发实例不检查在线更新".into()));
        service.emit(&app);
        return Ok(snapshot);
    }
    let sequence = read_sequence(&service.config.profile_directory)?;
    service.set_snapshot(UpdateStatus::Checking, None);
    service.emit(&app);
    match check(&app, distribution, sequence).await {
        Ok(Some(info)) => {
            if service.snapshot().ignored_version.as_deref() == Some(info.version.as_str()) {
                let mut snapshot = service.snapshot.lock().expect("update state poisoned");
                snapshot.state = UpdateStatus::Idle;
                snapshot.checked_at = Some(now_iso());
                let output = snapshot.clone();
                drop(snapshot);
                service.emit(&app);
                return Ok(output);
            }
            *service.available.lock().expect("update state poisoned") = Some(info.clone());
            let mut snapshot = service.snapshot.lock().expect("update state poisoned");
            snapshot.state = UpdateStatus::Available;
            snapshot.available_version = Some(info.version);
            snapshot.notes = info.notes;
            snapshot.bytes = info.bytes;
            snapshot.downloaded_bytes = None;
            snapshot.error = None;
            snapshot.checked_at = Some(now_iso());
            let output = snapshot.clone();
            drop(snapshot);
            service.emit(&app);
            Ok(output)
        }
        Ok(None) => {
            let mut snapshot = service.snapshot.lock().expect("update state poisoned");
            snapshot.state = UpdateStatus::Idle;
            snapshot.checked_at = Some(now_iso());
            snapshot.error = None;
            let output = snapshot.clone();
            drop(snapshot);
            service.emit(&app);
            Ok(output)
        }
        Err(UpdateError::Cancelled) => {
            let snapshot = service.set_snapshot(UpdateStatus::Cancelled, None);
            service.emit(&app);
            Ok(snapshot)
        }
        Err(error) => {
            let snapshot = service.set_snapshot(UpdateStatus::Failed, Some(error.to_string()));
            service.emit(&app);
            Ok(snapshot)
        }
    }
}

#[tauri::command]
pub async fn download_update<R: tauri::Runtime>(
    app: AppHandle<R>,
) -> Result<UpdateSnapshot, String> {
    let service = app.state::<UpdateService>();
    let info = service
        .available
        .lock()
        .map_err(|_| "更新状态已损坏".to_string())?
        .clone()
        .ok_or_else(|| "当前没有可下载的更新".to_string())?;
    let cancel = service.begin_download()?;
    service.emit(&app);
    let result = download(
        &app,
        service.config.distribution,
        &info,
        &service.config.cache_directory,
        &cancel,
    )
    .await;
    match result {
        Ok(downloaded) => {
            let mut snapshot = service
                .snapshot
                .lock()
                .map_err(|_| "更新状态已损坏".to_string())?;
            snapshot.state = UpdateStatus::Ready;
            snapshot.downloaded_bytes = Some(downloaded.bytes);
            snapshot.error = None;
            let output = snapshot.clone();
            *service
                .downloaded
                .lock()
                .map_err(|_| "更新状态已损坏".to_string())? = Some(downloaded);
            drop(snapshot);
            service.emit(&app);
            Ok(output)
        }
        Err(error) => {
            let mut snapshot = service.snapshot.lock().expect("update state poisoned");
            if cancel.load(Ordering::SeqCst) {
                return Ok(snapshot.clone());
            }
            snapshot.state = UpdateStatus::Failed;
            snapshot.error = Some(error.to_string());
            drop(snapshot);
            service.emit(&app);
            Ok(service.snapshot())
        }
    }
}

#[tauri::command]
pub fn cancel_update<R: tauri::Runtime>(app: AppHandle<R>) -> Result<UpdateSnapshot, String> {
    let service = app.state::<UpdateService>();
    let snapshot = service.cancel_download();
    service.emit(&app);
    Ok(snapshot)
}

#[tauri::command]
pub fn ignore_update<R: tauri::Runtime>(
    app: AppHandle<R>,
    version: String,
) -> Result<UpdateSnapshot, String> {
    if semver::Version::parse(&version).is_err() {
        return Err("版本号无效".into());
    }
    let service = app.state::<UpdateService>();
    let snapshot = service.set_snapshot(UpdateStatus::Idle, None);
    let mut snapshot = snapshot;
    snapshot.ignored_version = Some(version.clone());
    *service
        .snapshot
        .lock()
        .map_err(|_| "更新状态已损坏".to_string())? = snapshot.clone();
    fs::write(
        service
            .config
            .profile_directory
            .join("update-ignored-version"),
        version,
    )
    .map_err(|error| error.to_string())?;
    service.emit(&app);
    Ok(snapshot)
}

#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    _window: tauri::WebviewWindow,
) -> Result<(), String> {
    let service = app.state::<UpdateService>();
    let info = service
        .available
        .lock()
        .map_err(|_| "更新状态已损坏".to_string())?
        .clone()
        .ok_or_else(|| "当前没有更新".to_string())?;
    let downloaded = service
        .downloaded
        .lock()
        .map_err(|_| "更新状态已损坏".to_string())?
        .clone()
        .ok_or_else(|| "请先下载更新".to_string())?;
    service.set_snapshot(UpdateStatus::Preparing, None);
    service.emit(&app);
    let backup = match crate::prepare_update(&app).await {
        Ok(backup) => backup,
        Err(error) => {
            crate::resume_after_update(&app);
            service.set_snapshot(UpdateStatus::Failed, Some(error.clone()));
            service.emit(&app);
            return Err(error);
        }
    };
    service.set_snapshot(UpdateStatus::Applying, None);
    service.emit(&app);
    let result = (|| -> Result<(), String> {
        if service.config.distribution == DistributionKind::Nsis {
            let bytes = fs::read(&downloaded.cache_path).map_err(|error| error.to_string())?;
            if downloaded.bytes != bytes.len() as u64 || sha256_hex(&bytes) != info.sha256 {
                return Err(UpdateError::HashMismatch.to_string());
            }
            let root = service
                .config
                .executable
                .parent()
                .ok_or("无法确定程序目录")?;
            let _exclusive = acquire_exclusive_install_lease(root)?;
            write_pending_sequence(
                &service.config.profile_directory,
                &info.version,
                info.sequence,
                &backup.directory,
            )?;
            return install_nsis(&app, &info, &bytes).map_err(|error| error.to_string());
        }
        let managed = managed_release_files()?;
        let root = service
            .config
            .executable
            .parent()
            .ok_or_else(|| "无法确定程序目录".to_string())?;
        let helper = root.join("qtools-update.exe");
        if !helper.is_file() {
            return Err("便携更新器不存在，请手动下载完整便携包".into());
        }
        let mut command = std::process::Command::new(helper);
        command
            .arg("--root")
            .arg(root)
            .arg("--package")
            .arg(&downloaded.cache_path)
            .arg("--expected-bytes")
            .arg(
                info.bytes
                    .ok_or_else(|| "清单缺少更新包大小".to_string())?
                    .to_string(),
            )
            .arg("--expected-sha256")
            .arg(&info.sha256)
            .arg("--version")
            .arg(&info.version)
            .arg("--sequence")
            .arg(info.sequence.to_string())
            .arg("--wait-pid")
            .arg(std::process::id().to_string())
            .arg("--launch")
            .arg(&service.config.executable)
            .arg("--backup-directory")
            .arg(&backup.directory)
            .arg("--profile-directory")
            .arg(&backup.profile_directory);
        for file in managed {
            command.arg("--managed").arg(file);
        }
        command.spawn().map_err(|error| error.to_string())?;
        app.exit(0);
        Ok(())
    })();
    if let Err(error) = result {
        let mut error = error;
        if service.config.distribution == DistributionKind::Nsis {
            if let Err(cleanup_error) = clear_pending_sequence(&service.config.profile_directory) {
                error = format!("{error}；{cleanup_error}");
            }
        }
        if let Err(cleanup_error) =
            cleanup_update_backup(&service.config.cache_directory, &backup.directory)
        {
            error = format!("{error}；{cleanup_error}");
        }
        crate::resume_after_update(&app);
        service.set_snapshot(UpdateStatus::Failed, Some(error.clone()));
        service.emit(&app);
        return Err(error);
    }
    // NSIS exits here; its pending sequence is committed only when the next
    // process starts at the requested version. Portable helper commits its
    // journal sequence only after the candidate acknowledges health checks.
    let _ = backup;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedUpdate {
    pub version: String,
    pub target: String,
    pub bytes: u64,
    pub cache_path: PathBuf,
    pub raw_json: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdateStatus {
    Idle,
    Checking,
    Available,
    Downloading,
    Verifying,
    Ready,
    Preparing,
    Applying,
    Completed,
    Cancelled,
    Failed,
    RecoveryRequired,
}

#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    #[error("更新签名公钥未配置")]
    MissingPublicKey,
    #[error("更新源只允许 HTTPS")]
    InsecureEndpoint,
    #[error("更新源或清单不受信任：{0}")]
    InvalidManifest(String),
    #[error("更新包超过允许大小")]
    PackageTooLarge,
    #[error("更新包哈希不匹配")]
    HashMismatch,
    #[error("更新已取消")]
    Cancelled,
    #[error("更新目标不支持当前发行类型")]
    UnsupportedDistribution,
    #[error("更新器错误：{0}")]
    Updater(String),
    #[error("文件操作失败：{0}")]
    Io(#[from] io::Error),
    #[error("压缩包错误：{0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("JSON 错误：{0}")]
    Json(#[from] serde_json::Error),
}

const MAX_PACKAGE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_MANIFEST_BYTES: usize = 1024 * 1024;
const PORTABLE_TRANSACTION_DIRECTORY: &str = ".qtools-update-transaction";
const PORTABLE_STAGING_DIRECTORY: &str = ".qtools-update-staging";
const PORTABLE_CLEANUP_DIRECTORY: &str = ".qtools-update-cleanup";
const PORTABLE_STARTUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const ALLOWED_REDIRECT_HOSTS: &[&str] =
    &["gitee.com", "raw.giteeusercontent.com", "foruda.gitee.com"];

#[derive(Debug, Deserialize)]
struct StableManifest {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
    qtools: ManifestMetadata,
    platforms: HashMap<String, ManifestPlatform>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestMetadata {
    schema_version: u32,
    channel: String,
    sequence: u64,
}

#[derive(Debug, Deserialize)]
struct ManifestPlatform {
    url: url::Url,
    signature: String,
    bytes: u64,
    sha256: String,
}

/// Build the signed updater for the current distribution. `QTOOLS_UPDATER_*`
/// values are compile-time configuration; the private key never enters the
/// application or this crate.
pub fn updater<R: tauri::Runtime>(
    app: &AppHandle<R>,
    distribution: DistributionKind,
) -> Result<tauri_plugin_updater::Updater, UpdateError> {
    build_updater(app, distribution, false)
}

fn build_updater<R: tauri::Runtime>(
    app: &AppHandle<R>,
    distribution: DistributionKind,
    verify_current: bool,
) -> Result<tauri_plugin_updater::Updater, UpdateError> {
    let key = PUBLIC_KEY.trim();
    if key.is_empty() {
        return Err(UpdateError::MissingPublicKey);
    }
    let target = distribution
        .target()
        .ok_or(UpdateError::UnsupportedDistribution)?;
    let endpoint = url::Url::parse(STABLE_ENDPOINT)
        .map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    if endpoint.scheme() != "https" {
        return Err(UpdateError::InsecureEndpoint);
    }
    let builder = app
        .updater_builder()
        .pubkey(key)
        .target(target)
        .endpoints(vec![endpoint])
        .map_err(|error| UpdateError::Updater(error.to_string()))?;
    // Equality is enabled only for verifying the legacy installed package.
    // Discovery, download and installation retain the default newer-only rule.
    let builder = if verify_current {
        builder.version_comparator(|current, release| release.version == current)
    } else {
        builder
    };
    builder
        .build()
        .map_err(|error| UpdateError::Updater(error.to_string()))
}

/// Check the authenticated remote endpoint. The updater verifies package
/// signatures when downloading; the returned JSON is retained only to rebuild
/// the signed `Update` object for a subsequent download/install action.
pub async fn check<R: tauri::Runtime>(
    app: &AppHandle<R>,
    distribution: DistributionKind,
    last_sequence: u64,
) -> Result<Option<UpdateInfo>, UpdateError> {
    let target = distribution
        .target()
        .ok_or(UpdateError::UnsupportedDistribution)?;
    let raw_json = fetch_stable_manifest().await?;
    let manifest: StableManifest = serde_json::from_value(raw_json.clone())?;
    validate_manifest(&manifest, target, last_sequence)?;
    let current = app.package_info().version.to_string();
    let current = semver::Version::parse(&current)
        .map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    let version = semver::Version::parse(&manifest.version)
        .map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    if manifest.qtools.sequence == last_sequence {
        let service = app.state::<UpdateService>();
        let fingerprint = repeated_manifest_fingerprint(
            &raw_json,
            target,
            last_sequence,
            &current.to_string(),
            &service.config.profile_directory,
        )?;
        if let Some(fingerprint) = fingerprint {
            let platform = &manifest.platforms[target];
            let path = service.config.cache_directory.join(format!(
                "qtools-update-{}.pkg",
                safe_version(&manifest.version)
            ));
            let bytes = match fs::metadata(&path) {
                Ok(metadata) if metadata.len() == platform.bytes => fs::read(&path)?,
                Ok(_) => return Err(UpdateError::HashMismatch),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    download_package(
                        &platform.url,
                        Some(platform.bytes),
                        &AtomicBool::new(false),
                        |_| {},
                    )
                    .await?
                }
                Err(error) => return Err(error.into()),
            };
            let update = build_updater(app, distribution, true)?
                .restore_update(raw_json.clone())
                .map_err(|error| UpdateError::Updater(error.to_string()))?
                .ok_or_else(|| UpdateError::InvalidManifest("旧更新记录与当前版本不一致".into()))?;
            accept_legacy_manifest(
                &service.config.profile_directory,
                last_sequence,
                &fingerprint,
                || {
                    if bytes.len() as u64 != platform.bytes || sha256_hex(&bytes) != platform.sha256
                    {
                        return Err(UpdateError::HashMismatch);
                    }
                    update
                        .verify(&bytes)
                        .map_err(|error| UpdateError::Updater(error.to_string()))?;
                    if distribution == DistributionKind::Portable {
                        verify_installed_portable(&bytes, &service.config.executable)?;
                    }
                    Ok(())
                },
            )?;
        }
        return Ok(None);
    }
    if version.pre.is_empty() && version.build.is_empty() && version > current {
        let platform = manifest
            .platforms
            .get(target)
            .ok_or(UpdateError::UnsupportedDistribution)?;
        // Rebuild Tauri's signed Update representation now. `restore_update`
        // requires the signature's trusted comment to bind the same version.
        let updater = updater(app, distribution)?;
        let signed_update = updater
            .restore_update(raw_json.clone())
            .map_err(|error| UpdateError::Updater(error.to_string()))?
            .ok_or_else(|| UpdateError::InvalidManifest("版本未通过更新比较器".into()))?;
        Ok(Some(UpdateInfo {
            version: signed_update.version,
            notes: manifest.notes,
            pub_date: manifest.pub_date,
            bytes: Some(platform.bytes),
            sha256: platform.sha256.clone(),
            sequence: manifest.qtools.sequence,
            target: target.to_owned(),
            raw_json,
        }))
    } else {
        Ok(None)
    }
}

/// Download to a cache file and verify the signed payload before exposing it
/// to the caller. The cache file is never treated as an install operation.
pub async fn download<R: tauri::Runtime>(
    app: &AppHandle<R>,
    distribution: DistributionKind,
    info: &UpdateInfo,
    cache_directory: &Path,
    cancelled: &AtomicBool,
) -> Result<DownloadedUpdate, UpdateError> {
    if distribution.target() != Some(info.target.as_str()) {
        return Err(UpdateError::UnsupportedDistribution);
    }
    let updater = updater(app, distribution)?;
    let update = updater
        .restore_update(info.raw_json.clone())
        .map_err(|error| UpdateError::Updater(error.to_string()))?
        .ok_or_else(|| UpdateError::InvalidManifest("更新版本不高于当前版本".into()))?;
    validate_release_url(&update.download_url, &info.version, distribution)?;
    let service = app.try_state::<UpdateService>();
    let mut last_report: Option<Instant> = None;
    let bytes = download_package(&update.download_url, info.bytes, cancelled, |received| {
        let Some(service) = &service else { return };
        if last_report.is_some_and(|time| time.elapsed() < Duration::from_millis(200))
            && Some(received) != info.bytes
        {
            return;
        }
        if service.record_download(cancelled, received, false) {
            last_report = Some(Instant::now());
            service.emit(app);
        }
    })
    .await?;
    if let Some(service) = service {
        if !service.record_download(cancelled, bytes.len() as u64, true) {
            return Err(UpdateError::Cancelled);
        }
        service.emit(app);
    }
    let hash = sha256_hex(&bytes);
    if hash != info.sha256 {
        return Err(UpdateError::HashMismatch);
    }
    update
        .verify(&bytes)
        .map_err(|error| UpdateError::Updater(error.to_string()))?;
    // Evidence of a verified download, not acceptance: only the existing
    // successful-install flow advances update-sequence. Keep evidence per
    // sequence so downloading another candidate cannot erase installed proof.
    save_manifest_fingerprint(
        &app.state::<UpdateService>().config.profile_directory,
        info.sequence,
        &manifest_fingerprint(&info.raw_json)?,
    )?;
    fs::create_dir_all(cache_directory)?;
    let name = format!("qtools-update-{}.pkg", safe_version(&update.version));
    let partial = cache_directory.join(format!("{name}.part"));
    let output = cache_directory.join(name);
    write_atomic(&partial, &output, &bytes)?;
    Ok(DownloadedUpdate {
        version: update.version,
        target: update.target,
        bytes: bytes.len() as u64,
        cache_path: output,
        raw_json: info.raw_json.clone(),
    })
}

/// Install a signed NSIS/MSI package. This intentionally does not prepare
/// application state; the caller must finish the async shutdown/backup before
/// invoking it. On Windows the updater exits the process after launching the
/// installer, as documented by tauri-plugin-updater.
pub fn install_nsis<R: tauri::Runtime>(
    app: &AppHandle<R>,
    info: &UpdateInfo,
    package: &[u8],
) -> Result<(), UpdateError> {
    let updater = updater(app, DistributionKind::Nsis)?;
    let update = updater
        .restore_update(info.raw_json.clone())
        .map_err(|error| UpdateError::Updater(error.to_string()))?
        .ok_or_else(|| UpdateError::InvalidManifest("更新版本不高于当前版本".into()))?;
    update
        .install(package)
        .map_err(|error| UpdateError::Updater(error.to_string()))
}

fn extract_zip_safe(package: &Path, destination: &Path) -> Result<(), UpdateError> {
    let file = File::open(package)?;
    let mut archive = ZipArchive::new(file)?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(UpdateError::InvalidManifest(
            "便携包文件数量超过上限".into(),
        ));
    }
    let mut extracted_bytes = 0_u64;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index)?;
        let name = item.name().replace('\\', "/");
        let relative = PathBuf::from(name);
        validate_relative(&relative)?;
        if item.is_dir() {
            fs::create_dir_all(destination.join(&relative))?;
            continue;
        }
        let target = destination.join(&relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?;
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            let count = item.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            extracted_bytes = extracted_bytes.saturating_add(count as u64);
            if extracted_bytes > MAX_EXTRACTED_BYTES {
                return Err(UpdateError::PackageTooLarge);
            }
            output.write_all(&buffer[..count])?;
        }
        output.sync_all()?;
    }
    Ok(())
}

fn find_archive_root(extracted: &Path) -> Result<PathBuf, UpdateError> {
    let entries: Vec<_> = fs::read_dir(extracted)?.collect::<Result<Vec<_>, _>>()?;
    if entries.len() == 1 && entries[0].path().is_dir() {
        Ok(entries[0].path())
    } else {
        Ok(extracted.to_owned())
    }
}

fn validate_relative(path: &Path) -> Result<(), UpdateError> {
    if path.as_os_str().is_empty() || path.is_absolute() {
        return Err(UpdateError::InvalidManifest(
            "压缩包包含非法绝对路径".into(),
        ));
    }
    for component in path.components() {
        if matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        ) {
            return Err(UpdateError::InvalidManifest(format!(
                "压缩包包含路径穿越：{}",
                path.display()
            )));
        }
    }
    Ok(())
}

fn safe_version(version: &str) -> String {
    version
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || ".+-".contains(character) {
                character
            } else {
                '_'
            }
        })
        .collect()
}

fn read_sequence(profile_directory: &Path) -> Result<u64, String> {
    match fs::read_to_string(profile_directory.join("update-sequence")) {
        Ok(value) => value
            .trim()
            .parse::<u64>()
            .map_err(|_| "本地更新序号文件损坏".to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(error) => Err(format!("读取本地更新序号失败：{error}")),
    }
}

fn write_sequence(profile_directory: &Path, sequence: u64) -> Result<(), String> {
    fs::create_dir_all(profile_directory).map_err(|error| error.to_string())?;
    let temporary = profile_directory.join("update-sequence.tmp");
    let destination = profile_directory.join("update-sequence");
    let mut file = File::create(&temporary).map_err(|error| error.to_string())?;
    writeln!(file, "{sequence}").map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    replace_file(&temporary, &destination).map_err(|error| error.to_string())
}

fn commit_sequence(profile_directory: &Path, sequence: u64) -> Result<(), String> {
    if sequence == 0 {
        return Ok(());
    }
    if read_sequence(profile_directory)? < sequence {
        write_sequence(profile_directory, sequence)?;
    }
    Ok(())
}

fn now_iso() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (seconds / 86_400) as i64;
    let day_seconds = seconds % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        day_seconds / 3_600,
        (day_seconds % 3_600) / 60,
        day_seconds % 60
    )
}

pub fn managed_release_files() -> Result<Vec<PathBuf>, String> {
    // Keep this allowlist in sync with package-windows-release.ps1. The updater
    // executable is deliberately excluded because Windows cannot replace a
    // process image while it is running.
    Ok([
        "qtools.exe",
        "Everything64.dll",
        "EverythingSDK-LICENSE.txt",
        "node/node.exe",
        "node/LICENSE",
        "node/node_bootstrap.cjs",
        ".qtools-portable",
    ]
    .into_iter()
    .map(PathBuf::from)
    .collect())
}

fn replace_file(source: &Path, destination: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::MoveFileExW;
        use windows::Win32::Storage::FileSystem::MOVEFILE_REPLACE_EXISTING;
        let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let destination: Vec<u16> = destination
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        unsafe {
            MoveFileExW(
                windows::core::PCWSTR(source.as_ptr()),
                windows::core::PCWSTR(destination.as_ptr()),
                MOVEFILE_REPLACE_EXISTING,
            )
        }
        .map_err(|error| io::Error::other(error.to_string()))
    }
    #[cfg(not(windows))]
    {
        fs::rename(source, destination)
    }
}

async fn fetch_stable_manifest() -> Result<Value, UpdateError> {
    let url = url::Url::parse(STABLE_ENDPOINT)
        .map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    let response = secure_http_client()?
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| UpdateError::Updater(error.to_string()))?;
    validate_final_response(&response)?;
    if !response.status().is_success() {
        return Err(UpdateError::Updater(format!(
            "更新清单返回 HTTP {}",
            response.status()
        )));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if !is_manifest_json_content_type(content_type) {
        return Err(UpdateError::InvalidManifest(
            "更新源未返回 JSON，可能是错误页面或登录页".into(),
        ));
    }
    let bytes = read_response_limited(response, MAX_MANIFEST_BYTES as u64, None, |_| {}).await?;
    serde_json::from_slice(&bytes).map_err(UpdateError::Json)
}

fn is_manifest_json_content_type(content_type: &str) -> bool {
    let media_type = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media_type == "application/json"
        || media_type == "text/plain"
        || (media_type.starts_with("application/") && media_type.ends_with("+json"))
}

fn secure_http_client() -> Result<reqwest::Client, UpdateError> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !allowed_https_url(attempt.url()) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|error| UpdateError::Updater(error.to_string()))?;
    Ok(client)
}

fn allowed_https_url(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            ALLOWED_REDIRECT_HOSTS
                .iter()
                .any(|allowed| host.eq_ignore_ascii_case(allowed))
        })
}

fn validate_final_response(response: &reqwest::Response) -> Result<(), UpdateError> {
    if !allowed_https_url(response.url()) {
        return Err(UpdateError::InvalidManifest(format!(
            "更新响应跳转到不允许的域名：{}",
            response.url().host_str().unwrap_or("unknown")
        )));
    }
    Ok(())
}

fn validate_manifest(
    manifest: &StableManifest,
    target: &str,
    last_sequence: u64,
) -> Result<(), UpdateError> {
    if manifest.qtools.schema_version != 1 || manifest.qtools.channel != "stable" {
        return Err(UpdateError::InvalidManifest(
            "只接受 schema v1 的 stable 通道清单".into(),
        ));
    }
    if manifest.qtools.sequence == 0 || manifest.qtools.sequence < last_sequence {
        return Err(UpdateError::InvalidManifest(
            "更新清单序号低于已接受序号或无效".into(),
        ));
    }
    let version = semver::Version::parse(&manifest.version)
        .map_err(|error| UpdateError::InvalidManifest(error.to_string()))?;
    if !version.pre.is_empty() || !version.build.is_empty() {
        return Err(UpdateError::InvalidManifest(
            "stable 清单不能包含预发行或 build metadata 版本".into(),
        ));
    }
    if manifest
        .notes
        .as_ref()
        .is_some_and(|notes| notes.len() > 64 * 1024)
    {
        return Err(UpdateError::InvalidManifest("更新说明过长".into()));
    }
    let platform = manifest
        .platforms
        .get(target)
        .ok_or(UpdateError::UnsupportedDistribution)?;
    if platform.bytes == 0 || platform.bytes > MAX_PACKAGE_BYTES {
        return Err(UpdateError::PackageTooLarge);
    }
    if platform.signature.trim().is_empty() {
        return Err(UpdateError::InvalidManifest("更新签名缺失".into()));
    }
    if platform.sha256.len() != 64 || !platform.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(UpdateError::InvalidManifest("SHA256 格式无效".into()));
    }
    validate_release_url(
        &platform.url,
        &manifest.version,
        target_distribution(target)?,
    )?;
    Ok(())
}

fn manifest_fingerprint(raw_json: &Value) -> Result<String, UpdateError> {
    let mut canonical = raw_json.clone();
    canonical.sort_all_objects();
    Ok(sha256_hex(&serde_json::to_vec(&canonical)?))
}

fn manifest_fingerprint_path(profile: &Path, sequence: u64) -> PathBuf {
    profile
        .join("update-manifests")
        .join(format!("{sequence}.sha256"))
}

fn save_manifest_fingerprint(
    profile: &Path,
    sequence: u64,
    fingerprint: &str,
) -> Result<(), UpdateError> {
    let path = manifest_fingerprint_path(profile, sequence);
    match fs::read_to_string(&path) {
        Ok(saved) if saved == fingerprint => return Ok(()),
        Ok(_) => {
            return Err(UpdateError::InvalidManifest(
                "同序号更新清单内容冲突".into(),
            ))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    write_atomic(&path.with_extension("tmp"), &path, fingerprint.as_bytes())
}

/// A matching receipt is usable only after that sequence was committed by
/// installation AND the manifest version equals the running version. Legacy
/// integer-only state needs independently verified package evidence first.
fn repeated_manifest_fingerprint(
    raw_json: &Value,
    target: &str,
    last_sequence: u64,
    current_version: &str,
    profile: &Path,
) -> Result<Option<String>, UpdateError> {
    let manifest: StableManifest = serde_json::from_value(raw_json.clone())?;
    validate_manifest(&manifest, target, last_sequence)?;
    if manifest.qtools.sequence != last_sequence || manifest.version != current_version {
        return Err(UpdateError::InvalidManifest(
            "同序号清单与已安装版本不一致".into(),
        ));
    }
    let fingerprint = manifest_fingerprint(raw_json)?;
    match fs::read_to_string(manifest_fingerprint_path(profile, last_sequence)) {
        Ok(saved) if saved == fingerprint => Ok(None),
        Ok(_) => Err(UpdateError::InvalidManifest(
            "同序号更新清单内容冲突".into(),
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Some(fingerprint)),
        Err(error) => Err(error.into()),
    }
}

fn accept_legacy_manifest(
    profile: &Path,
    sequence: u64,
    fingerprint: &str,
    verify_package: impl FnOnce() -> Result<(), UpdateError>,
) -> Result<(), UpdateError> {
    verify_package()?;
    save_manifest_fingerprint(profile, sequence, fingerprint)
}

fn verify_installed_portable(package: &[u8], executable: &Path) -> Result<(), UpdateError> {
    let mut archive = ZipArchive::new(io::Cursor::new(package))?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(UpdateError::PackageTooLarge);
    }
    let mut found = false;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index)?;
        let name = item.name().replace('\\', "/");
        let path = Path::new(&name);
        validate_relative(path)?;
        if path.file_name() != Some(std::ffi::OsStr::new("qtools.exe")) {
            continue;
        }
        if found || item.is_dir() || item.size() > MAX_PACKAGE_BYTES {
            return Err(UpdateError::InvalidManifest("便携包程序条目无效".into()));
        }
        found = true;
        let installed = fs::read(executable)?;
        let mut candidate = Vec::new();
        (&mut item)
            .take(MAX_PACKAGE_BYTES + 1)
            .read_to_end(&mut candidate)?;
        if candidate.len() as u64 > MAX_PACKAGE_BYTES || candidate != installed {
            return Err(UpdateError::HashMismatch);
        }
    }
    if !found {
        return Err(UpdateError::InvalidManifest("便携包缺少 qtools.exe".into()));
    }
    Ok(())
}

fn target_distribution(target: &str) -> Result<DistributionKind, UpdateError> {
    match target {
        "windows-x86_64-nsis" => Ok(DistributionKind::Nsis),
        "windows-x86_64-portable" => Ok(DistributionKind::Portable),
        _ => Err(UpdateError::UnsupportedDistribution),
    }
}

fn validate_release_url(
    url: &url::Url,
    version: &str,
    distribution: DistributionKind,
) -> Result<(), UpdateError> {
    if url.scheme() != "https"
        || url.host_str() != Some("gitee.com")
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(UpdateError::InvalidManifest(
            "附件必须来自 HTTPS Gitee".into(),
        ));
    }
    let file = match distribution {
        DistributionKind::Nsis => format!("Qtools_{version}_x64-setup.exe"),
        DistributionKind::Portable => format!("Qtools-{version}-portable-win-x64.zip"),
        DistributionKind::Unknown => return Err(UpdateError::UnsupportedDistribution),
    };
    let expected = format!("/luoyu318/qtools/releases/download/v{version}/{file}");
    if url.path() != expected {
        return Err(UpdateError::InvalidManifest(
            "附件路径与版本/发行类型不一致".into(),
        ));
    }
    Ok(())
}

async fn read_response_limited(
    mut response: reqwest::Response,
    limit: u64,
    cancelled: Option<&AtomicBool>,
    mut on_progress: impl FnMut(u64),
) -> Result<Vec<u8>, UpdateError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit)
    {
        return Err(UpdateError::PackageTooLarge);
    }
    let capacity = response
        .content_length()
        .unwrap_or(0)
        .min(limit)
        .min(usize::MAX as u64) as usize;
    let mut output = Vec::with_capacity(capacity);
    loop {
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(UpdateError::Cancelled);
        }
        let Some(chunk) = response
            .chunk()
            .await
            .map_err(|error| UpdateError::Updater(error.to_string()))?
        else {
            break;
        };
        if output.len() as u64 + chunk.len() as u64 > limit {
            return Err(UpdateError::PackageTooLarge);
        }
        output.extend_from_slice(&chunk);
        on_progress(output.len() as u64);
    }
    Ok(output)
}

async fn download_package(
    url: &url::Url,
    expected_bytes: Option<u64>,
    cancelled: &AtomicBool,
    on_progress: impl FnMut(u64),
) -> Result<Vec<u8>, UpdateError> {
    if !allowed_https_url(url) {
        return Err(UpdateError::InsecureEndpoint);
    }
    let response = secure_http_client()?
        .get(url.clone())
        .header(
            reqwest::header::ACCEPT,
            "application/octet-stream, application/zip",
        )
        .send()
        .await
        .map_err(|error| UpdateError::Updater(error.to_string()))?;
    validate_final_response(&response)?;
    if !response.status().is_success() {
        return Err(UpdateError::Updater(format!(
            "更新附件返回 HTTP {}",
            response.status()
        )));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_PACKAGE_BYTES)
    {
        return Err(UpdateError::PackageTooLarge);
    }
    let bytes =
        read_response_limited(response, MAX_PACKAGE_BYTES, Some(cancelled), on_progress).await?;
    if expected_bytes.is_some_and(|expected| expected != bytes.len() as u64) {
        return Err(UpdateError::InvalidManifest(
            "更新附件大小与清单不一致".into(),
        ));
    }
    Ok(bytes)
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn write_atomic(partial: &Path, destination: &Path, bytes: &[u8]) -> Result<(), UpdateError> {
    if let Some(parent) = partial.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut output = File::create(partial)?;
    output.write_all(bytes)?;
    output.sync_all()?;
    replace_file(partial, destination)?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortableJournal {
    root: PathBuf,
    version: String,
    #[serde(default)]
    sequence: u64,
    helper_pid: u32,
    candidate_pid: Option<u32>,
    backup_directory: PathBuf,
    backup_database: PathBuf,
    profile_directory: PathBuf,
    managed_files: Vec<PathBuf>,
    existing_files: Vec<PathBuf>,
}

fn transaction_marker(root: &Path) -> PathBuf {
    root.join(PORTABLE_TRANSACTION_DIRECTORY)
}

fn transaction_directory(root: &Path) -> Result<Option<PathBuf>, String> {
    let transaction = transaction_marker(root);
    match fs::symlink_metadata(&transaction) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            Ok(Some(transaction))
        }
        Ok(_) => Err("便携更新事务路径不是普通目录".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("读取便携更新事务路径失败：{error}")),
    }
}

fn staging_directory(root: &Path) -> PathBuf {
    root.join(PORTABLE_STAGING_DIRECTORY)
}

fn write_marker(directory: &Path, name: &str, contents: &[u8]) -> io::Result<()> {
    let path = directory.join(name);
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    Ok(())
}

fn write_journal(directory: &Path, journal: &PortableJournal) -> io::Result<()> {
    let staging = directory.join("journal.json.tmp");
    let mut file = File::create(&staging)?;
    serde_json::to_writer_pretty(&mut file, journal).map_err(io::Error::other)?;
    file.sync_all()?;
    replace_file(&staging, &directory.join("journal.json"))
}

fn read_journal(directory: &Path) -> Result<PortableJournal, String> {
    let bytes = fs::read(directory.join("journal.json"))
        .map_err(|error| format!("读取便携更新事务失败：{error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("便携更新事务损坏：{error}"))
}

/// Resolve an interrupted portable transaction before opening the profile DB.
/// A candidate launched by the helper is allowed to continue only when its
/// environment matches the durable journal. Other launches wait until the
/// helper/candidate have stopped, then restore both executable and profile.
pub fn startup_preflight(exe_root: &Path) -> Result<(), String> {
    let root = fs::canonicalize(exe_root).map_err(|error| error.to_string())?;
    let cleanup = root.join(PORTABLE_CLEANUP_DIRECTORY);
    match fs::symlink_metadata(&cleanup) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            let _lease = acquire_exclusive_install_lease(&root)?;
            fs::remove_dir_all(cleanup).map_err(|error| error.to_string())?;
        }
        Ok(_) => return Err("便携更新清理路径不是普通目录".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("读取便携更新清理路径失败：{error}")),
    }
    let staging = staging_directory(&root);
    if let Some(transaction) = transaction_directory(&root)? {
        // Cleanup removes the backup before deleting the committed journal.
        // If a crash interrupts the final directory removal, COMMIT alone is
        // enough to safely finish cleanup.
        if transaction.join("COMMIT").is_file() && !transaction.join("journal.json").is_file() {
            let _lease = acquire_exclusive_install_lease(&root)?;
            let current = transaction_directory(&root)?
                .ok_or_else(|| "便携更新事务在清理前发生变化".to_string())?;
            if !current.join("COMMIT").is_file() || current.join("journal.json").exists() {
                return Err("便携更新事务在清理前发生变化".into());
            }
            fs::remove_dir_all(current).map_err(|error| error.to_string())?;
            return Ok(());
        }
        if !transaction.join("journal.json").is_file() {
            return Err("便携更新事务缺少恢复日志，已保留现场以避免数据丢失".into());
        }
        let mut journal = read_journal(&transaction)?;
        if transaction.join("COMMIT").is_file() {
            validate_committed_journal(&root, &transaction, &journal)?;
            let _lease = acquire_exclusive_install_lease(&root)?;
            // The transaction may have changed while this process waited for
            // the updater lease. Re-read and validate the durable record
            // under the lock before deleting any recovery data.
            let current = transaction_directory(&root)?
                .ok_or_else(|| "便携更新事务在清理前发生变化".to_string())?;
            if current != transaction || !current.join("COMMIT").is_file() {
                return Err("便携更新事务在清理前发生变化".into());
            }
            journal = read_journal(&current)?;
            validate_committed_journal(&root, &current, &journal)?;
            cleanup_committed_transaction(&current, &journal)?;
            return Ok(());
        }
        validate_journal(&root, &transaction, &journal)?;
        let candidate_transaction = std::env::var_os("QTOOLS_UPDATE_TRANSACTION")
            .map(PathBuf::from)
            .and_then(|path| fs::canonicalize(path).ok());
        if candidate_transaction.as_deref() == Some(transaction.as_path()) {
            let candidate_version = std::env::var("QTOOLS_UPDATE_VERSION").unwrap_or_default();
            if candidate_version != journal.version {
                return Err("便携更新辅助进程未能完成启动握手".into());
            }
            // Do not continue startup until the helper durably recorded this
            // candidate PID. This closes the small crash window between spawn
            // and the journal update; recovery must never miss a live process.
            let started = SystemTime::now();
            loop {
                journal = read_journal(&transaction)?;
                if journal.candidate_pid == Some(std::process::id()) {
                    break;
                }
                if !process_is_running(journal.helper_pid)?
                    || started.elapsed().unwrap_or_default() >= PORTABLE_STARTUP_TIMEOUT
                {
                    return Err("便携更新辅助进程未能记录新版本进程".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            validate_journal(&root, &transaction, &journal)?;
            if !process_is_running(journal.helper_pid)? {
                return Err("便携更新辅助进程未能完成启动握手".into());
            }
            return Ok(());
        }
        if process_is_running(journal.helper_pid)?
            || journal
                .candidate_pid
                .is_some_and(|pid| process_is_running(pid).unwrap_or(true))
        {
            return Err("便携更新正在执行，请稍后重新启动 Qtools".into());
        }
        let _lease = acquire_exclusive_install_lease(&root)?;
        let current = transaction_directory(&root)?
            .ok_or_else(|| "便携更新事务在恢复前发生变化".to_string())?;
        if current != transaction || current.join("COMMIT").exists() {
            return Err("便携更新事务在恢复前发生变化".into());
        }
        journal = read_journal(&current)?;
        validate_journal(&root, &current, &journal)?;
        if process_is_running(journal.helper_pid)?
            || journal
                .candidate_pid
                .is_some_and(|pid| process_is_running(pid).unwrap_or(true))
        {
            return Err("便携更新正在执行，请稍后重新启动 Qtools".into());
        }
        rollback_portable_transaction(&current, &journal)?;
        return Ok(());
    }
    match fs::symlink_metadata(&staging) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            // The helper does not touch live files until it atomically moves
            // this fully prepared directory to the transaction marker. A stale
            // staging directory is therefore safe to remove after obtaining
            // the exclusive lease (which also proves no helper is still using
            // it).
            let _lease = acquire_exclusive_install_lease(&root)?;
            if transaction_directory(&root)?.is_some() {
                return Err("便携更新事务在清理暂存目录前发生变化".into());
            }
            match fs::symlink_metadata(&staging) {
                Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
                    fs::remove_dir_all(staging).map_err(|error| error.to_string())?;
                }
                Ok(_) => return Err("便携更新暂存路径不是普通目录".into()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("读取便携更新暂存路径失败：{error}")),
            }
        }
        Ok(_) => return Err("便携更新暂存路径不是普通目录".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("读取便携更新暂存路径失败：{error}")),
    }
    Ok(())
}

fn validate_journal(
    root: &Path,
    transaction: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    validate_journal_fields(root, transaction, journal)?;
    let expected_backup_db = journal.backup_directory.join("qtools.db");
    if fs::canonicalize(&expected_backup_db).ok().as_deref()
        != Some(journal.backup_database.as_path())
        || !journal.backup_database.is_file()
    {
        return Err("便携更新事务中的备份或用户数据路径无效".into());
    }
    Ok(())
}

/// A committed transaction can be left between backup deletion and journal
/// cleanup. In that state the backup database is intentionally absent, but
/// the journal still needs the same path and file-list validation before the
/// remaining transaction directory is removed.
fn validate_committed_journal(
    root: &Path,
    transaction: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    validate_journal_fields(root, transaction, journal)
}

fn validate_journal_fields(
    root: &Path,
    transaction: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    if fs::canonicalize(&journal.root).ok().as_deref() != Some(root) {
        return Err("便携更新事务目录与安装目录不匹配".into());
    }
    validate_backup_cleanup_target(journal)?;
    let expected_transaction = transaction_marker(root);
    let expected_staging = staging_directory(root);
    let transaction_metadata = fs::symlink_metadata(transaction)
        .map_err(|error| format!("读取便携更新事务目录失败：{error}"))?;
    if !transaction_metadata.is_dir() || transaction_metadata.file_type().is_symlink() {
        return Err("便携更新事务路径不是普通目录".into());
    }
    let canonical_transaction = fs::canonicalize(transaction)
        .map_err(|error| format!("检查便携更新事务目录失败：{error}"))?;
    let canonical_expected = fs::canonicalize(&expected_transaction).ok();
    let canonical_staging = fs::canonicalize(&expected_staging).ok();
    if (Some(&canonical_transaction) != canonical_expected.as_ref()
        && Some(&canonical_transaction) != canonical_staging.as_ref())
        || journal.managed_files.is_empty()
        || semver::Version::parse(&journal.version).is_err()
    {
        return Err("便携更新事务文件清单无效".into());
    }
    let mut managed = HashSet::new();
    for relative in &journal.managed_files {
        validate_relative(relative).map_err(|error| error.to_string())?;
        if relative == Path::new("qtools-update.exe") || !managed.insert(relative.clone()) {
            return Err("便携更新事务文件清单存在重复项或包含更新器".into());
        }
    }
    let mut existing = HashSet::new();
    for relative in &journal.existing_files {
        if !managed.contains(relative) || !existing.insert(relative.clone()) {
            return Err("便携更新事务中的原有文件清单无效".into());
        }
    }
    Ok(())
}

fn validate_backup_cleanup_target(journal: &PortableJournal) -> Result<(), String> {
    let backup = &journal.backup_directory;
    let profile = &journal.profile_directory;
    if !backup.is_absolute()
        || !journal.backup_database.is_absolute()
        || !profile.is_absolute()
        || fs::canonicalize(profile).ok().as_deref() != Some(profile.as_path())
        || !profile.is_dir()
        || !backup
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("update-transaction-"))
        || profile == backup
        || profile.starts_with(backup)
        || ["plugins", "plugin-data", "plugin-host"]
            .iter()
            .map(|name| profile.join(name))
            .any(|protected| backup.starts_with(protected))
    {
        return Err("便携更新事务中的备份或用户数据路径无效".into());
    }
    let parent = backup
        .parent()
        .ok_or_else(|| "便携更新事务备份目录无效".to_string())?;
    if fs::canonicalize(parent).ok().as_deref() != Some(parent) {
        return Err("便携更新事务备份目录父路径无效".into());
    }
    match fs::symlink_metadata(backup) {
        Ok(metadata)
            if metadata.is_dir()
                && !metadata.file_type().is_symlink()
                && fs::canonicalize(backup).ok().as_deref() == Some(backup.as_path()) => {}
        Ok(_) => return Err("便携更新事务备份路径不是普通目录".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("检查便携更新事务备份失败：{error}")),
    }
    Ok(())
}

/// Verify every existing parent component under the install root without
/// following links. A malicious or accidental junction in the install tree
/// must never redirect a managed-file replacement outside the installation.
fn validate_live_destination(root: &Path, relative: &Path) -> Result<bool, String> {
    validate_relative(relative).map_err(|error| error.to_string())?;
    let components: Vec<_> = relative.components().collect();
    if components.is_empty() {
        return Err("便携更新目标路径为空".into());
    }
    let mut current = root.to_owned();
    for (index, component) in components.iter().enumerate() {
        current.push(component.as_os_str());
        let is_leaf = index + 1 == components.len();
        match fs::symlink_metadata(&current) {
            Ok(metadata) if is_leaf => {
                if metadata.is_file() || metadata.file_type().is_symlink() {
                    return Ok(true);
                }
                return Err(format!("便携更新目标不是文件：{}", relative.display()));
            }
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(format!(
                    "便携更新目标父目录不能是符号链接：{}",
                    relative.display()
                ));
            }
            Ok(metadata) if metadata.is_dir() => {}
            Ok(_) => {
                return Err(format!(
                    "便携更新目标父路径不是目录：{}",
                    relative.display()
                ));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(format!("检查便携更新目标失败：{error}")),
        }
    }
    Ok(false)
}

/// Called after the new executable has opened and validated its database and
/// plugin host. It blocks startup until the helper durably commits the update.
pub fn complete_portable_startup<R: tauri::Runtime>(
    app: &AppHandle<R>,
    exe_root: &Path,
    version: &str,
) -> Result<(), String> {
    let Some(raw_transaction) = std::env::var_os("QTOOLS_UPDATE_TRANSACTION") else {
        return Ok(());
    };
    let root = fs::canonicalize(exe_root).map_err(|error| error.to_string())?;
    let transaction = fs::canonicalize(PathBuf::from(raw_transaction))
        .map_err(|error| format!("便携更新事务路径无效：{error}"))?;
    if transaction_directory(&root)?.as_deref() != Some(transaction.as_path()) {
        return Err("便携更新事务路径与安装目录不匹配".into());
    }
    let journal = read_journal(&transaction)?;
    if journal.version != version
        || std::env::var("QTOOLS_UPDATE_VERSION").ok().as_deref() != Some(version)
    {
        return Err("新版本与便携更新事务目标不一致".into());
    }
    write_marker(
        &transaction,
        "READY",
        format!("{}\n{}\n", version, std::process::id()).as_bytes(),
    )
    .map_err(|error| format!("写入便携更新就绪标记失败：{error}"))?;
    let started = SystemTime::now();
    loop {
        if transaction.join("COMMIT").is_file() {
            write_marker(&transaction, "COMMIT_ACK", version.as_bytes())
                .map_err(|error| format!("确认便携更新提交失败：{error}"))?;
            let _ = app.emit(
                "update-status",
                serde_json::json!({"state":"completed","currentVersion":version}),
            );
            return Ok(());
        }
        if !process_is_running(journal.helper_pid)? {
            return Err("便携更新辅助进程在提交前退出".into());
        }
        if started.elapsed().unwrap_or_default() >= PORTABLE_STARTUP_TIMEOUT {
            return Err("等待便携更新确认超时".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// Entry point used only by qtools-update.exe. All package bytes and the exact
/// managed-file set are verified before any live file is changed.
#[allow(clippy::too_many_arguments)]
pub fn run_portable_helper(
    root: &Path,
    package: &Path,
    expected_bytes: u64,
    expected_sha256: &str,
    version: &str,
    sequence: u64,
    wait_pid: u32,
    launch: &Path,
    backup_directory: &Path,
    profile_directory: &Path,
    managed_files: &[PathBuf],
) -> Result<(), String> {
    wait_for_process(wait_pid, PORTABLE_STARTUP_TIMEOUT)?;
    let root = fs::canonicalize(root).map_err(|error| error.to_string())?;
    let package = fs::canonicalize(package).map_err(|error| error.to_string())?;
    let launch = fs::canonicalize(launch).map_err(|error| error.to_string())?;
    let backup_directory = fs::canonicalize(backup_directory).map_err(|error| error.to_string())?;
    let profile_directory =
        fs::canonicalize(profile_directory).map_err(|error| error.to_string())?;
    let backup_database = fs::canonicalize(backup_directory.join("qtools.db"))
        .map_err(|error| format!("备份数据库不存在：{error}"))?;
    if launch.parent() != Some(root.as_path()) || !backup_database.is_file() {
        return Err("便携更新参数中的安装目录或备份路径无效".into());
    }
    semver::Version::parse(version).map_err(|error| format!("更新版本号无效：{error}"))?;
    if sequence == 0 {
        return Err("更新清单序号无效".into());
    }
    let package_bytes = fs::read(&package).map_err(|error| error.to_string())?;
    if package_bytes.len() as u64 != expected_bytes
        || sha256_hex(&package_bytes) != expected_sha256.to_ascii_lowercase()
    {
        return Err(UpdateError::HashMismatch.to_string());
    }
    if transaction_directory(&root)?.is_some() {
        return Err("已有便携更新事务需要先恢复".into());
    }
    let staging = staging_directory(&root);
    let cleanup = root.join(PORTABLE_CLEANUP_DIRECTORY);
    if fs::symlink_metadata(&staging).is_ok() {
        return Err("已有便携更新暂存目录需要先清理".into());
    }
    if managed_files.is_empty() {
        return Err("便携更新文件清单为空".into());
    }
    let mut unique = HashSet::new();
    for relative in managed_files {
        validate_relative(relative).map_err(|error| error.to_string())?;
        if !unique.insert(relative.clone()) || relative == Path::new("qtools-update.exe") {
            return Err("便携更新文件清单存在重复项或包含正在运行的更新器".into());
        }
    }
    let _lease = acquire_exclusive_install_lease(&root)?;
    // The filesystem checks above are only an early diagnostic. Another
    // updater may have created a marker while this process waited for the
    // install lock, so inspect all reserved paths again while holding it.
    if transaction_directory(&root)?.is_some() {
        return Err("已有便携更新事务需要先恢复".into());
    }
    for (path, label) in [
        (staging.as_path(), "便携更新暂存目录"),
        (cleanup.as_path(), "便携更新清理目录"),
    ] {
        match fs::symlink_metadata(path) {
            Ok(_) => return Err(format!("已有{label}需要先清理")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("检查{label}失败：{error}")),
        }
    }
    let transaction = transaction_marker(&root);
    fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let prepared = (|| -> Result<(PortableJournal, PathBuf), String> {
        let extracted = staging.join("new");
        fs::create_dir(&extracted).map_err(|error| error.to_string())?;
        extract_zip_safe(&package, &extracted).map_err(|error| error.to_string())?;
        let source_root = find_archive_root(&extracted).map_err(|error| error.to_string())?;
        let source_relative = source_root
            .strip_prefix(&staging)
            .map_err(|error| error.to_string())?
            .to_owned();
        let mut existing_files = Vec::new();
        for relative in managed_files {
            if !source_root.join(relative).is_file() {
                return Err(format!("便携包缺少托管文件：{}", relative.display()));
            }
            if validate_live_destination(&root, relative)? {
                existing_files.push(relative.clone());
            }
        }
        let journal = PortableJournal {
            root: root.clone(),
            version: version.to_owned(),
            sequence,
            helper_pid: std::process::id(),
            candidate_pid: None,
            backup_directory,
            backup_database,
            profile_directory,
            managed_files: managed_files.to_vec(),
            existing_files,
        };
        validate_journal(&root, &staging, &journal)?;
        write_journal(&staging, &journal).map_err(|error| error.to_string())?;
        Ok((journal, source_relative))
    })();
    let (mut journal, source_relative) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(error);
        }
    };
    if let Err(error) = fs::rename(&staging, &transaction) {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("无法启用便携更新事务：{error}"));
    }
    let source_root = transaction.join(source_relative);
    if let Err(error) = replace_managed_files(&transaction, &source_root, &root, &journal) {
        return match rollback_portable_transaction(&transaction, &journal) {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(format!("{error}；自动恢复也失败：{rollback_error}")),
        };
    }
    if let Err(error) = write_marker(&transaction, "APPLIED", version.as_bytes()) {
        let message = format!("写入便携更新完成标记失败：{error}");
        return match rollback_portable_transaction(&transaction, &journal) {
            Ok(()) => Err(message),
            Err(rollback_error) => Err(format!("{message}；自动恢复也失败：{rollback_error}")),
        };
    }
    // The new process acquires the shared lease before startup. Keep the
    // journal as an interlock while briefly releasing the exclusive file lock.
    drop(_lease);
    let mut child = match std::process::Command::new(&launch)
        .current_dir(&root)
        .env("QTOOLS_UPDATE_TRANSACTION", &transaction)
        .env("QTOOLS_UPDATE_VERSION", version)
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let _lease = acquire_exclusive_install_lease(&root)?;
            rollback_portable_transaction(&transaction, &journal)?;
            return Err(format!("启动更新后程序失败：{error}"));
        }
    };
    journal.candidate_pid = Some(child.id());
    if let Err(error) = write_journal(&transaction, &journal) {
        let _ = child.kill();
        let _ = child.wait();
        let _lease = acquire_exclusive_install_lease(&root)?;
        rollback_portable_transaction(&transaction, &journal)?;
        return Err(format!("写入待启动进程日志失败：{error}"));
    }
    let started = SystemTime::now();
    loop {
        if transaction.join("READY").is_file() {
            let ready = fs::read_to_string(transaction.join("READY")).unwrap_or_default();
            let mut lines = ready.lines();
            if lines.next() != Some(version)
                || lines.next().and_then(|pid| pid.parse::<u32>().ok()) != Some(child.id())
            {
                break;
            }
            if write_marker(&transaction, "COMMIT", version.as_bytes()).is_ok() {
                let commit_started = SystemTime::now();
                while !transaction.join("COMMIT_ACK").is_file()
                    && commit_started.elapsed().unwrap_or_default()
                        < std::time::Duration::from_secs(10)
                {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                if transaction.join("COMMIT_ACK").is_file() {
                    cleanup_committed_transaction(&transaction, &journal)?;
                    return Ok(());
                }
                // The durable COMMIT still permits recovery on the next
                // launch; don't roll back a version that passed health checks.
                return Ok(());
            }
            break;
        }
        if let Ok(Some(_status)) = child.try_wait() {
            break;
        }
        if started.elapsed().unwrap_or_default() >= PORTABLE_STARTUP_TIMEOUT {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
    let _lease = acquire_exclusive_install_lease(&root)?;
    rollback_portable_transaction(&transaction, &journal)?;
    Err("更新后程序未能通过启动自检，已恢复到原版本".into())
}

fn replace_managed_files(
    transaction: &Path,
    source_root: &Path,
    root: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    let old_root = transaction.join("old");
    fs::create_dir_all(&old_root).map_err(|error| error.to_string())?;
    for relative in &journal.managed_files {
        let source = source_root.join(relative);
        let destination = root.join(relative);
        let old = old_root.join(relative);
        let destination_exists = validate_live_destination(root, relative)?;
        if destination_exists != journal.existing_files.contains(relative) {
            return Err(format!(
                "便携更新目标在准备期间发生变化：{}",
                relative.display()
            ));
        }
        if journal.existing_files.contains(relative) {
            if let Some(parent) = old.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::rename(&destination, &old).map_err(|error| error.to_string())?;
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::rename(&source, &destination).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn rollback_portable_transaction(
    transaction: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    let root = &journal.root;
    let old_root = transaction.join("old");
    for relative in &journal.managed_files {
        let destination = root.join(relative);
        let old = old_root.join(relative);
        if old.is_file() {
            validate_live_destination(root, relative)?;
            if destination.exists() {
                fs::remove_file(&destination).map_err(|error| error.to_string())?;
            }
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::rename(&old, &destination).map_err(|error| error.to_string())?;
        } else if !journal.existing_files.contains(relative) && destination.is_file() {
            validate_live_destination(root, relative)?;
            fs::remove_file(&destination).map_err(|error| error.to_string())?;
        }
    }
    // The candidate can only start after APPLIED is durable. Before that point
    // the profile has not been opened by the new build, so restoring the
    // snapshot could unnecessarily discard external profile writes.
    if transaction.join("APPLIED").is_file() {
        restore_profile_backup(journal).map_err(|error| format!("恢复用户数据失败：{error}"))?;
    }
    fs::remove_dir_all(transaction).map_err(|error| format!("清理便携更新事务失败：{error}"))?;
    match fs::remove_dir_all(&journal.backup_directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("清理恢复备份失败：{error}")),
    }
    Ok(())
}

fn cleanup_committed_transaction(
    transaction: &Path,
    journal: &PortableJournal,
) -> Result<(), String> {
    validate_committed_journal(&journal.root, transaction, journal)?;
    validate_backup_cleanup_target(journal)?;
    commit_sequence(&journal.profile_directory, journal.sequence)
        .map_err(|error| format!("保存已完成更新序号失败：{error}"))?;
    // Keep the COMMIT journal in place while deleting the backup. Once that
    // succeeds, atomically rename to a cleanup tombstone so an interrupted
    // recursive delete can never leave an unmarked transaction directory.
    match fs::remove_dir_all(&journal.backup_directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("清理更新备份失败：{error}")),
    }
    let cleanup = transaction
        .parent()
        .ok_or_else(|| "无法确定便携更新清理目录".to_string())?
        .join(PORTABLE_CLEANUP_DIRECTORY);
    fs::rename(transaction, &cleanup).map_err(|error| error.to_string())?;
    fs::remove_dir_all(cleanup).map_err(|error| error.to_string())
}

fn restore_profile_backup(journal: &PortableJournal) -> Result<(), String> {
    restore_profile_snapshot(
        &journal.profile_directory,
        &journal.backup_directory,
        &journal.backup_database,
    )
}

fn restore_profile_snapshot(
    profile: &Path,
    backup_directory: &Path,
    backup_database: &Path,
) -> Result<(), String> {
    fs::create_dir_all(profile)
        .map_err(|error| format!("创建用户数据目录 {} 失败：{error}", profile.display()))?;
    for suffix in ["-wal", "-shm"] {
        let sidecar = profile.join(format!("qtools.db{suffix}"));
        match fs::remove_file(sidecar) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("删除数据库临时文件失败：{error}")),
        }
    }
    let db_temporary = profile.join("qtools.db.update-restore");
    fs::copy(backup_database, &db_temporary)
        .map_err(|error| format!("复制数据库备份到恢复暂存文件失败：{error}"))?;
    OpenOptions::new()
        .write(true)
        .open(&db_temporary)
        .and_then(|file| file.sync_all())
        .map_err(|error| format!("同步数据库恢复暂存文件失败：{error}"))?;
    replace_file(&db_temporary, &profile.join("qtools.db"))
        .map_err(|error| format!("替换用户数据库失败：{error}"))?;
    for name in ["plugins", "plugin-data", "plugin-host"] {
        let source = backup_directory.join(name);
        let destination = profile.join(name);
        if destination.exists() {
            fs::remove_dir_all(&destination).map_err(|error| {
                format!("清理用户数据目录 {} 失败：{error}", destination.display())
            })?;
        }
        if source.is_dir() {
            copy_tree_without_links(&source, &destination).map_err(|error| {
                format!(
                    "恢复用户数据目录 {} 到 {} 失败：{error}",
                    source.display(),
                    destination.display()
                )
            })?;
        }
    }
    Ok(())
}

fn copy_tree_without_links(source: &Path, destination: &Path) -> io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let metadata = fs::symlink_metadata(&source_path)?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        let destination_path = destination.join(entry.file_name());
        if metadata.is_dir() {
            copy_tree_without_links(&source_path, &destination_path)?;
        } else if metadata.is_file() {
            fs::copy(source_path, destination_path)?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn process_is_running(pid: u32) -> Result<bool, String> {
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    unsafe {
        let handle = match OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            Ok(handle) => handle,
            Err(_) if GetLastError() == ERROR_INVALID_PARAMETER => return Ok(false),
            Err(error) => return Err(format!("检查更新进程失败：{error}")),
        };
        let result = WaitForSingleObject(handle, 0);
        let _ = CloseHandle(handle);
        if result == WAIT_TIMEOUT {
            Ok(true)
        } else if result == WAIT_OBJECT_0 {
            Ok(false)
        } else {
            Err("检查更新进程状态失败".into())
        }
    }
}

#[cfg(not(windows))]
fn process_is_running(_pid: u32) -> Result<bool, String> {
    Ok(false)
}

fn wait_for_process(pid: u32, timeout: std::time::Duration) -> Result<(), String> {
    let started = SystemTime::now();
    while process_is_running(pid)? {
        if started.elapsed().unwrap_or_default() >= timeout {
            return Err("等待原版 Qtools 退出超时，更新未开始".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_discards_stale_progress_and_verification_ends_cancellation() {
        let service = UpdateService::new(UpdateConfig {
            current_version: "0.7.4".into(),
            distribution: DistributionKind::Portable,
            profile_directory: PathBuf::new(),
            cache_directory: PathBuf::new(),
            executable: PathBuf::new(),
            development: false,
        });
        service.set_snapshot(UpdateStatus::Available, None);
        let first = service.begin_download().unwrap();
        assert!(service.record_download(&first, 10, false));
        assert!(matches!(
            service.cancel_download().state,
            UpdateStatus::Cancelled
        ));
        let retry = service.begin_download().unwrap();
        assert!(!service.record_download(&first, 20, false));
        assert!(!service.record_download(&first, 30, true));
        assert_eq!(service.snapshot().downloaded_bytes, Some(0));
        assert!(service.record_download(&retry, 30, true));
        assert_eq!(service.snapshot().downloaded_bytes, Some(30));
        assert!(matches!(
            service.cancel_download().state,
            UpdateStatus::Verifying
        ));
        assert!(!retry.load(Ordering::SeqCst));
    }

    #[test]
    fn reports_only_accepted_update_bytes() {
        let response = || reqwest::Response::from(tauri::http::Response::new(vec![1_u8, 2, 3]));
        let mut progress = Vec::new();
        tauri::async_runtime::block_on(async {
            let result = read_response_limited(response(), 3, None, |n| progress.push(n)).await;
            assert_eq!(result.unwrap(), vec![1, 2, 3]);
            assert_eq!(progress.last(), Some(&3));
            progress.clear();
            let result = read_response_limited(response(), 2, None, |n| progress.push(n)).await;
            assert!(matches!(result, Err(UpdateError::PackageTooLarge)));
            let cancelled = AtomicBool::new(true);
            let result =
                read_response_limited(response(), 3, Some(&cancelled), |n| progress.push(n)).await;
            assert!(matches!(result, Err(UpdateError::Cancelled)));
            assert!(progress.is_empty());
        });
    }

    #[test]
    fn accepts_gitee_raw_plain_text_manifest_content_type() {
        assert!(is_manifest_json_content_type("text/plain; charset=utf-8"));
        assert!(is_manifest_json_content_type("application/json"));
        assert!(is_manifest_json_content_type("application/vnd.qtools+json"));
        assert!(!is_manifest_json_content_type("text/html; charset=utf-8"));
        assert!(!is_manifest_json_content_type("application/octet-stream"));
        assert!(!is_manifest_json_content_type(""));
    }

    fn fixture_journal(
        root: &Path,
        transaction: &Path,
        backup: &Path,
        profile: &Path,
        managed_files: Vec<PathBuf>,
        existing_files: Vec<PathBuf>,
    ) -> PortableJournal {
        fs::create_dir_all(transaction).unwrap();
        fs::create_dir_all(backup).unwrap();
        fs::create_dir_all(profile).unwrap();
        fs::write(backup.join("qtools.db"), b"database before update").unwrap();
        PortableJournal {
            root: fs::canonicalize(root).unwrap(),
            version: "0.4.2".into(),
            sequence: 0,
            helper_pid: u32::MAX,
            candidate_pid: None,
            backup_directory: fs::canonicalize(backup).unwrap(),
            backup_database: fs::canonicalize(backup.join("qtools.db")).unwrap(),
            profile_directory: fs::canonicalize(profile).unwrap(),
            managed_files,
            existing_files,
        }
    }

    #[test]
    fn rejects_zip_traversal() {
        assert!(validate_relative(Path::new("../qtools.exe")).is_err());
        assert!(validate_relative(Path::new("C:/qtools.exe")).is_err());
    }

    #[test]
    fn safe_version_removes_path_separators() {
        assert_eq!(safe_version("1.0.0/windows\\test"), "1.0.0_windows_test");
    }

    #[test]
    fn repeated_manifest_checks_do_not_consume_sequence() {
        let manifest: StableManifest = serde_json::from_value(serde_json::json!({
            "version": "0.4.2",
            "notes": "test",
            "qtools": {"schemaVersion": 1, "channel": "stable", "sequence": 3},
            "platforms": {
                "windows-x86_64-nsis": {
                    "url": "https://gitee.com/luoyu318/qtools/releases/download/v0.4.2/Qtools_0.4.2_x64-setup.exe",
                    "signature": "signed payload",
                    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                    "bytes": 1024
                }
            }
        }))
        .unwrap();

        validate_manifest(&manifest, "windows-x86_64-nsis", 0).unwrap();
        // A check does not persist its sequence: until install commit, the
        // next check sees the same previously accepted local sequence.
        validate_manifest(&manifest, "windows-x86_64-nsis", 0).unwrap();
    }

    fn installed_manifest(target: &str) -> Value {
        let distribution = target_distribution(target).unwrap();
        let file = match distribution {
            DistributionKind::Portable => "Qtools-0.8.1-portable-win-x64.zip",
            _ => "Qtools_0.8.1_x64-setup.exe",
        };
        serde_json::json!({
            "version": "0.8.1", "notes": "release notes",
            "qtools": {"schemaVersion": 1, "channel": "stable", "sequence": 7},
            "platforms": {target: {
                "url": format!("https://gitee.com/luoyu318/qtools/releases/download/v0.8.1/{file}"),
                "signature": "package signature", "bytes": 1024,
                "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            }}
        })
    }

    #[test]
    fn installed_manifest_is_repeatable_after_restart_without_consuming_sequence() {
        for target in ["windows-x86_64-portable", "windows-x86_64-nsis"] {
            let profile = tempfile::tempdir().unwrap();
            let raw = installed_manifest(target);
            // Verified download alone must not advance the acceptance floor.
            save_manifest_fingerprint(profile.path(), 7, &manifest_fingerprint(&raw).unwrap())
                .unwrap();
            assert_eq!(read_sequence(profile.path()).unwrap(), 0);
            write_sequence(profile.path(), 7).unwrap();
            for _ in 0..3 {
                assert_eq!(
                    repeated_manifest_fingerprint(&raw, target, 7, "0.8.1", profile.path())
                        .unwrap(),
                    None
                );
                assert_eq!(
                    fs::read_to_string(profile.path().join("update-sequence")).unwrap(),
                    "7\n"
                );
            }
        }
    }

    #[test]
    fn integer_only_081_state_requires_verified_legacy_evidence() {
        let profile = tempfile::tempdir().unwrap();
        let target = "windows-x86_64-portable";
        let raw = installed_manifest(target);
        fs::write(profile.path().join("update-sequence"), b"7\r\n").unwrap();
        let fingerprint = repeated_manifest_fingerprint(
            &raw,
            target,
            read_sequence(profile.path()).unwrap(),
            "0.8.1",
            profile.path(),
        )
        .unwrap()
        .unwrap();
        // Signature/verification failure must never bootstrap a trusted receipt.
        let result = accept_legacy_manifest(profile.path(), 7, &fingerprint, || {
            Err(UpdateError::Updater("invalid signature".into()))
        });
        assert!(matches!(result, Err(UpdateError::Updater(_))));
        assert!(!manifest_fingerprint_path(profile.path(), 7).exists());
        accept_legacy_manifest(profile.path(), 7, &fingerprint, || Ok(())).unwrap();
        assert_eq!(
            repeated_manifest_fingerprint(&raw, target, 7, "0.8.1", profile.path()).unwrap(),
            None
        );
        assert_eq!(
            fs::read(profile.path().join("update-sequence")).unwrap(),
            b"7\r\n"
        );
    }

    #[test]
    fn legacy_bootstrap_checks_real_signature_payload_and_signed_version() {
        // An independent disposable test key signed the four bytes `test`
        // with --app-version 0.8.1. Its private key was discarded.
        let fixture: Value =
            serde_json::from_str(include_str!("../test-fixtures/update-signature.json")).unwrap();
        for case in [
            "valid",
            "bad signature",
            "bad payload",
            "wrong signed version",
        ] {
            let profile = tempfile::tempdir().unwrap();
            let target = "windows-x86_64-nsis";
            let mut raw = installed_manifest(target);
            raw["platforms"][target]["signature"] = fixture["signature"].clone();
            let version = if case == "wrong signed version" {
                "0.8.2"
            } else {
                "0.8.1"
            };
            raw["version"] = serde_json::json!(version);
            raw["platforms"][target]["url"] = serde_json::json!(format!(
                "https://gitee.com/luoyu318/qtools/releases/download/v{version}/Qtools_{version}_x64-setup.exe"
            ));
            if case == "bad signature" {
                raw["platforms"][target]["signature"] = serde_json::json!("invalid signature");
            }
            let mut context = tauri::test::mock_context(tauri::test::noop_assets());
            context.package_info_mut().version = version.parse().unwrap();
            context.config_mut().plugins.0.insert(
                "updater".into(),
                serde_json::json!({"endpoints": [STABLE_ENDPOINT], "pubkey": fixture["publicKey"]}),
            );
            let app = tauri::test::mock_builder()
                .plugin(
                    tauri_plugin_updater::Builder::new()
                        .pubkey(fixture["publicKey"].as_str().unwrap())
                        .build(),
                )
                .build(context)
                .unwrap();
            let updater = app
                .updater_builder()
                .pubkey(fixture["publicKey"].as_str().unwrap())
                .target(target)
                .version_comparator(|current, release| current == release.version)
                .build()
                .unwrap();
            let fingerprint =
                repeated_manifest_fingerprint(&raw, target, 7, version, profile.path())
                    .unwrap()
                    .unwrap();
            let result = accept_legacy_manifest(profile.path(), 7, &fingerprint, || {
                let update = updater
                    .restore_update(raw.clone())
                    .map_err(|error| UpdateError::Updater(error.to_string()))?
                    .unwrap();
                let payload: &[u8] = if case == "bad payload" {
                    b"tampered"
                } else {
                    b"test"
                };
                update
                    .verify(payload)
                    .map_err(|error| UpdateError::Updater(error.to_string()))
            });
            assert_eq!(result.is_ok(), case == "valid", "{case}: {result:?}");
            assert_eq!(
                manifest_fingerprint_path(profile.path(), 7).exists(),
                case == "valid"
            );
            assert_eq!(read_sequence(profile.path()).unwrap(), 0);
        }
    }

    #[test]
    fn same_sequence_rejects_changed_content_and_wrong_installed_version() {
        let profile = tempfile::tempdir().unwrap();
        let target = "windows-x86_64-portable";
        let raw = installed_manifest(target);
        save_manifest_fingerprint(profile.path(), 7, &manifest_fingerprint(&raw).unwrap()).unwrap();
        for field in ["url", "signature", "sha256", "bytes"] {
            let mut changed = raw.clone();
            changed["platforms"][target][field] = match field {
                "bytes" => serde_json::json!(2048),
                "sha256" => serde_json::json!("f".repeat(64)),
                "url" => serde_json::json!(format!(
                    "{}?changed=1",
                    raw["platforms"][target][field].as_str().unwrap()
                )),
                _ => serde_json::json!("different signature"),
            };
            assert!(
                repeated_manifest_fingerprint(&changed, target, 7, "0.8.1", profile.path())
                    .is_err(),
                "{field}"
            );
        }
        let mut changed = raw.clone();
        changed["notes"] = serde_json::json!("changed notes");
        assert!(
            repeated_manifest_fingerprint(&changed, target, 7, "0.8.1", profile.path()).is_err()
        );
        assert!(save_manifest_fingerprint(
            profile.path(),
            7,
            &manifest_fingerprint(&changed).unwrap()
        )
        .is_err());
        for current in ["0.8.0", "0.8.2"] {
            assert!(
                repeated_manifest_fingerprint(&raw, target, 7, current, profile.path()).is_err()
            );
        }
        let legacy = tempfile::tempdir().unwrap();
        assert!(repeated_manifest_fingerprint(&raw, target, 7, "0.8.0", legacy.path()).is_err());
    }

    #[test]
    fn manifest_validation_keeps_rollback_zero_and_signature_guards() {
        let target = "windows-x86_64-portable";
        let mut raw = installed_manifest(target);
        for sequence in [0, 6, 8] {
            raw["qtools"]["sequence"] = serde_json::json!(sequence);
            let manifest = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(
                validate_manifest(&manifest, target, 7).is_ok(),
                sequence == 8
            );
        }
        raw["platforms"][target]["signature"] = serde_json::json!("");
        assert!(validate_manifest(&serde_json::from_value(raw).unwrap(), target, 7).is_err());
    }

    #[test]
    fn fingerprints_ignore_json_key_order_but_include_other_platforms() {
        let raw = installed_manifest("windows-x86_64-portable");
        let reordered: Value =
            serde_json::from_str(&serde_json::to_string_pretty(&raw).unwrap()).unwrap();
        assert_eq!(
            manifest_fingerprint(&raw).unwrap(),
            manifest_fingerprint(&reordered).unwrap()
        );
        let mut changed = raw.clone();
        changed["platforms"]["windows-x86_64-nsis"] = serde_json::json!({"signature": "changed"});
        assert_ne!(
            manifest_fingerprint(&raw).unwrap(),
            manifest_fingerprint(&changed).unwrap()
        );
    }

    #[test]
    fn corrupt_receipt_fails_closed_and_other_download_preserves_installed_receipt() {
        let profile = tempfile::tempdir().unwrap();
        let target = "windows-x86_64-portable";
        let raw = installed_manifest(target);
        let fingerprint = manifest_fingerprint(&raw).unwrap();
        save_manifest_fingerprint(profile.path(), 7, &fingerprint).unwrap();
        save_manifest_fingerprint(profile.path(), 8, "another candidate").unwrap();
        assert_eq!(
            repeated_manifest_fingerprint(&raw, target, 7, "0.8.1", profile.path()).unwrap(),
            None
        );
        fs::write(manifest_fingerprint_path(profile.path(), 7), b"corrupt").unwrap();
        assert!(repeated_manifest_fingerprint(&raw, target, 7, "0.8.1", profile.path()).is_err());
    }

    #[test]
    fn legacy_portable_evidence_must_match_installed_executable() {
        fn package(files: &[(&str, &[u8])]) -> Vec<u8> {
            let mut writer = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
            for (name, bytes) in files {
                writer
                    .start_file(*name, zip::write::SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(bytes).unwrap();
            }
            writer.finish().unwrap().into_inner()
        }
        let profile = tempfile::tempdir().unwrap();
        let executable = profile.path().join("qtools.exe");
        fs::write(&executable, b"installed program").unwrap();
        let valid = package(&[("Qtools/qtools.exe", b"installed program")]);
        verify_installed_portable(&valid, &executable).unwrap();
        let different = package(&[("qtools.exe", b"different program")]);
        assert!(matches!(
            verify_installed_portable(&different, &executable),
            Err(UpdateError::HashMismatch)
        ));
        let duplicate = package(&[
            ("one/qtools.exe", b"installed program"),
            ("two/qtools.exe", b"installed program"),
        ]);
        assert!(verify_installed_portable(&duplicate, &executable).is_err());
        assert!(
            verify_installed_portable(&package(&[("other.exe", b"program")]), &executable).is_err()
        );
        assert!(verify_installed_portable(b"not a zip", &executable).is_err());
    }

    #[test]
    fn nsis_pending_commit_advances_sequence_and_cleans_backup() {
        let profile = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let backup = cache.path().join("update-transaction-test");
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("qtools.db"), b"old database").unwrap();
        write_pending_sequence(profile.path(), "0.4.2", 8, &backup).unwrap();

        confirm_pending_sequence(profile.path(), cache.path(), "0.4.2").unwrap();

        assert_eq!(read_sequence(profile.path()).unwrap(), 8);
        assert!(!backup.exists());
        assert!(!profile.path().join("update-pending.json").exists());
    }

    #[test]
    fn failed_nsis_handoff_restores_profile_and_keeps_sequence_retryable() {
        let profile = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let backup = cache.path().join("update-transaction-test");
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("qtools.db"), b"database before update").unwrap();
        fs::create_dir_all(backup.join("plugins/example")).unwrap();
        fs::write(backup.join("plugins/example/code.js"), b"old plugin").unwrap();
        fs::write(profile.path().join("qtools.db"), b"database after attempt").unwrap();
        fs::create_dir_all(profile.path().join("plugins/example")).unwrap();
        fs::write(
            profile.path().join("plugins/example/code.js"),
            b"new plugin",
        )
        .unwrap();
        write_pending_sequence(profile.path(), "0.4.2", 8, &backup).unwrap();

        confirm_pending_sequence(profile.path(), cache.path(), "0.4.1").unwrap();

        assert_eq!(read_sequence(profile.path()).unwrap(), 0);
        assert_eq!(
            fs::read(profile.path().join("qtools.db")).unwrap(),
            b"database before update"
        );
        assert_eq!(
            fs::read(profile.path().join("plugins/example/code.js")).unwrap(),
            b"old plugin"
        );
        assert!(!backup.exists());
        assert!(!profile.path().join("update-pending.json").exists());
    }

    #[test]
    fn failed_nsis_handoff_with_missing_database_preserves_recovery_state() {
        let profile = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let backup = cache.path().join("update-transaction-missing-db");
        fs::create_dir_all(&backup).unwrap();
        fs::write(profile.path().join("qtools.db"), b"database after attempt").unwrap();
        write_pending_sequence(profile.path(), "0.4.2", 8, &backup).unwrap();

        assert!(confirm_pending_sequence(profile.path(), cache.path(), "0.4.1").is_err());

        assert!(backup.is_dir());
        assert!(profile.path().join("update-pending.json").is_file());
        assert_eq!(
            fs::read(profile.path().join("qtools.db")).unwrap(),
            b"database after attempt"
        );
        assert_eq!(read_sequence(profile.path()).unwrap(), 0);
    }

    #[test]
    fn zero_sequence_pending_record_cleans_its_valid_backup() {
        let profile = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let backup = cache.path().join("update-transaction-orphan");
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("partial"), b"snapshot").unwrap();
        fs::write(
            profile.path().join("update-pending.json"),
            serde_json::to_vec(&PendingUpdateSequence {
                version: "0.4.2".into(),
                sequence: 0,
                backup_directory: Some(fs::canonicalize(&backup).unwrap()),
            })
            .unwrap(),
        )
        .unwrap();

        confirm_pending_sequence(profile.path(), cache.path(), "0.4.1").unwrap();

        assert!(!backup.exists());
        assert!(!profile.path().join("update-pending.json").exists());
    }

    #[test]
    fn failed_update_launch_cleans_only_its_cache_backup() {
        let cache = tempfile::tempdir().unwrap();
        let backup = cache.path().join("update-transaction-test");
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("partial"), b"snapshot").unwrap();

        cleanup_update_backup(cache.path(), &backup).unwrap();

        assert!(!backup.exists());
        let outside = tempfile::tempdir().unwrap();
        assert!(cleanup_update_backup(cache.path(), outside.path()).is_err());
        assert!(outside.path().exists());
    }

    #[test]
    fn startup_preflight_rolls_back_files_and_restores_profile() {
        let root = tempfile::tempdir().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let backup_parent = tempfile::tempdir().unwrap();
        let backup = backup_parent.path().join("update-transaction-test");
        let transaction = root.path().join(PORTABLE_TRANSACTION_DIRECTORY);
        let managed = PathBuf::from("qtools.exe");
        fs::write(root.path().join(&managed), b"new application").unwrap();
        fs::create_dir_all(transaction.join("old")).unwrap();
        fs::write(transaction.join("APPLIED"), b"0.4.2").unwrap();
        fs::write(transaction.join("old/qtools.exe"), b"previous application").unwrap();
        fs::write(profile.path().join("qtools.db"), b"database after update").unwrap();
        fs::create_dir_all(profile.path().join("plugins/example")).unwrap();
        fs::write(
            profile.path().join("plugins/example/code.js"),
            b"new plugin data",
        )
        .unwrap();
        fs::create_dir_all(backup.join("plugins/example")).unwrap();
        fs::write(
            backup.join("plugins/example/code.js"),
            b"previous plugin data",
        )
        .unwrap();
        let journal = fixture_journal(
            root.path(),
            &transaction,
            &backup,
            profile.path(),
            vec![managed.clone()],
            vec![managed],
        );
        write_journal(&transaction, &journal).unwrap();

        startup_preflight(root.path()).unwrap();

        assert_eq!(
            fs::read(root.path().join("qtools.exe")).unwrap(),
            b"previous application"
        );
        assert_eq!(
            fs::read(profile.path().join("qtools.db")).unwrap(),
            b"database before update"
        );
        assert_eq!(
            fs::read(profile.path().join("plugins/example/code.js")).unwrap(),
            b"previous plugin data"
        );
        assert!(!transaction.exists());
        assert!(!backup.exists());
    }

    #[test]
    fn startup_preflight_finishes_committed_cleanup_without_journal() {
        let root = tempfile::tempdir().unwrap();
        let transaction = root.path().join(PORTABLE_TRANSACTION_DIRECTORY);
        fs::create_dir_all(&transaction).unwrap();
        fs::write(transaction.join("COMMIT"), b"0.4.2").unwrap();

        startup_preflight(root.path()).unwrap();

        assert!(!transaction.exists());
    }

    #[test]
    fn committed_portable_transaction_persists_sequence_before_cleanup() {
        let root = tempfile::tempdir().unwrap();
        let profile = tempfile::tempdir().unwrap();
        let backup_parent = tempfile::tempdir().unwrap();
        let backup = backup_parent.path().join("update-transaction-test");
        let transaction = root.path().join(PORTABLE_TRANSACTION_DIRECTORY);
        let journal = fixture_journal(
            root.path(),
            &transaction,
            &backup,
            profile.path(),
            vec![PathBuf::from("qtools.exe")],
            vec![PathBuf::from("qtools.exe")],
        );
        let mut journal = journal;
        journal.sequence = 29;
        write_journal(&transaction, &journal).unwrap();
        write_marker(&transaction, "COMMIT", b"0.4.2").unwrap();

        cleanup_committed_transaction(&transaction, &journal).unwrap();

        assert_eq!(read_sequence(profile.path()).unwrap(), 29);
        assert!(!transaction.exists());
        assert!(!backup.exists());
    }

    #[test]
    fn startup_preflight_removes_only_stale_unapplied_staging() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("qtools.exe"), b"current application").unwrap();
        let staging = staging_directory(root.path());
        fs::create_dir_all(staging.join("new")).unwrap();
        fs::write(staging.join("new/qtools.exe"), b"candidate application").unwrap();

        startup_preflight(root.path()).unwrap();

        assert_eq!(
            fs::read(root.path().join("qtools.exe")).unwrap(),
            b"current application"
        );
        assert!(!staging.exists());
    }

    #[test]
    fn startup_preflight_fails_closed_on_corrupt_uncommitted_journal() {
        let root = tempfile::tempdir().unwrap();
        let transaction = root.path().join(PORTABLE_TRANSACTION_DIRECTORY);
        fs::create_dir_all(&transaction).unwrap();
        fs::write(transaction.join("journal.json"), b"not json").unwrap();

        assert!(startup_preflight(root.path()).is_err());
        assert!(transaction.exists());
    }

    #[cfg(unix)]
    #[test]
    fn managed_destination_does_not_follow_parent_symlinks() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.path().join("node")).unwrap();

        assert!(validate_live_destination(root.path(), Path::new("node/node.exe")).is_err());
    }
}
