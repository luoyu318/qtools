use crate::model::{stable_id, Entry, LaunchTarget};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};

#[cfg(windows)]
mod win {
    use super::*;
    use windows::{
        core::{Interface, PCWSTR},
        Win32::{
            Foundation::SIZE,
            Graphics::Gdi::{
                DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
                BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
            },
            System::Com::{
                CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
            },
            UI::{
                Shell::{
                    BHID_EnumItems, FOLDERID_AppsFolder, FOLDERID_CommonPrograms,
                    FOLDERID_Programs, IEnumShellItems, IShellItem, IShellItemImageFactory,
                    SHCreateItemFromParsingName, SHGetKnownFolderItem, SHGetKnownFolderPath,
                    SHParseDisplayName, ShellExecuteExW, KF_FLAG_DEFAULT, SIGDN_DESKTOPABSOLUTEPARSING,
                    SIGDN_NORMALDISPLAY, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY, SHELLEXECUTEINFOW,
                    SEE_MASK_IDLIST, SEE_MASK_NOASYNC, SEE_MASK_FLAG_NO_UI,
                },
                WindowsAndMessaging::SW_SHOWNORMAL,
            },
        },
    };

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

    fn walk(path: &Path, entries: &mut Vec<Entry>, depth: usize) {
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
                walk(&item.path(), entries, depth + 1);
                continue;
            }
            let path = item.path();
            let extension = path
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase();
            if !matches!(extension.as_str(), "lnk" | "exe" | "appref-ms") {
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
            let target = path.to_string_lossy().to_string();
            entries.push(Entry {
                id: stable_id("app", &target.to_lowercase()),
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

    pub fn scan() -> Result<Vec<Entry>, String> {
        let _apartment = ComApartment::new()?;
        let mut entries = Vec::new();
        unsafe {
            for folder in [&FOLDERID_Programs, &FOLDERID_CommonPrograms] {
                if let Ok(path) = SHGetKnownFolderPath(folder, KF_FLAG_DEFAULT, None) {
                    walk(Path::new(&owned_string(path)), &mut entries, 0);
                }
            }
            // Desktop apps generally already have a start-menu entry. Retain every shortcut,
            // including parameter variants, and only add Shell items with a new display name.
            let mut names: HashSet<String> = entries
                .iter()
                .map(|entry| entry.title.to_lowercase())
                .collect();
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
                        let Ok(parsing) = item.GetDisplayName(SIGDN_DESKTOPABSOLUTEPARSING) else {
                            continue;
                        };
                        let parsing = owned_string(parsing);
                        if title.is_empty()
                            || parsing.is_empty()
                            || !names.insert(title.to_lowercase())
                        {
                            continue;
                        }
                        entries.push(Entry {
                            id: stable_id("shell", &parsing),
                            title,
                            subtitle: "Windows 应用".into(),
                            kind: "app".into(),
                            source: "apps-folder".into(),
                            target: LaunchTarget::Shell { path: parsing },
                            icon: None,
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
                let image =
                    image::RgbaImage::from_raw(width, height, pixels).ok_or("图标像素无效")?;
                image.save(output).map_err(|e| e.to_string())
            })();
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            result
        }
    }

    pub fn launch(target: &str) -> Result<(), String> {
        let _apartment = ComApartment::new()?;
        let is_shell_item = target.starts_with("::{") || target.to_ascii_lowercase().starts_with("shell:");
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
            if !pidl.is_null() { CoTaskMemFree(Some(pidl.cast())); }
            result.map_err(|e| match e.code().0 as u32 & 0xffff {
                2 | 3 => "目标已移动或删除，请刷新应用索引",
                5 => "系统拒绝访问此目标",
                31 => "没有可以打开此目标的应用",
                1223 => "已取消打开",
                _ => "Windows 未能打开此目标",
            }.into())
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
pub use win::{autostart, extract_icon, launch, scan, ComApartment};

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
