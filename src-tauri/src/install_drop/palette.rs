use crate::{model::Preferences, AppState};
use tauri::{AppHandle, Manager, Theme};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Rgb(pub u8, pub u8, pub u8);

impl Rgb {
    fn parse(value: &str) -> Option<Self> {
        let s = value.strip_prefix('#')?;
        if s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        Some(Self::from_hex(u32::from_str_radix(s, 16).ok()?))
    }

    fn from_hex(value: u32) -> Self {
        let [_, r, g, b] = value.to_be_bytes();
        Self(r, g, b)
    }

    fn mix(self, other: Self, amount: f32) -> Self {
        let channel = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * amount).round() as u8;
        Self(
            channel(self.0, other.0),
            channel(self.1, other.1),
            channel(self.2, other.2),
        )
    }

    pub fn color_ref(self) -> windows::Win32::Foundation::COLORREF {
        windows::Win32::Foundation::COLORREF(u32::from_le_bytes([self.0, self.1, self.2, 0]))
    }

    fn luminance(self) -> f32 {
        let linear = |value: u8| {
            let v = value as f32 / 255.;
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * linear(self.0) + 0.7152 * linear(self.1) + 0.0722 * linear(self.2)
    }
}

#[derive(Clone, Copy)]
pub(super) struct Palette {
    pub bg: Rgb,
    pub border: Rgb,
    pub text: Rgb,
    pub muted: Rgb,
    pub outline: Rgb,
    pub soft: Rgb,
    pub arrow: Rgb,
}

impl Palette {
    pub fn current(app: &AppHandle) -> Self {
        // Snapshot the same preferences used by bootstrap. Do not hold the
        // lock while asking Tauri for the main window's resolved system theme.
        let prefs = app
            .state::<AppState>()
            .preferences
            .read()
            .map(|p| p.clone())
            .unwrap_or_default();
        let system_dark = prefs.theme == "system"
            && matches!(
                app.get_webview_window("main").and_then(|w| w.theme().ok()),
                Some(Theme::Dark)
            );
        Self::resolve(&prefs, system_dark)
    }

    pub fn resolve(prefs: &Preferences, system_dark: bool) -> Self {
        let dark = prefs.theme == "dark" || (prefs.theme == "system" && system_dark);
        // Native equivalents of --bg, --border, --text and --muted. The
        // stylesheet parity test below checks each skin in both modes.
        let (bg, border, text, muted) = match (dark, prefs.skin.as_str()) {
            (false, "ocean") => (0xf8fbff, 0xdce7f2, 0x252a38, 0x8790a2),
            (false, "forest") => (0xf8fcf8, 0xdce8dc, 0x252a38, 0x8790a2),
            (false, "sunset") => (0xfffaf8, 0xefdfd7, 0x252a38, 0x8790a2),
            (false, _) => (0xffffff, 0xe9ebf2, 0x252a38, 0x8790a2),
            (true, "ocean") => (0x222c39, 0x3a4c60, 0xe8f0f8, 0xa5b6c9),
            (true, "forest") => (0x252f2b, 0x405248, 0xe8f1eb, 0xa8b9ae),
            (true, "sunset") => (0x382c27, 0x59443a, 0xf5ebe5, 0xc5aaa0),
            (true, _) => (0x242834, 0x363d4e, 0xecedf5, 0x9ba5bb),
        };
        let bg = Rgb::from_hex(bg);
        let text = Rgb::from_hex(text);
        let border = Rgb::from_hex(border);
        let accent = Rgb::parse(&prefs.accent_color)
            .or_else(|| Rgb::parse(&Preferences::default().accent_color))
            .unwrap_or(text);
        let soft = bg.mix(accent, if dark { 0.22 } else { 0.10 });
        // Keep the arrow readable even for white on white or black on dark.
        let mut arrow = accent;
        let base = soft.luminance() + 0.05;
        for step in 1..=10 {
            let ratio = (arrow.luminance() + 0.05) / base;
            if ratio.max(1. / ratio) >= 3. {
                break;
            }
            arrow = accent.mix(text, step as f32 / 10.);
        }
        Self {
            bg,
            border,
            text,
            muted: Rgb::from_hex(muted),
            outline: border.mix(accent, 0.60),
            soft,
            arrow,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_skin_colors_match_the_host_stylesheet() {
        let css = include_str!("../../../src/styles.css");
        for dark in [false, true] {
            for skin in ["classic", "ocean", "forest", "sunset"] {
                let prefs = Preferences {
                    theme: if dark { "dark" } else { "light" }.into(),
                    skin: skin.into(),
                    ..Default::default()
                };
                let palette = Palette::resolve(&prefs, !dark);
                let base = if dark {
                    ":root[data-theme=dark]"
                } else {
                    ":root"
                };
                let selector = format!("{base}[data-skin={skin}]");
                let mut vars = std::collections::HashMap::new();
                for rule in css.split('}') {
                    let Some((name, declarations)) = rule.split_once('{') else {
                        continue;
                    };
                    if name.trim() == base || name.trim() == selector {
                        vars.extend(declarations.split(';').filter_map(|v| v.split_once(':')));
                    }
                }
                for (key, actual) in [
                    ("--bg", palette.bg),
                    ("--border", palette.border),
                    ("--text", palette.text),
                    ("--muted", palette.muted),
                ] {
                    let value = vars[key];
                    let hex = if value == "#fff" { "#ffffff" } else { value };
                    assert_eq!(Rgb::parse(hex), Some(actual), "{selector} {key}");
                }
            }
        }
    }

    #[test]
    fn system_mode_and_custom_accents_follow_host_colors() {
        let prefs = Preferences {
            accent_color: "#16866f".into(),
            ..Default::default()
        };
        let light = Palette::resolve(&prefs, false);
        let dark = Palette::resolve(&prefs, true);
        assert_eq!(light.bg, Rgb(255, 255, 255));
        assert_eq!(dark.bg, Rgb(36, 40, 52));
        assert_eq!(light.arrow.color_ref().0, 0x6f8616);
        assert_eq!(light.soft, Rgb(232, 243, 241));
        assert_eq!(dark.soft, Rgb(33, 61, 65));
        let changed = Palette::resolve(
            &Preferences {
                accent_color: "#ffad64".into(),
                ..prefs
            },
            true,
        );
        assert_ne!(dark.soft, changed.soft);
        assert_ne!(dark.outline, changed.outline);
        assert_eq!(changed.arrow, Rgb(255, 173, 100));
    }

    #[test]
    fn low_contrast_custom_colors_keep_the_arrow_visible() {
        for (dark, accent) in [(false, "#FFFFFF"), (true, "#000000")] {
            let p = Palette::resolve(
                &Preferences {
                    accent_color: accent.into(),
                    ..Default::default()
                },
                dark,
            );
            let ratio = (p.arrow.luminance() + 0.05) / (p.soft.luminance() + 0.05);
            assert!(ratio.max(1. / ratio) >= 3.);
        }
    }
}
