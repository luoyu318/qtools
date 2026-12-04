use crate::model::{stable_id, Entry, LaunchTarget};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use windows::{
        core::{Interface, PCWSTR},
        Win32::{
            Foundation::{HWND, SIZE},
            Graphics::Gdi::{
                DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
                BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
            },
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
            },
            UI::{
                Shell::{
                    BHID_EnumItems, FOLDERID_AppsFolder, FOLDERID_CommonPrograms,
                    FOLDERID_Programs, IEnumShellItems, IShellItem, IShellItemImageFactory,
                    IShellLinkW, SHCreateItemFromParsingName, SHGetKnownFolderItem,
                    SHGetKnownFolderPath, SHParseDisplayName, ShellExecuteExW, KF_FLAG_DEFAULT,
                    SEE_MASK_FLAG_NO_UI, SEE_MASK_IDLIST, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
                    SIGDN_NORMALDISPLAY, SIGDN_PARENTRELATIVEPARSING, SIIGBF_BIGGERSIZEOK,
                    SIIGBF_ICONONLY, SLR_NOSEARCH, SLR_NOTRACK, SLR_NO_UI,
                },
                WindowsAndMessaging::SW_SHOWNORMAL,
            },
        },
    };

    #[link(name = "user32")]
    unsafe extern "system" {
        fn OpenClipboard(window: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn IsClipboardFormatAvailable(format: u32) -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalLock(memory: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(memory: *mut c_void) -> i32;
        fn GlobalSize(memory: *mut c_void) -> usize;
    }

    pub struct ComApartment;
    impl ComApartment {
        pub fn new() -> Result<Self, String> {
            unsafe {
                CoInitializeEx(None, COINIT_APARTMENTTHREADED)
                    .ok()
                    .map_err(|e| e.to_string())?;
            }
            Ok(Self)
        }
    }
    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe {
                CoUninitialize();
            }
        }
    }
    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }
    unsafe fn owned_string(value: windows::core::PWSTR) -> String {
        let text = value.to_string().unwrap_or_default();
        CoTaskMemFree(Some(value.0.cast()));
        text
    }

    fn normalized_title(title: &str) -> String {
        title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase()
    }

    pub fn shortcut_target(path: &Path) -> Option<String> {
        if path
            .extension()?
            .to_string_lossy()
            .eq_ignore_ascii_case("appref-ms")
        {
            return None;
        }
        let file = wide(&path.to_string_lossy());
        unsafe {
            let class_id = windows::core::GUID::from_u128(0x00021401_0000_0000_c000_000000000046);
            let link: IShellLinkW = CoCreateInstance(&class_id, None, CLSCTX_INPROC_SERVER).ok()?;
            let persist: IPersistFile = link.cast().ok()?;
            persist.Load(PCWSTR(file.as_ptr()), STGM_READ).ok()?;
            let flags = (SLR_NO_UI.0 | SLR_NOSEARCH.0 | SLR_NOTRACK.0) as u32;
            link.Resolve(HWND::default(), flags).ok()?;
            let mut target = [0u16; 32_768];
            link.GetPath(&mut target, std::ptr::null_mut(), 0).ok()?;
            let end = target
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(target.len());
            if end == 0 {
                return Some(String::new());
            }
            let target = String::from_utf16_lossy(&target[..end]);
            Path::new(&target).exists().then_some(target)
        }
    }

    fn walk(
        path: &Path,
        entries: &mut Vec<Entry>,
        titles: &mut HashSet<String>,
        targets: &mut HashSet<String>,
        depth: usize,
    ) {
        if depth > 16 || entries.len() > 15_000 {
            return;
        }
        let Ok(directory) = std::fs::read_dir(path) else {
            return;
        };
        for item in directory.flatten() {
            let Ok(kind) = item.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                walk(&item.path(), entries, titles, targets, depth + 1);
                continue;
            }
            let path = item.path();
            let extension = path
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase();
            if !matches!(extension.as_str(), "lnk" | "appref-ms") {
                continue;
            }
            let title = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            let lower = title.to_lowercase();
            if lower.contains("uninstall") || lower.contains("卸载") || lower.contains("readme") {
                continue;
            }
            let title_key = normalized_title(&title);
            if title_key.is_empty() || titles.contains(&title_key) {
                continue;
            }
            let resolved_target = shortcut_target(&path);
            if extension == "lnk" && resolved_target.is_none() {
                continue;
            }
            if let Some(target) = &resolved_target {
                if !target.is_empty() && !targets.insert(target.to_lowercase()) {
                    continue;
                }
            }
            titles.insert(title_key);
            let target = path.to_string_lossy().to_string();
            entries.push(Entry {
                id: stable_id(
                    "app",
                    &resolved_target
                        .as_deref()
                        .filter(|value| !value.is_empty())
                        .unwrap_or(&target)
                        .to_lowercase(),
                ),
                title,
                subtitle: target.clone(),
                kind: "app".into(),
                source: "start-menu".into(),
                target: LaunchTarget::Shell { path: target },
                icon: None,
                aliases: vec![],
                hidden: false,
            });
        }
    }

    unsafe fn save_bitmap(
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        output: &Path,
    ) -> Result<(), String> {
        let result = (|| {
            let mut info = BITMAP::default();
            if GetObjectW(
                HGDIOBJ(bitmap.0),
                std::mem::size_of::<BITMAP>() as i32,
                Some((&mut info as *mut BITMAP).cast()),
            ) == 0
            {
                return Err("图标位图不可用".into());
            }
            let width = info.bmWidth.unsigned_abs();
            let height = info.bmHeight.unsigned_abs();
            if width == 0 || height == 0 || width > 1024 || height > 1024 {
                return Err("图标尺寸无效".into());
            }
            let mut pixels = vec![0u8; (width * height * 4) as usize];
            let mut header = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let dc = GetDC(None);
            let lines = GetDIBits(
                dc,
                bitmap,
                0,
                height,
                Some(pixels.as_mut_ptr().cast()),
                &mut header,
                DIB_RGB_COLORS,
            );
            ReleaseDC(None, dc);
            if lines == 0 {
                return Err("无法读取图标像素".into());
            }
            let has_alpha = pixels.chunks_exact(4).any(|pixel| pixel[3] > 0);
            for pixel in pixels.chunks_exact_mut(4) {
                pixel.swap(0, 2);
                if !has_alpha {
                    pixel[3] = 255;
                } else if pixel[3] > 0 && pixel[3] < 255 {
                    let alpha = pixel[3] as u32;
                    for channel in &mut pixel[..3] {
                        *channel = ((*channel as u32 * 255) / alpha).min(255) as u8;
                    }
                }
            }
            let image = image::RgbaImage::from_raw(width, height, pixels).ok_or("图标像素无效")?;
            image.save(output).map_err(|e| e.to_string())
        })();
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        result
    }

    unsafe fn save_item_icon(item: &IShellItem, output: &Path) -> Result<(), String> {
        let factory: IShellItemImageFactory = item.cast().map_err(|e| e.to_string())?;
        let bitmap = factory
            .GetImage(
                SIZE { cx: 48, cy: 48 },
                SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
            )
            .map_err(|e| e.to_string())?;
        save_bitmap(bitmap, output)
    }

    pub fn scan(icon_directory: &Path) -> Result<Vec<Entry>, String> {
        let _apartment = ComApartment::new()?;
        let mut entries = Vec::new();
        let mut titles = HashSet::new();
        let mut targets = HashSet::new();
        unsafe {
            for folder in [&FOLDERID_Programs, &FOLDERID_CommonPrograms] {
                if let Ok(path) = SHGetKnownFolderPath(folder, KF_FLAG_DEFAULT, None) {
                    walk(
                        Path::new(&owned_string(path)),
                        &mut entries,
                        &mut titles,
                        &mut targets,
                        0,
                    );
                }
            }
            if let Ok(folder) =
                SHGetKnownFolderItem::<IShellItem>(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
            {
                if let Ok(enumerator) =
                    folder.BindToHandler::<_, IEnumShellItems>(None, &BHID_EnumItems)
                {
                    loop {
                        let mut items = [None];
                        let mut fetched = 0;
                        if enumerator.Next(&mut items, Some(&mut fetched)).is_err() || fetched == 0
                        {
                            break;
                        }
                        let Some(item) = items[0].take() else {
                            continue;
                        };
                        let Ok(title) = item.GetDisplayName(SIGDN_NORMALDISPLAY) else {
                            continue;
                        };
                        let title = owned_string(title);
                        let Ok(app_id) = item.GetDisplayName(SIGDN_PARENTRELATIVEPARSING) else {
                            continue;
                        };
                        let app_id = owned_string(app_id);
                        let title_key = normalized_title(&title);
                        if title.is_empty() || app_id.is_empty() || !titles.insert(title_key) {
                            continue;
                        }
                        let target = format!("shell:AppsFolder\\{app_id}");
                        let id = stable_id("shell", &app_id.to_lowercase());
                        let icon_path =
                            icon_directory.join(format!("{}.png", id.replace(':', "-")));
                        let icon = save_item_icon(&item, &icon_path)
                            .ok()
                            .map(|()| icon_path.to_string_lossy().into());
                        entries.push(Entry {
                            id,
                            title,
                            subtitle: "Windows 应用".into(),
                            kind: "app".into(),
                            source: "apps-folder".into(),
                            target: LaunchTarget::Shell { path: target },
                            icon,
                            aliases: vec![],
                            hidden: false,
                        });
                    }
                }
            }
        }
        if entries.is_empty() {
            return Err("未能读取 Windows 应用列表。请检查开始菜单后重试。".into());
        }
        entries.sort_by(|a, b| a.id.cmp(&b.id));
        entries.dedup_by(|a, b| a.id == b.id);
        Ok(entries)
    }

    pub fn extract_icon(target: &str, output: &Path) -> Result<(), String> {
        unsafe {
            let path = wide(target);
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None)
                .map_err(|e| e.to_string())?;
            let factory: IShellItemImageFactory = item.cast().map_err(|e| e.to_string())?;
            let bitmap = factory
                .GetImage(
                    SIZE { cx: 48, cy: 48 },
                    SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
                )
                .map_err(|e| e.to_string())?;
            save_bitmap(bitmap, output)
        }
    }

    pub fn launch(target: &str) -> Result<(), String> {
        let _apartment = ComApartment::new()?;
        if target
            .to_ascii_lowercase()
            .starts_with("shell:appsfolder\\")
        {
            let explorer = wide("explorer.exe");
            let arguments = wide(target);
            let operation = wide("open");
            let mut info = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
                lpVerb: PCWSTR(operation.as_ptr()),
                lpFile: PCWSTR(explorer.as_ptr()),
                lpParameters: PCWSTR(arguments.as_ptr()),
                nShow: SW_SHOWNORMAL.0,
                ..Default::default()
            };
            return unsafe {
                ShellExecuteExW(&mut info).map_err(|e| {
                    if matches!(e.code().0 as u32 & 0xffff, 2 | 3) {
                        "Windows 应用已不可用，请刷新应用索引".into()
                    } else {
                        "Windows 未能打开此系统应用".into()
                    }
                })
            };
        }
        let is_shell_item =
            target.starts_with("::{") || target.to_ascii_lowercase().starts_with("shell:");
        let target = wide(target);
        let operation = wide("open");
        unsafe {
            let mut pidl = std::ptr::null_mut();
            let mut info = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
                lpVerb: PCWSTR(operation.as_ptr()),
                nShow: SW_SHOWNORMAL.0,
                ..Default::default()
            };
            if is_shell_item {
                SHParseDisplayName(PCWSTR(target.as_ptr()), None, &mut pidl, 0, None)
                    .map_err(|e| format!("应用标识已失效，请刷新索引：{e}"))?;
                info.fMask |= SEE_MASK_IDLIST;
                info.lpIDList = pidl.cast();
            } else {
                info.lpFile = PCWSTR(target.as_ptr());
            }
            let result = ShellExecuteExW(&mut info);
            if !pidl.is_null() {
                CoTaskMemFree(Some(pidl.cast()));
            }
            result.map_err(|e| {
                match e.code().0 as u32 & 0xffff {
                    2 | 3 => "目标已移动或删除，请刷新应用索引",
                    5 => "系统拒绝访问此目标",
                    31 => "没有可以打开此目标的应用",
                    1223 => "已取消打开",
                    _ => "Windows 未能打开此目标",
                }
                .into()
            })
        }
    }

    pub fn clipboard_text() -> Result<Option<String>, String> {
        const CF_UNICODETEXT: u32 = 13;
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Ok(None);
            }
            let result = if IsClipboardFormatAvailable(CF_UNICODETEXT) == 0 {
                None
            } else {
                let memory = GetClipboardData(CF_UNICODETEXT);
                if memory.is_null() {
                    None
                } else {
                    let text = GlobalLock(memory).cast::<u16>();
                    if text.is_null() {
                        None
                    } else {
                        let available = GlobalSize(memory) / std::mem::size_of::<u16>();
                        let mut length = 0usize;
                        while length < available.min(1_000_000) && *text.add(length) != 0 {
                            length += 1;
                        }
                        let value =
                            String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
                        let _ = GlobalUnlock(memory);
                        Some(value)
                    }
                }
            };
            let _ = CloseClipboard();
            Ok(result)
        }
    }

    pub fn autostart(enabled: bool) -> Result<(), String> {
        use windows::Win32::System::Registry::*;
        unsafe {
            let key_path = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
            let value_name = wide("Qtools");
            let mut key = HKEY::default();
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key_path.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut key,
                None,
            )
            .ok()
            .map_err(|e| e.to_string())?;
            let result = if enabled {
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let command = wide(&format!("\"{}\" --background", exe.display()));
                let bytes =
                    std::slice::from_raw_parts(command.as_ptr().cast::<u8>(), command.len() * 2);
                RegSetValueExW(key, PCWSTR(value_name.as_ptr()), None, REG_SZ, Some(bytes))
                    .ok()
                    .map_err(|e| e.to_string())
            } else {
                let status = RegDeleteValueW(key, PCWSTR(value_name.as_ptr()));
                if status.0 == 2 {
                    Ok(())
                } else {
                    status.ok().map_err(|e| e.to_string())
                }
            };
            let _ = RegCloseKey(key);
            result
        }
    }
}

#[cfg(windows)]
pub use win::{
    autostart, clipboard_text, extract_icon, launch, scan, shortcut_target, ComApartment,
};

pub fn cache_icon(entry: &mut Entry, directory: &Path) {
    let LaunchTarget::Shell { path } = &entry.target else {
        return;
    };
    let key = entry.id.replace(':', "-");
    let output: PathBuf = directory.join(format!("{key}.png"));
    if output.exists() || extract_icon(path, &output).is_ok() {
        entry.icon = Some(output.to_string_lossy().into());
    }
}
