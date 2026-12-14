use tauri::WebviewWindow;

#[cfg(windows)]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMNCRP_ENABLED, DWMWA_BORDER_COLOR,
        DWMWA_COLOR_NONE, DWMWA_NCRENDERING_POLICY, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_DONOTROUND, DWMWCP_ROUND, DWMWINDOWATTRIBUTE,
    },
    UI::{
        Controls::MARGINS,
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{WM_EXITSIZEMOVE, WM_NCDESTROY, WM_SIZING},
    },
};

#[cfg(windows)]
thread_local! {
    static LAUNCHER: std::cell::RefCell<Option<tauri::Window>> = const { std::cell::RefCell::new(None) };
    static RESIZE_START: std::cell::Cell<Option<tauri::PhysicalSize<u32>>> = const { std::cell::Cell::new(None) };
}

#[cfg(windows)]
pub fn watch_launcher_resize(window: &WebviewWindow) {
    let Ok(handle) = window.hwnd() else { return };
    if unsafe { SetWindowSubclass(HWND(handle.0), Some(launcher_proc), 1, 0) }.as_bool() {
        LAUNCHER.replace(Some(window.as_ref().window()));
    } else {
        eprintln!("Qtools 主窗口无法监听手动调整大小");
    }
}

#[cfg(windows)]
pub fn launcher_is_resizing() -> bool {
    RESIZE_START.get().is_some()
}

#[cfg(windows)]
fn finish_launcher_resize() {
    let Some(initial) = RESIZE_START.take() else {
        return;
    };
    let Some(main) = LAUNCHER.with_borrow(Clone::clone) else {
        return;
    };
    let Ok(size) = main.inner_size() else { return };
    if size != initial {
        crate::remember_host_window_size(&main, size);
    }
}

#[cfg(windows)]
unsafe extern "system" fn launcher_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass: usize,
    _data: usize,
) -> LRESULT {
    match message {
        WM_SIZING if !launcher_is_resizing() => {
            let main = LAUNCHER.with_borrow(Clone::clone);
            RESIZE_START.set(main.and_then(|window| window.inner_size().ok()));
        }
        WM_EXITSIZEMOVE => finish_launcher_resize(),
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(hwnd, Some(launcher_proc), subclass);
            RESIZE_START.take();
            LAUNCHER.take();
        }
        _ => {}
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShadowMode {
    Tauri,
    Win10Dwm,
    CssFallback,
}

impl ShadowMode {
    pub fn current() -> Self {
        #[cfg(all(windows, debug_assertions))]
        {
            if std::env::var("QTOOLS_TEST_CSS_SHADOW_FALLBACK").as_deref() == Ok("1") {
                return Self::CssFallback;
            }
            if std::env::var("QTOOLS_TEST_WIN10_SHADOW").as_deref() == Ok("1") {
                return Self::Win10Dwm;
            }
        }
        #[cfg(windows)]
        return Self::for_build(windows_version::OsVersion::current().build);
        #[cfg(not(windows))]
        Self::Tauri
    }

    #[cfg(windows)]
    fn for_build(build: u32) -> Self {
        if build < 22000 {
            Self::Win10Dwm
        } else {
            Self::Tauri
        }
    }

    pub fn tauri_shadow(self) -> bool {
        self == Self::Tauri
    }

    pub fn transparent_host(self) -> bool {
        self != Self::Win10Dwm
    }

    pub fn plugin_transparency(
        self,
        configured: Option<bool>,
        default: bool,
        shadow: bool,
    ) -> bool {
        configured.unwrap_or(default && (!shadow || self.transparent_host()))
    }

    pub fn native(self) -> bool {
        cfg!(windows) && self != Self::CssFallback
    }

    pub fn apply(self, window: &WebviewWindow) {
        #[cfg(windows)]
        if self.native() {
            if let Err(error) = self.apply_dwm(window) {
                eprintln!("Qtools 窗口 {} 设置原生阴影失败：{error}", window.label());
            }
        }
        #[cfg(not(windows))]
        let _ = window;
    }

    #[cfg(windows)]
    fn apply_dwm(self, window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
        let hwnd = HWND(window.hwnd()?.0);
        let set_attribute = |attribute: DWMWINDOWATTRIBUTE, value: u32| unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute,
                (&value as *const u32).cast(),
                std::mem::size_of_val(&value) as u32,
            )
        };
        let corners = if self == Self::Win10Dwm {
            set_attribute(DWMWA_NCRENDERING_POLICY, DWMNCRP_ENABLED.0 as u32)?;
            unsafe { DwmExtendFrameIntoClientArea(hwnd, &WIN10_SHADOW_MARGINS)? };
            DWMWCP_DONOTROUND
        } else {
            DWMWCP_ROUND
        };
        let _ = set_attribute(DWMWA_WINDOW_CORNER_PREFERENCE, corners.0 as u32);
        let _ = set_attribute(DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE);
        Ok(())
    }
}

#[cfg(windows)]
const WIN10_SHADOW_MARGINS: MARGINS = MARGINS {
    cxLeftWidth: 1,
    cxRightWidth: 1,
    cyTopHeight: 0,
    cyBottomHeight: 1,
};

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn win10_keeps_the_client_flush_and_anchors_only_three_edges() {
        let mode = ShadowMode::for_build(19045);
        assert!(mode.native());
        assert!(!mode.tauri_shadow());
        assert!(!mode.transparent_host());
        assert_eq!(WIN10_SHADOW_MARGINS.cyTopHeight, 0);
        assert_eq!(WIN10_SHADOW_MARGINS.cxLeftWidth, 1);
        assert_eq!(WIN10_SHADOW_MARGINS.cxRightWidth, 1);
        assert_eq!(WIN10_SHADOW_MARGINS.cyBottomHeight, 1);
    }

    #[test]
    fn win10_preserves_explicit_transparency_and_shadowless_plugin_defaults() {
        let mode = ShadowMode::for_build(19045);
        assert!(!mode.plugin_transparency(None, true, true));
        assert!(mode.plugin_transparency(None, true, false));
        assert!(!mode.plugin_transparency(None, false, true));
        assert!(mode.plugin_transparency(Some(true), false, true));
        assert!(!mode.plugin_transparency(Some(false), true, false));
    }

    #[test]
    fn win11_keeps_tauri_shadow_and_transparency() {
        assert_eq!(ShadowMode::for_build(21999), ShadowMode::Win10Dwm);
        let mode = ShadowMode::for_build(22000);
        assert!(mode.native());
        assert!(mode.tauri_shadow());
        assert!(mode.transparent_host());
        assert!(mode.plugin_transparency(None, true, true));
    }
}
