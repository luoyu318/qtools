use crate::plugin::{valid_plugin_id, validate_package_path, ManifestV1};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::ImageFormat;
use std::{
    fs,
    io::Read,
    path::{Component, Path},
};

// Keep optional artwork bounded when it is included in lists and search results.
pub(crate) const MAX_ICON_BYTES: usize = 512 * 1024;

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn mime_type(path: &Path, bytes: &[u8]) -> Option<&'static str> {
    match image::guess_format(bytes) {
        Ok(ImageFormat::Png) => Some("image/png"),
        Ok(ImageFormat::Jpeg) => Some("image/jpeg"),
        Ok(ImageFormat::Gif) => Some("image/gif"),
        Ok(ImageFormat::WebP) => Some("image/webp"),
        Ok(ImageFormat::Ico) => Some("image/x-icon"),
        // SVG is only embedded as an <img> data URL, never inline or as a document.
        Err(_)
            if path
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
                && std::str::from_utf8(bytes).is_ok() =>
        {
            Some("image/svg+xml")
        }
        _ => None,
    }
}

/// Load only the declared artwork inside this plugin's installation. Artwork is
/// optional: missing, unsupported or unsafe resources must not disable a plugin.
pub(crate) fn load(manifest: &ManifestV1, plugin_directory: &Path) -> Option<String> {
    if !valid_plugin_id(&manifest.id) {
        return None;
    }
    let relative = manifest.icon.as_deref()?;
    validate_package_path(relative).ok()?;
    let directory = plugin_directory.join(&manifest.id);
    let root_metadata = fs::symlink_metadata(&directory).ok()?;
    if is_link(&root_metadata) || !root_metadata.is_dir() {
        return None;
    }
    let mut path = directory.clone();
    let components: Vec<_> = Path::new(relative).components().collect();
    for (index, component) in components.iter().enumerate() {
        if !matches!(component, Component::Normal(_)) {
            return None;
        }
        path.push(component.as_os_str());
        let metadata = fs::symlink_metadata(&path).ok()?;
        if is_link(&metadata) {
            return None;
        }
        let last = index + 1 == components.len();
        if last {
            if !metadata.is_file() || metadata.len() > MAX_ICON_BYTES as u64 {
                return None;
            }
        } else if !metadata.is_dir() {
            return None;
        }
    }
    let canonical_root = directory.canonicalize().ok()?;
    let canonical_path = path.canonicalize().ok()?;
    if !canonical_path.starts_with(&canonical_root) {
        return None;
    }
    let file = fs::File::open(&canonical_path).ok()?;
    if file.metadata().ok()?.len() > MAX_ICON_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_ICON_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    let mime = mime_type(&path, &bytes)?;
    Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::{self, InstalledPlugin};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let directory = std::env::temp_dir().join(format!(
                "qtools-plugin-icon-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(directory.join("dev.example.icons/dist")).unwrap();
            Self(directory)
        }
        fn path(&self, relative: &str) -> PathBuf {
            self.0.join("dev.example.icons").join(relative)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn manifest(icon: Option<&str>) -> ManifestV1 {
        serde_json::from_value(serde_json::json!({
            "manifestVersion":2,"id":"dev.example.icons","version":"0.1.0",
            "name":"Icons","engines":{"qtools":">=0.2.0, <1.0.0"},
            "entry":"dist/index.html","icon":icon,
            "contributes":{"commands":[{"id":"main","title":"Icons","keywords":["icons"],"accepts":{"textMimeTypes":["text/plain"]}}]},
            "permissions":[{"id":"context.text","reason":"Read explicitly provided text"}]
        })).unwrap()
    }
    const SVG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>"#;

    #[test]
    fn loaded_artwork_survives_descriptors_search_context_and_runtime() {
        let fixture = Fixture::new();
        fs::write(fixture.path("dist/icon.svg"), SVG).unwrap();
        fs::write(fixture.path("dist/index.html"), "<html></html>").unwrap();
        let manifest = manifest(Some("dist/icon.svg"));
        let icon = load(&manifest, &fixture.0).unwrap();
        assert_eq!(
            icon,
            format!("data:image/svg+xml;base64,{}", STANDARD.encode(SVG))
        );
        let mut descriptor = plugin::descriptor(
            manifest.clone(),
            "package-one".into(),
            true,
            vec!["context.text".into()],
        );
        descriptor.icon = Some(icon.clone());
        let installed = InstalledPlugin {
            descriptor,
            manifest,
        };
        assert_eq!(
            plugin::command_entries(std::slice::from_ref(&installed))[0]
                .icon
                .as_deref(),
            Some(icon.as_str())
        );
        assert_eq!(
            plugin::accepting_text(std::slice::from_ref(&installed), "text/plain")[0]
                .icon
                .as_deref(),
            Some(icon.as_str())
        );
        assert_eq!(
            plugin::load_runtime(&installed, &fixture.0)
                .unwrap()
                .icon
                .as_deref(),
            Some(icon.as_str())
        );
        assert_eq!(
            serde_json::to_value(&installed.descriptor).unwrap()["icon"],
            icon
        );
        // A new package at the same path must replace artwork immediately.
        let updated = String::from_utf8(SVG.to_vec())
            .unwrap()
            .replace("red", "blue");
        fs::write(fixture.path("dist/icon.svg"), &updated).unwrap();
        assert_ne!(load(&installed.manifest, &fixture.0).unwrap(), icon);
    }

    #[test]
    fn supported_bitmap_signatures_use_their_image_mime_type() {
        let fixture = Fixture::new();
        for (signature, expected) in [
            (&b"\x89PNG\r\n\x1a\n"[..], "image/png"),
            (&b"\xff\xd8\xff"[..], "image/jpeg"),
            (&b"GIF89a"[..], "image/gif"),
            (&b"RIFF\0\0\0\0WEBP"[..], "image/webp"),
            (&b"\0\0\x01\0"[..], "image/x-icon"),
        ] {
            fs::write(fixture.path("icon.bin"), signature).unwrap();
            let icon = load(&manifest(Some("icon.bin")), &fixture.0).unwrap();
            assert!(icon.starts_with(&format!("data:{expected};base64,")));
        }
    }

    #[test]
    fn absent_missing_unsupported_or_oversized_artwork_is_optional() {
        let fixture = Fixture::new();
        assert!(load(&manifest(None), &fixture.0).is_none());
        assert!(load(&manifest(Some("missing.png")), &fixture.0).is_none());
        fs::write(fixture.path("icon.txt"), b"not an image").unwrap();
        assert!(load(&manifest(Some("icon.txt")), &fixture.0).is_none());
        fs::write(fixture.path("icon.svg"), vec![b' '; MAX_ICON_BYTES + 1]).unwrap();
        assert!(load(&manifest(Some("icon.svg")), &fixture.0).is_none());
        fs::write(fixture.path("icon.svg"), []).unwrap();
        assert!(load(&manifest(Some("icon.svg")), &fixture.0).is_none());
        fs::write(fixture.path("icon.svg"), [0xff]).unwrap();
        assert!(load(&manifest(Some("icon.svg")), &fixture.0).is_none());
    }

    #[test]
    fn artwork_cannot_escape_its_plugin_directory() {
        let fixture = Fixture::new();
        fs::write(fixture.0.join("outside.svg"), SVG).unwrap();
        for path in [
            "../../outside.svg",
            "/outside.svg",
            "C:/outside.svg",
            "dist\\icon.svg",
            "https://example.com/icon.svg",
        ] {
            assert!(load(&manifest(Some(path)), &fixture.0).is_none());
        }
        let mut invalid_id = manifest(Some("outside.svg"));
        invalid_id.id = "../".into();
        assert!(load(&invalid_id, &fixture.0).is_none());
    }

    #[test]
    fn artwork_rejects_linked_files_and_directories() {
        let fixture = Fixture::new();
        let outside = fixture.0.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("icon.svg"), SVG).unwrap();
        #[cfg(windows)]
        let directory_link = std::os::windows::fs::symlink_dir(&outside, fixture.path("linked"));
        #[cfg(unix)]
        let directory_link = std::os::unix::fs::symlink(&outside, fixture.path("linked"));
        // Windows may require developer mode or the symbolic-link privilege.
        if directory_link.is_ok() {
            assert!(load(&manifest(Some("linked/icon.svg")), &fixture.0).is_none());
        }
        #[cfg(windows)]
        let file_link = std::os::windows::fs::symlink_file(
            outside.join("icon.svg"),
            fixture.path("linked.svg"),
        );
        #[cfg(unix)]
        let file_link =
            std::os::unix::fs::symlink(outside.join("icon.svg"), fixture.path("linked.svg"));
        if file_link.is_ok() {
            assert!(load(&manifest(Some("linked.svg")), &fixture.0).is_none());
        }
    }
}
