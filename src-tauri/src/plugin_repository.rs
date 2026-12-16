//! Public release discovery. Archives remain inert in a bounded, hash-addressed
//! cache; the normal host installer performs the final permission/data review.
use crate::{plugin, plugin_icon};
use futures_util::StreamExt;
use reqwest::{Client, Url};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime},
};

const RELEASE_LIMIT: usize = 20;
const PACKAGE_LIMIT: usize = 32;
// Repository discovery must be able to inspect the same package budget that
// the installer accepts. This is a scan/download budget, not a per-plugin
// permission or execution limit.
const SCAN_BYTES: usize = plugin::MAX_PACKAGE_BYTES;
const CACHE_BYTES: u64 = 200 * 1024 * 1024;
const CANCELLED: &str = "仓库操作已取消。";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub url: String,
    pub platform: String,
    pub owner: String,
    pub name: String,
}

impl Repository {
    pub fn parse(input: &str) -> Result<Self, String> {
        let input = input.trim();
        if input.len() > 1024 {
            return Err("仓库地址过长。".into());
        }
        let address = if input.starts_with("gitee.com/") || input.starts_with("github.com/") {
            format!("https://{input}")
        } else {
            input.to_owned()
        };
        let url = Url::parse(&address).map_err(|_| "请输入完整的 Gitee 或 GitHub 仓库地址。")?;
        if !secure_url(&url) || url.query().is_some() || url.fragment().is_some() {
            return Err("仓库地址必须是 HTTPS，不能包含登录信息、查询参数或片段。".into());
        }
        let platform = match url.host_str() {
            Some("gitee.com") => "gitee",
            Some("github.com") => "github",
            _ => return Err("目前仅支持公开的 gitee.com 和 github.com 仓库。".into()),
        };
        let pieces: Vec<_> = url.path().trim_matches('/').split('/').collect();
        let valid_suffix = pieces.len() == 2
            || pieces.len() == 3 && pieces[2] == "releases"
            || pieces.len() >= 5 && pieces[2] == "releases" && pieces[3] == "tag";
        if !valid_suffix {
            return Err("请粘贴仓库首页或发行版页面地址，而不是文件、分支或安装包地址。".into());
        }
        let owner = pieces[0];
        let name = pieces[1].strip_suffix(".git").unwrap_or(pieces[1]);
        let valid_piece = |piece: &str| {
            !piece.is_empty()
                && piece.len() <= 100
                && piece != "."
                && piece != ".."
                && piece
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        };
        if !valid_piece(owner) || !valid_piece(name) {
            return Err("仓库所属者或名称无效。".into());
        }
        let owner = owner.to_ascii_lowercase();
        let name = name.to_ascii_lowercase();
        Ok(Self {
            url: format!("https://{}.com/{owner}/{name}", platform),
            platform: platform.into(),
            owner,
            name,
        })
    }

    fn api_url(&self) -> String {
        let (root, order) = if self.platform == "gitee" {
            ("https://gitee.com/api/v5/repos", "&direction=desc")
        } else {
            ("https://api.github.com/repos", "")
        };
        format!(
            "{root}/{}/{}/releases?per_page={RELEASE_LIMIT}&page=1{order}",
            self.owner, self.name
        )
    }

    fn release_url(&self, tag: &str) -> String {
        let mut url = Url::parse(&self.url).expect("canonical repository URL");
        url.path_segments_mut()
            .expect("HTTPS path")
            .extend(["releases", "tag", tag]);
        url.into()
    }

    fn allows_asset(&self, address: &str) -> bool {
        let Ok(url) = Url::parse(address) else {
            return false;
        };
        if !secure_url(&url) {
            return false;
        }
        let expected_host = if self.platform == "gitee" {
            "gitee.com"
        } else {
            "github.com"
        };
        url.host_str() == Some(expected_host)
            && url
                .path()
                .to_ascii_lowercase()
                .starts_with(&format!("/{}/{}/releases/download/", self.owner, self.name))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryCandidate {
    pub manifest: plugin::ManifestV1,
    #[serde(default)]
    pub icon: Option<String>,
    // Distinguish legacy snapshots from artwork that was checked but unusable.
    #[serde(default)]
    icon_checked: bool,
    pub package_hash: String,
    pub compressed_bytes: usize,
    pub download_url: String,
    pub release_url: String,
    pub release_tag: String,
    pub release_notes: String,
    pub fingerprint: String,
    pub checksum_verified: bool,
    pub compatible: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositorySnapshot {
    pub repository: Repository,
    pub plugins: Vec<RepositoryCandidate>,
    pub checked_at: Option<u64>,
    pub warnings: Vec<String>,
    pub last_error: Option<String>,
}

impl RepositorySnapshot {
    pub fn empty(repository: Repository) -> Self {
        Self {
            repository,
            plugins: vec![],
            checked_at: None,
            warnings: vec![],
            last_error: None,
        }
    }

    pub fn refresh_compatibility(&mut self, host_version: &str) {
        for candidate in &mut self.plugins {
            candidate.compatible = compatible(&candidate.manifest, host_version);
        }
    }

    pub fn candidate(
        &self,
        plugin_id: &str,
        expected_hash: &str,
    ) -> Result<&RepositoryCandidate, String> {
        self.plugins
            .iter()
            .find(|candidate| {
                candidate.manifest.id == plugin_id && candidate.package_hash == expected_hash
            })
            .ok_or_else(|| "此插件的仓库记录已变化，请刷新仓库后重新检查安装包。".into())
    }
}

fn compatible(manifest: &plugin::ManifestV1, host_version: &str) -> bool {
    VersionReq::parse(&manifest.engines.qtools)
        .ok()
        .zip(Version::parse(host_version).ok())
        .is_some_and(|(requirement, host)| requirement.matches(&host))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub job_id: String,
    pub message: String,
    pub received: u64,
    pub total: Option<u64>,
}

type Reporter = Arc<dyn Fn(Progress) + Send + Sync>;
type Cancellations = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

#[derive(Clone, Default)]
pub struct Jobs {
    active: Cancellations,
}

impl Jobs {
    pub fn start(&self, job_id: String, report: Reporter) -> Result<Job, String> {
        if job_id.is_empty()
            || job_id.len() > 100
            || !job_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err("仓库任务标识无效。".into());
        }
        let mut active = self.active.lock().map_err(|_| "仓库任务状态不可用。")?;
        if active.len() >= 8 || active.contains_key(&job_id) {
            return Err("已有仓库任务正在执行，请稍后重试。".into());
        }
        let cancellation = Arc::new(AtomicBool::new(false));
        active.insert(job_id.clone(), cancellation.clone());
        Ok(Job {
            job_id,
            cancellation,
            active: self.active.clone(),
            report,
            transferred: AtomicUsize::new(0),
        })
    }

    pub fn cancel(&self, job_id: &str) -> Result<(), String> {
        if let Some(flag) = self
            .active
            .lock()
            .map_err(|_| "仓库任务状态不可用。")?
            .get(job_id)
        {
            flag.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
}

pub struct Job {
    job_id: String,
    cancellation: Arc<AtomicBool>,
    active: Cancellations,
    report: Reporter,
    transferred: AtomicUsize,
}

impl Job {
    pub fn check(&self) -> Result<(), String> {
        if self.cancellation.load(Ordering::SeqCst) {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancellation.load(Ordering::SeqCst)
    }

    fn can_download(&self, size: Option<u64>) -> bool {
        let remaining = SCAN_BYTES.saturating_sub(self.transferred.load(Ordering::Relaxed));
        remaining > 0 && size.is_none_or(|length| length <= remaining as u64)
    }

    fn progress(&self, message: &str, received: u64, total: Option<u64>) {
        (self.report)(Progress {
            job_id: self.job_id.clone(),
            message: message.into(),
            received,
            total,
        });
    }

    async fn wait<T>(&self, future: impl Future<Output = T>) -> Result<T, String> {
        tokio::pin!(future);
        loop {
            self.check()?;
            tokio::select! {
                value = &mut future => { self.check()?; return Ok(value); }
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
            }
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.job_id);
        }
    }
}

fn secure_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
}

fn allowed_redirect(url: &Url) -> bool {
    if !secure_url(url) {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    matches!(
        host,
        "gitee.com"
            | "api.github.com"
            | "github.com"
            | "objects.githubusercontent.com"
            | "release-assets.githubusercontent.com"
            | "github-releases.githubusercontent.com"
            | "giteeusercontent.com"
    ) || host.ends_with(".gitee.com")
        || host.ends_with(".giteeusercontent.com")
}

fn client() -> Result<Client, String> {
    Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(45))
        .user_agent(concat!("Qtools/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !allowed_redirect(attempt.url()) {
                attempt.error("仓库下载重定向到不受支持的地址。")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| "无法初始化仓库下载连接。".into())
}

fn download_limit_error() -> String {
    format!(
        "本次仓库检查的剩余下载额度不足（累计上限 {} MiB）。",
        SCAN_BYTES / (1024 * 1024)
    )
}

async fn fetch(
    client: &Client,
    address: &str,
    maximum: usize,
    job: &Job,
    label: &str,
) -> Result<Vec<u8>, String> {
    if !job.can_download(None) {
        return Err(download_limit_error());
    }
    let url = Url::parse(address).map_err(|_| "仓库返回了无效下载地址。")?;
    if !allowed_redirect(&url) {
        return Err("仓库返回了不受支持的下载地址。".into());
    }
    job.progress(label, 0, None);
    let response = job.wait(client.get(url).send()).await?.map_err(|error| {
        if error.is_timeout() {
            "仓库请求超时，请检查网络后重试。"
        } else {
            "无法连接仓库或下载地址，请检查网络后重试。"
        }
    })?;
    match response.status().as_u16() {
        200 => {}
        401 | 403 | 429 => {
            return Err(
                "仓库访问受限或接口额度不足；目前仅支持无需登录的公开仓库，请稍后重试。".into(),
            )
        }
        404 => return Err("未找到仓库或发行版附件，请确认地址正确且仓库已经公开。".into()),
        code => return Err(format!("仓库请求失败（HTTP {code}），请稍后重试。")),
    }
    let total = response.content_length();
    if total.is_some_and(|length| length > maximum as u64) {
        return Err("仓库响应超过大小限制。".into());
    }
    if !job.can_download(total) {
        return Err(download_limit_error());
    }
    let mut stream = response.bytes_stream();
    let mut output = Vec::with_capacity(total.unwrap_or(0).min(maximum as u64) as usize);
    while let Some(chunk) = job.wait(stream.next()).await? {
        let chunk = chunk.map_err(|_| "下载中断，请重试。")?;
        let transferred = job.transferred.fetch_add(chunk.len(), Ordering::Relaxed);
        if chunk.len() > SCAN_BYTES.saturating_sub(transferred) {
            return Err(download_limit_error());
        }
        if chunk.len() > maximum.saturating_sub(output.len()) {
            return Err("仓库响应超过大小限制。".into());
        }
        output.extend_from_slice(&chunk);
        job.progress(label, output.len() as u64, total);
    }
    Ok(output)
}

#[derive(Debug)]
struct Asset {
    name: String,
    url: String,
    size: Option<u64>,
    stamp: Option<String>,
}

impl Asset {
    fn matches_size(&self, bytes: usize) -> bool {
        self.size.is_none_or(|size| size == bytes as u64)
    }
}

#[derive(Debug)]
struct Release {
    tag: String,
    notes: String,
    assets: Vec<Asset>,
}

fn parse_releases(bytes: &[u8], repository: &Repository) -> Result<Vec<Release>, String> {
    let values: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| "仓库发行版响应不是有效的 JSON。")?;
    let values = values.as_array().ok_or("仓库发行版响应格式无效。")?;
    let mut releases = Vec::new();
    for value in values.iter().take(RELEASE_LIMIT) {
        if value
            .get("draft")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || value
                .get("prerelease")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
        {
            continue;
        }
        let Some(tag) = value
            .get("tag_name")
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty() && v.len() <= 200)
        else {
            continue;
        };
        let mut assets = Vec::new();
        for asset in value
            .get("assets")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .take(256)
        {
            let Some(name) = asset.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            if name.is_empty()
                || name.len() > 240
                || name.contains(['/', '\\'])
                || name.chars().any(char::is_control)
            {
                continue;
            }
            if !name.to_ascii_lowercase().ends_with(".qplugin") && name != "SHA256SUMS.txt" {
                continue;
            }
            let Some(url) = asset
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .filter(|v| v.len() <= 4096)
            else {
                continue;
            };
            if !repository.allows_asset(url) {
                return Err(format!(
                    "发行版 {tag} 的附件指向其他仓库或不受支持的地址，已拒绝读取。"
                ));
            }
            let size = asset.get("size").and_then(|v| v.as_u64());
            let stamp = asset
                .get("updated_at")
                .and_then(|v| v.as_str())
                .filter(|v| !v.is_empty())
                .map(|v| {
                    format!(
                        "{v}:{}",
                        asset.get("id").unwrap_or(&serde_json::Value::Null)
                    )
                });
            assets.push(Asset {
                name: name.into(),
                url: url.into(),
                size,
                stamp,
            });
        }
        releases.push(Release {
            tag: tag.into(),
            notes: value
                .get("body")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(12000)
                .collect(),
            assets,
        });
    }
    Ok(releases)
}

fn checksum_map(bytes: &[u8]) -> Result<HashMap<String, String>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "SHA256SUMS.txt 编码无效。")?;
    let mut hashes = HashMap::new();
    for line in text
        .trim_start_matches('\u{feff}')
        .lines()
        .filter(|line| !line.trim().is_empty())
    {
        let (hash, file) = line
            .split_once(char::is_whitespace)
            .ok_or("SHA256SUMS.txt 格式无效。")?;
        let file = file.trim().trim_start_matches('*');
        if !valid_hash(hash) || file.is_empty() || file.chars().any(char::is_control) {
            return Err("SHA256SUMS.txt 格式无效。".into());
        }
        // Permit conventional ./deliverables/name entries as well as basenames.
        let file = file.rsplit(['/', '\\']).next().unwrap_or(file);
        let hash = hash.to_ascii_lowercase();
        if hashes
            .insert(file.into(), hash.clone())
            .is_some_and(|previous| previous != hash)
        {
            return Err("SHA256SUMS.txt 包含相互冲突的记录。".into());
        }
    }
    if hashes.is_empty() {
        return Err("SHA256SUMS.txt 没有有效记录。".into());
    }
    Ok(hashes)
}

fn valid_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn cache_path(cache: &Path, hash: &str) -> Result<PathBuf, String> {
    if !valid_hash(hash) {
        return Err("插件包哈希无效。".into());
    }
    Ok(cache.join(format!("{}.qplugin", hash.to_ascii_lowercase())))
}

pub fn read_cached(cache: &Path, hash: &str) -> Result<Vec<u8>, String> {
    let path = cache_path(cache, hash)?;
    let metadata = fs::symlink_metadata(&path).map_err(|_| "安装包缓存已清理，请重新检查插件。")?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > plugin::MAX_PACKAGE_BYTES as u64
    {
        return Err("安装包缓存状态无效，请重新检查插件。".into());
    }
    let bytes = fs::read(path).map_err(|_| "无法读取安装包缓存，请重新检查插件。")?;
    if digest(&bytes) != hash.to_ascii_lowercase() {
        return Err("安装包缓存校验失败，请重新检查插件。".into());
    }
    Ok(bytes)
}

fn write_cached(cache: &Path, bytes: &[u8], hash: &str) -> Result<(), String> {
    fs::create_dir_all(cache).map_err(|_| "无法创建插件下载缓存目录。")?;
    let metadata = fs::symlink_metadata(cache).map_err(|_| "无法读取插件下载缓存目录。")?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("插件缓存目录状态无效。".into());
    }
    if read_cached(cache, hash).is_ok() {
        return Ok(());
    }
    let path = cache_path(cache, hash)?;
    let staged = cache.join(format!(
        ".download-{}.tmp",
        plugin::make_session_id(crate::model::now_millis())
    ));
    fs::write(&staged, bytes).map_err(|_| "无法保存插件下载缓存。")?;
    let result = (|| {
        if path.exists() {
            // A competing writer of the same content may have completed first.
            if read_cached(cache, hash).is_ok() {
                return Ok(());
            }
            fs::remove_file(&path).map_err(|_| "无法替换损坏的安装包缓存。")?;
        }
        if fs::rename(&staged, &path).is_err() && read_cached(cache, hash).is_err() {
            return Err("无法保存安装包缓存。".into());
        }
        Ok(())
    })();
    let _ = fs::remove_file(staged);
    if result.is_ok() {
        prune_cache(cache, Some(hash));
    }
    result
}

fn prune_cache(cache: &Path, keep_hash: Option<&str>) {
    let Ok(entries) = fs::read_dir(cache) else {
        return;
    };
    let mut files = Vec::new();
    let mut total = 0_u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
            continue;
        };
        let Some(hash) = name
            .strip_suffix(".qplugin")
            .filter(|value| valid_hash(value))
        else {
            continue;
        };
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            continue;
        }
        total = total.saturating_add(metadata.len());
        if Some(hash) != keep_hash {
            files.push((
                metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                metadata.len(),
                path,
            ));
        }
    }
    files.sort_by_key(|value| value.0);
    for (_, length, path) in files {
        if total <= CACHE_BYTES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total = total.saturating_sub(length);
        }
    }
}

fn select_latest(
    candidates: Vec<RepositoryCandidate>,
    warnings: &mut Vec<String>,
) -> Vec<RepositoryCandidate> {
    let mut groups: BTreeMap<String, Vec<RepositoryCandidate>> = BTreeMap::new();
    for candidate in candidates {
        groups
            .entry(candidate.manifest.id.clone())
            .or_default()
            .push(candidate);
    }
    groups
        .into_values()
        .filter_map(|mut versions| {
            versions.sort_by(|a, b| {
                Version::parse(&b.manifest.version)
                    .unwrap()
                    .cmp_precedence(&Version::parse(&a.manifest.version).unwrap())
            });
            let latest = versions.first()?;
            let version = Version::parse(&latest.manifest.version).ok()?;
            if versions.iter().skip(1).any(|candidate| {
                Version::parse(&candidate.manifest.version)
                    .is_ok_and(|other| other.cmp_precedence(&version).is_eq())
                    && candidate.package_hash != latest.package_hash
            }) {
                warnings.push(format!(
                    "{} 的 v{} 对应多个不同安装包，已隐藏；请作者递增版本后重新发布。",
                    latest.manifest.name, latest.manifest.version
                ));
                None
            } else {
                Some(versions.remove(0))
            }
        })
        .collect()
}

pub async fn scan(
    repository: &Repository,
    previous: Option<&RepositorySnapshot>,
    cache: &Path,
    host_version: &str,
    job: &Job,
) -> Result<RepositorySnapshot, String> {
    let client = &client()?;
    // One operation cannot monopolize a host task indefinitely across many assets.
    match tokio::time::timeout(
        Duration::from_secs(180),
        scan_inner(
            repository,
            previous,
            cache,
            host_version,
            job,
            |address, maximum, label| async move {
                fetch(client, &address, maximum, job, &label).await
            },
        ),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err("检查仓库超时；已安装插件不受影响，请稍后重试。".into()),
    }
}

async fn scan_inner<Response: Future<Output = Result<Vec<u8>, String>>>(
    repository: &Repository,
    previous: Option<&RepositorySnapshot>,
    cache: &Path,
    host_version: &str,
    job: &Job,
    mut download: impl FnMut(String, usize, String) -> Response,
) -> Result<RepositorySnapshot, String> {
    let bytes = download(
        repository.api_url(),
        2 * 1024 * 1024,
        "正在读取仓库发行版…".into(),
    )
    .await?;
    let releases = parse_releases(&bytes, repository)?;
    let previous = previous.filter(|old| old.repository.url == repository.url);
    let mut warnings = Vec::new();
    let mut candidates: Vec<RepositoryCandidate> = Vec::new();
    let mut processed = 0;
    let mut icon_downloads = 0;
    let mut skipped_packages = 0;
    let mut skipped_downloads = 0;
    for release in releases {
        job.check()?;
        if !release
            .assets
            .iter()
            .any(|asset| asset.name.to_ascii_lowercase().ends_with(".qplugin"))
        {
            continue;
        }
        let checksum_assets: Vec<_> = release
            .assets
            .iter()
            .filter(|asset| asset.name == "SHA256SUMS.txt")
            .collect();
        if checksum_assets.len() > 1 {
            warnings.push(format!("{} 有重复校验文件，已跳过该发行版。", release.tag));
            continue;
        }
        let checksums = if let Some(asset) = checksum_assets.first() {
            if !job.can_download(asset.size) {
                skipped_downloads += 1;
                continue;
            }
            match download(
                asset.url.clone(),
                256 * 1024,
                "正在读取安装包校验清单…".into(),
            )
            .await
            .and_then(|bytes| checksum_map(&bytes))
            {
                Ok(value) => Some(value),
                Err(error) => {
                    job.check()?;
                    warnings.push(format!("{}：{error} 已跳过该发行版。", release.tag));
                    continue;
                }
            }
        } else {
            None
        };
        for asset in &release.assets {
            if !asset.name.to_ascii_lowercase().ends_with(".qplugin") {
                continue;
            }
            job.check()?;
            if asset
                .size
                .is_some_and(|size| size > plugin::MAX_PACKAGE_BYTES as u64)
            {
                warnings.push(format!("{} 超过 256 MiB，已跳过。", asset.name));
                continue;
            }
            let expected_hash = checksums
                .as_ref()
                .and_then(|hashes| hashes.get(&asset.name));
            if checksums.is_some() && expected_hash.is_none() {
                warnings.push(format!("{} 未包含在发行版校验清单中，已跳过。", asset.name));
                continue;
            }
            let matches_checksum = |candidate: &RepositoryCandidate| {
                expected_hash == Some(&candidate.package_hash)
                    && asset.matches_size(candidate.compressed_bytes)
            };
            if expected_hash.is_some() && candidates.iter().any(matches_checksum) {
                continue;
            }
            let fingerprint = digest(
                format!(
                    "{}\n{:?}\n{:?}\n{:?}",
                    asset.url, asset.size, asset.stamp, expected_hash
                )
                .as_bytes(),
            );
            let cached = previous.and_then(|old| {
                old.plugins.iter().find(|candidate| match expected_hash {
                    Some(_) => matches_checksum(candidate),
                    None => {
                        asset.stamp.is_some()
                            && asset.size.is_some()
                            && candidate.download_url == asset.url
                            && candidate.fingerprint == fingerprint
                    }
                })
            });
            if let Some(cached) = cached {
                let mut cached = cached.clone();
                if !cached.icon_checked {
                    if cached.manifest.icon.is_none() {
                        cached.icon_checked = true;
                    } else {
                        let mut bytes = read_cached(cache, &cached.package_hash).ok();
                        // Artwork migration must not use up the parsing slots
                        // for newly discovered plugins, but downloads stay bounded.
                        if bytes.is_none()
                            && icon_downloads < PACKAGE_LIMIT
                            && job.can_download(asset.size)
                        {
                            icon_downloads += 1;
                            let label = format!("正在读取 {} 的图标…", asset.name);
                            match download(asset.url.clone(), plugin::MAX_PACKAGE_BYTES, label)
                                .await
                            {
                                Ok(downloaded) if digest(&downloaded) == cached.package_hash => {
                                    if let Err(error) =
                                        write_cached(cache, &downloaded, &cached.package_hash)
                                    {
                                        warnings.push(format!("{}：{error}", asset.name));
                                    }
                                    bytes = Some(downloaded);
                                }
                                Ok(_) => warnings.push(format!(
                                    "{} 的图标安装包与缓存的 SHA-256 不一致，已保留原记录。",
                                    asset.name
                                )),
                                Err(error) => {
                                    job.check()?;
                                    warnings.push(format!("{}：无法补充图标，{error}", asset.name));
                                }
                            }
                        } else if bytes.is_none() && !job.can_download(asset.size) {
                            skipped_downloads += 1;
                        }
                        if let Some(bytes) = bytes {
                            cached.icon = plugin_icon::load_archive(&cached.manifest, &bytes);
                            cached.icon_checked = true;
                        }
                    }
                }
                cached.compatible = compatible(&cached.manifest, host_version);
                cached.download_url = asset.url.clone();
                cached.release_url = repository.release_url(&release.tag);
                cached.release_tag = release.tag.clone();
                cached.release_notes = release.notes.clone();
                cached.fingerprint = fingerprint;
                cached.checksum_verified = expected_hash.is_some();
                candidates.push(cached);
                continue;
            }
            if processed >= PACKAGE_LIMIT {
                skipped_packages += 1;
                continue;
            }
            let cached_bytes = expected_hash
                .and_then(|hash| read_cached(cache, hash).ok())
                .filter(|bytes| asset.matches_size(bytes.len()));
            let from_cache = cached_bytes.is_some();
            if !from_cache && !job.can_download(asset.size) {
                skipped_downloads += 1;
                continue;
            }
            processed += 1;
            let bytes = if let Some(bytes) = cached_bytes {
                bytes
            } else {
                let label = format!("正在检查 {}…", asset.name);
                match download(asset.url.clone(), plugin::MAX_PACKAGE_BYTES, label).await {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        job.check()?;
                        warnings.push(format!("{}：{error}", asset.name));
                        continue;
                    }
                }
            };
            if !from_cache && expected_hash.is_some_and(|expected| expected != &digest(&bytes)) {
                warnings.push(format!(
                    "{} 的 SHA-256 与发行版声明不一致，已拒绝。",
                    asset.name
                ));
                continue;
            }
            let package = match plugin::validate_repository_package(&bytes) {
                Ok(package) => package,
                Err(error) => {
                    warnings.push(format!("{}：{error}", asset.name));
                    continue;
                }
            };
            if Version::parse(&package.manifest.version)
                .is_ok_and(|version| !version.pre.is_empty())
            {
                warnings.push(format!("{} 是预发布版本，首版仅显示正式版本。", asset.name));
                continue;
            }
            if !from_cache {
                write_cached(cache, &bytes, &package.package_hash)?;
            }
            candidates.push(RepositoryCandidate {
                compatible: compatible(&package.manifest, host_version),
                icon: plugin_icon::load_archive(&package.manifest, &bytes),
                icon_checked: true,
                manifest: package.manifest,
                package_hash: package.package_hash,
                compressed_bytes: bytes.len(),
                download_url: asset.url.clone(),
                release_url: repository.release_url(&release.tag),
                release_tag: release.tag.clone(),
                release_notes: release.notes.clone(),
                fingerprint,
                checksum_verified: expected_hash.is_some(),
            });
        }
    }
    if skipped_packages > 0 {
        warnings.push(format!(
            "单次最多检查 {PACKAGE_LIMIT} 个需要解析的安装包，另有 {skipped_packages} 个附件未检查。"
        ));
    }
    if skipped_downloads > 0 {
        warnings.push(format!(
            "{} 已跳过 {skipped_downloads} 次下载。",
            download_limit_error()
        ));
    }
    let plugins = select_latest(candidates, &mut warnings);
    if plugins.is_empty() && !warnings.is_empty() {
        // Do not replace a working offline cache with an empty result caused by
        // failed downloads, malformed archives, or checksum failures.
        return Err(format!("没有读取到可用插件。{}", warnings.join(" ")));
    }
    job.check()?;
    job.progress("仓库检查完成。", 0, None);
    Ok(RepositorySnapshot {
        repository: repository.clone(),
        plugins,
        checked_at: Some(crate::model::now_millis()),
        warnings,
        last_error: None,
    })
}

pub async fn prepare(
    candidate: &RepositoryCandidate,
    repository: &Repository,
    cache: &Path,
    job: &Job,
) -> Result<Vec<u8>, String> {
    job.check()?;
    if !repository.allows_asset(&candidate.download_url) {
        return Err("安装包地址与订阅仓库不一致。".into());
    }
    if let Ok(bytes) = read_cached(cache, &candidate.package_hash) {
        job.progress(
            "安装包校验通过，请确认权限。",
            bytes.len() as u64,
            Some(bytes.len() as u64),
        );
        return Ok(bytes);
    }
    let bytes = fetch(
        &client()?,
        &candidate.download_url,
        plugin::MAX_PACKAGE_BYTES,
        job,
        "正在下载安装包…",
    )
    .await?;
    if digest(&bytes) != candidate.package_hash {
        return Err("下载内容与检查时不一致，请刷新仓库后重新确认。".into());
    }
    let package = plugin::validate_repository_package(&bytes)?;
    if package.manifest.id != candidate.manifest.id
        || package.manifest.version != candidate.manifest.version
    {
        return Err("安装包 ID 或版本与仓库记录不一致。".into());
    }
    job.check()?;
    write_cached(cache, &bytes, &candidate.package_hash)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::io::{Cursor, Write};
    use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

    const BASE64: &[u8] = include_bytes!("../../plugins/base64/base64.qplugin");
    const NETWORK: &[u8] = include_bytes!("../../plugins/network/network.qplugin");

    fn repository() -> Repository {
        Repository::parse("https://gitee.com/author/tools").unwrap()
    }

    fn test_job() -> Job {
        Jobs::default()
            .start("repository-test".into(), Arc::new(|_| {}))
            .unwrap()
    }

    fn release(tag: &str, names: &[impl AsRef<str>]) -> serde_json::Value {
        let assets: Vec<_> = names
            .iter()
            .map(|name| {
                let name = name.as_ref();
                serde_json::json!({
                    "name": name,
                    "browser_download_url": format!("https://gitee.com/author/tools/releases/download/{tag}/{name}")
                })
            })
            .collect();
        serde_json::json!({"tag_name": tag, "body": format!("notes {tag}"), "assets": assets})
    }

    async fn scan_fixture(
        releases: &[serde_json::Value],
        previous: Option<&RepositorySnapshot>,
        cache: &Path,
        job: &Job,
        mut asset: impl FnMut(&str) -> Vec<u8>,
    ) -> RepositorySnapshot {
        let repo = repository();
        scan_inner(&repo, previous, cache, "0.7.0", job, |url, _, _| {
            std::future::ready(Ok(if url == repo.api_url() {
                serde_json::to_vec(releases).unwrap()
            } else {
                asset(&url)
            }))
        })
        .await
        .unwrap()
    }

    fn manifest(id: &str, version: &str) -> plugin::ManifestV1 {
        serde_json::from_value(serde_json::json!({"manifestVersion":2,"id":id,"version":version,"name":id,"engines":{"qtools":">=0.2.0, <1.0.0"},"entry":"index.html","contributes":{"commands":[]}})).unwrap()
    }
    fn candidate(id: &str, version: &str, hash: &str) -> RepositoryCandidate {
        RepositoryCandidate {
            manifest: manifest(id, version),
            icon: None,
            icon_checked: true,
            package_hash: hash.into(),
            compressed_bytes: 1,
            download_url: "https://gitee.com/author/tools/releases/download/v1/tool.qplugin".into(),
            release_url: String::new(),
            release_tag: String::new(),
            release_notes: String::new(),
            fingerprint: String::new(),
            checksum_verified: false,
            compatible: true,
        }
    }

    fn artwork_package(version: &str, path: &str, artwork: &[u8]) -> Vec<u8> {
        let manifest = serde_json::to_vec(&serde_json::json!({
            "manifestVersion": 2, "id": "dev.test.artwork", "version": version,
            "name": "Artwork", "engines": { "qtools": ">=0.2.0, <1.0.0" },
            "entry": "index.html", "icon": path,
            "contributes": { "commands": [{ "id": "main", "title": "Artwork", "keywords": ["artwork"] }] }
        })).unwrap();
        let mut archive = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, content) in [
            ("manifest.json", manifest.as_slice()),
            ("index.html", b"<html></html>".as_slice()),
            (path, artwork),
        ] {
            archive.start_file(name, options).unwrap();
            archive.write_all(content).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    fn artwork_release(tag: &str, package: &[u8]) -> serde_json::Value {
        let mut value = release(tag, &["artwork.qplugin"]);
        // Complete asset metadata exercises reuse without a publisher checksum.
        value["assets"][0]["size"] = package.len().into();
        value["assets"][0]["updated_at"] = "2026-12-16T00:00:00Z".into();
        value
    }

    fn without_cached_artwork(snapshot: &RepositorySnapshot) -> RepositorySnapshot {
        let mut value = serde_json::to_value(snapshot).unwrap();
        for candidate in value["plugins"].as_array_mut().unwrap() {
            candidate.as_object_mut().unwrap().remove("icon");
            candidate.as_object_mut().unwrap().remove("iconChecked");
        }
        serde_json::from_value(value).unwrap()
    }

    const RED_ARTWORK: &[u8] =
        br#"<svg xmlns="http://www.w3.org/2000/svg"><rect fill="red"/></svg>"#;

    #[tokio::test]
    async fn repository_artwork_is_cached_before_install_and_changes_with_the_package() {
        let cache = tempfile::tempdir().unwrap();
        let package = artwork_package("1.0.0", "assets/icon.svg", RED_ARTWORK);
        let snapshot = scan_fixture(
            &[artwork_release("v1", &package)],
            None,
            cache.path(),
            &test_job(),
            |_| package.clone(),
        )
        .await;
        let expected = format!("data:image/svg+xml;base64,{}", STANDARD.encode(RED_ARTWORK));
        assert_eq!(snapshot.plugins[0].icon.as_deref(), Some(expected.as_str()));
        assert!(snapshot.plugins[0].icon_checked);
        let saved: RepositorySnapshot =
            serde_json::from_slice(&serde_json::to_vec(&snapshot).unwrap()).unwrap();
        assert_eq!(saved.plugins[0].icon, snapshot.plugins[0].icon);

        let blue = String::from_utf8(RED_ARTWORK.to_vec())
            .unwrap()
            .replace("red", "blue");
        let updated = artwork_package("1.1.0", "assets/icon.svg", blue.as_bytes());
        let refreshed = scan_fixture(
            &[artwork_release("v2", &updated)],
            Some(&saved),
            cache.path(),
            &test_job(),
            |_| updated.clone(),
        )
        .await;
        assert_eq!(refreshed.plugins[0].manifest.version, "1.1.0");
        assert_eq!(
            refreshed.plugins[0].icon,
            Some(format!(
                "data:image/svg+xml;base64,{}",
                STANDARD.encode(blue)
            ))
        );
        assert_ne!(
            refreshed.plugins[0].package_hash,
            saved.plugins[0].package_hash
        );
    }

    #[tokio::test]
    async fn legacy_repository_artwork_is_backfilled_from_verified_disk_cache() {
        let cache = tempfile::tempdir().unwrap();
        let package = artwork_package("1.0.0", "assets/icon.svg", RED_ARTWORK);
        let releases = [artwork_release("v1", &package)];
        let snapshot = scan_fixture(&releases, None, cache.path(), &test_job(), |_| {
            package.clone()
        })
        .await;
        let legacy = without_cached_artwork(&snapshot);
        assert!(legacy.plugins[0].icon.is_none());
        assert!(!legacy.plugins[0].icon_checked);
        let refreshed = scan_fixture(&releases, Some(&legacy), cache.path(), &test_job(), |_| {
            panic!("legacy artwork must reuse the hash-verified local package")
        })
        .await;
        assert_eq!(refreshed.plugins[0].icon, snapshot.plugins[0].icon);
        assert!(refreshed.plugins[0].icon_checked);
        assert_eq!(
            refreshed.plugins[0].package_hash,
            snapshot.plugins[0].package_hash
        );
        assert!(refreshed.warnings.is_empty());
    }

    #[tokio::test]
    async fn legacy_artwork_redownload_checks_the_original_hash_and_retries_after_failure() {
        let cache = tempfile::tempdir().unwrap();
        let package = artwork_package("1.0.0", "assets/icon.svg", RED_ARTWORK);
        let releases = [artwork_release("v1", &package)];
        let snapshot = scan_fixture(&releases, None, cache.path(), &test_job(), |_| {
            package.clone()
        })
        .await;
        let legacy = without_cached_artwork(&snapshot);
        let pruned = tempfile::tempdir().unwrap();
        let mismatch = artwork_package("1.0.0", "assets/icon.svg", b"changed artwork");
        let rejected = scan_fixture(&releases, Some(&legacy), pruned.path(), &test_job(), |_| {
            mismatch.clone()
        })
        .await;
        assert_eq!(rejected.plugins.len(), 1);
        assert_eq!(
            rejected.plugins[0].package_hash,
            snapshot.plugins[0].package_hash
        );
        assert!(rejected.plugins[0].icon.is_none());
        assert!(!rejected.plugins[0].icon_checked);
        assert!(rejected
            .warnings
            .iter()
            .any(|warning| warning.contains("SHA-256")));
        assert!(read_cached(pruned.path(), &snapshot.plugins[0].package_hash).is_err());

        let mut downloads = 0;
        let recovered = scan_fixture(
            &releases,
            Some(&rejected),
            pruned.path(),
            &test_job(),
            |_| {
                downloads += 1;
                package.clone()
            },
        )
        .await;
        assert_eq!(downloads, 1);
        assert_eq!(recovered.plugins[0].icon, snapshot.plugins[0].icon);
        assert!(recovered.plugins[0].icon_checked);
        let pruned_again = tempfile::tempdir().unwrap();
        let reused = scan_fixture(
            &releases,
            Some(&recovered),
            pruned_again.path(),
            &test_job(),
            |_| panic!("persisted artwork must survive package cache cleanup"),
        )
        .await;
        assert_eq!(reused.plugins[0].icon, recovered.plugins[0].icon);
    }

    #[tokio::test]
    async fn failed_legacy_artwork_download_keeps_the_plugin_available() {
        let cache = tempfile::tempdir().unwrap();
        let package = artwork_package("1.0.0", "assets/icon.svg", RED_ARTWORK);
        let releases = [artwork_release("v1", &package)];
        let snapshot = scan_fixture(&releases, None, cache.path(), &test_job(), |_| {
            package.clone()
        })
        .await;
        let legacy = without_cached_artwork(&snapshot);
        let pruned = tempfile::tempdir().unwrap();
        let repo = repository();
        let failed = scan_inner(
            &repo,
            Some(&legacy),
            pruned.path(),
            "0.7.0",
            &test_job(),
            |url, _, _| {
                std::future::ready(if url == repo.api_url() {
                    Ok(serde_json::to_vec(&releases).unwrap())
                } else {
                    Err("offline".into())
                })
            },
        )
        .await
        .unwrap();
        assert_eq!(failed.plugins.len(), 1);
        assert_eq!(
            failed.plugins[0].package_hash,
            legacy.plugins[0].package_hash
        );
        assert!(!failed.plugins[0].icon_checked);
        assert!(failed
            .warnings
            .iter()
            .any(|warning| warning.contains("offline")));
    }

    #[tokio::test]
    async fn unusable_legacy_artwork_is_checked_once_and_does_not_hide_the_plugin() {
        for (path, artwork) in [
            ("assets/icon.bin", b"not an image".to_vec()),
            (
                "assets/icon.svg",
                vec![b' '; plugin_icon::MAX_ICON_BYTES + 1],
            ),
        ] {
            let cache = tempfile::tempdir().unwrap();
            let package = artwork_package("1.0.0", path, &artwork);
            let releases = [artwork_release("v1", &package)];
            let snapshot = scan_fixture(&releases, None, cache.path(), &test_job(), |_| {
                package.clone()
            })
            .await;
            assert!(snapshot.plugins[0].icon.is_none());
            let legacy = without_cached_artwork(&snapshot);
            let checked = scan_fixture(&releases, Some(&legacy), cache.path(), &test_job(), |_| {
                panic!("unusable artwork must be checked in the local package")
            })
            .await;
            assert_eq!(checked.plugins.len(), 1);
            assert!(checked.plugins[0].icon.is_none());
            assert!(checked.plugins[0].icon_checked);
            let pruned = tempfile::tempdir().unwrap();
            let reused = scan_fixture(
                &releases,
                Some(&checked),
                pruned.path(),
                &test_job(),
                |_| panic!("already checked unusable artwork must not trigger another download"),
            )
            .await;
            assert!(reused.plugins[0].icon.is_none());
            assert!(reused.plugins[0].icon_checked);
        }
    }

    #[test]
    fn repository_addresses_normalize_and_reject_unsafe_or_unrelated_addresses() {
        for address in [
            "https://gitee.com/Author/Tools.git/",
            "gitee.com/author/tools",
            "https://gitee.com/author/tools/releases",
            "https://gitee.com/author/tools/releases/tag/v1.0.0",
        ] {
            assert_eq!(Repository::parse(address).unwrap(), repository());
        }
        assert_eq!(
            Repository::parse("https://github.com/Author/Tools")
                .unwrap()
                .url,
            "https://github.com/author/tools"
        );
        for address in [
            "http://gitee.com/author/tools",
            "https://user:pass@gitee.com/author/tools",
            "https://gitee.com:444/author/tools",
            "https://gitee.com.evil.test/author/tools",
            "https://127.0.0.1/author/tools",
            "https://gitee.com/author/tools?access_token=x",
            "https://gitee.com/author/tools#main",
            "https://gitee.com/author/tools/blob/main/a",
            "https://gitee.com/author/tools/releases/download/v1/tool.qplugin",
            "https://gitee.com/author/%2e%2e",
        ] {
            assert!(Repository::parse(address).is_err(), "{address}");
        }
    }

    #[test]
    fn requests_recent_releases_on_each_platform() {
        assert_eq!(
            repository().api_url(),
            "https://gitee.com/api/v5/repos/author/tools/releases?per_page=20&page=1&direction=desc"
        );
        assert_eq!(
            Repository::parse("github.com/author/tools")
                .unwrap()
                .api_url(),
            "https://api.github.com/repos/author/tools/releases?per_page=20&page=1"
        );
    }

    #[tokio::test]
    async fn repeated_checksums_leave_room_for_a_new_plugin_and_keep_the_newest_release() {
        let cache = tempfile::tempdir().unwrap();
        let mut copies: Vec<_> = (0..35)
            .map(|index| format!("copy-{index}.qplugin"))
            .collect();
        let hash = digest(BASE64);
        let mut sums = String::new();
        for name in &copies {
            sums.push_str(&format!("{hash}  {name}\n"));
        }
        sums.push_str(&format!("{}  new.qplugin\n", digest(NETWORK)));
        copies.extend(["new.qplugin".into(), "SHA256SUMS.txt".into()]);
        let mut downloads = Vec::new();
        let snapshot = scan_fixture(
            &[release("v1", &copies)],
            None,
            cache.path(),
            &test_job(),
            |url| {
                let name = url.rsplit('/').next().unwrap();
                if name == "SHA256SUMS.txt" {
                    return sums.as_bytes().to_vec();
                }
                downloads.push(name.to_owned());
                match name {
                    "new.qplugin" => NETWORK.to_vec(),
                    _ => BASE64.to_vec(),
                }
            },
        )
        .await;
        assert_eq!(downloads, ["copy-0.qplugin", "new.qplugin"]);
        assert_eq!(snapshot.plugins.len(), 2);
        assert!(snapshot.warnings.is_empty());

        let files = ["renamed.qplugin", "SHA256SUMS.txt"];
        let refreshed = scan_fixture(
            &[release("v3", &files), release("v2", &files)],
            Some(&snapshot),
            tempfile::tempdir().unwrap().path(),
            &test_job(),
            |url| {
                assert!(url.ends_with("/SHA256SUMS.txt"));
                format!("{hash}  renamed.qplugin").into_bytes()
            },
        )
        .await;
        let tool = refreshed.candidate("dev.qtools.base64", &hash).unwrap();
        assert_eq!(tool.release_tag, "v3");
        assert_eq!(tool.release_url, repository().release_url("v3"));
        assert_eq!(tool.release_notes, "notes v3");
        assert!(tool.download_url.ends_with("/v3/renamed.qplugin"));
        assert!(tool.checksum_verified);
    }

    #[tokio::test]
    async fn same_filename_with_changed_hash_or_size_requires_verification() {
        let cache = tempfile::tempdir().unwrap();
        let names = ["tool.qplugin", "SHA256SUMS.txt"];
        let mut changed = release("v2", &names);
        changed["assets"][0]["size"] = NETWORK.len().into();
        let mut downloads = 0;
        let snapshot = scan_fixture(
            &[release("v3", &names), changed, release("v1", &names)],
            None,
            cache.path(),
            &test_job(),
            |url| {
                if url.ends_with("/SHA256SUMS.txt") {
                    let expected = if url.contains("/v1/") {
                        NETWORK
                    } else {
                        BASE64
                    };
                    return format!("{}  tool.qplugin", digest(expected)).into_bytes();
                }
                downloads += 1;
                if url.contains("/v3/") {
                    BASE64.to_vec()
                } else {
                    NETWORK.to_vec()
                }
            },
        )
        .await;
        assert_eq!(downloads, 3);
        assert_eq!(snapshot.plugins.len(), 2);
        assert_eq!(snapshot.warnings.len(), 1);
        assert!(snapshot.warnings[0].contains("SHA-256"));
        assert!(snapshot.plugins.iter().all(|tool| tool.release_tag != "v2"));
    }

    #[tokio::test]
    async fn package_limit_still_allows_reusing_previous_candidates() {
        let cache = tempfile::tempdir().unwrap();
        let mut previous = RepositorySnapshot::empty(repository());
        previous
            .plugins
            .push(candidate("dev.test.cached", "1.0.0", &digest(NETWORK)));
        let files: Vec<_> = (0..=PACKAGE_LIMIT)
            .map(|index| format!("{index}.qplugin"))
            .collect();
        let cached = release("v1", &["cached.qplugin", "SHA256SUMS.txt"]);
        let mut downloads = 0;
        let snapshot = scan_fixture(
            &[release("v2", &files), cached],
            Some(&previous),
            cache.path(),
            &test_job(),
            |url| {
                if url.ends_with("/SHA256SUMS.txt") {
                    return format!("{}  cached.qplugin", digest(NETWORK)).into_bytes();
                }
                downloads += 1;
                BASE64.to_vec()
            },
        )
        .await;
        assert_eq!(downloads, PACKAGE_LIMIT);
        assert_eq!(snapshot.plugins.len(), 2);
        assert_eq!(snapshot.warnings.len(), 1);
        assert!(snapshot.warnings[0].contains("32 个"));
        assert!(snapshot.warnings[0].contains("1 个附件未检查"));
    }

    #[tokio::test]
    async fn exhausted_download_budget_still_allows_verified_disk_cache() {
        let cache = tempfile::tempdir().unwrap();
        let job = test_job();
        let hash = digest(NETWORK);
        write_cached(cache.path(), NETWORK, &hash).unwrap();
        let files = ["missing.qplugin", "cached.qplugin", "SHA256SUMS.txt"];
        let snapshot = scan_fixture(&[release("v1", &files)], None, cache.path(), &job, |url| {
            assert!(url.ends_with("/SHA256SUMS.txt"));
            job.transferred.store(SCAN_BYTES, Ordering::Relaxed);
            format!(
                "{}  missing.qplugin\n{hash}  cached.qplugin",
                digest(BASE64)
            )
            .into_bytes()
        })
        .await;
        assert_eq!(snapshot.plugins.len(), 1);
        assert_eq!(snapshot.plugins[0].package_hash, hash);
        assert_eq!(snapshot.warnings.len(), 1);
        assert!(snapshot.warnings[0].contains("256 MiB"));
        assert!(snapshot.warnings[0].contains("跳过 1 次下载"));
    }

    #[test]
    fn assets_are_bound_to_repository_and_redirects_remain_https_public_services() {
        let repo = repository();
        assert!(repo.allows_asset("https://gitee.com/author/tools/releases/download/v1/a.qplugin"));
        for address in [
            "https://gitee.com/author/other/releases/download/v1/a.qplugin",
            "https://gitee.com/author/tools-other/releases/download/v1/a.qplugin",
            "https://github.com/author/tools/releases/download/v1/a.qplugin",
            "https://gitee.com/author/tools/releases/download/../../../../evil/a",
        ] {
            assert!(!repo.allows_asset(address), "{address}");
        }
        assert!(allowed_redirect(
            &Url::parse("https://release-assets.githubusercontent.com/path").unwrap()
        ));
        for address in [
            "http://gitee.com/path",
            "https://gitee.com.attacker.test/path",
            "https://localhost/path",
            "https://10.0.0.1/path",
            "https://user@gitee.com/path",
        ] {
            assert!(!allowed_redirect(&Url::parse(address).unwrap()));
        }
    }

    #[test]
    fn both_platform_release_formats_exclude_drafts_previews_sources_and_unrelated_assets() {
        let data = serde_json::json!([
            {"tag_name":"v0.2.0","prerelease":true,"assets":[]},
            {"tag_name":"v0.3.0","draft":true,"assets":[]},
            {"tag_name":"v0.1.0","body":"notes","assets":[
                {"name":"tool.qplugin","browser_download_url":"https://gitee.com/author/tools/releases/download/v0.1.0/tool.qplugin"},
                {"name":"tool-source.zip","browser_download_url":"https://gitee.com/author/tools/releases/download/v0.1.0/tool-source.zip"},
                {"name":"SHA256SUMS.txt","browser_download_url":"https://gitee.com/author/tools/releases/download/v0.1.0/SHA256SUMS.txt"}
            ]}
        ]);
        let releases = parse_releases(&serde_json::to_vec(&data).unwrap(), &repository()).unwrap();
        assert_eq!(releases.len(), 1);
        assert_eq!(releases[0].assets.len(), 2);
        let github = Repository::parse("https://github.com/author/tools").unwrap();
        let json = serde_json::to_string(&data)
            .unwrap()
            .replace("gitee.com", "github.com");
        assert_eq!(
            parse_releases(json.as_bytes(), &github).unwrap()[0].tag,
            "v0.1.0"
        );
        let invalid = json.replace(
            "github.com/author/tools/releases/download",
            "github.com/other/tools/releases/download",
        );
        assert!(parse_releases(invalid.as_bytes(), &github).is_err());
    }

    #[test]
    fn checksum_files_support_standard_formats_and_reject_conflicting_or_invalid_records() {
        let hash = "a".repeat(64);
        let map = checksum_map(
            format!("\u{feff}{hash}  ./deliverables/tool.qplugin\r\n{hash} *second.qplugin\n")
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(map.get("tool.qplugin"), Some(&hash));
        assert_eq!(map.get("second.qplugin"), Some(&hash));
        assert!(checksum_map(b"bad  tool.qplugin").is_err());
        assert!(checksum_map(b"").is_err());
        assert!(checksum_map(
            format!("{hash} tool.qplugin\n{} tool.qplugin", "b".repeat(64)).as_bytes()
        )
        .is_err());
    }

    #[test]
    fn each_plugin_uses_its_own_semver_and_conflicting_same_version_bytes_are_hidden() {
        let mut warnings = Vec::new();
        let selected = select_latest(
            vec![
                candidate("dev.test.a", "1.9.0", "old"),
                candidate("dev.test.b", "0.2.0", "b"),
                candidate("dev.test.a", "1.10.0", "new"),
            ],
            &mut warnings,
        );
        assert_eq!(
            selected
                .iter()
                .map(|c| (c.manifest.id.as_str(), c.manifest.version.as_str()))
                .collect::<Vec<_>>(),
            vec![("dev.test.a", "1.10.0"), ("dev.test.b", "0.2.0")]
        );
        let selected = select_latest(
            vec![
                candidate("dev.test.a", "1.0.0", "a"),
                candidate("dev.test.a", "1.0.0", "b"),
                candidate("dev.test.a", "0.9.0", "c"),
            ],
            &mut warnings,
        );
        assert!(selected.is_empty());
        assert_eq!(warnings.len(), 1);
    }

    #[test]
    fn compatibility_is_recomputed_for_new_host_and_lookup_pins_identity_and_content() {
        let mut snapshot = RepositorySnapshot::empty(repository());
        snapshot
            .plugins
            .push(candidate("dev.test.a", "1.0.0", "hash"));
        snapshot.refresh_compatibility("0.1.0");
        assert!(!snapshot.plugins[0].compatible);
        snapshot.refresh_compatibility("0.2.0");
        assert!(snapshot.plugins[0].compatible);
        assert!(snapshot.candidate("dev.test.a", "hash").is_ok());
        assert!(snapshot.candidate("dev.test.b", "hash").is_err());
        assert!(snapshot.candidate("dev.test.a", "changed").is_err());
    }

    #[test]
    fn cache_is_hash_addressed_and_detects_corruption_without_path_traversal() {
        let directory = std::env::temp_dir().join(format!(
            "qtools-repository-test-{}",
            plugin::make_session_id(crate::model::now_millis())
        ));
        let bytes = b"archive bytes";
        let hash = digest(bytes);
        write_cached(&directory, bytes, &hash).unwrap();
        assert_eq!(read_cached(&directory, &hash).unwrap(), bytes);
        fs::write(cache_path(&directory, &hash).unwrap(), "changed").unwrap();
        assert!(read_cached(&directory, &hash).is_err());
        assert!(read_cached(&directory, "../outside").is_err());
        write_cached(&directory, bytes, &hash).unwrap();
        assert_eq!(read_cached(&directory, &hash).unwrap(), bytes);
        fs::remove_file(cache_path(&directory, &hash).unwrap()).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[tokio::test]
    async fn cancellation_interrupts_waiting_io_and_job_drop_releases_identifier() {
        let jobs = Jobs::default();
        let report = Arc::new(|_: Progress| {});
        let job = jobs.start("test-job".into(), report.clone()).unwrap();
        assert!(jobs.start("test-job".into(), report.clone()).is_err());
        jobs.cancel("test-job").unwrap();
        assert!(job
            .wait(tokio::time::sleep(Duration::from_secs(20)))
            .await
            .is_err());
        drop(job);
        assert!(jobs.start("test-job".into(), report).is_ok());
    }

    #[tokio::test]
    #[ignore = "requires public Gitee network access"]
    async fn live_public_gitee_release_is_discovered_and_prepared() {
        let repo = Repository::parse("https://gitee.com/luoyu318/qtools-plugins").unwrap();
        let cache = tempfile::tempdir().unwrap();
        let host_version = env!("CARGO_PKG_VERSION");
        let snapshot = scan(&repo, None, cache.path(), host_version, &test_job())
            .await
            .unwrap();
        for tool in &snapshot.plugins {
            println!(
                "{} {} ({})",
                tool.manifest.id, tool.manifest.version, tool.release_tag
            );
        }
        assert!(snapshot.warnings.is_empty(), "{:?}", snapshot.warnings);
        assert!(snapshot.plugins.len() >= 8);
        assert!(snapshot
            .plugins
            .iter()
            .any(|tool| tool.manifest.id == "com.qtools.lan-transfer"));
        assert!(snapshot
            .plugins
            .iter()
            .all(|candidate| candidate.checksum_verified));
        let candidate = snapshot
            .plugins
            .iter()
            .find(|candidate| candidate.manifest.id == "dev.qtools.json-tool")
            .unwrap();
        let bytes = prepare(candidate, &repo, cache.path(), &test_job())
            .await
            .unwrap();
        assert_eq!(
            plugin::validate_package(&bytes, host_version)
                .unwrap()
                .package_hash,
            candidate.package_hash
        );
        let refreshed = scan(
            &repo,
            Some(&snapshot),
            cache.path(),
            host_version,
            &test_job(),
        )
        .await
        .unwrap();
        assert!(refreshed.warnings.is_empty(), "{:?}", refreshed.warnings);
        assert_eq!(refreshed.plugins.len(), snapshot.plugins.len());
        for tool in &snapshot.plugins {
            refreshed
                .candidate(&tool.manifest.id, &tool.package_hash)
                .unwrap();
        }
    }
}
