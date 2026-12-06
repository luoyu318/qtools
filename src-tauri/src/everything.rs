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

fn ranked_results(
    query: &str,
    mut fetch: impl FnMut(&SearchStep) -> Result<Vec<Entry>, FileSearchStatus>,
) -> Result<Vec<Entry>, FileSearchStatus> {
    let mut entries = Vec::new();
    let mut known = HashSet::new();
    for step in search_steps(query) {
        for entry in fetch(&step)? {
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
    Ok(entries)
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

    pub fn search(
        &mut self,
        query: &str,
        resource_dir: Option<&Path>,
    ) -> (Vec<Entry>, FileSearchStatus) {
        if query.trim().is_empty() {
            return (Vec::new(), FileSearchStatus::new("idle", None));
        }

        #[cfg(windows)]
        {
            if self.sdk.is_none() && !self.load_attempted {
                self.load_attempted = true;
                self.sdk = windows::Sdk::load(resource_dir);
            }
            let Some(sdk) = self.sdk.as_mut() else {
                return (
                    Vec::new(),
                    FileSearchStatus::new(
                        "unavailable",
                        Some("文件搜索组件未加载，请重新安装 Qtools。"),
                    ),
                );
            };
            return sdk.search(query);
        }

        #[cfg(not(windows))]
        {
            let _ = resource_dir;
            (
                Vec::new(),
                FileSearchStatus::new("unsupported", Some("文件搜索目前仅支持 Windows。")),
            )
        }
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
mod windows {
    use super::*;
    use std::{ffi::c_void, mem::transmute_copy, os::windows::ffi::OsStrExt};

    type Module = *mut c_void;
    type SetSearch = unsafe extern "system" fn(*const u16);
    type SetMax = unsafe extern "system" fn(u32);
    type SetRequestFlags = unsafe extern "system" fn(u32);
    type SetMatchPath = unsafe extern "system" fn(i32);
    type SetSort = unsafe extern "system" fn(u32);
    type Query = unsafe extern "system" fn(i32) -> i32;
    type GetNumResults = unsafe extern "system" fn() -> u32;
    type GetFullPath = unsafe extern "system" fn(u32, *mut u16, u32) -> u32;
    type IsFolder = unsafe extern "system" fn(u32) -> i32;
    type IsDbLoaded = unsafe extern "system" fn() -> i32;
    type GetLastError = unsafe extern "system" fn() -> u32;
    type Reset = unsafe extern "system" fn();

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryW(name: *const u16) -> Module;
        fn GetProcAddress(module: Module, name: *const u8) -> *mut c_void;
        fn FreeLibrary(module: Module) -> i32;
    }

    pub struct Sdk {
        module: Module,
        set_search: SetSearch,
        set_max: SetMax,
        set_request_flags: SetRequestFlags,
        set_match_path: SetMatchPath,
        set_sort: SetSort,
        query: Query,
        get_num_results: GetNumResults,
        get_full_path: GetFullPath,
        is_folder: IsFolder,
        is_db_loaded: IsDbLoaded,
        get_last_error: GetLastError,
        reset: Reset,
    }

    // The SDK is only accessed while AppState's mutex is held; moving its
    // module handle to another worker thread is safe, concurrent calls are not.
    unsafe impl Send for Sdk {}

    impl Sdk {
        pub fn load(resource_dir: Option<&Path>) -> Option<Self> {
            let mut candidates = Vec::new();
            if let Some(directory) = resource_dir {
                candidates.push(directory.join("Everything64.dll"));
            }
            if let Ok(executable) = std::env::current_exe() {
                if let Some(directory) = executable.parent() {
                    candidates.push(directory.join("Everything64.dll"));
                }
            }
            candidates.push(
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("vendor/everything-sdk/Everything64.dll"),
            );
            candidates.dedup();

            for candidate in candidates {
                if let Some(sdk) = unsafe { Self::load_from(&candidate) } {
                    return Some(sdk);
                }
            }
            None
        }

        unsafe fn load_from(path: &Path) -> Option<Self> {
            if !path.is_file() {
                return None;
            }
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            let module = LoadLibraryW(wide.as_ptr());
            if module.is_null() {
                return None;
            }
            macro_rules! load_function {
                ($name:literal, $kind:ty) => {{
                    let address = GetProcAddress(module, concat!($name, "\0").as_ptr());
                    if address.is_null() {
                        let _ = FreeLibrary(module);
                        return None;
                    }
                    transmute_copy::<*mut c_void, $kind>(&address)
                }};
            }
            Some(Self {
                module,
                set_search: load_function!("Everything_SetSearchW", SetSearch),
                set_max: load_function!("Everything_SetMax", SetMax),
                set_request_flags: load_function!("Everything_SetRequestFlags", SetRequestFlags),
                set_match_path: load_function!("Everything_SetMatchPath", SetMatchPath),
                set_sort: load_function!("Everything_SetSort", SetSort),
                query: load_function!("Everything_QueryW", Query),
                get_num_results: load_function!("Everything_GetNumResults", GetNumResults),
                get_full_path: load_function!("Everything_GetResultFullPathNameW", GetFullPath),
                is_folder: load_function!("Everything_IsFolderResult", IsFolder),
                is_db_loaded: load_function!("Everything_IsDBLoaded", IsDbLoaded),
                get_last_error: load_function!("Everything_GetLastError", GetLastError),
                reset: load_function!("Everything_Reset", Reset),
            })
        }

        pub fn search(&mut self, query: &str) -> (Vec<Entry>, FileSearchStatus) {
            unsafe {
                (self.reset)();
                let status = self.check_loaded_status();
                if status.state != "ready" {
                    return (Vec::new(), status);
                }
            }
            match ranked_results(query, |step| self.query_candidates(step)) {
                Ok(entries) => (entries, FileSearchStatus::new("ready", None)),
                Err(status) => (Vec::new(), status),
            }
        }

        fn query_candidates(&mut self, step: &SearchStep) -> Result<Vec<Entry>, FileSearchStatus> {
            unsafe {
                (self.reset)();
                let search: Vec<u16> = step.query.encode_utf16().chain(Some(0)).collect();
                (self.set_search)(search.as_ptr());
                (self.set_max)(MAX_CANDIDATES);
                // Request names and paths only; file contents are never read by Qtools.
                (self.set_request_flags)(0x0000_0001 | 0x0000_0002);
                (self.set_match_path)(i32::from(step.match_path));
                (self.set_sort)(1); // name ascending
                if (self.query)(1) == 0 {
                    return match (self.get_last_error)() {
                        2 => Err(FileSearchStatus::new(
                                "ipc-unavailable",
                                Some("无法连接 Everything。请确认标准版 Everything 正在后台运行并已启用 IPC；Lite 版不支持 SDK 搜索。"),
                            )),
                        _ => Err(FileSearchStatus::new(
                                "error",
                                Some("Everything 查询失败，请检查其后台客户端。"),
                            )),
                    };
                }

                let count = (self.get_num_results)().min(MAX_CANDIDATES);
                let mut entries = Vec::with_capacity(count as usize);
                let mut buffer = vec![0u16; 32_768];
                for index in 0..count {
                    let length =
                        (self.get_full_path)(index, buffer.as_mut_ptr(), buffer.len() as u32)
                            .min(buffer.len() as u32) as usize;
                    if length == 0 {
                        continue;
                    }
                    let path = String::from_utf16_lossy(&buffer[..length]);
                    if let Some(entry) = entry_from_path(&path, (self.is_folder)(index) != 0) {
                        entries.push(entry);
                    }
                }
                Ok(entries)
            }
        }

        pub fn check(&mut self) -> FileSearchStatus {
            unsafe {
                (self.reset)();
                self.check_loaded_status()
            }
        }

        fn check_loaded_status(&self) -> FileSearchStatus {
            unsafe {
                if (self.is_db_loaded)() != 0 {
                    return FileSearchStatus::new("ready", None);
                }
                match (self.get_last_error)() {
                    0 => FileSearchStatus::new(
                        "indexing",
                        Some("Everything 正在建立文件索引，请稍候。"),
                    ),
                    2 => FileSearchStatus::new(
                        "ipc-unavailable",
                        Some("无法连接 Everything。请确认标准版或 Portable 版正在后台运行并已启用 IPC；Lite 版不支持 SDK 搜索。"),
                    ),
                    _ => FileSearchStatus::new(
                        "error",
                        Some("无法连接 Everything，请检查其是否正常运行。"),
                    ),
                }
            }
        }
    }

    impl Drop for Sdk {
        fn drop(&mut self) {
            unsafe {
                let _ = FreeLibrary(self.module);
            }
        }
    }
}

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
    fn empty_query_does_not_load_or_query_everything() {
        let mut search = EverythingSearch::new();
        let (entries, status) = search.search("  ", None);
        assert!(entries.is_empty());
        assert_eq!(status.state, "idle");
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
