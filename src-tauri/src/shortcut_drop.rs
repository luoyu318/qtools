use crate::{
    model::{stable_id, Entry, LaunchTarget},
    platform,
    storage::Database,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
};

pub const MAX_DROP_ITEMS: usize = 100;
const MAX_URL_FILE_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutInput {
    pub id: Option<String>,
    pub title: String,
    pub kind: String,
    pub target: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutDropItem {
    pub key: String,
    pub source_path: String,
    pub input: ShortcutInput,
    pub status: String,
    pub reason: Option<String>,
    pub existing_id: Option<String>,
}

#[derive(Deserialize)]
pub struct ShortcutBatchItem {
    pub key: String,
    pub input: ShortcutInput,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutDropResult {
    pub key: String,
    pub status: String,
    pub entry: Option<Entry>,
    pub reason: Option<String>,
}

pub enum SaveOutcome {
    Saved(Entry),
    Duplicate(Entry),
}

fn check_batch_length(length: usize) -> Result<(), String> {
    if length == 0 || length > MAX_DROP_ITEMS {
        Err(format!("每次请拖入 1 至 {MAX_DROP_ITEMS} 项。"))
    } else {
        Ok(())
    }
}

fn valid_path_text(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 4096 || value.contains('\0') {
        return Err("路径为空、过长或包含无效字符，请修改后重试。".into());
    }
    if !Path::new(value).is_absolute() {
        return Err("请填写文件或文件夹的完整绝对路径。".into());
    }
    if value.starts_with(r"\\.\") {
        return Err("不支持将 Windows 设备路径添加为快捷入口。".into());
    }
    Ok(())
}

/// Comparison only. The original path remains the displayed and launched target.
/// Canonical paths account for junctions; the lexical fallback still recognizes
/// existing entries whose target was moved or is temporarily unavailable.
pub fn path_identity(value: &str) -> String {
    let canonical = fs::canonicalize(value).unwrap_or_else(|_| PathBuf::from(value));
    lexical_path_identity(&canonical.to_string_lossy())
}

fn lexical_path_identity(value: &str) -> String {
    let separators = value.replace('/', "\\");
    let without_verbatim = if separators.to_ascii_lowercase().starts_with(r"\\?\unc\") {
        format!(r"\\{}", &separators[8..])
    } else if separators.starts_with(r"\\?\") {
        separators[4..].to_string()
    } else {
        separators
    };
    let mut normalized = PathBuf::new();
    for component in Path::new(&without_verbatim).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    let rendered = normalized.to_string_lossy().replace('/', "\\");
    let rendered = if rendered.to_ascii_lowercase().starts_with(r"\\?\unc\") {
        format!(r"\\{}", &rendered[8..])
    } else if rendered.starts_with(r"\\?\") {
        rendered[4..].to_string()
    } else {
        rendered
    };
    // A root has the same identity with or without its final separator too.
    rendered.trim_end_matches('\\').to_lowercase()
}

fn normalized_url(value: &str) -> Result<String, String> {
    let url = tauri::Url::parse(value.trim()).map_err(|_| "请输入完整的 http 或 https 网址。")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("仅支持 http 和 https 网址。".into());
    }
    Ok(url.to_string())
}

pub fn entry_identity(entry: &Entry) -> Option<String> {
    match &entry.target {
        LaunchTarget::Shell { path } => Some(format!("path:{}", path_identity(path))),
        LaunchTarget::Url { url } => normalized_url(url).ok().map(|url| format!("url:{url}")),
        _ => None,
    }
}

fn input_identity(input: &ShortcutInput) -> Option<String> {
    match input.kind.as_str() {
        "file" | "directory" => Some(format!("path:{}", path_identity(&input.target))),
        "url" => normalized_url(&input.target)
            .ok()
            .map(|url| format!("url:{url}")),
        _ => None,
    }
}

fn title_for(path: &Path, strip_extension: bool) -> String {
    let name = if strip_extension {
        path.file_stem()
    } else {
        path.file_name()
    }
    .unwrap_or(path.as_os_str())
    .to_string_lossy();
    let mut title = String::new();
    for character in name.trim().chars() {
        if title.len() + character.len_utf8() > 200 || title.chars().count() >= 80 {
            break;
        }
        title.push(character);
    }
    if title.is_empty() {
        "快捷入口".into()
    } else {
        title
    }
}

fn read_internet_shortcut(path: &Path) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|_| "无法读取网络快捷方式，请手动填写网址。")?;
    let mut bytes = Vec::new();
    file.take(MAX_URL_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取网络快捷方式失败，请手动填写网址。")?;
    if bytes.len() as u64 > MAX_URL_FILE_BYTES {
        return Err("网络快捷方式超过 64 KB，请手动填写网址。".into());
    }
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        if bytes.len() % 2 != 0 {
            return Err("网络快捷方式编码无效，请手动填写网址。".into());
        }
        let little_endian = bytes[0] == 0xff;
        let units: Vec<_> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| {
                if little_endian {
                    u16::from_le_bytes([pair[0], pair[1]])
                } else {
                    u16::from_be_bytes([pair[0], pair[1]])
                }
            })
            .collect();
        String::from_utf16(&units).map_err(|_| "网络快捷方式编码无效，请手动填写网址。")?
    } else {
        String::from_utf8(bytes).map_err(|_| "网络快捷方式编码无法识别，请手动填写网址。")?
    };
    let mut internet_section = false;
    let mut target: Option<String> = None;
    for line in text.trim_start_matches('\u{feff}').lines() {
        let line = line.trim();
        if line.starts_with(';') || line.starts_with('#') || line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            internet_section = line.eq_ignore_ascii_case("[InternetShortcut]");
            continue;
        }
        if !internet_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("url") {
            continue;
        }
        let value = normalized_url(value)?;
        if target.as_ref().is_some_and(|previous| previous != &value) {
            return Err("快捷方式包含多个不同的网址，请确认目标地址。".into());
        }
        target = Some(value);
    }
    target.ok_or_else(|| "未找到有效的网址，请手动填写 http 或 https 地址。".into())
}

fn describe_path(source: &str, index: usize) -> ShortcutDropItem {
    let source = source.trim().to_string();
    let path = Path::new(&source);
    let extension = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let mut item = ShortcutDropItem {
        key: index.to_string(),
        source_path: source.clone(),
        input: ShortcutInput {
            id: None,
            title: title_for(path, matches!(extension.as_str(), "exe" | "lnk" | "url")),
            kind: "file".into(),
            target: source.clone(),
            aliases: vec![],
        },
        status: "ready".into(),
        reason: None,
        existing_id: None,
    };
    if let Err(reason) = valid_path_text(&source) {
        item.status = "invalid".into();
        item.reason = Some(reason);
        return item;
    }
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(failure) => {
            item.status = "confirm".into();
            item.reason = Some(format!("无法访问目标，请检查路径或权限后再保存：{failure}"));
            return item;
        }
    };
    if metadata.is_dir() {
        item.input.kind = "directory".into();
        item.input.title = title_for(path, false);
    } else if !metadata.is_file() {
        item.status = "invalid".into();
        item.reason = Some("目标不是普通文件或文件夹，请选择其他路径。".into());
    } else if extension == "url" {
        item.input.kind = "url".into();
        match read_internet_shortcut(path) {
            Ok(url) => item.input.target = url,
            Err(reason) => {
                item.status = "confirm".into();
                item.reason = Some(reason);
                item.input.target.clear();
            }
        }
    } else if extension == "lnk" {
        if platform::shortcut_target(path)
            .filter(|target| !target.is_empty())
            .is_none()
        {
            item.status = "confirm".into();
            item.reason = Some("未能确认快捷方式的目标，可能已失效或使用系统特殊目标。确认后将保留原快捷方式及启动参数。".into());
        }
    }
    item
}

fn indexed_conflict(item: &ShortcutDropItem, entries: &[Entry]) -> bool {
    // Indexed applications can number in the thousands. Their cached IDs and
    // lexical targets are sufficient here; never resolve/stat every app again.
    let identity = match item.input.kind.as_str() {
        "file" | "directory" => Some(format!(
            "path:{}",
            lexical_path_identity(&item.input.target)
        )),
        "url" => normalized_url(&item.input.target)
            .ok()
            .map(|url| format!("url:{url}")),
        _ => None,
    };
    let path = Path::new(&item.source_path);
    let extension = path.extension().unwrap_or_default().to_string_lossy();
    let resolved = if extension.eq_ignore_ascii_case("lnk") {
        platform::shortcut_target(path).filter(|value| !value.is_empty())
    } else if extension.eq_ignore_ascii_case("exe") {
        Some(item.source_path.clone())
    } else {
        None
    };
    let app_ids = resolved.as_ref().map(|target| {
        [
            stable_id("app", &target.to_lowercase()),
            stable_id("app", &path_identity(target)),
        ]
    });
    entries.iter().any(|entry| {
        entry.source != "custom"
            && (identity
                .as_ref()
                .is_some_and(|identity| match &entry.target {
                    LaunchTarget::Shell { path } => {
                        *identity == format!("path:{}", lexical_path_identity(path))
                    }
                    LaunchTarget::Url { url } => normalized_url(url)
                        .ok()
                        .is_some_and(|url| *identity == format!("url:{url}")),
                    _ => false,
                })
                || app_ids.as_ref().is_some_and(|ids| ids.contains(&entry.id)))
    })
}

pub fn inspect(paths: Vec<String>, entries: &[Entry]) -> Result<Vec<ShortcutDropItem>, String> {
    check_batch_length(paths.len())?;
    let _apartment = platform::ComApartment::new().ok();
    let mut seen = HashSet::new();
    Ok(paths
        .iter()
        .enumerate()
        .map(|(index, source)| {
            let mut item = describe_path(source, index);
            if item.status == "invalid" {
                return item;
            }
            if let Some(identity) = input_identity(&item.input) {
                if let Some(existing) = entries.iter().find(|entry| {
                    entry.source == "custom" && entry_identity(entry).as_ref() == Some(&identity)
                }) {
                    item.status = "duplicate".into();
                    item.reason = Some(format!(
                        "已存在快捷入口“{}”，原名称和别名已保留。",
                        existing.title
                    ));
                    item.existing_id = Some(existing.id.clone());
                    return item;
                }
                if !seen.insert(identity) {
                    item.status = "duplicate".into();
                    item.reason = Some("本次拖入包含相同目标，已跳过重复项。".into());
                    return item;
                }
            }
            if item.status == "ready" && indexed_conflict(&item, entries) {
                item.status = "confirm".into();
                item.reason = Some(
                    "此目标已被应用搜索收录。仍可保存为自定义入口，方便单独命名和设置别名。".into(),
                );
            }
            item
        })
        .collect())
}

fn validated_entry(input: &ShortcutInput) -> Result<Entry, String> {
    let title = input.title.trim().to_string();
    let target = input.target.trim().to_string();
    if title.is_empty()
        || title.len() > 200
        || target.is_empty()
        || target.len() > 4096
        || target.contains('\0')
    {
        return Err("请填写有效的名称和目标（名称最多 200 字节）。".into());
    }
    if input.aliases.len() > 20
        || input
            .aliases
            .iter()
            .any(|alias| alias.len() > 128 || alias.contains('\0'))
    {
        return Err("别名最多 20 个，每个不超过 128 字节且不能包含无效字符。".into());
    }
    let target = match input.kind.as_str() {
        "url" => LaunchTarget::Url {
            url: normalized_url(&target)?,
        },
        "file" | "directory" => {
            valid_path_text(&target)?;
            let metadata = fs::metadata(&target)
                .map_err(|_| "目标不存在或无法访问，请填写有效的完整路径。")?;
            if input.kind == "file" && !metadata.is_file() {
                return Err("目标不是文件。".into());
            }
            if input.kind == "directory" && !metadata.is_dir() {
                return Err("目标不是文件夹。".into());
            }
            LaunchTarget::Shell { path: target }
        }
        _ => return Err("快捷入口类型无效。".into()),
    };
    let subtitle = match &target {
        LaunchTarget::Shell { path } => path.clone(),
        LaunchTarget::Url { url } => url.clone(),
        _ => unreachable!(),
    };
    let mut entry = Entry {
        id: String::new(),
        title,
        subtitle,
        kind: input.kind.clone(),
        source: "custom".into(),
        target,
        icon: None,
        aliases: input.aliases.clone(),
        hidden: false,
    };
    entry.id = input
        .id
        .clone()
        .unwrap_or_else(|| stable_id("custom", &entry_identity(&entry).unwrap()));
    Ok(entry)
}

fn store_input(
    database: &Database,
    entries: &mut Vec<Entry>,
    input: &ShortcutInput,
    decorate: &mut impl FnMut(&mut Entry),
) -> Result<SaveOutcome, String> {
    let mut entry = validated_entry(input)?;
    let editing = if let Some(id) = &input.id {
        Some(
            entries
                .iter()
                .find(|entry| entry.id == *id && entry.source == "custom")
                .ok_or("只能编辑现有的自定义入口。")?,
        )
    } else {
        None
    };
    let identity = entry_identity(&entry).unwrap();
    if let Some(existing) = entries.iter().find(|existing| {
        existing.source == "custom"
            && input.id.as_ref() != Some(&existing.id)
            && entry_identity(existing).as_ref() == Some(&identity)
    }) {
        return Ok(SaveOutcome::Duplicate(existing.clone()));
    }
    if let Some(existing) = editing {
        entry.hidden = existing.hidden;
    }
    decorate(&mut entry);
    if input.id.is_some() {
        database.save_entry(&entry)?;
    } else {
        database.insert_entry(&entry)?;
    }
    if let Some(previous) = entries.iter_mut().find(|previous| previous.id == entry.id) {
        *previous = entry.clone();
    } else {
        entries.push(entry.clone());
    }
    Ok(SaveOutcome::Saved(entry))
}

fn stored_entries(database: &Database) -> Result<Vec<Entry>, String> {
    let mut entries = database.entries()?;
    database.apply_states(&mut entries)?;
    Ok(entries)
}

pub fn save_input(
    database: &Database,
    input: ShortcutInput,
    mut decorate: impl FnMut(&mut Entry),
) -> Result<SaveOutcome, String> {
    let mut entries = stored_entries(database)?;
    store_input(database, &mut entries, &input, &mut decorate)
}

/// Caller holds the database mutex for the whole batch. Both this and manual
/// creation use the same lookup, preventing a concurrent add from replacing data.
pub fn add_items(
    database: &Database,
    items: Vec<ShortcutBatchItem>,
    mut decorate: impl FnMut(&mut Entry),
) -> Result<Vec<ShortcutDropResult>, String> {
    check_batch_length(items.len())?;
    let mut entries = stored_entries(database)?;
    let mut seen_keys = HashSet::new();
    Ok(items
        .into_iter()
        .map(|item| {
            let outcome = if item.key.is_empty()
                || item.key.len() > 128
                || !seen_keys.insert(item.key.clone())
            {
                Err("批量项目编号无效或重复。".into())
            } else if item.input.id.is_some() {
                Err("拖放添加不能修改已有入口。".into())
            } else {
                store_input(database, &mut entries, &item.input, &mut decorate)
            };
            match outcome {
                Ok(SaveOutcome::Saved(entry)) => ShortcutDropResult {
                    key: item.key,
                    status: "added".into(),
                    entry: Some(entry),
                    reason: None,
                },
                Ok(SaveOutcome::Duplicate(entry)) => ShortcutDropResult {
                    key: item.key,
                    status: "duplicate".into(),
                    reason: Some(format!("已存在快捷入口“{}”，未覆盖原设置。", entry.title)),
                    entry: Some(entry),
                },
                Err(reason) => ShortcutDropResult {
                    key: item.key,
                    status: "failed".into(),
                    entry: None,
                    reason: Some(reason),
                },
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Barrier, Mutex,
    };

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "qtools-shortcut-drop-{}-{}-{}",
                std::process::id(),
                crate::model::now_millis(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn file(&self, name: &str, content: impl AsRef<[u8]>) -> String {
            let path = self.0.join(name);
            fs::write(&path, content).unwrap();
            path.to_string_lossy().into()
        }
        fn directory(&self, name: &str) -> String {
            let path = self.0.join(name);
            fs::create_dir_all(&path).unwrap();
            path.to_string_lossy().into()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn input(target: &str, kind: &str, title: &str) -> ShortcutInput {
        ShortcutInput {
            id: None,
            title: title.into(),
            kind: kind.into(),
            target: target.into(),
            aliases: vec![],
        }
    }
    fn batch(key: &str, input: ShortcutInput) -> ShortcutBatchItem {
        ShortcutBatchItem {
            key: key.into(),
            input,
        }
    }
    fn database() -> Database {
        Database::open(Path::new(":memory:")).unwrap()
    }

    #[test]
    fn actual_metadata_identifies_executable_directory_and_document_without_recursing() {
        let fixture = Fixture::new();
        let executable = fixture.file("便携程序.EXE", b"fixture, never executed");
        let directory = fixture.directory("folder.exe");
        fixture.file("notes.txt", "你好");
        fs::write(Path::new(&directory).join("nested.exe"), b"not imported").unwrap();
        let document = fixture.file("中文 空格 文档.pdf", b"example");
        let items = inspect(
            vec![executable.clone(), directory.clone(), document.clone()],
            &[],
        )
        .unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].input.title, "便携程序");
        assert_eq!(items[0].input.kind, "file");
        assert_eq!(items[1].input.title, "folder.exe");
        assert_eq!(items[1].input.kind, "directory");
        assert_eq!(items[2].input.title, "中文 空格 文档.pdf");
        assert!(items.iter().all(|item| item.status == "ready"));
        assert_eq!(items[0].input.target, executable);
        assert_eq!(items[1].input.target, directory);
        assert_eq!(items[2].input.target, document);
    }

    #[test]
    fn internet_shortcuts_are_bounded_and_only_http_https_are_automatic() {
        let fixture = Fixture::new();
        let valid = fixture.file(
            "Example.url",
            "\u{feff}[InternetShortcut]\r\nURL=HTTP://Example.COM:80/path?q=1\r\n",
        );
        let invalid = fixture.file("bad.url", "[InternetShortcut]\nURL=file:///C:/secret");
        let oversized = fixture.file("large.url", vec![b'x'; MAX_URL_FILE_BYTES as usize + 1]);
        let items = inspect(vec![valid.clone(), invalid.clone(), oversized], &[]).unwrap();
        assert_eq!(items[0].input.kind, "url");
        assert_eq!(items[0].input.target, "http://example.com/path?q=1");
        assert_eq!(items[0].source_path, valid);
        assert_eq!(items[0].status, "ready");
        assert_eq!(items[1].source_path, invalid);
        assert_eq!(items[1].status, "confirm");
        assert!(items[1].input.target.is_empty());
        assert!(items[1].reason.as_ref().unwrap().contains("http"));
        assert_eq!(items[2].status, "confirm");
        assert!(items[2].reason.as_ref().unwrap().contains("64 KB"));
    }

    #[test]
    fn utf16_internet_shortcuts_and_conflicting_urls_are_handled() {
        let fixture = Fixture::new();
        let text = "[InternetShortcut]\r\nURL=https://example.com/中文\r\n";
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        let unicode = fixture.file("中文.URL", bytes);
        let conflict = fixture.file(
            "ambiguous.url",
            "[InternetShortcut]\nURL=https://one.test\nURL=https://two.test",
        );
        let malformed = fixture.file("broken.url", [0xff, 0xfe, 0x00]);
        let items = inspect(vec![unicode, conflict, malformed], &[]).unwrap();
        assert_eq!(items[0].status, "ready");
        assert!(items[0].input.target.starts_with("https://example.com/"));
        assert_eq!(items[1].status, "confirm");
        assert_eq!(items[2].status, "confirm");
    }

    #[test]
    fn broken_links_and_missing_targets_open_confirmation_with_original_path() {
        let fixture = Fixture::new();
        let link = fixture.file("Invalid shortcut.lnk", b"not a shell link");
        let missing = fixture.0.join("moved.exe").to_string_lossy().to_string();
        let items = inspect(vec![link.clone(), missing.clone()], &[]).unwrap();
        assert_eq!(items[0].status, "confirm");
        assert_eq!(items[0].input.target, link);
        assert_eq!(items[1].status, "confirm");
        assert_eq!(items[1].input.target, missing);
        let db = database();
        let results = add_items(&db, vec![batch("0", items[0].input.clone())], |_| {}).unwrap();
        assert_eq!(results[0].status, "added");
        match &results[0].entry.as_ref().unwrap().target {
            LaunchTarget::Shell { path } => assert_eq!(path, &link),
            _ => panic!("Shortcut target must remain the original .lnk path"),
        }
    }

    #[test]
    fn windows_identity_normalizes_case_separators_dot_segments_and_verbatim_prefixes() {
        assert_eq!(
            path_identity(r"C:\Example\Sub\..\Folder\"),
            path_identity("c:/example/folder")
        );
        assert_eq!(
            path_identity(r"\\?\C:\Example\Folder"),
            path_identity(r"c:\example\folder")
        );
        assert_eq!(
            path_identity(r"\\?\UNC\server\share\Folder"),
            path_identity(r"\\SERVER\SHARE\folder\")
        );
        let fixture = Fixture::new();
        let directory = fixture.directory("中文 文件夹");
        assert_eq!(
            path_identity(&directory),
            path_identity(&format!("{}/", directory.to_uppercase().replace('\\', "/")))
        );
    }

    #[test]
    fn repeats_preserve_legacy_id_name_aliases_hidden_state_and_usage() {
        let fixture = Fixture::new();
        let path = fixture.file("app.exe", b"not executed");
        let db = database();
        let mut legacy = validated_entry(&input(&path, "file", "Keep my name")).unwrap();
        legacy.id = stable_id("custom", &format!("file:{path}"));
        legacy.aliases = vec!["keep-alias".into()];
        legacy.hidden = true;
        db.save_entry(&legacy).unwrap();
        db.set_entry_state(&legacy.id, true, &["state-alias".into()])
            .unwrap();
        db.record_use(&legacy.id).unwrap();
        let items = inspect(
            vec![path.to_uppercase().replace('\\', "/")],
            &[legacy.clone()],
        )
        .unwrap();
        assert_eq!(items[0].status, "duplicate");
        assert_eq!(items[0].existing_id.as_deref(), Some(legacy.id.as_str()));
        let mut new_input = input(&path, "file", "Do not replace");
        new_input.aliases = vec!["new-alias".into()];
        let results = add_items(&db, vec![batch("0", new_input)], |_| {}).unwrap();
        assert_eq!(results[0].status, "duplicate");
        let returned = results[0].entry.as_ref().unwrap();
        assert_eq!(returned.title, "Keep my name");
        assert!(returned.hidden);
        assert!(returned.aliases.contains(&"keep-alias".into()));
        assert!(returned.aliases.contains(&"state-alias".into()));
        let stored = db.entries().unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].title, legacy.title);
        assert_eq!(stored[0].aliases, legacy.aliases);
        assert!(stored[0].hidden);
        assert_eq!(db.usage().unwrap()[&legacy.id].count, 1);
    }

    #[test]
    fn same_names_different_paths_are_allowed_and_same_batch_duplicates_are_skipped() {
        let fixture = Fixture::new();
        let first_dir = fixture.directory("first");
        let second_dir = fixture.directory("second");
        let first = Path::new(&first_dir).join("same.exe");
        let second = Path::new(&second_dir).join("same.exe");
        fs::write(&first, b"one").unwrap();
        fs::write(&second, b"two").unwrap();
        let items = inspect(
            vec![
                first.to_string_lossy().into(),
                first.to_string_lossy().into(),
                second.to_string_lossy().into(),
            ],
            &[],
        )
        .unwrap();
        assert_eq!(
            items
                .iter()
                .map(|item| item.status.as_str())
                .collect::<Vec<_>>(),
            ["ready", "duplicate", "ready"]
        );
        let db = database();
        let results = add_items(
            &db,
            items
                .into_iter()
                .map(|item| batch(&item.key, item.input))
                .collect(),
            |_| {},
        )
        .unwrap();
        assert_eq!(
            results
                .iter()
                .map(|item| item.status.as_str())
                .collect::<Vec<_>>(),
            ["added", "duplicate", "added"]
        );
        assert_eq!(db.entries().unwrap().len(), 2);
    }

    #[test]
    fn application_index_conflicts_request_confirmation_without_prohibiting_custom_entry() {
        let fixture = Fixture::new();
        let path = fixture.file("Indexed.exe", b"not executed");
        let mut app = validated_entry(&input(&path, "file", "Indexed")).unwrap();
        app.id = stable_id("app", &path.to_lowercase());
        app.source = "start-menu".into();
        app.kind = "app".into();
        app.target = LaunchTarget::Shell {
            path: r"C:\Start Menu\Indexed.lnk".into(),
        };
        let items = inspect(vec![path.clone()], &[app]).unwrap();
        assert_eq!(items[0].status, "confirm");
        assert!(items[0]
            .reason
            .as_ref()
            .unwrap()
            .contains("已被应用搜索收录"));
        let db = database();
        assert_eq!(
            add_items(&db, vec![batch("0", items[0].input.clone())], |_| {}).unwrap()[0].status,
            "added"
        );
    }

    #[test]
    fn partial_failure_does_not_cancel_other_items_and_validation_runs_again_on_save() {
        let fixture = Fixture::new();
        let good = fixture.file("good.txt", b"one");
        let moved = fixture.file("moved.txt", b"two");
        let mut items = inspect(vec![good.clone(), moved.clone()], &[]).unwrap();
        fs::remove_file(&moved).unwrap();
        items.push(ShortcutDropItem {
            key: "2".into(),
            input: input(&good, "directory", "wrong type"),
            source_path: good.clone(),
            status: "ready".into(),
            reason: None,
            existing_id: None,
        });
        let db = database();
        let results = add_items(
            &db,
            items
                .into_iter()
                .map(|item| batch(&item.key, item.input))
                .collect(),
            |_| {},
        )
        .unwrap();
        assert_eq!(
            results
                .iter()
                .map(|item| item.status.as_str())
                .collect::<Vec<_>>(),
            ["added", "failed", "failed"]
        );
        assert_eq!(db.entries().unwrap().len(), 1);
    }

    #[test]
    fn editing_keeps_identity_and_hidden_state_and_cannot_overwrite_another_entry() {
        let fixture = Fixture::new();
        let first = fixture.file("one.txt", b"1");
        let second = fixture.file("two.txt", b"2");
        let db = database();
        let results = add_items(
            &db,
            vec![
                batch("0", input(&first, "file", "one")),
                batch("1", input(&second, "file", "two")),
            ],
            |_| {},
        )
        .unwrap();
        let id = results[0].entry.as_ref().unwrap().id.clone();
        db.set_entry_state(&id, true, &[]).unwrap();
        let mut edited = input(&first, "file", "renamed");
        edited.id = Some(id.clone());
        assert!(matches!(
            save_input(&db, edited.clone(), |_| {}).unwrap(),
            SaveOutcome::Saved(_)
        ));
        let entries = stored_entries(&db).unwrap();
        let kept = entries.iter().find(|entry| entry.id == id).unwrap();
        assert_eq!(kept.title, "renamed");
        assert!(kept.hidden);
        edited.target = second.clone();
        assert!(matches!(
            save_input(&db, edited, |_| {}).unwrap(),
            SaveOutcome::Duplicate(_)
        ));
        assert_eq!(
            stored_entries(&db)
                .unwrap()
                .iter()
                .find(|entry| entry.id == id)
                .unwrap()
                .subtitle,
            first
        );
    }

    #[test]
    fn concurrent_manual_and_batch_adds_cannot_replace_the_winning_entry() {
        let fixture = Fixture::new();
        let path = fixture.file("parallel.exe", b"fixture");
        let database = Arc::new(Mutex::new(database()));
        let barrier = Arc::new(Barrier::new(3));
        let threads: Vec<_> = [false, true]
            .into_iter()
            .map(|batch_mode| {
                let database = database.clone();
                let barrier = barrier.clone();
                let path = path.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    let db = database.lock().unwrap();
                    let mut input =
                        input(&path, "file", if batch_mode { "batch" } else { "manual" });
                    input.aliases.push(
                        if batch_mode {
                            "batch-alias"
                        } else {
                            "manual-alias"
                        }
                        .into(),
                    );
                    if batch_mode {
                        add_items(&db, vec![batch("0", input)], |_| {}).unwrap()[0].status
                            == "added"
                    } else {
                        matches!(
                            save_input(&db, input, |_| {}).unwrap(),
                            SaveOutcome::Saved(_)
                        )
                    }
                })
            })
            .collect();
        barrier.wait();
        let wins = threads
            .into_iter()
            .map(|thread| usize::from(thread.join().unwrap()))
            .sum::<usize>();
        assert_eq!(wins, 1);
        let db = database.lock().unwrap();
        let entries = db.entries().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].aliases, [format!("{}-alias", entries[0].title)]);
    }

    #[test]
    fn empty_oversized_or_malformed_batches_are_rejected_and_cannot_edit() {
        assert!(inspect(vec![], &[]).is_err());
        assert!(inspect(vec!["C:\\example".into(); MAX_DROP_ITEMS + 1], &[]).is_err());
        let db = database();
        assert!(add_items(&db, vec![], |_| {}).is_err());
        let mut edit = input("https://example.com", "url", "site");
        edit.id = Some("custom:injected".into());
        let results = add_items(
            &db,
            vec![
                batch("0", edit),
                batch("0", input("https://other.test", "url", "other")),
            ],
            |_| {},
        )
        .unwrap();
        assert!(results.iter().all(|item| item.status == "failed"));
        assert!(db.entries().unwrap().is_empty());
        let items = inspect(vec!["relative.exe".into(), "C:\\bad\0path.exe".into()], &[]).unwrap();
        assert!(items.iter().all(|item| item.status == "invalid"));
    }

    #[test]
    fn equivalent_urls_are_duplicates_but_url_path_case_remains_significant() {
        let db = database();
        let results = add_items(
            &db,
            vec![
                batch("0", input("HTTP://Example.com:80/Path", "url", "first")),
                batch("1", input("http://example.com/Path", "url", "duplicate")),
                batch("2", input("http://example.com/path", "url", "different")),
            ],
            |_| {},
        )
        .unwrap();
        assert_eq!(
            results
                .iter()
                .map(|item| item.status.as_str())
                .collect::<Vec<_>>(),
            ["added", "duplicate", "added"]
        );
    }
}
