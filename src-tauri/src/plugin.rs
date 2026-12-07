use crate::model::{Entry, LaunchTarget};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{Cursor, Read},
    path::{Component, Path},
    time::SystemTime,
};
#[cfg(test)]
use std::{io::Write, path::PathBuf, time::UNIX_EPOCH};
use zip::ZipArchive;

pub const MAX_PACKAGE_BYTES: usize = 25 * 1024 * 1024;
pub const MAX_UNPACKED_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_FILES: usize = 256;
pub const MAX_STORAGE_BYTES: usize = 1024 * 1024;
pub const MAX_STORAGE_VALUE_BYTES: usize = 64 * 1024;
pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestV1 {
    pub manifest_version: u8,
    pub id: String,
    pub version: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub publisher: String,
    pub engines: Engines,
    pub entry: String,
    #[serde(default)]
    pub icon: Option<String>,
    pub contributes: Contributions,
    #[serde(default)]
    pub permissions: Vec<Permission>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "non_null_data"
    )]
    pub data: Option<DataCompatibility>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataCompatibility {
    pub version: u32,
    #[serde(default)]
    pub compatible_versions: Vec<u32>,
}

fn non_null_data<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<DataCompatibility>, D::Error> {
    DataCompatibility::deserialize(deserializer).map(Some)
}

impl ManifestV1 {
    pub fn data_version(&self) -> u32 {
        self.data.as_ref().map_or(1, |data| data.version)
    }
    pub fn accepts_data_version(&self, version: u32) -> bool {
        self.data_version() == version
            || self
                .data
                .as_ref()
                .is_some_and(|data| data.compatible_versions.contains(&version))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Engines {
    pub qtools: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Contributions {
    pub commands: Vec<PluginCommand>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginCommand {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub keywords: Vec<String>,
    #[serde(default)]
    pub accepts: Option<AcceptedContext>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AcceptedContext {
    #[serde(default)]
    pub text_mime_types: Vec<String>,
    #[serde(default)]
    pub file_extensions: Vec<String>,
    #[serde(default)]
    pub image: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Permission {
    pub id: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDescriptor {
    pub manifest_version: u8,
    pub id: String,
    pub version: String,
    pub name: String,
    pub description: String,
    pub publisher: String,
    pub icon: Option<String>,
    pub commands: Vec<PluginCommand>,
    pub permissions: Vec<Permission>,
    pub granted_permissions: Vec<String>,
    pub enabled: bool,
    pub package_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<DataCompatibility>,
}

#[derive(Clone, Debug)]
pub struct InstalledPlugin {
    pub descriptor: PluginDescriptor,
    pub manifest: ManifestV1,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedPackage {
    pub manifest: ManifestV1,
    pub package_hash: String,
    pub compressed_bytes: usize,
    pub unpacked_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing: Option<ExistingPackage>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingPackage {
    pub version: String,
    pub package_hash: String,
    pub granted_permissions: Vec<String>,
}

#[derive(Debug)]
pub struct ValidatedPackage {
    pub manifest: ManifestV1,
    pub package_hash: String,
    pub files: HashMap<String, Vec<u8>>,
    pub unpacked_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFile {
    pub path: String,
    pub content: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeBundle {
    pub manifest: ManifestV1,
    pub package_hash: String,
    pub icon: Option<String>,
    pub entry_html: String,
    pub files: Vec<RuntimeFile>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextContext {
    pub kind: String,
    pub source: String,
    pub mime_type: String,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartSessionInput {
    pub plugin_id: String,
    pub command_id: String,
    pub invocation: String,
    pub query: String,
    #[serde(default)]
    pub context: Option<TextContext>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activation {
    pub session_id: String,
    pub command_id: String,
    pub invocation: String,
    pub query: String,
    pub context: Option<TextContext>,
    pub theme: String,
    pub accent_color: String,
}

#[derive(Clone, Debug)]
pub struct Session {
    pub plugin_id: String,
    pub command_id: String,
    pub granted_permissions: HashSet<String>,
    pub requests: VecDeque<u64>,
    pub last_request_id: u64,
    pub ready: bool,
    pub owner_label: String,
    pub view_state: Option<serde_json::Value>,
    pub pending_transfer: Option<SessionTransfer>,
    pub transfer_generation: u64,
}

#[derive(Clone, Debug)]
pub struct SessionTransfer {
    pub target_label: String,
    pub view_state: Option<serde_json::Value>,
    pub generation: u64,
}

impl Session {
    pub fn is_open_detached_tool(&self, plugin_id: &str, command_id: &str) -> bool {
        if self.plugin_id != plugin_id || self.command_id != command_id {
            return false;
        }
        if self.owner_label != "main" && self.pending_transfer.is_none() {
            return true;
        }
        self.pending_transfer
            .as_ref()
            .is_some_and(|transfer| transfer.target_label.starts_with("plugin-"))
    }

    pub fn is_detaching_to_window(&self, plugin_id: &str, command_id: &str) -> bool {
        self.plugin_id == plugin_id
            && self.command_id == command_id
            && self
                .pending_transfer
                .as_ref()
                .is_some_and(|transfer| transfer.target_label.starts_with("plugin-"))
    }

    pub fn owns_window(&self, label: &str) -> bool {
        self.owner_label == label
    }

    pub fn can_load_window(&self, label: &str) -> bool {
        self.owns_window(label)
            || self
                .pending_transfer
                .as_ref()
                .is_some_and(|transfer| transfer.target_label == label)
    }

    pub fn begin_transfer(
        &mut self,
        source_label: &str,
        target_label: String,
        view_state: Option<serde_json::Value>,
    ) -> Result<u64, String> {
        if !self.owns_window(source_label) || self.owner_label == target_label {
            return Err("插件窗口身份不匹配。".into());
        }
        if !self.ready {
            return Err("插件会话尚未就绪。".into());
        }
        if self.pending_transfer.is_some() {
            return Err("插件正在迁移，请稍候再试。".into());
        }
        self.transfer_generation = self.transfer_generation.wrapping_add(1);
        self.pending_transfer = Some(SessionTransfer {
            target_label,
            view_state,
            generation: self.transfer_generation,
        });
        Ok(self.transfer_generation)
    }

    pub fn mark_ready(&mut self, label: &str) -> Result<Option<String>, String> {
        if self.owns_window(label) {
            self.ready = true;
            return Ok(None);
        }
        if !self.can_load_window(label) {
            return Err("插件窗口身份不匹配。".into());
        }
        let transfer = self.pending_transfer.take().ok_or("插件迁移已取消。")?;
        let previous_owner = std::mem::replace(&mut self.owner_label, transfer.target_label);
        self.view_state = transfer.view_state;
        // A newly created iframe starts its own request sequence. Keep the session's
        // rate-limit history, but reject every request from the previous window.
        self.last_request_id = 0;
        self.ready = true;
        Ok(Some(previous_owner))
    }

    pub fn launch_view_state(&self, label: &str) -> Option<serde_json::Value> {
        self.pending_transfer
            .as_ref()
            .filter(|transfer| transfer.target_label == label)
            .map_or_else(
                || self.view_state.clone(),
                |transfer| transfer.view_state.clone(),
            )
    }

    pub fn cancel_transfer(&mut self, generation: u64) -> Option<SessionTransfer> {
        if self
            .pending_transfer
            .as_ref()
            .is_some_and(|transfer| transfer.generation == generation)
        {
            self.pending_transfer.take()
        } else {
            None
        }
    }
}

pub fn inject_state_bridge(html: &str, session_id: &str) -> String {
    let assets = format!(
        "<style data-qtools-scrollbars>{}</style><script src=\"/{session_id}/__qtools_state_bridge__.js\"></script>",
        include_str!("../../src/scrollbars.css")
    );
    let lower = html.to_ascii_lowercase();
    let insertion = lower.find("</head>").unwrap_or_else(|| {
        lower.find("<body").unwrap_or_else(|| {
            if let Some(doctype) = lower.find("<!doctype") {
                lower[doctype..]
                    .find('>')
                    .map_or(0, |end| doctype + end + 1)
            } else {
                0
            }
        })
    });
    let mut result = String::with_capacity(html.len() + assets.len());
    result.push_str(&html[..insertion]);
    result.push_str(&assets);
    result.push_str(&html[insertion..]);
    result
}

#[cfg(test)]
pub fn permission_granted(
    session: &Session,
    current_permissions: &[String],
    permission: &str,
) -> bool {
    session.granted_permissions.contains(permission)
        && current_permissions
            .iter()
            .any(|current| current == permission)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLaunch {
    pub activation: Activation,
    pub runtime: RuntimeBundle,
    pub runtime_url: String,
    pub granted_permissions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_state: Option<serde_json::Value>,
}

pub fn validate_package(bytes: &[u8], host_version: &str) -> Result<ValidatedPackage, String> {
    validate_package_inner(bytes, Some(host_version))
}

/// Inspect release archives without hiding plugins requiring a newer host.
/// Installation still goes through `validate_package` with the real host version.
pub fn validate_repository_package(bytes: &[u8]) -> Result<ValidatedPackage, String> {
    validate_package_inner(bytes, None)
}

fn validate_package_inner(bytes: &[u8], host_version: Option<&str>) -> Result<ValidatedPackage, String> {
    if bytes.is_empty() || bytes.len() > MAX_PACKAGE_BYTES {
        return Err("插件包必须小于 25 MB。".into());
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| format!("无法读取 .qplugin 压缩包：{e}"))?;
    if archive.len() == 0 || archive.len() > MAX_FILES {
        return Err(format!("插件包文件数必须在 1 到 {MAX_FILES} 之间。"));
    }
    let mut files = HashMap::new();
    let mut seen = HashSet::new();
    let mut unpacked_bytes = 0_u64;
    for index in 0..archive.len() {
        let mut file = archive
            .by_index(index)
            .map_err(|e| format!("无法读取插件包文件：{e}"))?;
        let raw_name = file.name().to_owned();
        if file.is_symlink() {
            return Err("插件包不能包含符号链接。".into());
        }
        let trimmed_name = raw_name.trim_end_matches('/');
        validate_package_path(trimmed_name)?;
        let folded = trimmed_name.to_ascii_lowercase();
        if !seen.insert(folded) {
            return Err(format!("插件包包含重复或大小写冲突的路径：{trimmed_name}"));
        }
        let enclosed = file
            .enclosed_name()
            .ok_or_else(|| format!("插件包路径不安全：{trimmed_name}"))?;
        if enclosed
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(format!("插件包路径不安全：{trimmed_name}"));
        }
        if file.is_dir() {
            continue;
        }
        if file.size() > MAX_FILE_BYTES {
            return Err(format!("插件包单个文件超过 4 MB：{trimmed_name}"));
        }
        unpacked_bytes = unpacked_bytes.saturating_add(file.size());
        if unpacked_bytes > MAX_UNPACKED_BYTES {
            return Err("插件包解压后不能超过 20 MB。".into());
        }
        let expected_size = file.size();
        let mut content = Vec::with_capacity(expected_size as usize);
        let mut limited = (&mut file).take(MAX_FILE_BYTES + 1);
        limited
            .read_to_end(&mut content)
            .map_err(|e| format!("解压插件文件失败：{e}"))?;
        drop(limited);
        if content.len() as u64 != expected_size || content.len() as u64 > MAX_FILE_BYTES {
            return Err(format!("插件包文件大小不匹配：{trimmed_name}"));
        }
        files.insert(trimmed_name.to_string(), content);
    }
    let manifest_bytes = files
        .get("manifest.json")
        .ok_or("插件包缺少 manifest.json")?;
    if manifest_bytes.len() > 128 * 1024 {
        return Err("插件清单不能超过 128 KB。".into());
    }
    let manifest: ManifestV1 =
        serde_json::from_slice(manifest_bytes).map_err(|e| format!("插件清单格式无效：{e}"))?;
    validate_manifest(&manifest, host_version, &files)?;
    let package_hash = format!("{:x}", Sha256::digest(bytes));
    Ok(ValidatedPackage {
        manifest,
        package_hash,
        files,
        unpacked_bytes,
    })
}

pub(crate) fn validate_package_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.len() > 240
        || path.starts_with('/')
        || path.contains('\\')
        || path.contains(':')
        || !path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
        || path.split('/').any(|part| {
            let base = part
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end_matches(|character| character == ' ' || character == '.');
            let reserved = matches!(
                base.to_ascii_uppercase().as_str(),
                "CON"
                    | "PRN"
                    | "AUX"
                    | "NUL"
                    | "COM1"
                    | "COM2"
                    | "COM3"
                    | "COM4"
                    | "COM5"
                    | "COM6"
                    | "COM7"
                    | "COM8"
                    | "COM9"
                    | "LPT1"
                    | "LPT2"
                    | "LPT3"
                    | "LPT4"
                    | "LPT5"
                    | "LPT6"
                    | "LPT7"
                    | "LPT8"
                    | "LPT9"
            );
            part.is_empty()
                || part == "."
                || part == ".."
                || part.ends_with(' ')
                || part.ends_with('.')
                || reserved
        })
    {
        return Err(format!("插件包路径无效：{path}"));
    }
    Ok(())
}

pub fn valid_plugin_id(value: &str) -> bool {
    let labels: Vec<_> = value.split('.').collect();
    labels.len() >= 2
        && (5..=128).contains(&value.len())
        && !matches!(
            labels[0].to_ascii_uppercase().as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
        && labels.iter().all(|label| {
            !label.is_empty()
                && (label.as_bytes()[0].is_ascii_lowercase()
                    || label.as_bytes()[0].is_ascii_digit())
                && label
                    .as_bytes()
                    .last()
                    .is_some_and(|byte| byte.is_ascii_alphanumeric())
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
}

fn validate_manifest(
    manifest: &ManifestV1,
    host_version: Option<&str>,
    files: &HashMap<String, Vec<u8>>,
) -> Result<(), String> {
    if !matches!(manifest.manifest_version, 1 | 2) {
        return Err("只支持 manifestVersion 1 和 2。".into());
    }
    if !valid_plugin_id(&manifest.id) {
        return Err("插件 ID 必须为小写反向域名格式。".into());
    }
    let _version = Version::parse(&manifest.version)
        .map_err(|_| "插件版本必须是有效的 SemVer。".to_string())?;
    let requirement = VersionReq::parse(&manifest.engines.qtools)
        .map_err(|_| "Qtools 兼容范围不是有效的 SemVer 范围。".to_string())?;
    if let Some(host_version) = host_version {
        let host = Version::parse(host_version).map_err(|_| "Qtools 版本配置无效。".to_string())?;
        if !requirement.matches(&host) {
            return Err(format!(
                "此插件需要 Qtools {}，当前版本为 {}。",
                manifest.engines.qtools, host
            ));
        }
    }
    if manifest.name.trim().is_empty()
        || manifest.name.chars().count() > 64
        || manifest.description.chars().count() > 240
        || manifest.publisher.chars().count() > 80
    {
        return Err("插件名称、说明或发布者信息超出限制。".into());
    }
    validate_package_path(&manifest.entry)?;
    if !manifest.entry.to_ascii_lowercase().ends_with(".html")
        || !files.contains_key(&manifest.entry)
    {
        return Err("插件入口 HTML 文件不存在。".into());
    }
    if let Some(icon) = &manifest.icon {
        validate_package_path(icon)?;
        if !files.contains_key(icon) {
            return Err("插件图标文件不存在。".into());
        }
    }
    let permissions: HashMap<_, _> = manifest
        .permissions
        .iter()
        .map(|permission| (permission.id.as_str(), permission))
        .collect();
    if permissions.len() != manifest.permissions.len()
        || permissions.len()
            > if manifest.manifest_version == 1 {
                16
            } else {
                32
            }
    {
        return Err("插件权限重复或数量超过限制。".into());
    }
    const V1_PERMISSIONS: &[&str] = &[
        "context.text",
        "clipboard.readText",
        "storage",
        "ui.notify",
        "shell.openUrl",
    ];
    let allowed = if manifest.manifest_version == 1 {
        V1_PERMISSIONS
    } else {
        V2_PERMISSIONS
    };
    for permission in &manifest.permissions {
        if !allowed.contains(&permission.id.as_str())
            || permission.reason.trim().chars().count() < 8
            || permission.reason.chars().count() > 200
        {
            return Err(format!("插件权限说明无效：{}", permission.id));
        }
    }
    if let Some(data) = &manifest.data {
        if manifest.manifest_version != 2
            || !manifest
                .permissions
                .iter()
                .any(|permission| permission.id == "storage")
            || data.version == 0
            || data.version > i32::MAX as u32
            || data.compatible_versions.len() > 32
            || data
                .compatible_versions
                .iter()
                .any(|version| *version == 0 || *version > i32::MAX as u32)
            || data
                .compatible_versions
                .iter()
                .collect::<HashSet<_>>()
                .len()
                != data.compatible_versions.len()
        {
            return Err(
                "插件数据版本声明无效（仅支持 v2 storage，版本为正整数，兼容版本不可重复）。"
                    .into(),
            );
        }
    }
    let commands = &manifest.contributes.commands;
    if commands.is_empty() || commands.len() > 32 {
        return Err("插件必须声明 1 到 32 条命令。".into());
    }
    let mut ids = HashSet::new();
    let mut folded_ids = HashSet::new();
    for command in commands {
        let id = command.id.as_str();
        if id.is_empty()
            || id.len() > 48
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            || id.starts_with('-')
            || id.ends_with('-')
            || id.contains("--")
            || !ids.insert(id)
            || !folded_ids.insert(id.to_ascii_lowercase())
            || command.title.trim().is_empty()
            || command.title.chars().count() > 64
            || command.description.chars().count() > 160
            || command.keywords.is_empty()
            || command.keywords.len() > 24
            || command
                .keywords
                .iter()
                .any(|keyword| keyword.trim().is_empty() || keyword.chars().count() > 48)
        {
            return Err(format!("插件命令定义无效：{}", command.id));
        }
        if let Some(accepts) = &command.accepts {
            if accepts.text_mime_types.len() > 16
                || accepts.file_extensions.len() > 24
                || accepts.text_mime_types.iter().collect::<HashSet<_>>().len()
                    != accepts.text_mime_types.len()
                || accepts.file_extensions.iter().collect::<HashSet<_>>().len()
                    != accepts.file_extensions.len()
            {
                return Err(format!("命令上下文定义无效：{}", command.id));
            }
            if manifest.manifest_version == 1
                && (accepts.image || !accepts.file_extensions.is_empty())
            {
                return Err(format!(
                    "命令 {} 声明了当前运行时尚不支持的图片或文件上下文。",
                    command.id
                ));
            }
            if !accepts.text_mime_types.is_empty() && !permissions.contains_key("context.text") {
                return Err(format!(
                    "命令 {} 接受文本，必须声明 context.text 权限。",
                    command.id
                ));
            }
            if !accepts.file_extensions.is_empty()
                && !permissions.contains_key("context.files.selected")
            {
                return Err(format!(
                    "命令 {} 接受文件，必须声明 context.files.selected 权限。",
                    command.id
                ));
            }
            if accepts.image && !permissions.contains_key("context.image") {
                return Err(format!(
                    "命令 {} 接受图片，必须声明 context.image 权限。",
                    command.id
                ));
            }
            for mime in &accepts.text_mime_types {
                let mut parts = mime.split('/');
                if !parts.next().is_some_and(|part| !part.is_empty())
                    || !parts.next().is_some_and(|part| !part.is_empty())
                    || parts.next().is_some()
                    || !mime
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-/*".contains(&byte))
                {
                    return Err(format!("命令 {} 的 MIME 类型无效：{mime}", command.id));
                }
            }
            for extension in &accepts.file_extensions {
                if !extension.starts_with('.')
                    || extension.len() > 16
                    || !extension[1..]
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"._+-".contains(&byte))
                {
                    return Err(format!("命令 {} 的文件扩展名无效：{extension}", command.id));
                }
            }
        }
    }
    Ok(())
}

pub(crate) const V2_PERMISSIONS: &[&str] = &[
    "context.text",
    "context.image",
    "context.files.selected",
    "storage",
    "clipboard.readText",
    "clipboard.writeText",
    "clipboard.readImage",
    "clipboard.writeImage",
    "ui.notify",
    "ui.resize",
    "shell.openUrl",
    "network.request",
    "network.private",
    "credentials.use",
    "fs.read",
    "fs.write",
    "fs.delete",
    "fs.watch",
    "fs.network",
    "process.execute",
];

pub fn inspect(bytes: &[u8], host_version: &str) -> Result<InspectedPackage, String> {
    let package = validate_package(bytes, host_version)?;
    Ok(InspectedPackage {
        manifest: package.manifest,
        package_hash: package.package_hash,
        compressed_bytes: bytes.len(),
        unpacked_bytes: package.unpacked_bytes,
        existing: None,
    })
}

#[cfg(test)]
pub fn unpack_install(
    package: &ValidatedPackage,
    plugin_root: &Path,
) -> Result<Option<PathBuf>, String> {
    fs::create_dir_all(plugin_root).map_err(|e| format!("无法创建插件目录：{e}"))?;
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let stage = plugin_root.join(format!(".stage-{}-{suffix}", std::process::id()));
    fs::create_dir(&stage).map_err(|e| format!("无法创建插件暂存目录：{e}"))?;
    let write_result = (|| -> Result<(), String> {
        for (relative, content) in &package.files {
            let path = Path::new(relative);
            if path
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
            {
                return Err(format!("插件包路径不安全：{relative}"));
            }
            let target = stage.join(path);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("无法创建插件资源目录：{e}"))?;
            }
            let mut file =
                fs::File::create(&target).map_err(|e| format!("无法写入插件文件：{e}"))?;
            file.write_all(content)
                .map_err(|e| format!("无法写入插件文件：{e}"))?;
        }
        Ok(())
    })();
    if let Err(message) = write_result {
        let _ = fs::remove_dir_all(&stage);
        return Err(message);
    }
    let destination = plugin_root.join(&package.manifest.id);
    let backup = plugin_root.join(format!(".backup-{}-{suffix}", package.manifest.id));
    let had_previous = match fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => true,
        Ok(_) => {
            let _ = fs::remove_dir_all(&stage);
            return Err("现有插件目录不是安全的普通目录，已拒绝覆盖。".into());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("无法检查现有插件目录：{error}"));
        }
    };
    if had_previous {
        if let Err(error) = fs::rename(&destination, &backup) {
            let _ = fs::remove_dir_all(&stage);
            return Err(format!("无法暂存旧插件版本：{error}"));
        }
    }
    if let Err(error) = fs::rename(&stage, &destination) {
        if had_previous {
            let _ = fs::rename(&backup, &destination);
        }
        let _ = fs::remove_dir_all(&stage);
        return Err(format!("安装插件失败：{error}"));
    }
    Ok(had_previous.then_some(backup))
}

pub fn descriptor(
    manifest: ManifestV1,
    package_hash: String,
    enabled: bool,
    granted_permissions: Vec<String>,
) -> PluginDescriptor {
    PluginDescriptor {
        data: manifest.data.clone(),
        manifest_version: manifest.manifest_version,
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        name: manifest.name.clone(),
        description: manifest.description.clone(),
        publisher: manifest.publisher.clone(),
        icon: None,
        commands: manifest.contributes.commands.clone(),
        permissions: manifest.permissions.clone(),
        granted_permissions,
        enabled,
        package_hash,
    }
}

pub fn command_entries(plugins: &[InstalledPlugin]) -> Vec<Entry> {
    plugins
        .iter()
        .filter(|plugin| plugin.descriptor.enabled)
        .flat_map(|plugin| {
            plugin
                .manifest
                .contributes
                .commands
                .iter()
                .map(|command| Entry {
                    id: format!("plugin:{}/{}", plugin.manifest.id, command.id),
                    title: command.title.clone(),
                    subtitle: if command.description.is_empty() {
                        plugin.manifest.name.clone()
                    } else {
                        format!("{} · {}", plugin.manifest.name, command.description)
                    },
                    kind: "plugin".into(),
                    source: "plugin".into(),
                    target: LaunchTarget::Plugin {
                        plugin_id: plugin.manifest.id.clone(),
                        command_id: command.id.clone(),
                    },
                    icon: plugin.descriptor.icon.clone(),
                    aliases: command.keywords.clone(),
                    hidden: false,
                })
        })
        .collect()
}

pub fn accepting_text(plugins: &[InstalledPlugin], mime_type: &str) -> Vec<Entry> {
    plugins
        .iter()
        .filter(|plugin| {
            plugin.descriptor.enabled
                && plugin
                    .descriptor
                    .granted_permissions
                    .iter()
                    .any(|permission| permission == "context.text")
        })
        .flat_map(|plugin| {
            plugin
                .manifest
                .contributes
                .commands
                .iter()
                .filter(move |command| {
                    command.accepts.as_ref().is_some_and(|accepts| {
                        accepts.text_mime_types.iter().any(|accepted| {
                            accepted == mime_type
                                || accepted == "text/*" && mime_type.starts_with("text/")
                        })
                    })
                })
                .map(|command| Entry {
                    id: format!("plugin:{}/{}", plugin.manifest.id, command.id),
                    title: command.title.clone(),
                    subtitle: format!("{} · {}", plugin.manifest.name, command.description),
                    kind: "plugin".into(),
                    source: "plugin".into(),
                    target: LaunchTarget::Plugin {
                        plugin_id: plugin.manifest.id.clone(),
                        command_id: command.id.clone(),
                    },
                    icon: plugin.descriptor.icon.clone(),
                    aliases: command.keywords.clone(),
                    hidden: false,
                })
        })
        .collect()
}

pub fn load_runtime(plugin: &InstalledPlugin, plugin_root: &Path) -> Result<RuntimeBundle, String> {
    if !plugin.descriptor.enabled {
        return Err("插件已停用。".into());
    }
    let directory = plugin_root.join(&plugin.manifest.id);
    if fs::symlink_metadata(&directory)
        .map_err(|e| format!("无法检查插件运行目录：{e}"))?
        .file_type()
        .is_symlink()
    {
        return Err("插件运行目录不能是符号链接。".into());
    }
    let mut files = Vec::new();
    let mut stack = vec![directory.clone()];
    while let Some(parent) = stack.pop() {
        for item in fs::read_dir(parent).map_err(|e| format!("无法读取插件目录：{e}"))? {
            let item = item.map_err(|e| format!("无法读取插件资源：{e}"))?;
            let path = item.path();
            let meta = fs::symlink_metadata(&path).map_err(|e| format!("无法检查插件资源：{e}"))?;
            if meta.file_type().is_symlink() {
                return Err("插件资源目录中发现符号链接，已拒绝加载。".into());
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            let extension = path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("");
            if !matches!(
                extension.to_ascii_lowercase().as_str(),
                "html" | "js" | "css"
            ) {
                continue;
            }
            if meta.len() > MAX_FILE_BYTES {
                return Err("插件运行资源超过单文件限制。".into());
            }
            let relative = path
                .strip_prefix(&directory)
                .map_err(|_| "插件资源目录异常。")?
                .to_string_lossy()
                .replace('\\', "/");
            let text = fs::read_to_string(&path)
                .map_err(|_| format!("插件运行资源必须是 UTF-8 文本：{relative}"))?;
            files.push(RuntimeFile {
                path: relative,
                content: text,
            });
        }
    }
    let entry_path = directory.join(&plugin.manifest.entry);
    let entry_html =
        fs::read_to_string(&entry_path).map_err(|e| format!("无法读取插件入口：{e}"))?;
    Ok(RuntimeBundle {
        manifest: plugin.manifest.clone(),
        package_hash: plugin.descriptor.package_hash.clone(),
        icon: plugin.descriptor.icon.clone(),
        entry_html,
        files,
    })
}

pub fn make_session_id(seed: u64) -> String {
    use std::hash::{BuildHasher, Hash, Hasher};
    let builder = std::collections::hash_map::RandomState::new();
    let mut hasher = builder.build_hasher();
    seed.hash(&mut hasher);
    SystemTime::now().hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

    const MANIFEST: &str = r#"{
      "manifestVersion":1,"id":"dev.qtools.base64","version":"0.1.0",
      "name":"Base64","description":"Convert text","publisher":"Qtools",
      "engines":{"qtools":">=0.1.0, <1.0.0"},"entry":"dist/index.html",
      "contributes":{"commands":[{"id":"encode-text","title":"Encode","keywords":["base64"],"accepts":{"textMimeTypes":["text/plain"]}}]},
      "permissions":[{"id":"context.text","reason":"Process selected text input"}]
    }"#;

    fn package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut zip = ZipWriter::new(cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, content) in entries {
            zip.start_file(name, options).unwrap();
            zip.write_all(content).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn valid_package() -> Vec<u8> {
        package(&[
            ("manifest.json", MANIFEST.as_bytes()),
            ("dist/index.html", b"<html></html>"),
        ])
    }

    fn session() -> Session {
        Session {
            plugin_id: "dev.example.plugin".into(),
            command_id: "convert".into(),
            granted_permissions: ["context.text".into()].into_iter().collect(),
            requests: VecDeque::new(),
            last_request_id: 0,
            ready: false,
            owner_label: "main".into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        }
    }

    #[test]
    fn detached_tool_identity_matches_plugin_and_command_only() {
        let mut detached = session();
        detached.plugin_id = "dev.qtools.json".into();
        detached.command_id = "format".into();
        detached.owner_label = "plugin-session-json".into();

        assert!(detached.is_open_detached_tool("dev.qtools.json", "format"));
        assert!(!detached.is_open_detached_tool("dev.qtools.json", "minify"));
        assert!(!detached.is_open_detached_tool("dev.qtools.other", "format"));

        detached.owner_label = "main".into();
        assert!(!detached.is_open_detached_tool("dev.qtools.json", "format"));
        detached.pending_transfer = Some(SessionTransfer {
            target_label: "plugin-session-json".into(),
            view_state: None,
            generation: 1,
        });
        assert!(detached.is_open_detached_tool("dev.qtools.json", "format"));
        assert!(detached.is_detaching_to_window("dev.qtools.json", "format"));
        detached.owner_label = "plugin-session-json".into();
        detached.pending_transfer = Some(SessionTransfer {
            target_label: "main".into(),
            view_state: None,
            generation: 1,
        });
        assert!(!detached.is_open_detached_tool("dev.qtools.json", "format"));
        assert!(!detached.is_detaching_to_window("dev.qtools.json", "format"));
    }

    #[test]
    fn embedded_session_becomes_ready_without_changing_owner_or_request_sequence() {
        let mut session = session();
        assert!(session.owns_window("main"));
        assert!(!session.can_load_window("settings"));
        assert!(!session.can_load_window("plugin-another-session"));
        assert!(session
            .begin_transfer("main", "plugin-test".into(), None)
            .is_err());
        assert_eq!(session.mark_ready("main").unwrap(), None);
        session.last_request_id = 42;
        assert_eq!(session.mark_ready("main").unwrap(), None);
        assert_eq!(session.last_request_id, 42);
        assert!(session.ready);
    }

    #[test]
    fn target_ready_atomically_moves_ownership_and_resets_only_request_sequence() {
        let mut session = session();
        session.mark_ready("main").unwrap();
        session.requests.push_back(123);
        session.last_request_id = 42;
        let state = serde_json::json!({ "input": "用户输入", "output": "conversion" });
        session
            .begin_transfer("main", "plugin-test".into(), Some(state.clone()))
            .unwrap();
        // A staged target may load/acknowledge readiness, but cannot act as owner.
        assert!(session.owns_window("main"));
        assert!(!session.owns_window("plugin-test"));
        assert!(session.can_load_window("plugin-test"));
        assert_eq!(session.launch_view_state("main"), None);
        assert_eq!(
            session.launch_view_state("plugin-test"),
            Some(state.clone())
        );
        assert_eq!(
            session.mark_ready("plugin-test").unwrap(),
            Some("main".into())
        );
        assert!(session.owns_window("plugin-test"));
        assert!(!session.can_load_window("main"));
        assert!(session.mark_ready("main").is_err());
        assert_eq!(session.last_request_id, 0);
        assert_eq!(session.requests, VecDeque::from([123]));
        assert_eq!(session.view_state, Some(state));
        assert!(session.pending_transfer.is_none());
    }

    #[test]
    fn cancelled_transfer_keeps_source_state_and_old_timeout_cannot_cancel_retry() {
        let mut session = session();
        session.mark_ready("main").unwrap();
        let original = serde_json::json!({ "input": "original" });
        session.view_state = Some(original.clone());
        let generation = session
            .begin_transfer(
                "main",
                "plugin-test".into(),
                Some(serde_json::json!({ "input": "pending" })),
            )
            .unwrap();
        assert!(session.cancel_transfer(generation + 1).is_none());
        assert!(session.cancel_transfer(generation).is_some());
        assert!(session.owns_window("main"));
        assert_eq!(session.view_state, Some(original));
        assert!(!session.can_load_window("plugin-test"));
        assert!(session.mark_ready("plugin-test").is_err());
        let retry = session
            .begin_transfer("main", "plugin-test".into(), None)
            .unwrap();
        assert_ne!(retry, generation);
        assert!(session.cancel_transfer(generation).is_none());
        assert!(session.pending_transfer.is_some());
        assert!(session.cancel_transfer(retry).is_some());
    }

    #[test]
    fn transfer_requires_ready_owner_and_cannot_overlap_or_target_self() {
        let mut session = session();
        session.mark_ready("main").unwrap();
        assert!(session
            .begin_transfer("settings", "plugin-test".into(), None)
            .is_err());
        assert!(session.begin_transfer("main", "main".into(), None).is_err());
        session
            .begin_transfer("main", "plugin-test".into(), None)
            .unwrap();
        assert!(session
            .begin_transfer("main", "plugin-other".into(), None)
            .is_err());
        assert!(session
            .begin_transfer("plugin-test", "main".into(), None)
            .is_err());
        session.mark_ready("plugin-test").unwrap();
        session
            .begin_transfer("plugin-test", "main".into(), None)
            .unwrap();
        assert_eq!(
            session.mark_ready("main").unwrap(),
            Some("plugin-test".into())
        );
        assert!(session.owns_window("main"));
        assert!(!session.can_load_window("plugin-test"));
    }

    #[test]
    fn bridge_injection_preserves_html_and_works_without_a_lowercase_head() {
        let assets = format!(
            "<style data-qtools-scrollbars>{}</style><script src=\"/0123456789abcdef/__qtools_state_bridge__.js\"></script>",
            include_str!("../../src/scrollbars.css")
        );
        let html = "<!DOCTYPE html><HTML><HEAD><title>测试</title></HEAD><BODY>内容</BODY></HTML>";
        assert_eq!(
            inject_state_bridge(html, "0123456789abcdef"),
            html.replace("</HEAD>", &format!("{assets}</HEAD>"))
        );
        let no_head = "<!doctype html><html><body>Content</body></html>";
        assert_eq!(
            inject_state_bridge(no_head, "0123456789abcdef"),
            no_head.replace("<body>", &format!("{assets}<body>"))
        );
        let fragment = "<main>Content</main>";
        assert_eq!(
            inject_state_bridge(fragment, "0123456789abcdef"),
            format!("{assets}{fragment}")
        );
        let doctype_only = "<!doctype html><main>Content</main>";
        assert_eq!(
            inject_state_bridge(doctype_only, "0123456789abcdef"),
            format!("<!doctype html>{assets}<main>Content</main>")
        );
    }

    #[test]
    fn validates_base64_mvp_package_and_emits_two_index_entries() {
        let valid = validate_package(&valid_package(), "0.1.0").unwrap();
        let plugin = InstalledPlugin {
            descriptor: descriptor(
                valid.manifest.clone(),
                valid.package_hash,
                true,
                vec!["context.text".into()],
            ),
            manifest: valid.manifest,
        };
        let entries = command_entries(&[plugin.clone()]);
        assert_eq!(entries[0].id, "plugin:dev.qtools.base64/encode-text");
        assert_eq!(accepting_text(&[plugin], "text/plain").len(), 1);
    }

    #[test]
    fn protocol_versions_gate_high_permissions_and_file_context_declarations() {
        let v2 = MANIFEST.replace("\"manifestVersion\":1", "\"manifestVersion\":2")
            .replace("\"context.text\",\"reason\":\"Process selected text input\"", "\"context.text\",\"reason\":\"Process selected text input\"},{\"id\":\"fs.read\",\"reason\":\"Read user approved folders\"},{\"id\":\"network.request\",\"reason\":\"Connect to approved services\"},{\"id\":\"context.files.selected\",\"reason\":\"Read explicitly chosen files\"")
            .replace("\"textMimeTypes\":[\"text/plain\"]", "\"textMimeTypes\":[\"text/plain\"],\"fileExtensions\":[\".txt\"]");
        let bytes = package(&[
            ("manifest.json", v2.as_bytes()),
            ("dist/index.html", b"<html></html>"),
        ]);
        let validated = validate_package(&bytes, "0.2.0").unwrap();
        assert_eq!(validated.manifest.manifest_version, 2);
        let v1 = v2.replace("\"manifestVersion\":2", "\"manifestVersion\":1");
        assert!(validate_package(
            &package(&[("manifest.json", v1.as_bytes()), ("dist/index.html", b"x")]),
            "0.2.0"
        )
        .is_err());
        let unknown = v2.replace("\"manifestVersion\":2", "\"manifestVersion\":3");
        assert!(validate_package(
            &package(&[
                ("manifest.json", unknown.as_bytes()),
                ("dist/index.html", b"x")
            ]),
            "0.2.0"
        )
        .unwrap_err()
        .contains("manifestVersion"));
    }

    #[test]
    fn data_compatibility_contract_is_validated_by_the_host() {
        let mut manifest: serde_json::Value = serde_json::from_str(MANIFEST).unwrap();
        manifest["manifestVersion"] = serde_json::json!(2);
        manifest["permissions"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"id":"storage","reason":"Save versioned plugin preferences"}));
        manifest["data"] = serde_json::json!({"version":2,"compatibleVersions":[1]});
        let validate = |manifest: &serde_json::Value| {
            validate_package(
                &package(&[
                    ("manifest.json", manifest.to_string().as_bytes()),
                    ("dist/index.html", b"x"),
                ]),
                "0.2.0",
            )
        };
        assert!(validate(&manifest).is_ok());
        for data in [
            serde_json::json!(null),
            serde_json::json!({"version":0}),
            serde_json::json!({"version":2147483648_u64}),
            serde_json::json!({"version":2,"compatibleVersions":[1,1]}),
            serde_json::json!({"version":2,"compatibleVersions":[0]}),
        ] {
            let mut invalid = manifest.clone();
            invalid["data"] = data;
            assert!(validate(&invalid).is_err());
        }
        manifest["manifestVersion"] = serde_json::json!(1);
        assert!(validate(&manifest).is_err());
    }

    #[test]
    fn checked_in_base64_qplugin_is_installable_and_permissions_gate_context_matches() {
        let package = include_bytes!("../../plugins/base64/base64.qplugin");
        let validated = validate_package(package, "0.1.0").unwrap();
        assert_eq!(validated.manifest.id, "dev.qtools.base64");
        assert_eq!(validated.manifest.contributes.commands.len(), 2);

        let root =
            std::env::temp_dir().join(format!("qtools-base64-qplugin-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        unpack_install(&validated, &root).unwrap();
        let installed = InstalledPlugin {
            descriptor: descriptor(
                validated.manifest.clone(),
                validated.package_hash.clone(),
                true,
                vec!["context.text".into()],
            ),
            manifest: validated.manifest.clone(),
        };
        let runtime = load_runtime(&installed, &root).unwrap();
        assert!(runtime.files.iter().any(|file| {
            file.path == "dist/plugin.js" && file.content.contains("function convert")
        }));
        assert!(runtime
            .files
            .iter()
            .any(|file| { file.path == "dist/plugin.css" && !file.content.is_empty() }));
        fs::remove_dir_all(&root).unwrap();

        let denied = InstalledPlugin {
            descriptor: descriptor(
                validated.manifest.clone(),
                validated.package_hash,
                true,
                vec![],
            ),
            manifest: validated.manifest,
        };
        assert!(accepting_text(&[denied], "text/plain").is_empty());
    }

    #[test]
    fn rejects_path_traversal_missing_permission_bad_engine_and_duplicate_paths() {
        let traversal = package(&[("manifest.json", MANIFEST.as_bytes()), ("../outside", b"x")]);
        assert!(validate_package(&traversal, "0.1.0")
            .unwrap_err()
            .contains("路径"));

        let missing_permission = MANIFEST.replace(
            "\"context.text\",\"reason\":\"Process selected text input\"",
            "\"ui.notify\",\"reason\":\"Process selected text input\"",
        );
        let no_permission = package(&[
            ("manifest.json", missing_permission.as_bytes()),
            ("dist/index.html", b"x"),
        ]);
        assert!(validate_package(&no_permission, "0.1.0")
            .unwrap_err()
            .contains("必须声明 context.text"));

        assert!(validate_package(&valid_package(), "1.0.0")
            .unwrap_err()
            .contains("需要 Qtools"));

        let duplicate = package(&[
            ("manifest.json", MANIFEST.as_bytes()),
            ("dist/index.html", b"x"),
            ("DIST/INDEX.HTML", b"y"),
        ]);
        assert!(validate_package(&duplicate, "0.1.0")
            .unwrap_err()
            .contains("重复或大小写"));
    }

    #[test]
    fn rejects_invalid_archive_and_oversized_input() {
        assert!(validate_package(b"not zip", "0.1.0").is_err());
        assert!(validate_package(&vec![0; MAX_PACKAGE_BYTES + 1], "0.1.0")
            .unwrap_err()
            .contains("25 MB"));
        assert!(!valid_plugin_id("con.example"));
        assert!(!valid_plugin_id("nul.example"));
        assert!(valid_plugin_id("dev.example.plugin"));
    }

    #[test]
    fn revoked_permissions_fail_even_when_the_session_snapshot_once_allowed_them() {
        let session = Session {
            plugin_id: "dev.example.plugin".into(),
            command_id: "convert".into(),
            granted_permissions: ["context.text".to_string()].into_iter().collect(),
            requests: VecDeque::new(),
            last_request_id: 0,
            ready: true,
            owner_label: "main".into(),
            view_state: None,
            pending_transfer: None,
            transfer_generation: 0,
        };
        assert!(permission_granted(
            &session,
            &["context.text".into()],
            "context.text"
        ));
        assert!(!permission_granted(&session, &[], "context.text"));
        assert!(!permission_granted(
            &session,
            &["clipboard.readText".into()],
            "context.text"
        ));
    }

    #[test]
    fn install_uses_a_package_scoped_directory_and_keeps_existing_version_until_swap() {
        let root =
            std::env::temp_dir().join(format!("qtools-plugin-install-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let validated = validate_package(&valid_package(), "0.1.0").unwrap();
        let backup = unpack_install(&validated, &root).unwrap();
        assert!(backup.is_none());
        assert!(root.join("dev.qtools.base64/dist/index.html").exists());

        let replacement = package(&[
            ("manifest.json", MANIFEST.as_bytes()),
            ("dist/index.html", b"<html>updated</html>"),
        ]);
        let replacement = validate_package(&replacement, "0.1.0").unwrap();
        let backup = unpack_install(&replacement, &root).unwrap().unwrap();
        assert!(backup.exists());
        assert_eq!(
            fs::read_to_string(root.join("dev.qtools.base64/dist/index.html")).unwrap(),
            "<html>updated</html>"
        );
        fs::remove_dir_all(backup).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn runtime_bundle_contains_only_the_selected_plugins_web_resources() {
        let root =
            std::env::temp_dir().join(format!("qtools-plugin-runtime-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let package = package(&[
            ("manifest.json", MANIFEST.as_bytes()),
            ("dist/index.html", b"<html><script src='./plugin.js'></script><link rel='stylesheet' href='./plugin.css'></html>"),
            ("dist/plugin.js", b"window.pluginLoaded = true;"),
            ("dist/plugin.css", b"body { color: red; }"),
        ]);
        let validated = validate_package(&package, "0.1.0").unwrap();
        unpack_install(&validated, &root).unwrap();
        let installed = InstalledPlugin {
            descriptor: descriptor(
                validated.manifest.clone(),
                validated.package_hash,
                true,
                vec!["context.text".into()],
            ),
            manifest: validated.manifest,
        };

        let bundle = load_runtime(&installed, &root).unwrap();
        assert_eq!(bundle.entry_html, "<html><script src='./plugin.js'></script><link rel='stylesheet' href='./plugin.css'></html>");
        assert!(bundle
            .files
            .iter()
            .any(|file| file.path == "dist/plugin.js"
                && file.content == "window.pluginLoaded = true;"));
        assert!(bundle
            .files
            .iter()
            .any(|file| file.path == "dist/plugin.css" && file.content == "body { color: red; }"));
        assert!(bundle.files.iter().all(|file| !file.path.contains("..")));
        fs::remove_dir_all(root).unwrap();
    }
}
