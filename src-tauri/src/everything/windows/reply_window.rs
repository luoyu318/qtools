use super::{query_failure, AsyncApi, FileSearchStatus, GetLastError, Module};
use std::{
    cell::Cell,
    ffi::c_void,
    marker::PhantomData,
    mem::zeroed,
    ptr::{null, null_mut},
    rc::Rc,
    sync::atomic::{AtomicU32, AtomicU64, Ordering},
    time::{Duration, Instant},
};

type Hwnd = *mut c_void;
type WindowProc = unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize;
// Keep this small FFI boundary self-contained, like the SDK loader. Native
// regression/benchmark harnesses can include the real search implementation
// without linking Tauri or adding the windows crate. ABI layouts are tested.
const WM_COPYDATA: u32 = 0x004a;
const WM_NCCREATE: u32 = 0x0081;
const WM_NCDESTROY: u32 = 0x0082;
const WM_QUIT: u32 = 0x0012;
const GWLP_USERDATA: i32 = -21;
const PM_REMOVE: u32 = 1;
const QS_ALLINPUT: u32 = 0x04ff;
const MWMO_INPUTAVAILABLE: u32 = 4;
const WAIT_FAILED: u32 = u32::MAX;
const CANCELLATION_POLL_MS: u32 = 10;

#[repr(C)]
struct WindowClass {
    style: u32,
    window_proc: Option<WindowProc>,
    class_extra: i32,
    window_extra: i32,
    instance: Module,
    icon: Hwnd,
    cursor: Hwnd,
    background: Hwnd,
    menu_name: *const u16,
    class_name: *const u16,
}

#[repr(C)]
struct CreateStruct {
    create_params: *mut c_void,
    instance: Module,
    menu: Hwnd,
    parent: Hwnd,
    cy: i32,
    cx: i32,
    y: i32,
    x: i32,
    style: i32,
    name: *const u16,
    class: *const u16,
    ex_style: u32,
}

#[repr(C)]
struct CopyData {
    data: usize,
    bytes: u32,
    pointer: *mut c_void,
}

#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
struct Message {
    window: Hwnd,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    point: Point,
    private: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Module;
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentThreadId() -> u32;
    #[cfg(test)]
    fn GetProcessHandleCount(process: *mut c_void, count: *mut u32) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn RegisterClassW(class: *const WindowClass) -> u16;
    fn UnregisterClassW(class: *const u16, instance: Module) -> i32;
    fn CreateWindowExW(
        ex_style: u32,
        class: *const u16,
        name: *const u16,
        style: u32,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: Hwnd,
        menu: Hwnd,
        instance: Module,
        create_params: *mut c_void,
    ) -> Hwnd;
    fn DestroyWindow(window: Hwnd) -> i32;
    fn DefWindowProcW(window: Hwnd, message: u32, wparam: usize, lparam: isize) -> isize;
    #[cfg_attr(target_pointer_width = "32", link_name = "SetWindowLongW")]
    fn SetWindowLongPtrW(window: Hwnd, index: i32, value: isize) -> isize;
    #[cfg_attr(target_pointer_width = "32", link_name = "GetWindowLongW")]
    fn GetWindowLongPtrW(window: Hwnd, index: i32) -> isize;
    fn ChangeWindowMessageFilterEx(
        window: Hwnd,
        message: u32,
        action: u32,
        change_info: *mut c_void,
    ) -> i32;
    fn PeekMessageW(
        message: *mut Message,
        window: Hwnd,
        filter_min: u32,
        filter_max: u32,
        remove: u32,
    ) -> i32;
    fn TranslateMessage(message: *const Message) -> i32;
    fn DispatchMessageW(message: *const Message) -> isize;
    fn PostQuitMessage(exit_code: i32);
    fn MsgWaitForMultipleObjectsEx(
        count: u32,
        handles: *const *mut c_void,
        milliseconds: u32,
        wake_mask: u32,
        flags: u32,
    ) -> u32;
    fn FindWindowW(class: *const u16, name: *const u16) -> Hwnd;
    fn IsWindow(window: Hwnd) -> i32;
    fn GetWindowThreadProcessId(window: Hwnd, process_id: *mut u32) -> u32;
    #[cfg(test)]
    fn GetGuiResources(process: *mut c_void, flags: u32) -> u32;
}

static NEXT_CLASS: AtomicU64 = AtomicU64::new(1);
static NEXT_REPLY: AtomicU32 = AtomicU32::new(1);

pub(super) fn next_reply_id() -> u32 {
    loop {
        let id = NEXT_REPLY.fetch_add(1, Ordering::Relaxed);
        if id != 0 {
            return id;
        }
    }
}

struct WindowState {
    api: AsyncApi,
    get_last_error: GetLastError,
    expected: Cell<Option<u32>>,
    outcome: Cell<Option<u32>>,
    outstanding: Cell<bool>,
}

impl WindowState {
    fn arm(&self) -> u32 {
        let id = next_reply_id();
        self.expected.set(Some(id));
        self.outcome.set(None);
        id
    }

    fn submitted(&self, success: bool) {
        // A synchronous SendMessage can dispatch a reply reentrantly before
        // Everything_QueryW(FALSE) returns. Do not lose that completion.
        if success {
            self.outstanding.set(self.outcome.get().is_none());
        } else {
            // A failed replacement may leave the previous server query alive.
            // Retain its outstanding marker for finish_session's cancellation.
            self.expected.set(None);
        }
    }

    fn abandon(&self) {
        self.expected.set(None);
        self.outcome.set(None);
        // outstanding deliberately remains set: the next same-window query
        // replaces it, or finish_session explicitly cancels it before idle.
    }

    unsafe fn receive(&self, message: u32, wparam: usize, lparam: isize) {
        let Some(expected) = self.expected.get() else {
            return;
        };
        let data = lparam as *const CopyData;
        if !data.is_null()
            && (*data).data == expected as usize
            && (self.api.is_query_reply)(message, wparam, lparam, expected) != 0
        {
            self.outstanding.set(false);
            self.outcome.set(Some((self.get_last_error)()));
            self.expected.set(None);
        }
    }
}

unsafe extern "system" fn window_proc(
    window: Hwnd,
    message: u32,
    wparam: usize,
    lparam: isize,
) -> isize {
    if message == WM_NCCREATE {
        let create = &*(lparam as *const CreateStruct);
        SetWindowLongPtrW(window, GWLP_USERDATA, create.create_params as isize);
        return 1;
    }
    if message == WM_NCDESTROY {
        SetWindowLongPtrW(window, GWLP_USERDATA, 0);
    } else if message == WM_COPYDATA {
        let state = GetWindowLongPtrW(window, GWLP_USERDATA) as *const WindowState;
        if !state.is_null() {
            // Only the expected ID may enter Everything_IsQueryReply: that
            // function copies the reply into the SDK's process-global list.
            (&*state).receive(message, wparam, lparam);
            return 1;
        }
    }
    DefWindowProcW(window, message, wparam, lparam)
}

pub(crate) struct ServerIdentity {
    window: Hwnd,
    thread: u32,
    process: u32,
}

impl ServerIdentity {
    pub(super) fn capture() -> Option<Self> {
        let class: Vec<u16> = "EVERYTHING_TASKBAR_NOTIFICATION\0".encode_utf16().collect();
        unsafe {
            let window = FindWindowW(class.as_ptr(), null());
            if window.is_null() {
                return None;
            }
            let mut process = 0;
            let thread = GetWindowThreadProcessId(window, &mut process);
            Some(Self {
                window,
                thread,
                process,
            })
        }
    }

    fn is_alive(&self) -> bool {
        unsafe {
            let mut process = 0;
            IsWindow(self.window) != 0
                && GetWindowThreadProcessId(self.window, &mut process) == self.thread
                && process == self.process
        }
    }
}

pub(crate) struct ReplyWindow {
    window: Hwnd,
    class_name: Vec<u16>,
    instance: Module,
    state: Box<WindowState>,
    // Windows must be destroyed and messages dispatched by their creator.
    _thread_bound: PhantomData<Rc<()>>,
}

impl ReplyWindow {
    pub(super) fn new(api: AsyncApi, get_last_error: GetLastError) -> Option<Self> {
        unsafe {
            let instance = GetModuleHandleW(null());
            let class_name: Vec<u16> = format!(
                "Qtools.Everything.QuerySession.{}.{}.{}\0",
                GetCurrentProcessId(),
                GetCurrentThreadId(),
                NEXT_CLASS.fetch_add(1, Ordering::Relaxed)
            )
            .encode_utf16()
            .collect();
            let class = WindowClass {
                window_proc: Some(window_proc),
                instance,
                class_name: class_name.as_ptr(),
                ..zeroed()
            };
            if RegisterClassW(&class) == 0 {
                return None;
            }
            let state = Box::new(WindowState {
                api,
                get_last_error,
                expected: Cell::new(None),
                outcome: Cell::new(None),
                outstanding: Cell::new(false),
            });
            let window = CreateWindowExW(
                0,
                class_name.as_ptr(),
                null(),
                0,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                instance,
                (&*state as *const WindowState).cast_mut().cast(),
            );
            if window.is_null() {
                UnregisterClassW(class_name.as_ptr(), instance);
                return None;
            }
            // Match the official SDK's reply window: elevated Everything must
            // be allowed to send WM_COPYDATA to an unelevated Qtools process.
            let _ = ChangeWindowMessageFilterEx(window, WM_COPYDATA, 1, null_mut());
            Some(Self {
                window,
                class_name,
                instance,
                state,
                _thread_bound: PhantomData,
            })
        }
    }

    pub(super) fn handle(&self) -> Hwnd {
        self.window
    }

    pub(super) fn arm(&self) -> u32 {
        self.state.arm()
    }

    pub(super) fn submitted(&self, success: bool) {
        self.state.submitted(success);
    }

    pub(super) fn abandon(&self) {
        self.state.abandon();
    }

    pub(super) fn has_outstanding_query(&self) -> bool {
        self.state.outstanding.get()
    }

    pub(super) fn wait(
        &self,
        is_current: &dyn Fn() -> bool,
        server: Option<ServerIdentity>,
    ) -> Option<Result<(), FileSearchStatus>> {
        let mut last_server_check = Instant::now();
        loop {
            if !is_current() {
                self.abandon();
                return None;
            }
            if let Some(error) = self.state.outcome.take() {
                return Some(if error == 0 {
                    Ok(())
                } else {
                    Err(query_failure(error))
                });
            }
            // A slow content: query has no fixed deadline. Detect a server
            // window disappearing without querying/resetting SDK reply state.
            if last_server_check.elapsed() >= Duration::from_millis(250) {
                last_server_check = Instant::now();
                if server.as_ref().is_some_and(|server| !server.is_alive()) {
                    self.abandon();
                    self.state.outstanding.set(false);
                    return Some(Err(query_failure(2)));
                }
            }
            unsafe {
                let mut message: Message = zeroed();
                while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    if message.message == WM_QUIT {
                        // This is a borrowed pool thread, so preserve its quit
                        // request instead of consuming it as a query reply.
                        PostQuitMessage(message.wparam as i32);
                        self.abandon();
                        return Some(Err(query_failure(0)));
                    }
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                    if !is_current() {
                        self.abandon();
                        return None;
                    }
                    if self.state.outcome.get().is_some() {
                        break;
                    }
                }
                // PeekMessage can dispatch sent WM_COPYDATA even if it returns
                // no queued message. Observe that completion before waiting.
                if self.state.outcome.get().is_some() {
                    continue;
                }
                if MsgWaitForMultipleObjectsEx(
                    0,
                    null(),
                    CANCELLATION_POLL_MS,
                    QS_ALLINPUT,
                    MWMO_INPUTAVAILABLE,
                ) == WAIT_FAILED
                {
                    self.abandon();
                    return Some(Err(query_failure(0)));
                }
            }
        }
    }
}

impl Drop for ReplyWindow {
    fn drop(&mut self) {
        self.abandon();
        unsafe {
            DestroyWindow(self.window);
            UnregisterClassW(self.class_name.as_ptr(), self.instance);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        mem::{offset_of, size_of},
        sync::atomic::AtomicUsize,
    };

    static DECODED: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "system" fn set_reply_window(_: Hwnd) {}
    unsafe extern "system" fn set_reply_id(_: u32) {}
    unsafe extern "system" fn decode_reply(_: u32, _: usize, _: isize, _: u32) -> i32 {
        DECODED.fetch_add(1, Ordering::Relaxed);
        1
    }
    unsafe extern "system" fn get_last_error() -> u32 {
        0
    }

    fn state() -> WindowState {
        WindowState {
            api: AsyncApi {
                set_reply_window,
                set_reply_id,
                is_query_reply: decode_reply,
            },
            get_last_error,
            expected: Cell::new(None),
            outcome: Cell::new(None),
            outstanding: Cell::new(false),
        }
    }

    #[test]
    fn abandoned_and_replaced_replies_never_overwrite_the_sdk_result_list() {
        DECODED.store(0, Ordering::Relaxed);
        let state = state();
        let old = state.arm();
        state.submitted(true);
        state.abandon();
        assert!(state.outstanding.get());
        let new = state.arm();
        let mut data = CopyData {
            data: old as usize,
            bytes: size_of::<CopyData>() as u32,
            pointer: null_mut(),
        };
        unsafe { state.receive(WM_COPYDATA, 0, &data as *const CopyData as isize) };
        assert_eq!(DECODED.load(Ordering::Relaxed), 0);
        assert_eq!(state.outcome.get(), None);
        data.data = new as usize;
        unsafe { state.receive(WM_COPYDATA, 0, &data as *const CopyData as isize) };
        state.submitted(true);
        assert_eq!(DECODED.load(Ordering::Relaxed), 1);
        assert_eq!(state.outcome.get(), Some(0));
        assert!(!state.outstanding.get());
    }

    #[test]
    fn failed_replacement_keeps_previous_work_marked_for_idle_cancellation() {
        let state = state();
        state.arm();
        state.submitted(true);
        state.abandon();
        state.arm();
        state.submitted(false);
        assert!(state.outstanding.get());
        assert_eq!(state.expected.get(), None);
        assert_eq!(state.outcome.get(), None);
    }

    #[test]
    fn win32_message_layout_matches_the_platform_abi() {
        assert_eq!(size_of::<Point>(), 8);
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(size_of::<WindowClass>(), 72);
            assert_eq!(size_of::<CreateStruct>(), 80);
            assert_eq!(size_of::<CopyData>(), 24);
            assert_eq!(size_of::<Message>(), 48);
            assert_eq!(offset_of!(WindowClass, class_name), 64);
            assert_eq!(offset_of!(CopyData, pointer), 16);
            assert_eq!(offset_of!(Message, wparam), 16);
        }
        #[cfg(target_pointer_width = "32")]
        {
            assert_eq!(size_of::<WindowClass>(), 40);
            assert_eq!(size_of::<CreateStruct>(), 48);
            assert_eq!(size_of::<CopyData>(), 12);
            assert_eq!(size_of::<Message>(), 32);
            assert_eq!(offset_of!(WindowClass, class_name), 36);
            assert_eq!(offset_of!(CopyData, pointer), 8);
            assert_eq!(offset_of!(Message, wparam), 8);
        }
    }

    #[test]
    #[ignore = "requires a Win32 desktop and exclusive process resource measurement"]
    fn live_cancelled_message_wait_and_idle_sessions_release_windows_and_handles() {
        let make_window = || {
            let functions = state();
            ReplyWindow::new(functions.api, functions.get_last_error).unwrap()
        };
        // First use may initialize process-wide USER32 resources.
        drop(make_window());
        let process = -1isize as *mut c_void;
        let (before_user, before_handles) = unsafe {
            let mut handles = 0;
            assert_ne!(GetProcessHandleCount(process, &mut handles), 0);
            (GetGuiResources(process, 1), handles)
        };
        for _ in 0..100 {
            drop(make_window());
        }
        let reply = make_window();
        reply.arm();
        reply.submitted(true);
        let started = Instant::now();
        assert!(reply
            .wait(&|| started.elapsed() < Duration::from_millis(20), None)
            .is_none());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(reply.has_outstanding_query());
        drop(reply);
        unsafe {
            let mut handles = 0;
            assert_ne!(GetProcessHandleCount(process, &mut handles), 0);
            assert_eq!(GetGuiResources(process, 1), before_user);
            assert_eq!(handles, before_handles);
        }
    }
}
