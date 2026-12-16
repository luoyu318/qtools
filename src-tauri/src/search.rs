use crate::{
    model::{Entry, LaunchTarget},
    storage::Usage,
};
use pinyin::ToPinyin;
use std::collections::HashMap;

fn normalize(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\u{3000}' => ' ',
            '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
            _ => c,
        })
        .collect::<String>()
        .trim()
        .to_lowercase()
}

pub struct IndexedEntry {
    pub entry: Entry,
    names: Vec<String>,
    command_subtitle: String,
    pinyin: String,
    initials: String,
}

impl IndexedEntry {
    pub fn new(entry: Entry) -> Self {
        let mut names = vec![normalize(&entry.title)];
        names.extend(entry.aliases.iter().map(|name| normalize(name)));
        let mut full = String::new();
        let mut initials = String::new();
        for character in entry.title.chars() {
            if let Some(pinyin) = character.to_pinyin() {
                full.push_str(pinyin.plain());
                if let Some(initial) = pinyin.plain().chars().next() {
                    initials.push(initial);
                }
            } else if character.is_ascii_alphanumeric() {
                full.push(character.to_ascii_lowercase());
                initials.push(character.to_ascii_lowercase());
            }
        }
        Self {
            command_subtitle: normalize(&entry.subtitle),
            entry,
            names,
            pinyin: full,
            initials,
        }
    }

    fn score(&self, query: &str, pinyin: bool) -> Option<u8> {
        if self.names.iter().any(|name| name == query) {
            return Some(0);
        }
        if self.names.iter().any(|name| name.starts_with(query)) {
            return Some(1);
        }
        if self.names.iter().any(|name| name.contains(query)) {
            return Some(2);
        }
        if query.contains(' ')
            && self
                .names
                .iter()
                .any(|name| query.split_whitespace().all(|part| name.contains(part)))
        {
            return Some(3);
        }
        if pinyin && (self.pinyin.starts_with(query) || self.initials.starts_with(query)) {
            return Some(4);
        }
        if pinyin && self.pinyin.contains(query) {
            return Some(5);
        }
        if query.chars().count() >= 3
            && self.names.iter().any(|name| {
                let mut characters = name.chars();
                query
                    .chars()
                    .all(|character| characters.any(|candidate| candidate == character))
            })
        {
            return Some(6);
        }
        None
    }

    fn score_command(&self, query: &str, pinyin: bool) -> Option<u8> {
        let subtitle_score = if self.command_subtitle == query {
            Some(0)
        } else if self.command_subtitle.starts_with(query) {
            Some(1)
        } else if self.command_subtitle.contains(query) {
            Some(2)
        } else if query.contains(' ')
            && query.split_whitespace().all(|part| {
                self.command_subtitle.contains(part)
                    || self.names.iter().any(|name| name.contains(part))
            })
        {
            Some(3)
        } else {
            None
        };
        self.score(query, pinyin)
            .into_iter()
            .chain(subtitle_score)
            .min()
    }
}

pub fn search(
    entries: &[IndexedEntry],
    usage: &HashMap<String, Usage>,
    query: &str,
    limit: usize,
    pinyin: bool,
) -> Vec<Entry> {
    let query = normalize(query);
    let mut matches: Vec<_> = entries
        .iter()
        .filter(|item| !item.entry.hidden)
        .filter_map(|item| {
            let used = usage.get(&item.entry.id).cloned().unwrap_or_default();
            if query.is_empty() {
                (used.last_used > 0).then_some((item, 0, used))
            } else {
                item.score(&query, pinyin).map(|score| (item, score, used))
            }
        })
        .collect();
    matches.sort_by(|a, b| {
        if query.is_empty() {
            b.2.last_used.cmp(&a.2.last_used)
        } else {
            a.1.cmp(&b.1)
                .then(b.2.last_used.cmp(&a.2.last_used))
                .then(b.2.count.cmp(&a.2.count))
                .then(a.0.entry.id.cmp(&b.0.entry.id))
        }
    });
    matches
        .into_iter()
        .take(if query.is_empty() {
            limit
        } else {
            limit.min(120)
        })
        .map(|(item, _, _)| item.entry.clone())
        .collect()
}

pub fn query_target_entry(query: &str) -> Option<Entry> {
    let query = query.trim();
    let path_text = query
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
        .unwrap_or(query);
    let path = std::path::Path::new(path_text);
    if path.is_absolute() && path.is_dir() {
        let value = path.to_string_lossy().into_owned();
        let title = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| value.clone());
        return Some(Entry {
            id: crate::model::stable_id("query-directory", &value),
            title,
            subtitle: format!("在资源管理器中打开 · {value}"),
            kind: "directory".into(),
            source: "query".into(),
            target: LaunchTarget::Shell { path: value },
            icon: None,
            aliases: Vec::new(),
            hidden: false,
        });
    }

    let (scheme, _) = path_text.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        || path_text.chars().any(char::is_whitespace)
        || path_text.chars().any(char::is_control)
    {
        return None;
    }
    let url = url::Url::parse(path_text).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    let value = url.to_string();
    Some(Entry {
        id: crate::model::stable_id("query-url", &value),
        title: url[url::Position::BeforeHost..url::Position::AfterPort].to_owned(),
        subtitle: format!("在浏览器中打开 · {value}"),
        kind: "url".into(),
        source: "query".into(),
        target: LaunchTarget::Url { url: value },
        icon: None,
        aliases: Vec::new(),
        hidden: false,
    })
}

pub fn search_commands(
    entries: &[IndexedEntry],
    usage: &HashMap<String, Usage>,
    query: &str,
    limit: usize,
    pinyin: bool,
) -> Vec<Entry> {
    let query = normalize(query)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut matches: Vec<_> = entries
        .iter()
        .filter(|item| matches!(&item.entry.target, LaunchTarget::Plugin { .. }))
        .filter(|item| !item.entry.hidden)
        .filter_map(|item| {
            let used = usage.get(&item.entry.id).cloned().unwrap_or_default();
            if query.is_empty() {
                Some((item, 0, used))
            } else {
                item.score_command(&query, pinyin)
                    .map(|score| (item, score, used))
            }
        })
        .collect();

    matches.sort_by(|left, right| {
        if query.is_empty() {
            right.2.last_used.cmp(&left.2.last_used)
        } else {
            left.1
                .cmp(&right.1)
                .then(right.2.last_used.cmp(&left.2.last_used))
                .then(right.2.count.cmp(&left.2.count))
                .then(left.0.entry.id.cmp(&right.0.entry.id))
        }
    });

    matches
        .into_iter()
        .take(if query.is_empty() {
            limit
        } else {
            limit.min(120)
        })
        .map(|(item, _, _)| item.entry.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::LaunchTarget;

    fn entry(id: &str, title: &str, kind: &str, aliases: &[&str]) -> Entry {
        Entry {
            id: id.into(),
            title: title.into(),
            subtitle: String::new(),
            kind: kind.into(),
            source: if id.starts_with("plugin:") {
                "plugin"
            } else {
                "apps"
            }
            .into(),
            target: if id.starts_with("plugin:") {
                LaunchTarget::Plugin {
                    plugin_id: "dev.example.tools".into(),
                    command_id: "run".into(),
                    mode: None,
                }
            } else {
                LaunchTarget::Shell {
                    path: "test.lnk".into(),
                }
            },
            icon: None,
            aliases: aliases.iter().map(|alias| (*alias).into()).collect(),
            hidden: false,
        }
    }

    fn command_entry(id: &str, title: &str, subtitle: &str, aliases: &[&str]) -> Entry {
        let mut entry = entry(id, title, "plugin", aliases);
        entry.subtitle = subtitle.into();
        entry
    }

    #[test]
    fn direct_directory_query_creates_a_shell_launch_entry() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("folder with spaces");
        std::fs::create_dir(&path).unwrap();
        let entry = query_target_entry(&format!("\"{}\"", path.display())).unwrap();
        assert_eq!(entry.kind, "directory");
        assert!(matches!(entry.target, LaunchTarget::Shell { .. }));
        assert_eq!(entry.source, "query");
    }

    #[test]
    fn direct_directory_query_rejects_missing_directories() {
        assert!(query_target_entry("/this/path/does/not/exist").is_none());
    }

    #[test]
    fn url_card_title_keeps_the_host_and_non_default_port_only() {
        for (query, title) in [
            ("https://example.org/demo?q=1", "example.org"),
            ("https://EXAMPLE.org:443/#test", "example.org"),
            ("http://localhost:8080/path", "localhost:8080"),
            ("http://[::1]:3000/test", "[::1]:3000"),
        ] {
            assert_eq!(query_target_entry(query).unwrap().title, title);
        }
    }

    #[test]
    fn direct_url_query_creates_a_normalized_browser_launch_entry() {
        for (query, expected) in [
            (
                "https://example.com/path?q=hello#section",
                "https://example.com/path?q=hello#section",
            ),
            (" \"HTTPS://Example.com\" ", "https://example.com/"),
            ("http://localhost:8080/", "http://localhost:8080/"),
            ("http://127.0.0.1/", "http://127.0.0.1/"),
        ] {
            let entry = query_target_entry(query).unwrap();
            assert_eq!(entry.kind, "url");
            assert_eq!(entry.source, "query");
            assert_eq!(entry.subtitle, format!("在浏览器中打开 · {expected}"));
            assert!(matches!(entry.target, LaunchTarget::Url { url } if url == expected));
            assert_eq!(entry.id, query_target_entry(expected).unwrap().id);
        }
    }

    #[test]
    fn direct_url_query_rejects_other_protocols_and_non_urls() {
        for query in [
            "ordinary text",
            "example.com",
            "https://",
            "http:example.com",
            "https://exa mple.com",
            "https://example.com/one\nhttps://example.org/two",
            "https://example.com/one\ttwo",
            "https://example.com/\0",
            "javascript:alert(1)",
            "file:///C:/Windows",
            "ftp://example.com/",
        ] {
            assert!(query_target_entry(query).is_none(), "{query:?}");
        }
    }

    #[test]
    fn chinese_pinyin_initials_and_plugin_aliases_match() {
        let items = vec![
            entry("wechat", "微信", "app", &[]),
            entry(
                "plugin:dev.example.tools/text-transform",
                "文本转换",
                "plugin",
                &["transform", "转换"],
            ),
        ];
        let indexed: Vec<_> = items.into_iter().map(IndexedEntry::new).collect();
        let usage = HashMap::new();
        for query in ["wx", "weixin", "微信"] {
            assert_eq!(search(&indexed, &usage, query, 20, true)[0].id, "wechat");
        }
        assert!(search(&indexed, &usage, "wx", 20, false).is_empty());
        assert_eq!(
            search(&indexed, &usage, "ＴＲＡＮＳＦＯＲＭ", 20, true)[0].id,
            "plugin:dev.example.tools/text-transform"
        );
    }

    #[test]
    fn home_only_contains_recent_visible_entries_in_time_order() {
        let mut entries = vec![
            entry("plugin:dev.example.tools/one", "第一插件", "plugin", &[]),
            entry("plugin:dev.example.tools/two", "第二插件", "plugin", &[]),
            entry("plugin:dev.example.tools/three", "第三插件", "plugin", &[]),
        ];
        entries[0].hidden = true;
        let indexed: Vec<_> = entries.into_iter().map(IndexedEntry::new).collect();
        let usage = HashMap::from([
            (
                "plugin:dev.example.tools/one".into(),
                Usage {
                    last_used: 30,
                    count: 1,
                },
            ),
            (
                "plugin:dev.example.tools/two".into(),
                Usage {
                    last_used: 20,
                    count: 1,
                },
            ),
            (
                "plugin:dev.example.tools/three".into(),
                Usage {
                    last_used: 10,
                    count: 100,
                },
            ),
        ]);
        let result = search(&indexed, &usage, "", 20, true);
        assert_eq!(
            result
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec![
                "plugin:dev.example.tools/two",
                "plugin:dev.example.tools/three"
            ]
        );
        assert!(search(&indexed, &HashMap::new(), "", 20, true).is_empty());
    }

    #[test]
    fn home_equal_times_keep_input_order_regardless_of_count_or_id() {
        let indexed: Vec<_> = ["app:z-first", "app:a-second", "app:recent"]
            .into_iter()
            .map(|id| IndexedEntry::new(entry(id, "应用", "app", &[])))
            .collect();
        let usage = HashMap::from([
            (
                "app:z-first".into(),
                Usage {
                    last_used: 10,
                    count: 1,
                },
            ),
            (
                "app:a-second".into(),
                Usage {
                    last_used: 10,
                    count: 100,
                },
            ),
            (
                "app:recent".into(),
                Usage {
                    last_used: 20,
                    count: 1,
                },
            ),
        ]);

        for query in ["", " \u{3000} "] {
            let result = search(&indexed, &usage, query, 20, true);
            assert_eq!(
                result
                    .iter()
                    .map(|entry| entry.id.as_str())
                    .collect::<Vec<_>>(),
                vec!["app:recent", "app:z-first", "app:a-second"]
            );
        }
    }

    #[test]
    fn search_prefers_recent_use_within_the_same_match_tier() {
        let candidates = [
            ("app:contains", "Visual Studio Code", 40, 10_000),
            ("app:frequent", "Code Editor", 20, 1_000),
            ("app:unused", "Code New", 0, 0),
            ("app:recent", "Code Studio", 30, 1),
            ("app:exact", "Code", 10, 1),
        ];
        let indexed: Vec<_> = candidates
            .iter()
            .map(|&(id, title, _, _)| IndexedEntry::new(entry(id, title, "app", &[])))
            .collect();
        let usage = candidates
            .into_iter()
            .filter(|&(_, _, last_used, _)| last_used > 0)
            .map(|(id, _, last_used, count)| (id.into(), Usage { last_used, count }))
            .collect();

        for query in ["code", " ＣＯＤＥ "] {
            let result = search(&indexed, &usage, query, 20, true);
            assert_eq!(
                result
                    .iter()
                    .map(|entry| entry.id.as_str())
                    .collect::<Vec<_>>(),
                vec![
                    "app:exact",
                    "app:recent",
                    "app:frequent",
                    "app:unused",
                    "app:contains"
                ]
            );
            assert_eq!(search(&indexed, &usage, query, 2, true)[1].id, "app:recent");
        }
    }

    #[test]
    fn search_equal_times_use_frequency_then_id() {
        let candidates = [("app:z", 10), ("app:frequent", 100), ("app:a", 10)];
        let indexed: Vec<_> = candidates
            .iter()
            .map(|&(id, _)| IndexedEntry::new(entry(id, "Code", "app", &[])))
            .collect();
        let usage = candidates
            .into_iter()
            .map(|(id, count)| {
                (
                    id.into(),
                    Usage {
                        last_used: 20,
                        count,
                    },
                )
            })
            .collect();

        let result = search(&indexed, &usage, "code", 20, true);
        assert_eq!(
            result
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["app:frequent", "app:a", "app:z"]
        );
    }

    #[test]
    fn history_can_fill_two_rows_and_respects_the_requested_limit() {
        let indexed: Vec<_> = (0..30)
            .map(|index| IndexedEntry::new(entry(&format!("app:{index}"), "应用", "app", &[])))
            .collect();
        let usage: HashMap<_, _> = (0..30)
            .map(|index| {
                (
                    format!("app:{index}"),
                    Usage {
                        last_used: index + 1,
                        count: 1,
                    },
                )
            })
            .collect();
        let result = search(&indexed, &usage, "", 14, true);
        assert_eq!(result.len(), 14);
        assert_eq!(result.first().unwrap().id, "app:29");
        assert_eq!(result.last().unwrap().id, "app:16");
        assert_eq!(search(&indexed, &usage, "", usize::MAX, true).len(), 30);
    }

    #[test]
    fn command_search_empty_query_lists_all_visible_commands_including_unused() {
        let mut hidden = command_entry("plugin:tools/hidden", "Hidden", "Tools", &[]);
        hidden.hidden = true;
        let indexed = [
            IndexedEntry::new(command_entry("plugin:tools/used", "Used", "Tools", &[])),
            IndexedEntry::new(entry("app:editor", "Editor", "app", &[])),
            IndexedEntry::new(command_entry("plugin:tools/unused", "Unused", "Tools", &[])),
            IndexedEntry::new(hidden),
        ];
        let usage = HashMap::from([(
            "plugin:tools/used".into(),
            Usage {
                last_used: 10,
                count: 1,
            },
        )]);

        let result = search_commands(&indexed, &usage, " \u{3000} ", usize::MAX, true);
        assert_eq!(
            result
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["plugin:tools/used", "plugin:tools/unused"]
        );
        assert!(search_commands(&[], &usage, "", 7, true).is_empty());
    }

    #[test]
    fn command_search_filters_plugin_targets_before_applying_limit() {
        let indexed = [
            IndexedEntry::new(entry("app:encode", "Encode", "app", &[])),
            IndexedEntry::new(command_entry("plugin:tools/encode", "Encode", "Tools", &[])),
            IndexedEntry::new(command_entry("plugin:tools/decode", "Decode", "Tools", &[])),
        ];

        let result = search_commands(&indexed, &HashMap::new(), "encode", 1, true);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "plugin:tools/encode");
    }

    #[test]
    fn command_search_matches_aliases_plugin_subtitle_and_title_pinyin() {
        let indexed = [
            IndexedEntry::new(command_entry(
                "plugin:base64/encode",
                "Encode",
                "Base64 Tools · Convert strings",
                &["quick encode"],
            )),
            IndexedEntry::new(command_entry(
                "plugin:text/transform",
                "文本转换",
                "Text Tools",
                &[],
            )),
        ];

        assert_eq!(
            search_commands(&indexed, &HashMap::new(), "quick encode", 7, true)[0].id,
            "plugin:base64/encode"
        );
        assert_eq!(
            search_commands(&indexed, &HashMap::new(), "BASE64", 7, true)[0].id,
            "plugin:base64/encode"
        );
        assert_eq!(
            search_commands(&indexed, &HashMap::new(), "convert strings", 7, true)[0].id,
            "plugin:base64/encode"
        );
        assert_eq!(
            search_commands(
                &indexed,
                &HashMap::new(),
                " ＢＡＳＥ６４\t  encode ",
                7,
                true
            )[0]
            .id,
            "plugin:base64/encode"
        );
        assert_eq!(
            search_commands(&indexed, &HashMap::new(), "wbzh", 7, true)[0].id,
            "plugin:text/transform"
        );
        assert!(search_commands(&indexed, &HashMap::new(), "wbzh", 7, false).is_empty());
        assert!(search(&indexed, &HashMap::new(), "base64", 7, true).is_empty());
    }

    #[test]
    fn command_search_uses_match_tiers_then_recent_use_frequency_and_id() {
        let candidates = [
            ("plugin:tools/contains", "Text Encode", 50, 1),
            ("plugin:tools/unused", "Encode New", 0, 0),
            ("plugin:tools/recent", "Encode Text", 40, 1),
            ("plugin:tools/frequent", "Encode Bytes", 20, 10),
            ("plugin:tools/a", "Encode Buffer", 20, 1),
            ("plugin:tools/z", "Encode Buffer", 20, 1),
            ("plugin:tools/exact", "Encode", 10, 1),
        ];
        let indexed: Vec<_> = candidates
            .iter()
            .map(|&(id, title, _, _)| IndexedEntry::new(command_entry(id, title, "Tools", &[])))
            .collect();
        let usage = candidates
            .into_iter()
            .filter(|&(_, _, last_used, _)| last_used > 0)
            .map(|(id, _, last_used, count)| (id.into(), Usage { last_used, count }))
            .collect();

        let result = search_commands(&indexed, &usage, "encode", 7, true);
        assert_eq!(
            result
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec![
                "plugin:tools/exact",
                "plugin:tools/recent",
                "plugin:tools/frequent",
                "plugin:tools/a",
                "plugin:tools/z",
                "plugin:tools/unused",
                "plugin:tools/contains",
            ]
        );
    }
}
