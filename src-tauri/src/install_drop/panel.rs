//! The shadow is a click-through layer. Only the visible card is registered
//! with OLE, so hovering or releasing in the shadow never counts as a drop.
use super::palette::Palette;
use image::{imageops, RgbaImage};
use tauri::AppHandle;
use windows::{
    core::{w, Result},
    Win32::{
        Foundation::{COLORREF, HWND, POINT, RECT, SIZE},
        Graphics::Gdi::*,
        UI::WindowsAndMessaging::*,
    },
};

pub(super) struct Panel {
    pub body: HWND,
    shadow: HWND,
}

impl Panel {
    pub unsafe fn new() -> Result<Self> {
        let flags = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_LAYERED;
        let create = |ex, title| {
            CreateWindowExW(
                ex,
                w!("STATIC"),
                title,
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None,
                None,
                None,
            )
        };
        let shadow = create(flags | WS_EX_TRANSPARENT, w!(""))?;
        match create(flags, w!("Qtools · 安装插件")) {
            Ok(body) => Ok(Self { body, shadow }),
            Err(err) => {
                let _ = DestroyWindow(shadow);
                Err(err)
            }
        }
    }

    pub unsafe fn render(
        &self,
        app: &AppHandle,
        pos: POINT,
        width: i32,
        height: i32,
        scale: f64,
        expanded: bool,
    ) -> Result<()> {
        let pad = (18. * scale).ceil() as i32;
        let offset = (2. * scale).round() as i32;
        let shadow_pos = POINT {
            x: pos.x - pad,
            y: pos.y - pad + offset,
        };
        let card = Card {
            palette: Palette::current(app),
            width,
            height,
            scale: scale as f32,
            expanded,
        };
        update(
            self.shadow,
            shadow_pos,
            width + 2 * pad,
            height + 2 * pad,
            |_, bits| {
                let pixels = &mut *bits;
                for (y, row) in pixels
                    .chunks_exact_mut((width + 2 * pad) as usize)
                    .enumerate()
                {
                    for (x, pixel) in row.iter_mut().enumerate() {
                        *pixel = card.shadow(x as i32 - pad, y as i32 - pad);
                    }
                }
            },
        )?;
        update(self.body, pos, width, height, |dc, bits| {
            let pixels = &mut *bits;
            for (y, row) in pixels.chunks_exact_mut(width as usize).enumerate() {
                for (x, pixel) in row.iter_mut().enumerate() {
                    *pixel = card.background(x as i32, y as i32);
                }
            }
            draw_logo(app, pixels, width, scale);
            let bounds = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            draw_text(dc, bounds, scale, expanded, card.palette);
            // GDI writes BGR text and can clear its alpha. All text is
            // inset from the antialiased outline, so restore just the interior.
            let _ = GdiFlush();
            let inset = (10. * scale).ceil() as usize;
            for row in (&mut *bits).chunks_exact_mut(width as usize) {
                for px in &mut row[inset..width as usize - inset] {
                    *px |= 0xff000000;
                }
            }
        })?;
        // Keep both windows non-activating, with the card above its shadow.
        let _ = ShowWindow(self.shadow, SW_SHOWNOACTIVATE);
        let _ = ShowWindow(self.body, SW_SHOWNOACTIVATE);
        Ok(())
    }
}

impl Drop for Panel {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.body);
            let _ = DestroyWindow(self.shadow);
        }
    }
}

// The top-down DIB holds premultiplied BGRA. Presenting the whole surface at
// once avoids showing a square frame while the hover state changes size.
unsafe fn update(
    hwnd: HWND,
    pos: POINT,
    width: i32,
    height: i32,
    draw: impl FnOnce(HDC, *mut [u32]),
) -> Result<()> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let bitmap = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)?;
    let dc = CreateCompatibleDC(None);
    if dc.is_invalid() {
        let err = windows::core::Error::from_win32();
        let _ = DeleteObject(bitmap.into());
        return Err(err);
    }
    let old = SelectObject(dc, bitmap.into());
    // GDI writes into the same storage. Borrow pixels only between GDI calls.
    draw(
        dc,
        std::ptr::slice_from_raw_parts_mut(bits.cast::<u32>(), width as usize * height as usize),
    );
    let blend = BLENDFUNCTION {
        BlendOp: AC_SRC_OVER as u8,
        BlendFlags: 0,
        SourceConstantAlpha: 255,
        AlphaFormat: AC_SRC_ALPHA as u8,
    };
    let result = UpdateLayeredWindow(
        hwnd,
        None,
        Some(&pos),
        Some(&SIZE {
            cx: width,
            cy: height,
        }),
        Some(dc),
        Some(&POINT::default()),
        COLORREF(0),
        Some(&blend),
        ULW_ALPHA,
    );
    SelectObject(dc, old);
    let _ = DeleteDC(dc);
    let _ = DeleteObject(bitmap.into());
    result
}

struct Card {
    palette: Palette,
    width: i32,
    height: i32,
    scale: f32,
    expanded: bool,
}

// Signed distance to the rounded edge at the centre of a physical pixel.
// A one-pixel coverage ramp keeps fractional DPI and corners smooth.
fn distance(x: f32, y: f32, w: f32, h: f32, r: f32) -> f32 {
    let dx = r - x.min(w - x);
    let dy = r - y.min(h - y);
    if dx <= 0. || dy <= 0. {
        dx.max(dy) - r
    } else {
        (dx * dx + dy * dy).sqrt() - r
    }
}

impl Card {
    fn edge(&self, x: i32, y: i32) -> f32 {
        distance(
            x as f32 + 0.5,
            y as f32 + 0.5,
            self.width as f32,
            self.height as f32,
            10. * self.scale,
        )
    }

    fn shadow(&self, x: i32, y: i32) -> u32 {
        let d = self.edge(x, y) / self.scale;
        // Keep the interior filled so the downward offset never exposes
        // a transparent seam immediately below the body.
        if d <= 0. {
            return 18 << 24;
        }
        if d >= 16. {
            return 0;
        }
        let d2 = d * d;
        let alpha = 12. * (-d2 / 44.).exp() + 6. * (-d2 / 6.).exp();
        (alpha.round() as u32) << 24
    }

    fn background(&self, x: i32, y: i32) -> u32 {
        let edge = self.edge(x, y);
        let coverage = (0.5 - edge).clamp(0., 1.);
        let border = (0.5 + edge + self.scale).clamp(0., 1.);
        let mut tint = if self.expanded {
            self.palette.outline
        } else {
            self.palette.border
        };
        let mut amount = border;
        if self.expanded && edge < -self.scale - 1. {
            let s = self.scale;
            let inner = distance(
                x as f32 + 0.5 - 14. * s,
                y as f32 + 0.5 - 46. * s,
                self.width as f32 - 28. * s,
                self.height as f32 - 60. * s,
                7. * s,
            );
            tint = self.palette.soft;
            amount = (0.5 - inner).clamp(0., 1.);
        }
        let bg = self.palette.bg;
        let channel = |base: u8, target: u8| {
            ((base as f32 + (target as f32 - base as f32) * amount) * coverage).round() as u8
        };
        u32::from_be_bytes([
            (255. * coverage).round() as u8,
            channel(bg.0, tint.0),
            channel(bg.1, tint.1),
            channel(bg.2, tint.2),
        ])
    }
}

// Use the same RGBA artwork as the host and tray, independent of whether
// the launcher currently has an HWND icon assigned.
fn draw_logo(app: &AppHandle, pixels: &mut [u32], width: i32, scale: f64) {
    let logo = app
        .default_window_icon()
        .and_then(|icon| RgbaImage::from_raw(icon.width(), icon.height(), icon.rgba().to_vec()))
        .unwrap_or_else(|| {
            image::load_from_memory(include_bytes!("../../icons/64x64.png"))
                .expect("bundled Qtools icon")
                .into_rgba8()
        });
    let side = (22. * scale).round() as u32;
    let start = (12. * scale).round() as u32;
    let scaled = imageops::resize(&logo, side, side, imageops::FilterType::Lanczos3);
    for (x, y, pixel) in scaled.enumerate_pixels() {
        let [r, g, b, a] = pixel.0;
        let dest = &mut pixels[((y + start) * width as u32 + x + start) as usize];
        let [_, br, bg, bb] = dest.to_be_bytes();
        let blend = |c: u8, base: u8| {
            ((c as u32 * a as u32 + base as u32 * (255 - a as u32) + 127) / 255) as u8
        };
        *dest = u32::from_be_bytes([255, blend(r, br), blend(g, bg), blend(b, bb)]);
    }
}

unsafe fn draw_text(dc: HDC, bounds: RECT, scale: f64, expanded: bool, palette: Palette) {
    let px = |n: f64| (n * scale).round() as i32;
    let accent = palette.arrow.color_ref();
    SetBkMode(dc, TRANSPARENT);
    let text = |value: &str,
                left: f64,
                top: f64,
                size: f64,
                height: f64,
                color: COLORREF,
                bold: bool,
                center: bool| {
        let font = CreateFontW(
            -px(size),
            0,
            0,
            0,
            if bold { 600 } else { 400 },
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            0,
            w!("Microsoft YaHei UI"),
        );
        let previous = SelectObject(dc, font.into());
        SetTextColor(dc, color);
        let mut rect = RECT {
            left: px(left),
            top: px(top),
            right: bounds.right,
            bottom: px(top + height),
        };
        DrawTextW(
            dc,
            &mut value.encode_utf16().collect::<Vec<_>>(),
            &mut rect,
            DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | if center { DT_CENTER } else { DT_LEFT },
        );
        SelectObject(dc, previous);
        let _ = DeleteObject(font.into());
    };
    let ink = palette.text.color_ref();
    if expanded {
        text("Qtools  ·  安装插件", 44., 0., 14., 46., ink, true, false);
        text("↓", 0., 49., 25., 34., accent, true, true);
        text("松开查看插件信息", 0., 85., 15., 24., ink, true, true);
        text(
            "确认后才会安装",
            0.,
            110.,
            12.,
            22.,
            palette.muted.color_ref(),
            false,
            true,
        );
    } else {
        text(
            "拖到这里，用 Qtools 安装插件",
            44.,
            0.,
            14.,
            46.,
            ink,
            false,
            false,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_sizes_have_smooth_premultiplied_corners_at_windows_scales() {
        for scale in [1., 1.25, 1.5, 1.75, 2.] {
            for expanded in [false, true] {
                let (_, _, width, height) =
                    super::super::placement(0, 0, 1920, 1080, scale, expanded);
                let card = Card {
                    palette: Palette::resolve(&Default::default(), false),
                    width,
                    height,
                    scale: scale as f32,
                    expanded,
                };
                assert_eq!(card.background(0, 0), 0);
                assert_eq!(card.background(width / 2, height / 2) >> 24, 255);
                let radius = (10. * scale).ceil() as i32;
                let mut partial = 0;
                for y in 0..radius {
                    for x in 0..radius {
                        let px = card.background(x, y);
                        assert_eq!(px, card.background(width - 1 - x, height - 1 - y));
                        let [a, r, g, b] = px.to_be_bytes();
                        assert!(r <= a && g <= a && b <= a);
                        if (1..255).contains(&a) {
                            partial += 1;
                        }
                    }
                }
                assert!(partial >= 5);
            }
        }
    }

    #[test]
    fn shadow_fades_to_transparent_before_the_layer_ends() {
        let card = Card {
            palette: Palette::resolve(&Default::default(), false),
            width: 252,
            height: 46,
            scale: 1.,
            expanded: false,
        };
        let alpha = |y| card.shadow(126, card.height + y) >> 24;
        assert!(alpha(-2) <= 18);
        assert!(alpha(-3) >= alpha(-2) && alpha(-2) >= alpha(-1) && alpha(-1) >= alpha(0));
        assert!(alpha(0) > alpha(3) && alpha(3) > alpha(9));
        assert!(alpha(9) > 0);
        assert_eq!(alpha(15), 0);
        assert_eq!(alpha(17), 0);
    }
}
