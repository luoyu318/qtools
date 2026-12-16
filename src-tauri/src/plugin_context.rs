use crate::{plugin, plugin_host::PluginHost, plugin_platform::SelectedFile, AppState};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{Seek, SeekFrom, Write},
    path::Path,
    sync::atomic::Ordering,
};

pub(crate) const MAX_ITEMS: usize = 64;
const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Input {
    Text {
        source: String,
        mime_type: String,
        text: String,
    },
    Image {
        source: String,
        name: String,
        mime_type: String,
        data: String,
    },
    Files {
        source: String,
        drop_id: String,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Context {
    Text {
        source: String,
        mime_type: String,
        text: String,
    },
    Image {
        source: String,
        items: Vec<Resource>,
    },
    Files {
        source: String,
        items: Vec<Resource>,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum Resource {
    File {
        r#ref: String,
        name: String,
        size: u64,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
    Directory {
        kind: &'static str,
        name: String,
        path: String,
        size: Option<u64>,
    },
}

pub(crate) enum Prepared {
    Text {
        source: String,
        mime_type: String,
        text: String,
    },
    Image {
        source: String,
        name: String,
        mime_type: String,
        bytes: Vec<u8>,
    },
    Files {
        source: String,
        items: Vec<PreparedPath>,
    },
}

pub(crate) struct PreparedPath {
    path: String,
    name: String,
    size: Option<u64>,
    file: File,
}

pub(crate) fn prepare(state: &AppState, label: &str, input: &Input) -> Result<Prepared, String> {
    if let Input::Files { drop_id, .. } = input {
        let paths = crate::plugin_file_drop::peek_launcher_paths(state, label, drop_id)
            .map_err(|error| error.message)?;
        input.prepare_files(&paths, &state.plugin_host)
    } else {
        input.prepare(&state.plugin_host)
    }
}

pub(crate) fn claim_paths(
    state: &AppState,
    label: &str,
    input: &Input,
) -> Result<Option<Vec<std::path::PathBuf>>, String> {
    match input {
        Input::Files { drop_id, .. } => {
            crate::plugin_file_drop::claim_launcher_paths(state, label, drop_id)
                .map(Some)
                .map_err(|error| error.message)
        }
        _ => Ok(None),
    }
}

pub(crate) fn discard(state: &AppState, context: &Option<Context>) {
    let Some(Context::Files { items, .. } | Context::Image { items, .. }) = context else {
        return;
    };
    if let Ok(mut contexts) = state.plugin_context.lock() {
        for item in items {
            if let Resource::File { r#ref, .. } = item {
                contexts.remove(r#ref);
            }
        }
    }
}

fn valid_mime(mime: &str) -> bool {
    mime.len() <= 128
        && mime.split_once('/').is_some_and(|(major, minor)| {
            !major.is_empty() && !minor.is_empty() && !minor.contains('/')
        })
        && mime
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-/".contains(&byte))
}

fn image_signature(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/bmp" => bytes.starts_with(b"BM"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

fn mime_for_name(name: &str) -> &'static str {
    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

impl Input {
    pub(crate) fn prepare(&self, _host: &PluginHost) -> Result<Prepared, String> {
        match self {
            Self::Text {
                source,
                mime_type,
                text,
            } => {
                if !matches!(source.as_str(), "clipboard" | "paste" | "file")
                    || !valid_mime(mime_type)
                    || text.len() > plugin::MAX_MESSAGE_BYTES
                {
                    return Err("插件文本上下文无效或超过 256 KiB。".into());
                }
                Ok(Prepared::Text {
                    source: source.clone(),
                    mime_type: mime_type.clone(),
                    text: text.clone(),
                })
            }
            Self::Image {
                source,
                name,
                mime_type,
                data,
            } => {
                if !matches!(source.as_str(), "clipboard" | "paste" | "file")
                    || name.trim().is_empty()
                    || name.chars().count() > 512
                    || name.contains(['/', '\\', '\0'])
                    || data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4
                {
                    return Err("插件图片上下文无效或超过 5 MiB。".into());
                }
                let bytes = BASE64
                    .decode(data)
                    .map_err(|_| "图片内容不是有效的 Base64。")?;
                if bytes.is_empty()
                    || bytes.len() > MAX_IMAGE_BYTES
                    || !image_signature(mime_type, &bytes)
                {
                    return Err("图片格式无效；支持 PNG、JPEG、GIF、BMP 和 WebP。".into());
                }
                Ok(Prepared::Image {
                    source: source.clone(),
                    name: name.clone(),
                    mime_type: mime_type.clone(),
                    bytes,
                })
            }
            Self::Files { .. } => Err("文件路径必须来自宿主验证的原生拖放事件。".into()),
        }
    }

    pub(crate) fn prepare_files(
        &self,
        paths: &[std::path::PathBuf],
        host: &PluginHost,
    ) -> Result<Prepared, String> {
        let Self::Files { source, drop_id } = self else {
            return self.prepare(host);
        };
        if source != "file"
            || drop_id.len() != 48
            || !drop_id.bytes().all(|byte| byte.is_ascii_hexdigit())
            || paths.is_empty()
            || paths.len() > MAX_ITEMS
            || paths.iter().any(|path| !path.is_absolute())
        {
            return Err("请一次拖入 1–64 个真实文件或目录。".into());
        }
        let mut items = Vec::with_capacity(paths.len());
        let mut seen = std::collections::HashSet::new();
        for path in paths {
            let (path, name, size, file) = host
                .open_dropped_path(path)
                .map_err(|error| error.message)?;
            if name.chars().count() > 512 || size.is_some_and(|size| size > plugin::MAX_FILE_BYTES)
            {
                return Err("拖入文件超过 256 MiB，或文件名过长。".into());
            }
            if !seen.insert(path.clone()) {
                return Err("文件上下文不能包含重复项目。".into());
            }
            items.push(PreparedPath {
                path,
                name,
                size,
                file,
            });
        }
        Ok(Prepared::Files {
            source: source.clone(),
            items,
        })
    }
}

impl Prepared {
    pub(crate) fn prepend_query_target(&self, entries: &mut Vec<crate::model::Entry>) {
        if let Self::Text { text, .. } = self {
            if let Some(entry) = crate::search::query_target_entry(text) {
                entries.insert(0, entry);
            }
        }
    }

    pub(crate) fn matches(&self, accepts: &plugin::AcceptedContext) -> bool {
        match self {
            Self::Text {
                mime_type, text, ..
            } => accepts.matches_text(mime_type, text),
            Self::Image { name, .. } => accepts.image || accepts.matches_file(name),
            Self::Files { items, .. } => {
                accepts.accepts_count(items.len())
                    && items.iter().all(|item| {
                        if item.size.is_none() {
                            accepts.directory == Some(true)
                        } else {
                            accepts.matches_file(&item.name)
                                || accepts.image && mime_for_name(&item.name).starts_with("image/")
                        }
                    })
            }
        }
    }

    pub(crate) fn materialize(
        self,
        state: &AppState,
        session_id: &str,
        plugin_id: &str,
        package_hash: &str,
    ) -> Result<Context, String> {
        let mut selected = Vec::new();
        let mut add_file = |file: File, name: String, size: u64, mime_type: String| {
            let reference = plugin::make_session_id(
                state.plugin_session_counter.fetch_add(1, Ordering::Relaxed),
            );
            selected.push((
                reference.clone(),
                SelectedFile::activation(session_id, plugin_id, package_hash, file, size),
            ));
            Resource::File {
                r#ref: reference,
                name,
                size,
                mime_type,
            }
        };
        let result = match self {
            Self::Text {
                source,
                mime_type,
                text,
            } => Context::Text {
                source,
                mime_type,
                text,
            },
            Self::Image {
                source,
                name,
                mime_type,
                bytes,
            } => {
                let mut file =
                    tempfile::tempfile().map_err(|error| format!("无法准备图片上下文：{error}"))?;
                file.write_all(&bytes).map_err(|error| error.to_string())?;
                file.seek(SeekFrom::Start(0))
                    .map_err(|error| error.to_string())?;
                Context::Image {
                    source,
                    items: vec![add_file(file, name, bytes.len() as u64, mime_type)],
                }
            }
            Self::Files { source, items } => Context::Files {
                source,
                items: items
                    .into_iter()
                    .map(|item| match item.size {
                        Some(size) => {
                            let mime = mime_for_name(&item.name).into();
                            add_file(item.file, item.name, size, mime)
                        }
                        None => Resource::Directory {
                            kind: "directory",
                            name: item.name,
                            path: item.path,
                            size: None,
                        },
                    })
                    .collect(),
            },
        };
        if serde_json::to_vec(&result)
            .map_err(|error| error.to_string())?
            .len()
            > plugin::MAX_MESSAGE_BYTES
        {
            return Err("插件上下文元数据超过 256 KiB，请分批处理。".into());
        }
        let mut contexts = state
            .plugin_context
            .lock()
            .map_err(|error| error.to_string())?;
        if contexts
            .values()
            .filter(|file| file.belongs_to(session_id))
            .count()
            + selected.len()
            > 128
        {
            return Err("此插件会话的文件引用已满，请关闭已处理的引用后重试。".into());
        }
        contexts.extend(selected);
        Ok(result)
    }
}

impl plugin::AcceptedContext {
    pub(crate) fn validate_rules(&self, manifest_version: u8) -> Result<(), String> {
        if manifest_version == 1
            && (self.directory.is_some()
                || self.multiple.is_some()
                || self.max_items.is_some()
                || self.patterns.is_some())
        {
            return Err("目录、多项目和正则上下文规则需要清单 v2 或 v3。".into());
        }
        if self.max_items.is_some_and(|count| {
            count == 0 || count > MAX_ITEMS || count > 1 && self.multiple != Some(true)
        }) {
            return Err("maxItems 必须为 1–64；超过 1 时必须声明 multiple: true。".into());
        }
        if let Some(patterns) = &self.patterns {
            let mut seen = std::collections::HashSet::new();
            if patterns.is_empty() || patterns.len() > 8 {
                return Err("上下文 patterns 必须包含 1–8 个正则表达式。".into());
            }
            for pattern in patterns {
                if pattern.is_empty()
                    || pattern.len() > 256
                    || !seen.insert(pattern)
                    || pattern.contains("(?")
                    || pattern.as_bytes().windows(2).any(|part| {
                        part[0] == b'\\' && (part[1].is_ascii_digit() || part[1] == b'k')
                    })
                    || regex::RegexBuilder::new(pattern)
                        .size_limit(256 * 1024)
                        .build()
                        .is_err()
                {
                    return Err(
                        "上下文正则无效：每项最多 256 字节，不支持特殊分组、环视或反向引用。"
                            .into(),
                    );
                }
            }
        }
        Ok(())
    }

    pub(crate) fn matches_text(&self, mime: &str, text: &str) -> bool {
        let has_patterns = self
            .patterns
            .as_ref()
            .is_some_and(|patterns| !patterns.is_empty());
        let mime_matches = self.text_mime_types.iter().any(|accepted| {
            accepted.eq_ignore_ascii_case(mime)
                || accepted.strip_suffix("/*").is_some_and(|major| {
                    mime.split_once('/')
                        .is_some_and(|(actual, _)| major.eq_ignore_ascii_case(actual))
                })
        });
        (mime_matches || self.text_mime_types.is_empty() && has_patterns)
            && self.patterns.as_ref().is_none_or(|patterns| {
                patterns.iter().any(|pattern| {
                    regex::RegexBuilder::new(pattern)
                        .size_limit(256 * 1024)
                        .build()
                        .is_ok_and(|regex| regex.is_match(text))
                })
            })
    }

    fn matches_file(&self, name: &str) -> bool {
        let name = name.to_ascii_lowercase();
        self.file_extensions
            .iter()
            .any(|extension| extension == "*" || name.ends_with(&extension.to_ascii_lowercase()))
    }

    fn accepts_count(&self, count: usize) -> bool {
        count > 0
            && count
                <= self.max_items.unwrap_or(if self.multiple == Some(true) {
                    MAX_ITEMS
                } else {
                    1
                })
            && (count == 1 || self.multiple == Some(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_context_includes_direct_targets_before_plugin_commands() {
        let (root, host) = host();
        let directory = root.path().join("folder with spaces");
        std::fs::create_dir(&directory).unwrap();
        let plugin = crate::model::Entry {
            id: "plugin:dev.example.tools/run".into(),
            title: "Plugin".into(),
            subtitle: String::new(),
            kind: "plugin".into(),
            source: "plugin".into(),
            target: crate::model::LaunchTarget::Plugin {
                plugin_id: "dev.example.tools".into(),
                command_id: "run".into(),
                mode: None,
            },
            icon: None,
            aliases: Vec::new(),
            hidden: false,
        };
        for source in ["clipboard", "paste", "file"] {
            for text in [
                format!("\"{}\"", directory.display()),
                "https://example.com/".into(),
            ] {
                let prepared = Input::Text {
                    source: source.into(),
                    mime_type: "text/plain".into(),
                    text: text.clone(),
                }
                .prepare(&host)
                .unwrap();
                let mut candidates = vec![plugin.clone()];
                prepared.prepend_query_target(&mut candidates);
                assert_eq!(candidates.len(), 2);
                assert_eq!(
                    candidates[0].id,
                    crate::search::query_target_entry(&text).unwrap().id
                );
                assert_eq!(candidates[1].id, plugin.id);
                let mut candidates = Vec::new();
                prepared.prepend_query_target(&mut candidates);
                assert_eq!(candidates.len(), 1);
            }
        }
    }

    #[test]
    fn other_context_content_does_not_add_direct_targets() {
        let mut candidates = Vec::new();
        for prepared in [
            Prepared::Text {
                source: "paste".into(),
                mime_type: "text/plain".into(),
                text: "ordinary text".into(),
            },
            Prepared::Image {
                source: "paste".into(),
                name: "image.png".into(),
                mime_type: "image/png".into(),
                bytes: Vec::new(),
            },
            Prepared::Files {
                source: "file".into(),
                items: Vec::new(),
            },
        ] {
            prepared.prepend_query_target(&mut candidates);
            assert!(candidates.is_empty());
        }
    }

    fn host() -> (tempfile::TempDir, PluginHost) {
        let root = tempfile::tempdir().unwrap();
        let host = PluginHost::new(root.path().join("private"), vec![]).unwrap();
        (root, host)
    }

    #[test]
    fn text_patterns_are_filtered_after_mime_and_reject_unsafe_or_unbounded_rules() {
        let rules: plugin::AcceptedContext = serde_json::from_value(
            serde_json::json!({"textMimeTypes":["text/*"],"patterns":["^https?://"]}),
        )
        .unwrap();
        assert!(rules.validate_rules(2).is_ok());
        assert!(rules.matches_text("text/plain", "https://example.com"));
        assert!(!rules.matches_text("text/plain", "ordinary text"));
        assert!(!rules.matches_text("application/json", "https://example.com"));
        assert!(rules.validate_rules(1).is_err());
        for pattern in ["(?=a)", "(a)\\1", "["] {
            let invalid: plugin::AcceptedContext =
                serde_json::from_value(serde_json::json!({"patterns":[pattern]})).unwrap();
            assert!(invalid.validate_rules(3).is_err());
        }
        for value in [
            serde_json::json!({"maxItems":0}),
            serde_json::json!({"maxItems":65,"multiple":true}),
            serde_json::json!({"maxItems":2}),
        ] {
            let invalid: plugin::AcceptedContext = serde_json::from_value(value).unwrap();
            assert!(invalid.validate_rules(2).is_err());
        }
    }

    #[test]
    fn native_files_and_directories_require_every_item_and_obey_multiple_limits() {
        let (root, host) = host();
        let file = root.path().join("notes.TXT");
        let directory = root.path().join("folder");
        std::fs::write(&file, b"hello").unwrap();
        std::fs::create_dir(&directory).unwrap();
        let input = Input::Files {
            source: "file".into(),
            drop_id: "a".repeat(48),
        };
        let paths = vec![file.clone(), directory.clone()];
        let prepared = input.prepare_files(&paths, &host).unwrap();
        let mut rules: plugin::AcceptedContext = serde_json::from_value(serde_json::json!({"fileExtensions":[".txt"],"directory":true,"multiple":true,"maxItems":2})).unwrap();
        assert!(prepared.matches(&rules));
        rules.directory = Some(false);
        assert!(!prepared.matches(&rules));
        rules.directory = Some(true);
        rules.multiple = Some(false);
        assert!(!prepared.matches(&rules));
        rules.multiple = Some(true);
        rules.max_items = Some(1);
        assert!(!prepared.matches(&rules));
    }

    #[test]
    fn input_rejects_reserved_missing_duplicate_and_forged_image_data() {
        let (root, host) = host();
        let private = root.path().join("private").join("secret.txt");
        std::fs::write(&private, "secret").unwrap();
        for paths in [
            vec![private.clone()],
            vec![root.path().join("missing.txt")],
            vec![std::path::PathBuf::from("relative.txt")],
        ] {
            assert!(Input::Files {
                source: "file".into(),
                drop_id: "a".repeat(48)
            }
            .prepare_files(&paths, &host)
            .is_err());
        }
        let file = root.path().join("normal.txt");
        std::fs::write(&file, "normal").unwrap();
        assert!(Input::Files {
            source: "file".into(),
            drop_id: "a".repeat(48)
        }
        .prepare_files(&[file.clone(), file], &host)
        .is_err());
        assert!(Input::Image {
            source: "paste".into(),
            name: "bad.png".into(),
            mime_type: "image/png".into(),
            data: BASE64.encode(b"not an image")
        }
        .prepare(&host)
        .is_err());
        let image = Input::Image {
            source: "clipboard".into(),
            name: "image.png".into(),
            mime_type: "image/png".into(),
            data: BASE64.encode(b"\x89PNG\r\n\x1a\nimage"),
        };
        let rules = plugin::AcceptedContext {
            image: true,
            ..Default::default()
        };
        assert!(image.prepare(&host).unwrap().matches(&rules));
    }
}
