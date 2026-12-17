use super::*;
pub(super) fn number(v: &V) -> Result<f64, String> {
    v.as_f64()
        .filter(|n| n.is_finite() && n.abs() < 100000.)
        .ok_or("invalid coordinate".into())
}
pub(super) fn geometry(s: &V, region: bool) -> Result<usize, String> {
    let ratio = s["unit"] == "ratio";
    if !s["unit"].is_null() && !ratio && s["unit"] != "px" {
        return Err("invalid unit".into());
    }
    let limit = if ratio { 1. } else { 100000. };
    match s["type"].as_str() {
        Some("rect" | "ellipse" | "roundedRect") => {
            if s["type"] == "roundedRect" && !(0.0..=limit).contains(&number(&s["radius"])?) {
                return Err("invalid radius".into());
            }
            if region {
                for (a, b) in [("x", "width"), ("y", "height")] {
                    let x = number(&s[a])?;
                    let width = number(&s[b])?;
                    if x < 0. || width <= 0. || x + width > limit {
                        return Err("invalid region".into());
                    }
                }
            }
            Ok(4)
        }
        Some("polygon") => {
            let points = s["points"]
                .as_array()
                .filter(|a| (3..=512).contains(&a.len()))
                .ok_or("invalid polygon")?;
            let mut xy = vec![];
            for p in points {
                let x = number(&p["x"])?;
                let y = number(&p["y"])?;
                if x < 0. || y < 0. || x > limit || y > limit || xy.contains(&(x, y)) {
                    return Err("invalid point".into());
                }
                xy.push((x, y))
            }
            let n = xy.len();
            let mut area = 0.;
            let cross = |(x, y): (f64, f64), (u, v): (f64, f64), (a, b): (f64, f64)| {
                (u - x) * (b - y) - (v - y) * (a - x)
            };
            for i in 0..n {
                let a = xy[i];
                let b = xy[(i + 1) % n];
                area += a.0 * b.1 - b.0 * a.1;
                for j in i + 2..n {
                    if i == 0 && j == n - 1 {
                        continue;
                    }
                    let c = xy[j];
                    let d = xy[(j + 1) % n];
                    if cross(a, b, c) * cross(a, b, d) <= 0.
                        && cross(c, d, a) * cross(c, d, b) <= 0.
                    {
                        return Err("polygon intersects itself".into());
                    }
                }
            }
            if area.abs() < 1e-8 {
                return Err("empty polygon".into());
            }
            Ok(n)
        }
        _ => Err("invalid shape".into()),
    }
}
pub(super) fn hit(v: &V) -> Result<(), String> {
    match v["mode"].as_str() {
        Some("normal" | "passthrough") => Ok(()),
        Some("regions") => {
            let r = v["regions"]
                .as_array()
                .filter(|a| (1..=64).contains(&a.len()))
                .ok_or("invalid regions")?;
            let mut count = 0;
            for s in r {
                count += geometry(s, true)?;
            }
            if count > 512 {
                return Err("too many points".into());
            }
            Ok(())
        }
        _ => Err("invalid hitTest".into()),
    }
}
#[cfg(windows)]
pub(super) mod native {
    use super::*;
    use windows::Win32::{Foundation::POINT, Graphics::Gdi::*, UI::WindowsAndMessaging::*};
    pub fn opacity(w: &Web, value: f64, owned: bool) -> Result<bool, String> {
        let hwnd = windows::Win32::Foundation::HWND(w.hwnd().map_err(error)?.0);
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let bit = WS_EX_LAYERED.0 as i32;
            if value == 1. && owned {
                SetWindowLongW(hwnd, GWL_EXSTYLE, style & !bit);
                return Ok(false);
            }
            if value == 1. && style & bit == 0 {
                return Ok(false);
            }
            let add = style & bit == 0;
            if add {
                SetWindowLongW(hwnd, GWL_EXSTYLE, style | bit);
            }
            if let Err(e) = SetLayeredWindowAttributes(
                hwnd,
                Default::default(),
                (value * 255.).round() as u8,
                LWA_ALPHA,
            ) {
                if add {
                    SetWindowLongW(hwnd, GWL_EXSTYLE, style);
                }
                return Err(error(e));
            }
            Ok(owned || add)
        }
    }
    pub fn shape(w: &Web, s: &V) -> Result<(), String> {
        let hwnd = windows::Win32::Foundation::HWND(w.hwnd().map_err(error)?.0);
        let size = w.inner_size().map_err(error)?;
        let scale = w.scale_factor().map_err(error)?;
        let (a, b) = (size.width as i32, size.height as i32);
        if a == 0 || b == 0 {
            return Ok(());
        }
        let ratio = s["unit"] == "ratio";
        let cv = |v: &V, k: i32| {
            (v.as_f64().unwrap_or_default() * if ratio { k as f64 } else { scale }).round() as i32
        };
        unsafe {
            let region = if w.is_maximized().unwrap_or(false) {
                None
            } else {
                match s["type"].as_str() {
                    Some("ellipse") => Some(CreateEllipticRgn(0, 0, a, b)),
                    Some("roundedRect") => {
                        let r = 2 * cv(&s["radius"], a.min(b));
                        Some(CreateRoundRectRgn(0, 0, a + 1, b + 1, r, r))
                    }
                    Some("polygon") => {
                        let pts: Vec<_> = s["points"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|p| POINT {
                                x: cv(&p["x"], a),
                                y: cv(&p["y"], b),
                            })
                            .collect();
                        Some(CreatePolygonRgn(&pts, WINDING))
                    }
                    _ => None,
                }
            };
            if let Some(r) = region {
                let mut bounds = Default::default();
                if r.is_invalid()
                    || GetRgnBox(r, &mut bounds).0 <= 1
                    || bounds.left >= a
                    || bounds.top >= b
                {
                    let _ = DeleteObject(r.into());
                    return Err("empty shape".into());
                }
            }
            if SetWindowRgn(hwnd, region, true) == 0 {
                if let Some(r) = region {
                    let _ = DeleteObject(r.into());
                }
                return Err("cannot set window region".into());
            }
            Ok(())
        }
    }
}
#[cfg(not(windows))]
pub(super) mod native {
    use super::*;
    pub fn shape(_: &Web, _: &V) -> Result<(), String> {
        Err("unsupported".into())
    }
    pub fn opacity(_: &Web, _: f64, _: bool) -> Result<bool, String> {
        Err("unsupported".into())
    }
}
pub(super) fn backdrop(w: &Web, name: &str) -> Result<(), String> {
    use tauri::window::{Effect, EffectsBuilder};
    #[cfg(windows)]
    if name == "mica" && windows_version::OsVersion::current().build < 22000 {
        return Err("Mica requires Windows 11".into());
    }
    let effect = match name {
        "none" => None,
        "mica" => Some(Effect::Mica),
        "acrylic" => Some(Effect::Acrylic),
        "blur" => Some(Effect::Blur),
        _ => return Err("invalid backdrop".into()),
    };
    w.set_effects(effect.map(|e| EffectsBuilder::new().effect(e).build()))
        .map_err(error)
}
pub(super) fn region_enabled() -> bool {
    cfg!(windows)
}
// Input regions are measured in client coordinates. Native clipping already excludes
// points outside the outline. Keep the last input mode throughout a captured drag.
pub(super) fn contains(s: &V, x: f64, y: f64, width: f64, height: f64) -> bool {
    let (x, y) = if s["unit"] == "ratio" {
        (x / width, y / height)
    } else {
        (x, y)
    };
    let num = |k: &str| s[k].as_f64().unwrap_or_default();
    if s["type"] == "polygon" {
        let Some(points) = s["points"].as_array() else {
            return false;
        };
        let mut inside = false;
        for i in 0..points.len() {
            let p = &points[i];
            let q = &points[(i + 1) % points.len()];
            let (a, b, c, d) = (
                p["x"].as_f64().unwrap(),
                p["y"].as_f64().unwrap(),
                q["x"].as_f64().unwrap(),
                q["y"].as_f64().unwrap(),
            );
            if (b > y) != (d > y) && x < (c - a) * (y - b) / (d - b) + a {
                inside = !inside
            }
        }
        return inside;
    }
    let (dx, dy, a, b) = (x - num("x"), y - num("y"), num("width"), num("height"));
    if dx < 0. || dy < 0. || dx >= a || dy >= b {
        return false;
    }
    if s["type"] == "ellipse" {
        return (2. * dx / a - 1.).powi(2) + (2. * dy / b - 1.).powi(2) <= 1.;
    }
    if s["type"] == "roundedRect" {
        let r = num("radius").min(a / 2.).min(b / 2.);
        return (dx - dx.clamp(r, a - r)).powi(2) + (dy - dy.clamp(r, b - r)).powi(2) <= r * r;
    }
    true
}
pub(super) fn track_regions(w: Web, generation: u64, regions: V) {
    tauri::async_runtime::spawn(async move {
        let mut last = None;
        loop {
            tokio::time::sleep(Duration::from_millis(12)).await;
            let active = desktop(w.app_handle())
                .windows
                .lock()
                .unwrap()
                .get(w.label())
                .filter(|p| p.tracking == generation)
                .map(|p| p.opacity);
            let Some(opacity) = active else { break };
            if opacity == 0. || !w.is_visible().unwrap_or(false) {
                last = None;
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            #[cfg(windows)]
            if unsafe {
                [1, 2, 4]
                    .iter()
                    .any(|k| windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(*k) < 0)
            } {
                continue;
            }
            let (Ok(pos), Ok(origin), Ok(size), Ok(scale)) = (
                w.cursor_position(),
                w.inner_position(),
                w.inner_size(),
                w.scale_factor(),
            ) else {
                continue;
            };
            let (x, y) = (
                (pos.x - origin.x as f64) / scale,
                (pos.y - origin.y as f64) / scale,
            );
            let ignore = !regions.as_array().unwrap().iter().any(|s| {
                contains(
                    s,
                    x,
                    y,
                    size.width as f64 / scale,
                    size.height as f64 / scale,
                )
            });
            if last != Some((ignore, opacity)) {
                let target = w.clone();
                let _ = w.run_on_main_thread(move || {
                    if let Some(p) =
                        get(&target).filter(|p| p.tracking == generation && p.opacity > 0.)
                    {
                        let _ = target.set_ignore_cursor_events(ignore);
                        if !ignore && p.opacity < 1. {
                            let _ = native::opacity(&target, p.opacity, p.layered);
                        }
                    }
                });
                last = Some((ignore, opacity))
            }
        }
    });
}
