use crate::{model::Entry, storage::Usage};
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
        a.1.cmp(&b.1)
            .then_with(|| {
                if query.is_empty() {
                    b.2.last_used.cmp(&a.2.last_used)
                } else {
                    b.2.count
                        .cmp(&a.2.count)
                        .then(b.2.last_used.cmp(&a.2.last_used))
                }
            })
            .then(a.0.entry.id.cmp(&b.0.entry.id))
    });
    matches
        .into_iter()
        .take(if query.is_empty() {
            limit.min(5)
        } else {
            limit.min(120)
        })
        .map(|(item, _, _)| item.entry.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::LaunchTarget, registry};

    #[test]
    fn chinese_pinyin_initials_and_exact_name_beat_frequency() {
        let mut items = registry::entries();
        items.push(Entry {
            id: "wechat".into(),
            title: "微信".into(),
            subtitle: String::new(),
            kind: "app".into(),
            source: "apps".into(),
            target: LaunchTarget::Shell {
                path: "test.lnk".into(),
            },
            icon: None,
            aliases: vec![],
            hidden: false,
        });
        let indexed: Vec<_> = items.into_iter().map(IndexedEntry::new).collect();
        let usage = HashMap::from([(
            "tool:json".into(),
            Usage {
                count: 100,
                last_used: 10,
            },
        )]);
        for query in ["wx", "weixin", "微信"] {
            assert_eq!(search(&indexed, &usage, query, 20, true)[0].id, "wechat");
        }
        assert!(search(&indexed, &usage, "wx", 20, false).is_empty());
        assert_eq!(
            search(&indexed, &usage, "ＪＳＯＮ", 20, true)[0].id,
            "tool:json"
        );
    }

    #[test]
    fn home_only_contains_recent_visible_entries_in_time_order() {
        let mut tools = registry::entries();
        tools[0].hidden = true;
        let indexed: Vec<_> = tools.into_iter().map(IndexedEntry::new).collect();
        let usage = HashMap::from([
            (
                "tool:json".into(),
                Usage {
                    last_used: 30,
                    count: 1,
                },
            ),
            (
                "tool:calc".into(),
                Usage {
                    last_used: 20,
                    count: 1,
                },
            ),
            (
                "tool:time".into(),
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
            vec!["tool:calc", "tool:time"]
        );
        assert!(search(&indexed, &HashMap::new(), "", 20, true).is_empty());
    }
}
