use tauri::WebviewWindow;

// Native shadows live outside the client area, so the UI needs no transparent gutter.
pub fn configure_shadow_border(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        use windows::Win32::{
            Foundation::HWND,
            Graphics::Dwm::{
                DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE,
                DWMWA_COLOR_NONE, DWMWCP_ROUND,
            },
        };

        if let Ok(hwnd) = window.hwnd() {
            let corner_preference = DWMWCP_ROUND.0;
            let _ = unsafe {
                DwmSetWindowAttribute(
                    HWND(hwnd.0),
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    (&corner_preference as *const i32).cast(),
                    std::mem::size_of_val(&corner_preference) as u32,
                )
            };
            let color = DWMWA_COLOR_NONE;
            // Windows 11 supports suppressing the extra system border. Older
            // systems keep their normal native shadow if this attribute fails.
            let _ = unsafe {
                DwmSetWindowAttribute(
                    HWND(hwnd.0),
                    DWMWA_BORDER_COLOR,
                    (&color as *const u32).cast(),
                    std::mem::size_of_val(&color) as u32,
                )
            };
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}
