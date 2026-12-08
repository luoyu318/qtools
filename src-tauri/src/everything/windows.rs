use super::*;
use std::{ffi::c_void, mem::transmute_copy, os::windows::ffi::OsStrExt};

#[path = "windows/reply_window.rs"]
mod reply_window;
pub(super) use reply_window::ReplyWindow;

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

#[derive(Clone, Copy)]
struct AsyncApi {
    set_reply_window: unsafe extern "system" fn(*mut c_void),
    set_reply_id: unsafe extern "system" fn(u32),
    is_query_reply: unsafe extern "system" fn(u32, usize, isize, u32) -> i32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryW(name: *const u16) -> Module;
    fn GetProcAddress(module: Module, name: *const u8) -> *mut c_void;
    fn FreeLibrary(module: Module) -> i32;
}

pub(super) struct Sdk {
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
    async_api: Option<AsyncApi>,
}

// The SDK is only accessed while AppState's mutex is held; moving its
// module handle to another worker thread is safe, concurrent calls are not.
unsafe impl Send for Sdk {}

impl Sdk {
    pub(super) fn load(resource_dir: Option<&Path>) -> Option<Self> {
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
        let set_reply_window = GetProcAddress(module, c"Everything_SetReplyWindow".as_ptr().cast());
        let set_reply_id = GetProcAddress(module, c"Everything_SetReplyID".as_ptr().cast());
        let is_query_reply = GetProcAddress(module, c"Everything_IsQueryReply".as_ptr().cast());
        // Older SDKs retain the synchronous path instead of becoming unavailable.
        let async_api =
            if set_reply_window.is_null() || set_reply_id.is_null() || is_query_reply.is_null() {
                None
            } else {
                Some(AsyncApi {
                    set_reply_window: transmute_copy(&set_reply_window),
                    set_reply_id: transmute_copy(&set_reply_id),
                    is_query_reply: transmute_copy(&is_query_reply),
                })
            };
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
            async_api,
        })
    }

    pub(super) fn reply_window(&self) -> Option<ReplyWindow> {
        ReplyWindow::new(self.async_api?, self.get_last_error)
    }

    pub(super) fn search_cancellable(
        &mut self,
        query: &str,
        mut reply: Option<&mut ReplyWindow>,
        is_current: &dyn Fn() -> bool,
    ) -> Option<(Vec<Entry>, FileSearchStatus)> {
        if !is_current() {
            return None;
        }
        let status = unsafe {
            (self.reset)();
            self.check_loaded_status()
        };
        if !is_current() {
            return None;
        }
        if status.state != "ready" {
            return Some((Vec::new(), status));
        }
        let result = ranked_results_cancellable(query, is_current, |step| {
            self.query_candidates_cancellable(step, reply.as_deref_mut(), is_current)
        })?;
        Some(match result {
            Ok(entries) => (entries, FileSearchStatus::new("ready", None)),
            Err(status) => (Vec::new(), status),
        })
    }

    fn query_candidates_cancellable(
        &mut self,
        step: &SearchStep,
        reply: Option<&mut ReplyWindow>,
        is_current: &dyn Fn() -> bool,
    ) -> Option<Result<Vec<Entry>, FileSearchStatus>> {
        if !is_current() {
            return None;
        }
        unsafe {
            (self.reset)();
            let search: Vec<u16> = step.query.encode_utf16().chain(Some(0)).collect();
            (self.set_search)(search.as_ptr());
            (self.set_max)(MAX_CANDIDATES);
            // Request names and paths only; file contents are never read by Qtools.
            (self.set_request_flags)(0x0000_0001 | 0x0000_0002);
            (self.set_match_path)(i32::from(step.match_path));
            (self.set_sort)(1); // name ascending

            if let (Some(reply), Some(api)) = (reply, self.async_api) {
                let previous_server = reply_window::ServerIdentity::capture();
                let id = reply.arm();
                (api.set_reply_window)(reply.handle());
                (api.set_reply_id)(id);
                if !is_current() {
                    reply.abandon();
                    return None;
                }
                // The SDK submits via SendMessage even in async mode. Once
                // submission returns, waiting and extraction are cancellable.
                let submitted = (self.query)(0) != 0;
                reply.submitted(submitted);
                if !is_current() {
                    reply.abandon();
                    return None;
                }
                if !submitted {
                    return Some(Err(query_failure((self.get_last_error)())));
                }
                // If Everything restarted during submission, track the server
                // which accepted it rather than treating the old HWND as a
                // failed query. Keep the prior identity if it just disappeared.
                let server = reply_window::ServerIdentity::capture().or(previous_server);
                match reply.wait(is_current, server)? {
                    Ok(()) => {}
                    Err(status) => return Some(Err(status)),
                }
            } else {
                // Window creation or optional async entry points can fail.
                // Preserve the old query behavior in that environment.
                if !is_current() {
                    return None;
                }
                let succeeded = (self.query)(1) != 0;
                if !is_current() {
                    return None;
                }
                if !succeeded {
                    return Some(Err(query_failure((self.get_last_error)())));
                }
            }
            self.read_results(is_current)
        }
    }

    unsafe fn read_results(
        &self,
        is_current: &dyn Fn() -> bool,
    ) -> Option<Result<Vec<Entry>, FileSearchStatus>> {
        if !is_current() {
            return None;
        }
        let count = (self.get_num_results)().min(MAX_CANDIDATES);
        let mut entries = Vec::with_capacity(count as usize);
        let mut buffer = vec![0u16; 32_768];
        for index in 0..count {
            if !is_current() {
                return None;
            }
            let length = (self.get_full_path)(index, buffer.as_mut_ptr(), buffer.len() as u32)
                .min(buffer.len() as u32) as usize;
            if length == 0 {
                continue;
            }
            if !is_current() {
                return None;
            }
            let path = String::from_utf16_lossy(&buffer[..length]);
            if let Some(entry) = entry_from_path(&path, (self.is_folder)(index) != 0) {
                entries.push(entry);
            }
        }
        if is_current() {
            Some(Ok(entries))
        } else {
            None
        }
    }

    pub(super) fn finish_session(&mut self, reply: &mut ReplyWindow) {
        unsafe {
            if let Some(api) = self.async_api {
                if reply.has_outstanding_query() {
                    // DestroyWindow alone does not promise to stop server work.
                    // The IPC contract cancels the previous query when another
                    // query uses the same HWND. max=0 asks for no result rows.
                    reply.abandon();
                    (self.reset)();
                    (self.set_max)(0);
                    (api.set_reply_window)(reply.handle());
                    (api.set_reply_id)(reply_window::next_reply_id());
                    let _ = (self.query)(0);
                }
                reply.abandon();
                // Reset does not clear ReplyWindow or ReplyID in the SDK.
                // Remove those pointers before a later worker owns the SDK.
                (api.set_reply_window)(std::ptr::null_mut());
                (api.set_reply_id)(0);
                (self.reset)();
            }
        }
    }

    pub(super) fn check(&mut self) -> FileSearchStatus {
        unsafe {
            (self.reset)();
            self.check_loaded_status()
        }
    }

    #[cfg(test)]
    fn search_synchronous(&mut self, query: &str) -> (Vec<Entry>, FileSearchStatus) {
        self.search_cancellable(query, None, &|| true)
            .expect("the synchronous comparison remains current")
    }

    fn check_loaded_status(&self) -> FileSearchStatus {
        unsafe {
            if (self.is_db_loaded)() != 0 {
                return FileSearchStatus::new("ready", None);
            }
            match (self.get_last_error)() {
                0 => FileSearchStatus::new("indexing", Some("Everything 正在建立文件索引，请稍候。")),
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

fn query_failure(error: u32) -> FileSearchStatus {
    match error {
        2 => FileSearchStatus::new(
            "ipc-unavailable",
            Some("无法连接 Everything。请确认标准版 Everything 正在后台运行并已启用 IPC；Lite 版不支持 SDK 搜索。"),
        ),
        _ => FileSearchStatus::new(
            "error",
            Some("Everything 查询失败，请检查其后台客户端。"),
        ),
    }
}

impl Drop for Sdk {
    fn drop(&mut self) {
        unsafe {
            let _ = FreeLibrary(self.module);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn ordered_result(entries: &[Entry]) -> Vec<(String, String, String, String, String)> {
        entries
            .iter()
            .map(|entry| {
                let LaunchTarget::Shell { path } = &entry.target else {
                    panic!("Everything entries use shell paths")
                };
                (
                    entry.id.clone(),
                    path.clone(),
                    entry.kind.clone(),
                    entry.title.clone(),
                    entry.subtitle.clone(),
                )
            })
            .collect()
    }

    #[test]
    #[ignore = "requires exclusive access to the local Everything client and file index"]
    fn live_async_matches_synchronous_results_and_reuses_one_reply_window() {
        let mut sdk = Sdk::load(None).expect("bundled Everything SDK");
        let mut reply = sdk
            .reply_window()
            .expect("async SDK and hidden reply window");
        let handle = reply.handle();
        for query in [
            "hosts",
            "qtools",
            "readme",
            "项目 报告",
            "Report (1).txt",
            "ext:txt hosts",
            "qtools*",
            "hosts | qtools",
            "C:\\Windows\\System32\\drivers\\etc\\hosts",
            "qtools-no-such-indexed-file-8dfe6674",
        ] {
            let (baseline, baseline_status) = sdk.search_synchronous(query);
            assert_eq!(baseline_status.state, "ready", "{query}");
            let (asynchronous, status) = sdk
                .search_cancellable(query, Some(&mut reply), &|| true)
                .unwrap();
            assert_eq!(status.state, baseline_status.state, "{query}");
            assert_eq!(
                ordered_result(&asynchronous),
                ordered_result(&baseline),
                "ordered results for {query}"
            );
            assert_eq!(reply.handle(), handle);
            assert!(!reply.has_outstanding_query());
        }
        sdk.finish_session(&mut reply);
    }

    #[test]
    #[ignore = "requires exclusive access to the local Everything client and file index"]
    fn live_obsolete_absent_query_is_replaced_by_hosts_in_the_same_window() {
        let mut sdk = Sdk::load(None).expect("bundled Everything SDK");
        assert_eq!(sdk.check().state, "ready");
        let (baseline, status) = sdk.search_synchronous("hosts");
        assert_eq!(status.state, "ready");
        let mut reply = sdk
            .reply_window()
            .expect("async SDK and hidden reply window");
        let window = reply.handle();
        let started = Instant::now();
        let obsolete = sdk.search_cancellable(
            "qtools-no-such-indexed-file-8dfe6674",
            Some(&mut reply),
            &|| started.elapsed() < Duration::from_millis(1),
        );
        assert!(
            obsolete.is_none(),
            "the local index completed the entire absent query inside 1ms; use the message-wait cancellation test on this index"
        );
        let (latest, status) = sdk
            .search_cancellable("hosts", Some(&mut reply), &|| true)
            .unwrap();
        assert_eq!(status.state, "ready");
        assert_eq!(ordered_result(&latest), ordered_result(&baseline));
        assert_eq!(reply.handle(), window);
        assert!(!reply.has_outstanding_query());
        sdk.finish_session(&mut reply);
    }
}
