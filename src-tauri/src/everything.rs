use crate::model::{stable_id, Entry, FileSearchStatus, LaunchTarget};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

pub const MAX_RESULTS: usize = 40;
const MAX_CANDIDATES: u32 = 160;

#[derive(Debug, PartialEq)]
struct SearchStep {
    query: String,
    match_path: bool,
}

fn search_steps(query: &str) -> Vec<SearchStep> {
    let query = query.trim();
    // Preserve Everything's advanced syntax and explicit paths. The name
    // filters below are only composed around plain text, never user syntax.
    if query
        .chars()
        .any(|character| "*?|!<>\":\\/".contains(character))
    {
        return vec![SearchStep {
            query: query.into(),
            match_path: true,
        }];
    }
    let mut steps = vec![
        SearchStep {
            query: format!("wfn:\"{query}\""),
            match_path: false,
        },
        SearchStep {
            query: format!("wfn:\"{query}.*\""),
            match_path: false,
        },
        SearchStep {
            query: format!("startwith:\"{query}\""),
            match_path: false,
        },
    ];
    // A contiguous multiword phrase ranks above unordered word matches. Query
    // that phrase first so the bounded candidate set cannot exclude it.
    if query.split_whitespace().count() > 1 {
        steps.push(SearchStep {
            query: format!("\"{query}\""),
            match_path: false,
        });
    }
    steps.push(SearchStep {
        query: query.into(),
        match_path: false,
    });
    steps.push(SearchStep {
        query: query.into(),
        match_path: true,
    });
    steps
}

#[cfg(test)]
fn ranked_results(
    query: &str,
    mut fetch: impl FnMut(&SearchStep) -> Result<Vec<Entry>, FileSearchStatus>,
) -> Result<Vec<Entry>, FileSearchStatus> {
    ranked_results_cancellable(query, &|| true, |step| Some(fetch(step)))
        .expect("an uncancellable search remains current")
}

fn ranked_results_cancellable(
    query: &str,
    is_current: &dyn Fn() -> bool,
    mut fetch: impl FnMut(&SearchStep) -> Option<Result<Vec<Entry>, FileSearchStatus>>,
) -> Option<Result<Vec<Entry>, FileSearchStatus>> {
    let mut entries = Vec::new();
    let mut known = HashSet::new();
    for step in search_steps(query) {
        if !is_current() {
            return None;
        }
        let fetched = fetch(&step)?;
        // A failed old request must not replace the current request's status.
        if !is_current() {
            return None;
        }
        let candidates = match fetched {
            Ok(candidates) => candidates,
            Err(status) => return Some(Err(status)),
        };
        for entry in candidates {
            if !is_current() {
                return None;
            }
            if known.insert(entry.id.clone()) {
                entries.push(entry);
            }
        }
        // Query the index for higher-priority filename matches before adding
        // path-only candidates. Never retrieve or sort the whole disk index.
        if entries.len() >= MAX_RESULTS {
            break;
        }
    }
    if !is_current() {
        return None;
    }
    sort_results(query, &mut entries);
    if !is_current() {
        return None;
    }
    Some(Ok(entries))
}

fn sort_results(query: &str, entries: &mut Vec<Entry>) {
    let query = query.trim().to_lowercase();
    let terms: Vec<&str> = query.split_whitespace().collect();
    entries.sort_by_cached_key(|entry| {
        let name = entry.title.to_lowercase();
        let path = entry.subtitle.to_lowercase();
        let stem_match = name
            .strip_prefix(&query)
            .is_some_and(|suffix| suffix.starts_with('.'));
        let all_terms_in_name = !terms.is_empty() && terms.iter().all(|term| name.contains(term));
        let relevance = if name == query {
            0
        } else if stem_match {
            1
        } else if name.starts_with(&query) {
            2
        } else if name.contains(&query) {
            3
        } else if all_terms_in_name {
            4
        } else {
            5
        };
        let position = terms
            .iter()
            .filter_map(|term| name.find(term))
            .sum::<usize>();
        let name_length = name.chars().count();
        let path_length = path.chars().count();
        (relevance, position, name_length, path_length, name, path)
    });
    entries.truncate(MAX_RESULTS);
}

pub struct EverythingSearch {
    #[cfg(windows)]
    sdk: Option<windows::Sdk>,
    #[cfg(windows)]
    load_attempted: bool,
}

impl EverythingSearch {
    pub fn new() -> Self {
        Self {
            #[cfg(windows)]
            sdk: None,
            #[cfg(windows)]
            load_attempted: false,
        }
    }

    #[cfg(test)]
    pub fn search(
        &mut self,
        query: &str,
        resource_dir: Option<&Path>,
    ) -> (Vec<Entry>, FileSearchStatus) {
        self.with_session(resource_dir, |session| {
            session
                .search_cancellable(query, &|| true)
                .expect("an uncancellable search remains current")
        })
    }

    // A drain owns one session on its worker. Keeping the reply window alive
    // lets a newer query replace obsolete work in Everything itself.
    pub fn with_session<R>(
        &mut self,
        resource_dir: Option<&Path>,
        action: impl FnOnce(&mut EverythingSession<'_>) -> R,
    ) -> R {
        #[cfg(not(windows))]
        let _ = resource_dir;
        action(&mut EverythingSession {
            owner: self,
            #[cfg(windows)]
            resource_dir: resource_dir.map(Path::to_path_buf),
            #[cfg(windows)]
            reply: None,
            #[cfg(windows)]
            reply_attempted: false,
        })
    }

    pub fn check(&mut self, resource_dir: Option<&Path>) -> FileSearchStatus {
        #[cfg(windows)]
        {
            if self.sdk.is_none() && !self.load_attempted {
                self.load_attempted = true;
                self.sdk = windows::Sdk::load(resource_dir);
            }
            let Some(sdk) = self.sdk.as_mut() else {
                return FileSearchStatus::new(
                    "unavailable",
                    Some("文件搜索组件未加载，请重新安装 Qtools。"),
                );
            };
            return sdk.check();
        }
        #[cfg(not(windows))]
        {
            let _ = resource_dir;
            FileSearchStatus::new("unsupported", Some("文件搜索目前仅支持 Windows。"))
        }
    }
}

pub struct EverythingSession<'a> {
    owner: &'a mut EverythingSearch,
    #[cfg(windows)]
    resource_dir: Option<PathBuf>,
    #[cfg(windows)]
    reply: Option<windows::ReplyWindow>,
    #[cfg(windows)]
    reply_attempted: bool,
}

impl EverythingSession<'_> {
    // None means the request is obsolete. No result or error from it should be
    // published. The SDK's synchronous fallback also checks phase boundaries.
    pub fn search_cancellable(
        &mut self,
        query: &str,
        is_current: &dyn Fn() -> bool,
    ) -> Option<(Vec<Entry>, FileSearchStatus)> {
        if !is_current() {
            return None;
        }
        if query.trim().is_empty() {
            return Some((Vec::new(), FileSearchStatus::new("idle", None)));
        }

        #[cfg(windows)]
        {
            if self.owner.sdk.is_none() && !self.owner.load_attempted {
                self.owner.load_attempted = true;
                self.owner.sdk = windows::Sdk::load(self.resource_dir.as_deref());
            }
            if !is_current() {
                return None;
            }
            let Some(sdk) = self.owner.sdk.as_mut() else {
                return Some((
                    Vec::new(),
                    FileSearchStatus::new(
                        "unavailable",
                        Some("文件搜索组件未加载，请重新安装 Qtools。"),
                    ),
                ));
            };
            if !self.reply_attempted {
                self.reply_attempted = true;
                self.reply = sdk.reply_window();
            }
            sdk.search_cancellable(query, self.reply.as_mut(), is_current)
        }

        #[cfg(not(windows))]
        {
            let _ = &self.owner;
            Some((
                Vec::new(),
                FileSearchStatus::new("unsupported", Some("文件搜索目前仅支持 Windows。")),
            ))
        }
    }
}

#[cfg(windows)]
impl Drop for EverythingSession<'_> {
    fn drop(&mut self) {
        if let (Some(reply), Some(sdk)) = (self.reply.as_mut(), self.owner.sdk.as_mut()) {
            sdk.finish_session(reply);
        }
    }
}

impl Default for EverythingSearch {
    fn default() -> Self {
        Self::new()
    }
}

fn entry_from_path(path: &str, is_directory: bool) -> Option<Entry> {
    let path = PathBuf::from(path);
    // Everything already resolved this indexed path. Avoid an extra filesystem
    // metadata request per row, which can stall on slow and network drives.
    if !path.is_absolute() {
        return None;
    }
    let path_text = path.to_string_lossy().into_owned();
    let title = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path_text.clone());
    let subtitle = path
        .parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default();
    Some(Entry {
        id: stable_id("everything", &path_text.to_lowercase()),
        title,
        subtitle,
        kind: if is_directory { "directory" } else { "file" }.into(),
        source: "everything".into(),
        target: LaunchTarget::Shell { path: path_text },
        icon: None,
        aliases: Vec::new(),
        hidden: false,
    })
}

#[cfg(windows)]
#[path = "everything/windows.rs"]
mod windows;

#[cfg(test)]
mod tests {
    use super::*;

    fn result(name: &str, directory: &str) -> Entry {
        entry_from_path(&format!("{directory}\\{name}"), false).unwrap()
    }

    #[test]
    fn names_are_ranked_before_path_only_matches() {
        let entries = vec![
            result("1543288589", "C:\\hosts"),
            result("my-hosts.txt", "C:\\Files"),
            result("hosts-backup.txt", "C:\\Files"),
            result("hosts.txt", "C:\\Files"),
            result("HOSTS", "C:\\Windows\\System32\\drivers\\etc"),
        ];
        let ranked = ranked_results("hosts", |_| Ok(entries.clone())).unwrap();
        let names: Vec<&str> = ranked.iter().map(|entry| entry.title.as_str()).collect();
        assert_eq!(
            names,
            [
                "HOSTS",
                "hosts.txt",
                "hosts-backup.txt",
                "my-hosts.txt",
                "1543288589"
            ]
        );
    }

    #[test]
    fn exact_matches_are_queried_before_the_alphabetical_candidate_limit() {
        let mut queries = Vec::new();
        let ranked = ranked_results("hosts", |step| {
            queries.push(step.query.clone());
            if step.query == "wfn:\"hosts\"" {
                Ok(vec![result("hosts", "C:\\Windows\\System32\\drivers\\etc")])
            } else {
                Ok((0..MAX_CANDIDATES)
                    .map(|index| result(&format!("hosts-{index:03}"), "C:\\Folders"))
                    .collect())
            }
        })
        .unwrap();
        assert_eq!(ranked.len(), MAX_RESULTS);
        assert_eq!(ranked[0].title, "hosts");
        assert_eq!(queries, ["wfn:\"hosts\"", "wfn:\"hosts.*\""]);
    }

    #[test]
    fn full_path_search_is_only_used_when_filename_matches_are_insufficient() {
        let mut path_queries = 0;
        let ranked = ranked_results("hosts", |step| {
            if step.match_path {
                path_queries += 1;
                Ok(vec![result("account", "C:\\hosts")])
            } else {
                Ok(vec![result("hosts", "C:\\Files")])
            }
        })
        .unwrap();
        assert_eq!(path_queries, 1);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].title, "hosts");
        assert_eq!(ranked[1].title, "account");
    }

    #[test]
    fn multiple_words_and_chinese_names_rank_before_path_matches() {
        let entries = vec![
            result("其他", "C:\\项目 报告"),
            result("报告-项目.txt", "C:\\Files"),
            result("项目 报告-final.txt", "C:\\Files"),
            result("项目 报告.txt", "C:\\Files"),
        ];
        let ranked = ranked_results(" 项目 报告 ", |_| Ok(entries.clone())).unwrap();
        assert_eq!(ranked[0].title, "项目 报告.txt");
        assert_eq!(ranked[1].title, "项目 报告-final.txt");
        assert_eq!(ranked[2].title, "报告-项目.txt");
        assert_eq!(ranked[3].title, "其他");
    }

    #[test]
    fn multiword_phrases_are_queried_before_unordered_word_candidates() {
        let mut queries = Vec::new();
        let ranked = ranked_results("project report", |step| {
            queries.push(step.query.clone());
            if step.query == "\"project report\"" {
                Ok(vec![result("z project report.txt", "C:\\Files")])
            } else if step.query == "project report" {
                Ok((0..MAX_CANDIDATES)
                    .map(|index| result(&format!("a{index:03} report project.txt"), "C:\\Files"))
                    .collect())
            } else {
                Ok(Vec::new())
            }
        })
        .unwrap();
        assert_eq!(ranked.len(), MAX_RESULTS);
        assert_eq!(ranked[0].title, "z project report.txt");
        assert_eq!(queries[3], "\"project report\"");
        assert_eq!(queries[4], "project report");
    }

    #[test]
    fn literal_punctuation_is_not_interpreted_as_a_regex() {
        let steps = search_steps("Report (1).txt");
        assert_eq!(steps[0].query, "wfn:\"Report (1).txt\"");
        let ranked = ranked_results("Report (1).txt", |_| {
            Ok(vec![
                result("Report (1).txt.bak", "C:\\Files"),
                result("REPORT (1).TXT", "C:\\Files"),
            ])
        })
        .unwrap();
        assert_eq!(ranked[0].title, "REPORT (1).TXT");
    }

    #[test]
    fn advanced_syntax_and_explicit_paths_are_not_wrapped_in_name_filters() {
        for query in [
            "ext:txt hosts",
            "hosts*",
            "C:\\Windows\\hosts",
            "\"hosts backup\"",
            "hosts | backup",
        ] {
            assert_eq!(
                search_steps(query),
                [SearchStep {
                    query: query.into(),
                    match_path: true
                }]
            );
        }
    }

    #[test]
    fn query_failure_is_reported_instead_of_showing_incomplete_results() {
        let failure = ranked_results("hosts", |_| {
            Err(FileSearchStatus::new("ipc-unavailable", Some("offline")))
        });
        assert_eq!(failure.err().unwrap().state, "ipc-unavailable");
    }

    #[test]
    fn obsolete_request_does_not_start_a_query_phase() {
        let result = ranked_results_cancellable("hosts", &|| false, |_| {
            panic!("an obsolete request must not query Everything")
        });
        assert!(result.is_none());
    }

    #[test]
    fn superseded_phase_stops_before_fallback_or_publishing_partial_results() {
        let current = std::cell::Cell::new(true);
        let mut phases = 0;
        let result = ranked_results_cancellable("hosts", &|| current.get(), |_| {
            phases += 1;
            current.set(false);
            Some(Ok(vec![result(
                "hosts",
                "C:\\Windows\\System32\\drivers\\etc",
            )]))
        });
        assert!(result.is_none());
        assert_eq!(phases, 1);
    }

    #[test]
    fn errors_from_a_superseded_query_do_not_replace_the_current_status() {
        let current = std::cell::Cell::new(true);
        let result = ranked_results_cancellable("hosts", &|| current.get(), |_| {
            current.set(false);
            Some(Err(FileSearchStatus::new(
                "ipc-unavailable",
                Some("offline"),
            )))
        });
        assert!(result.is_none());
    }

    #[test]
    fn cancellable_search_preserves_phase_union_deduplication_and_top_40_order() {
        let mut phases = Vec::new();
        let exact = result("hosts", "C:\\Files");
        let extension = result("hosts.txt", "C:\\Files");
        let ranked = ranked_results_cancellable("hosts", &|| true, |step| {
            phases.push(step.query.clone());
            Some(Ok(match step.query.as_str() {
                "wfn:\"hosts\"" => vec![exact.clone()],
                "wfn:\"hosts.*\"" => vec![extension.clone(), exact.clone()],
                "startwith:\"hosts\"" => (0..MAX_CANDIDATES)
                    .rev()
                    .map(|index| result(&format!("hosts-{index:03}"), "C:\\Files"))
                    .collect(),
                _ => panic!("the bounded filename phases already supply 40 results"),
            }))
        })
        .unwrap()
        .unwrap();
        let expected: Vec<String> = std::iter::once(exact.id)
            .chain(std::iter::once(extension.id))
            .chain(
                (0..MAX_RESULTS - 2)
                    .map(|index| result(&format!("hosts-{index:03}"), "C:\\Files").id),
            )
            .collect();
        assert_eq!(
            ranked.iter().map(|entry| &entry.id).collect::<Vec<_>>(),
            expected.iter().collect::<Vec<_>>()
        );
        assert_eq!(
            phases,
            ["wfn:\"hosts\"", "wfn:\"hosts.*\"", "startwith:\"hosts\""]
        );
    }

    #[test]
    fn empty_query_does_not_load_or_query_everything() {
        let mut search = EverythingSearch::new();
        let (entries, status) = search.search("  ", None);
        assert!(entries.is_empty());
        assert_eq!(status.state, "idle");
    }

    #[test]
    fn empty_session_query_remains_lazy_and_obsolete_empty_query_is_suppressed() {
        let mut search = EverythingSearch::new();
        search.with_session(None, |session| {
            assert!(session.search_cancellable("  ", &|| false).is_none());
            let (entries, status) = session.search_cancellable("  ", &|| true).unwrap();
            assert!(entries.is_empty());
            assert_eq!(status.state, "idle");
        });
        #[cfg(windows)]
        {
            assert!(search.sdk.is_none());
            assert!(!search.load_attempted);
        }
    }

    #[test]
    fn file_entry_uses_the_real_path_as_its_launch_target() {
        let path = std::env::current_exe().unwrap();
        let text = path.to_string_lossy();
        let entry = entry_from_path(&text, false).unwrap();
        assert_eq!(entry.kind, "file");
        assert_eq!(entry.source, "everything");
        assert!(matches!(entry.target, LaunchTarget::Shell { .. }));
        assert_eq!(entry.title, path.file_name().unwrap().to_string_lossy());
    }

    #[test]
    fn indexed_result_does_not_require_an_extra_filesystem_stat() {
        let path = std::env::temp_dir().join("qtools-everything-not-created.txt");
        assert!(!path.exists());
        let entry = entry_from_path(&path.to_string_lossy(), false).unwrap();
        assert_eq!(entry.title, "qtools-everything-not-created.txt");
    }

    #[cfg(windows)]
    #[test]
    fn bundled_everything_sdk_dll_loads() {
        assert!(windows::Sdk::load(None).is_some());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires the local Everything client and its real file index"]
    fn live_everything_search_returns_the_exact_hosts_name_first() {
        let mut search = EverythingSearch::new();
        let started = std::time::Instant::now();
        let (entries, status) = search.search("hosts", None);
        assert_eq!(status.state, "ready", "{:?}", status.message);
        assert!(!entries.is_empty());
        assert!(entries.len() <= MAX_RESULTS);
        assert_eq!(entries[0].title.to_lowercase(), "hosts");
        assert!(entries.iter().any(|entry| matches!(&entry.target, LaunchTarget::Shell { path } if path.eq_ignore_ascii_case("C:\\Windows\\System32\\drivers\\etc\\hosts"))));
        println!(
            "live hosts search returned {} results in {:?}",
            entries.len(),
            started.elapsed()
        );
    }
}
