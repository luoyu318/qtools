//! Explorer selection is a hint for showing the target only. The path used
//! for review always comes from an actual native Drop on the target.
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
#[cfg(windows)]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State, WebviewWindow};

#[derive(Default)]
pub(crate) struct Pending(Mutex<Option<(Instant, PathBuf)>>);

pub fn setup(app: &AppHandle) {
    app.manage(Pending::default());
    #[cfg(windows)]
    explorer::watch(app);
}

#[tauri::command]
pub(crate) fn take_install_drop(
    window: WebviewWindow,
    state: State<Pending>,
) -> Result<Option<PathBuf>, String> {
    if window.label() != "settings" {
        return Err("仅设置窗口可以接收插件包".into());
    }
    Ok(state
        .0
        .lock()
        .map_err(crate::error)?
        .take()
        .filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
        .map(|(_, path)| path))
}

#[cfg(any(windows, test))]
fn package(paths: &[PathBuf]) -> Option<&PathBuf> {
    let [path] = paths else {
        return None;
    };
    (path.is_absolute()
        && path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("qplugin")))
    .then_some(path)
}

#[cfg(any(windows, test))]
fn inside(x: f64, y: f64, width: u32, height: u32) -> bool {
    x >= 0. && y >= 0. && x < width as f64 && y < height as f64
}

#[cfg(windows)]
fn review(app: &AppHandle, path: PathBuf) {
    let state = app.state::<Pending>();
    if let Ok(mut pending) = state.0.lock() {
        if pending
            .as_ref()
            .is_some_and(|(at, _)| at.elapsed() < Duration::from_secs(30))
        {
            return;
        }
        *pending = Some((Instant::now(), path));
    } else {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(main) = app.get_webview_window("main") else {
            return;
        };
        if let Err(error) = crate::open_settings(app.clone(), main).await {
            if let Ok(mut pending) = app.state::<Pending>().0.lock() {
                pending.take();
            }
            eprintln!("无法打开插件安装页：{error}");
            return;
        }
        // A newly created settings page will also drain the pending
        // drop after subscribing, even if this event arrives too early.
        let _ = app.emit_to("settings", "install-drop-ready", ());
    });
}

#[cfg(windows)]
mod palette;
#[cfg(windows)]
mod panel;

#[cfg(windows)]
mod explorer {
    use super::*;
    use std::{
        cell::{Cell, OnceCell},
        rc::Rc,
        sync::mpsc::{sync_channel, SyncSender},
        thread,
    };
    use windows::{
        core::Interface,
        Win32::{
            Foundation::{HWND, POINT, POINTL, RECT},
            System::Com::{
                CoCreateInstance, CoTaskMemFree, IDataObject, IDispatch, IServiceProvider,
                CLSCTX_LOCAL_SERVER,
            },
            System::{
                Ole::{
                    IDropTarget, IDropTarget_Impl, OleInitialize, OleUninitialize,
                    RegisterDragDrop, RevokeDragDrop, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
                },
                SystemServices::MODIFIERKEYS_FLAGS,
            },
            UI::{
                Accessibility::{SetWinEventHook, HWINEVENTHOOK},
                Shell::{
                    IFolderView2, IShellBrowser, IShellItemArray, IShellWindows,
                    SHCreateShellItemArrayFromDataObject, SID_STopLevelBrowser, ShellWindows,
                    SIGDN_FILESYSPATH, SWC_DESKTOP, SWFO_NEEDDISPATCH,
                },
                WindowsAndMessaging::*,
            },
        },
    };

    thread_local! {
        static START: OnceCell<SyncSender<u32>> = const { OnceCell::new() };
    }

    fn class(hwnd: HWND, expected: &str) -> bool {
        let mut name = [0; 64];
        let n = unsafe { GetClassNameW(hwnd, &mut name) };
        name[..n as usize]
            .iter()
            .copied()
            .eq(expected.encode_utf16())
    }

    // Out-of-context hooks run on the installing (Tauri UI) thread. Never
    // perform blocking Shell COM calls from the event callback.
    unsafe extern "system" fn capture(
        _: HWINEVENTHOOK,
        _: u32,
        hwnd: HWND,
        _: i32,
        _: i32,
        tid: u32,
        _: u32,
    ) {
        // Explorer hands mouse capture to its OLE window for a drag.
        // A normal click, marquee selection or title-bar move is ignored.
        if class(hwnd, "CLIPBRDWNDCLASS") {
            START.with(|tx| {
                if let Some(tx) = tx.get() {
                    let _ = tx.try_send(tid);
                }
            });
        }
    }

    pub(super) fn watch(app: &AppHandle) {
        let (tx, rx) = sync_channel(1);
        if START.with(|cell| cell.set(tx)).is_err() {
            return;
        }
        let hook = unsafe {
            SetWinEventHook(
                EVENT_SYSTEM_CAPTURESTART,
                EVENT_SYSTEM_CAPTURESTART,
                None,
                Some(capture),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
        };
        if hook.is_invalid() {
            return;
        }
        let app = app.clone();
        thread::spawn(move || {
            for tid in rx {
                let Some((source, cap)) = drag(tid) else {
                    continue;
                };
                if unsafe { OleInitialize(None) }.is_err() {
                    continue;
                }
                if unsafe { selected(source) } && drag(tid) == Some((source, cap)) {
                    // The worker owns the popup and its message queue. No
                    // hidden webview or idle cursor polling is required.
                    unsafe { present(&app, tid, source, cap) };
                }
                unsafe {
                    OleUninitialize();
                }
            }
        });
    }

    fn drag(tid: u32) -> Option<(HWND, HWND)> {
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        unsafe { GetGUIThreadInfo(tid, &mut gui) }.ok()?;
        if !class(gui.hwndCapture, "CLIPBRDWNDCLASS") {
            return None;
        }
        let source = gui.hwndActive;
        ["CabinetWClass", "ExploreWClass", "Progman", "WorkerW"]
            .iter()
            .any(|c| class(source, c))
            .then_some((source, gui.hwndCapture))
    }

    unsafe fn selected(source: HWND) -> bool {
        let Ok(shell): windows::core::Result<IShellWindows> =
            CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)
        else {
            return false;
        };
        if class(source, "Progman") || class(source, "WorkerW") {
            let mut hwnd = 0;
            return shell
                .FindWindowSW(
                    &Default::default(),
                    &Default::default(),
                    SWC_DESKTOP,
                    &mut hwnd,
                    SWFO_NEEDDISPATCH,
                )
                .is_ok_and(|item| view_package(item, None).is_some());
        }
        (0..shell.Count().unwrap_or(0)).any(|i| {
            shell
                .Item(&i.into())
                .is_ok_and(|item| view_package(item, Some(source)).is_some())
        })
    }

    unsafe fn view_package(item: IDispatch, source: Option<HWND>) -> Option<()> {
        let browser: IShellBrowser = item
            .cast::<IServiceProvider>()
            .ok()?
            .QueryService(&SID_STopLevelBrowser)
            .ok()?;
        let view = browser.QueryActiveShellView().ok()?;
        let hwnd = view.GetWindow().ok()?;
        if !IsWindowVisible(hwnd).as_bool()
            || source.is_some_and(|root| GetAncestor(hwnd, GA_ROOT) != root)
        {
            return None;
        }
        let items = view.cast::<IFolderView2>().ok()?.GetSelection(false).ok()?;
        item_path(items).map(|_| ())
    }
    unsafe fn item_path(items: IShellItemArray) -> Option<PathBuf> {
        if items.GetCount().ok()? != 1 {
            return None;
        }
        let item = items.GetItemAt(0).ok()?;
        let name = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let path = name.to_string();
        CoTaskMemFree(Some(name.0.cast()));
        let path = PathBuf::from(path.ok()?);
        package(std::slice::from_ref(&path))?;
        path.is_file().then_some(path)
    }

    unsafe fn present(app: &AppHandle, tid: u32, source: HWND, cap: HWND) {
        let Ok(panel) = panel::Panel::new() else {
            return;
        };
        let hwnd = panel.body;
        let feedback = Rc::new(Feedback::default());
        let target: IDropTarget = PackageTarget {
            hwnd,
            feedback: feedback.clone(),
        }
        .into();
        if RegisterDragDrop(hwnd, &target).is_err() {
            return;
        }
        let mut placement_key = None;
        let mut end = None;
        let mut msg = MSG::default();

        'drag: loop {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                match msg.message {
                    WM_QUIT => break 'drag,
                    _ => {
                        DispatchMessageW(&msg);
                    }
                }
            }
            if feedback.dropped.get() {
                break;
            }
            if drag(tid) != Some((source, cap)) {
                // Explorer can release capture before delivering IDropTarget::Drop.
                // Only a native drop can start review, never mouse-up.
                if end.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(140) {
                    break;
                }
            } else if end.is_some() {
                break;
            } else {
                let mut pos = POINT::default();
                if GetCursorPos(&mut pos).is_err() {
                    break;
                }
                let Ok(Some(screen)) = app.monitor_from_point(pos.x as f64, pos.y as f64) else {
                    break;
                };
                let area = screen.work_area();
                let scale = screen.scale_factor();
                let over = feedback.entered.get();
                let (x, y, w, h) = placement(
                    area.position.x,
                    area.position.y,
                    area.size.width,
                    area.size.height,
                    scale,
                    over,
                );
                let next = (x, y, w, h, over);
                if placement_key != Some(next) {
                    if let Err(error) = panel.render(app, POINT { x, y }, w, h, scale, over) {
                        eprintln!("插件拖放面板绘制失败：{error}");
                        break;
                    }
                    placement_key = Some(next);
                }
            }
            thread::sleep(Duration::from_millis(16));
        }
        let _ = RevokeDragDrop(hwnd);
        drop(panel);
        let dropped = feedback.path.take();
        if let Some(path) = dropped {
            review(app, path);
        }
    }

    // The OLE callbacks and window loop share the same STA thread.
    #[derive(Default)]
    struct Feedback {
        entered: Cell<bool>,
        dropped: Cell<bool>,
        path: Cell<Option<PathBuf>>,
    }

    #[windows::core::implement(IDropTarget)]
    struct PackageTarget {
        hwnd: HWND,
        feedback: Rc<Feedback>,
    }
    #[allow(non_snake_case)]
    impl IDropTarget_Impl for PackageTarget_Impl {
        fn DragEnter(
            &self,
            _: windows_core::Ref<'_, IDataObject>,
            _: MODIFIERKEYS_FLAGS,
            _: &POINTL,
            effect: *mut DROPEFFECT,
        ) -> windows_core::Result<()> {
            self.feedback.entered.set(true);
            unsafe {
                *effect &= DROPEFFECT_COPY;
            }
            Ok(())
        }
        fn DragOver(
            &self,
            _: MODIFIERKEYS_FLAGS,
            _: &POINTL,
            effect: *mut DROPEFFECT,
        ) -> windows_core::Result<()> {
            unsafe {
                *effect &= DROPEFFECT_COPY;
            }
            Ok(())
        }
        fn DragLeave(&self) -> windows_core::Result<()> {
            self.feedback.entered.set(false);
            Ok(())
        }
        fn Drop(
            &self,
            data: windows_core::Ref<'_, IDataObject>,
            _: MODIFIERKEYS_FLAGS,
            pt: &POINTL,
            effect: *mut DROPEFFECT,
        ) -> windows_core::Result<()> {
            self.feedback.dropped.set(true);
            unsafe {
                let allow = (*effect & DROPEFFECT_COPY) != DROPEFFECT_NONE;
                *effect = DROPEFFECT_NONE;
                let mut bounds = RECT::default();
                GetWindowRect(self.hwnd, &mut bounds)?;
                if !allow
                    || !inside(
                        (pt.x - bounds.left) as f64,
                        (pt.y - bounds.top) as f64,
                        (bounds.right - bounds.left) as u32,
                        (bounds.bottom - bounds.top) as u32,
                    )
                {
                    return Ok(());
                }
                if let Some(data) = data.as_ref() {
                    let items: IShellItemArray = SHCreateShellItemArrayFromDataObject(data)?;
                    if let Some(path) = item_path(items) {
                        self.feedback.path.set(Some(path));
                        *effect = DROPEFFECT_COPY;
                    }
                }
            }
            Ok(())
        }
    }
}

// Leave room for a second drop prompt above the taskbar. Both sizes
// share their bottom centre so entering the strip cannot cause a leave.
#[cfg(any(windows, test))]
fn placement(
    left: i32,
    top: i32,
    width: u32,
    height: u32,
    scale: f64,
    expanded: bool,
) -> (i32, i32, i32, i32) {
    let px = |n: f64| (n * scale).round() as i32;
    let (w, h) = if expanded {
        (px(344.), px(156.))
    } else {
        (px(252.), px(46.))
    };
    let center = left + width as i32 - px(192.);
    let bottom = top + height as i32 - px(84.);
    ((center - w / 2).max(left), (bottom - h).max(top), w, h)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expansion_preserves_the_drop_area_and_leaves_room_above_the_taskbar() {
        for scale in [1., 1.25, 1.5, 2.] {
            let (x, y, w, h) = placement(-1920, -120, 1920, 1040, scale, false);
            let (ex, ey, ew, eh) = placement(-1920, -120, 1920, 1040, scale, true);
            assert!(ex <= x && ey <= y && x + w <= ex + ew);
            assert_eq!(y + h, ey + eh);
            assert!(ey >= -120 && ex + ew <= 0 && ey + eh <= 920 - (80. * scale) as i32);
        }
    }

    #[test]
    fn accepts_only_single_absolute_package() {
        let p = std::env::temp_dir().join("时钟.QPLUGIN");
        assert_eq!(package(std::slice::from_ref(&p)), Some(&p));
        assert!(package(&[]).is_none());
        assert!(package(&[p.clone(), p.clone()]).is_none());
        assert!(package(&["clock.qplugin".into()]).is_none());
        assert!(package(&[p.with_extension("json")]).is_none());
    }

    #[test]
    fn hit_test_uses_physical_client_bounds() {
        assert!(inside(531., 131., 532, 132));
        for (x, y) in [(532., 1.), (1., 132.), (-1., 0.), (1., -1.), (f64::NAN, 1.)] {
            assert!(!inside(x, y, 532, 132));
        }
    }
}
