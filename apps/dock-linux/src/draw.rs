//! Scene rendering with tiny-skia: the glass rounded rect, the separator and
//! nearest-neighbour icon blits (plan-linux.md §7.2). Pure function of the
//! scene, the icon cache and the scale — `--snapshot` and the live dock share
//! it.
//!
//! Pixels are premultiplied RGBA, which is exactly `wl_shm`'s `abgr8888`
//! memory layout, so the frame goes to the pool unswizzled.

use tiny_skia::{Color, PathBuilder, Pixmap, Rect, Transform};

use crate::{icons::IconCache, scene::Scene};

/// Glass colours: dark until the portal theme detection lands (Phase 3).
#[must_use]
#[allow(clippy::unwrap_used)] // the constant colours are always in range
pub fn palette(dark: bool) -> (Color, Color) {
    let glass = if dark {
        Color::from_rgba(30.0 / 255.0, 30.0 / 255.0, 35.0 / 255.0, 0.72).unwrap()
    } else {
        Color::from_rgba(250.0 / 255.0, 250.0 / 255.0, 252.0 / 255.0, 0.72).unwrap()
    };
    let border = Color::from_rgba(1.0, 1.0, 1.0, 0.18).unwrap();
    (glass, border)
}

/// Renders the whole dock surface into a physical-pixel pixmap.
#[must_use]
#[allow(clippy::unwrap_used)] // width/height are clamped to >= 1 px
pub fn render(scene: &Scene, icons: &mut IconCache, scale: f32, dark: bool) -> Pixmap {
    let (surface_w, surface_h) = scene.surface_size();
    let width = (surface_w * scale).ceil().max(1.0) as u32;
    let height = (surface_h * scale).ceil().max(1.0) as u32;
    let mut pixmap = match Pixmap::new(width, height) {
        Some(pixmap) => pixmap,
        None => return Pixmap::new(1, 1).unwrap(),
    };
    pixmap.fill(Color::TRANSPARENT);

    let magnified = scene.magnified();
    let metrics = scene.metrics();
    let (glass, border) = palette(dark);

    // Glass: bottom-anchored rounded rect spanning the magnified strip.
    let glass_h = (metrics.icon + metrics.padding * 2.0) * scale;
    // The surface carries magnification headroom above the resting strip;
    // glass and icons share the strip's bottom-anchored offset.
    let glass_y = height as f32 - scene.rest_height() * scale;
    let left = (magnified.left.max(0.0) * scale).round();
    let right = ((magnified.right * scale).min(width as f32)).round();
    let radius = (glass_h * 0.25).min(24.0 * scale);
    if right > left {
        let rect = Rect::from_xywh(left, glass_y, right - left, glass_h);
        if let Some(rect) = rect
            && let Some(path) = rounded_rect_path(rect, radius)
        {
            let paint = tiny_skia::Paint {
                shader: tiny_skia::Shader::SolidColor(glass),
                ..tiny_skia::Paint::default()
            };
            pixmap.fill_path(
                &path,
                &paint,
                tiny_skia::FillRule::Winding,
                Transform::identity(),
                None,
            );
            let stroke = tiny_skia::Paint {
                shader: tiny_skia::Shader::SolidColor(border),
                ..tiny_skia::Paint::default()
            };
            let stroke_width = tiny_skia::Stroke::default();
            pixmap.stroke_path(&path, &stroke, &stroke_width, Transform::identity(), None);
        }
    }

    // Icons, bottom-aligned inside their magnified rects.
    let icon_px = (metrics.icon * scale).round().max(1.0) as u32;
    let rects = scene.icon_rects();
    let items = &scene.items;
    for (index, rect) in rects.iter().enumerate() {
        let Some(item) = items.get(index) else {
            continue;
        };
        let Some(icon) = icons.get(&item.icon, icon_px) else {
            continue;
        };
        let Some(icon) = icon.as_ref() else { continue };
        let x = rect.x * scale;
        let y = rect.y * scale + glass_y;
        let w = rect.width * scale;
        let h = rect.height * scale;
        draw_scaled(&mut pixmap, icon, x, y, w, h);
    }
    pixmap
}

/// A rounded rectangle as a cubic-Bézier path (k = 0.5523 per corner).
fn rounded_rect_path(rect: Rect, radius: f32) -> Option<tiny_skia::Path> {
    let r = radius.min(rect.width() / 2.0).min(rect.height() / 2.0);
    if r <= 0.0 {
        return Some(PathBuilder::from_rect(rect));
    }
    let k = r * 0.5523;
    let (x, y, w, h) = (rect.x(), rect.y(), rect.width(), rect.height());
    let mut path = PathBuilder::new();
    path.move_to(x + r, y);
    path.line_to(x + w - r, y);
    path.cubic_to(x + w - r + k, y, x + w, y + r - k, x + w, y + r);
    path.line_to(x + w, y + h - r);
    path.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    path.line_to(x + r, y + h);
    path.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    path.line_to(x, y + r);
    path.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    path.close();
    path.finish()
}

/// Nearest-neighbour blit of `src` into `dst` at the float rect, clipped.
fn draw_scaled(dst: &mut Pixmap, src: &Pixmap, x: f32, y: f32, w: f32, h: f32) {
    let (dst_w, dst_h) = (dst.width() as i64, dst.height() as i64);
    let (src_w, src_h) = (src.width() as i64, src.height() as i64);
    if src_w == 0 || src_h == 0 || w <= 0.0 || h <= 0.0 {
        return;
    }
    let origin_x = x.floor().max(0.0);
    let origin_y = y.floor().max(0.0);
    let start_x = origin_x as i64;
    let start_y = origin_y as i64;
    let end_x = (x + w).ceil().min(dst_w as f32) as i64;
    let end_y = (y + h).ceil().min(dst_h as f32) as i64;
    let span_w = (end_x - start_x).max(0) as u32;
    let span_h = (end_y - start_y).max(0) as u32;
    if span_w == 0 || span_h == 0 {
        return;
    }
    let src_pixels = src.pixels();
    let dst_pixels = dst.pixels_mut();
    for row in 0..span_h {
        let py = start_y + i64::from(row);
        let sy = ((py as f64 - origin_y as f64) * src_h as f64 / h as f64)
            .floor()
            .clamp(0.0, src_h as f64 - 1.0) as usize;
        for col in 0..span_w {
            let px = start_x + i64::from(col);
            let sx = ((px as f64 - origin_x as f64) * src_w as f64 / w as f64)
                .floor()
                .clamp(0.0, src_w as f64 - 1.0) as usize;
            let dst_index = py as usize * dst_w as usize + px as usize;
            if let Some(&pixel) = src_pixels.get(sy * src_w as usize + sx)
                && let Some(slot) = dst_pixels.get_mut(dst_index)
            {
                *slot = pixel;
            }
        }
    }
}

#[cfg(test)]
// Tests unwrap deliberately: fixtures and pixmaps are constructed inline.
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::scene::DockItem;
    use muelle_xdg::desktop_entry;

    fn scene(count: usize) -> Scene {
        let items: Vec<DockItem> = (0..count)
            .map(|i| {
                DockItem::from_entry(
                    &desktop_entry::parse_text(
                        &format!("[Desktop Entry]\nType=Application\nName=n{i}\n"),
                        None,
                    )
                    .unwrap(),
                )
            })
            .collect();
        Scene::new(items, 48, true, 64)
    }

    #[test]
    fn renders_the_glass_and_icons() {
        let mut icons = IconCache::new();
        let scene = scene(3);
        let pixmap = render(&scene, &mut icons, 2.0, true);
        let (w, h) = scene.surface_size();
        assert_eq!(pixmap.width(), (w * 2.0).ceil() as u32);
        assert_eq!(pixmap.height(), (h * 2.0).ceil() as u32);
        // The glass covers the bottom strip: some pixel there is non-transparent.
        let bottom_mid = pixmap
            .pixel(pixmap.width() / 2, pixmap.height() - 1)
            .unwrap();
        assert!(bottom_mid != tiny_skia::PremultipliedColorU8::TRANSPARENT);
    }

    #[test]
    fn rounded_rect_path_closes() {
        let rect = Rect::from_xywh(0.0, 0.0, 40.0, 20.0).unwrap();
        let path = rounded_rect_path(rect, 6.0).unwrap();
        assert!(path.bounds().width() > 30.0);
    }

    #[test]
    fn scaled_blit_clips_and_fills() {
        let mut src = Pixmap::new(2, 2).unwrap();
        for px in src.pixels_mut() {
            *px = tiny_skia::PremultipliedColorU8::from_rgba(10, 20, 30, 255).unwrap();
        }
        let mut dst = Pixmap::new(4, 4).unwrap();
        draw_scaled(&mut dst, &src, 2.0, 2.0, 4.0, 4.0);
        assert!(dst.pixel(3, 3).unwrap() != tiny_skia::PremultipliedColorU8::TRANSPARENT);
        // Out of bounds destination is a no-op, not a panic.
        draw_scaled(&mut dst, &src, 100.0, 100.0, 4.0, 4.0);
    }
}
