//! The dock's model: items, resting layout, the magnification spring and the
//! hover state (plan-linux.md §7.2). Pure data — the compositor loop feeds it
//! pointer events and frame ticks, the renderer reads it; both the live dock
//! and `--snapshot` share it.

use muelle_core::{
    layout::{ItemKind, Layout, Metrics, Rect, layout},
    magnify::{Magnified, Magnifier, magnify},
    spring::Spring,
};
use muelle_xdg::desktop_entry::DesktopEntry;

/// Angular frequency of the magnification spring (rad/s).
const SPRING_OMEGA: f32 = 30.0;

/// One dock item: a pinned desktop entry.
#[derive(Clone, Debug)]
pub struct DockItem {
    pub id: String,
    pub name: String,
    /// The entry's `Icon=` value, falling back to its id.
    pub icon: String,
}

impl DockItem {
    #[must_use]
    pub fn from_entry(entry: &DesktopEntry) -> Self {
        Self {
            id: entry.id.clone(),
            name: entry.name.clone(),
            icon: entry
                .icon
                .clone()
                .filter(|icon| !icon.trim().is_empty())
                .unwrap_or_else(|| entry.id.clone()),
        }
    }
}

/// The dock model shared by every output.
pub struct Scene {
    pub items: Vec<DockItem>,
    metrics: Metrics,
    layout: Layout,
    magnifier: Magnifier,
    magnify_enabled: bool,
    /// 0 = resting, 1 = full magnification; animated on enter and leave.
    amount: Spring,
    /// Cursor x relative to the resting dock's left edge, logical pixels.
    cursor: Option<f32>,
    /// Surface size in logical pixels, including the magnification room.
    surface_width: f32,
    surface_height: f32,
}

impl Scene {
    /// Builds the scene from the pinned entries and the config's sizing.
    #[must_use]
    pub fn new(
        items: Vec<DockItem>,
        icon_size: u32,
        magnify_enabled: bool,
        magnified_size: u32,
    ) -> Self {
        let icon = icon_size.max(1) as f32;
        let metrics = Metrics {
            icon,
            ..Metrics::DEFAULT
        };
        let layout = layout(
            &items.iter().map(|_| ItemKind::Icon).collect::<Vec<_>>(),
            &metrics,
        );
        let max_scale = if magnify_enabled {
            (magnified_size.max(icon_size) as f32) / icon
        } else {
            1.0
        };
        let magnifier = Magnifier {
            // The Windows dock's falloff reaches about four icon widths.
            range: icon * 4.4,
            max_scale,
        };
        let growth = magnifier.max_growth();
        let vertical = (max_scale - 1.0) * icon;
        let surface_width = layout.width + growth;
        let surface_height = layout.height + vertical;
        Self {
            items,
            metrics,
            layout,
            magnifier,
            magnify_enabled,
            amount: Spring::at(0.0, SPRING_OMEGA),
            cursor: None,
            surface_width,
            surface_height,
        }
    }

    #[must_use]
    pub fn surface_size(&self) -> (f32, f32) {
        (self.surface_width, self.surface_height)
    }

    /// Resting glass height in logical pixels; the exclusive zone reserves
    /// exactly this, so magnified icons may pop over windows.
    #[must_use]
    pub fn rest_height(&self) -> f32 {
        self.layout.height
    }

    /// Logical resting metrics (icon side, gap) for the renderer.
    #[must_use]
    pub fn metrics(&self) -> Metrics {
        self.metrics
    }

    /// Pointer moved to surface-local logical `x` (already divided by scale).
    pub fn pointer_motion(&mut self, x: f32) {
        self.cursor = Some(x);
        if self.magnify_enabled {
            self.amount.target = 1.0;
        }
    }

    /// Pointer left the dock.
    pub fn pointer_leave(&mut self) {
        self.cursor = None;
        self.amount.target = 0.0;
    }

    /// Advances the spring; returns whether more frames are needed.
    pub fn step(&mut self, dt: f32) -> bool {
        self.amount.step(dt.clamp(0.0, 0.1));
        !self.amount.is_settled()
    }

    /// Whether the magnification is still moving.
    #[must_use]
    pub fn animating(&self) -> bool {
        !self.amount.is_settled()
    }

    /// The current magnified geometry, or the resting layout when idle.
    #[must_use]
    pub fn magnified(&self) -> Magnified {
        magnify(
            &self.layout,
            self.cursor.unwrap_or(-10_000.0),
            self.amount.value,
            &self.magnifier,
        )
    }

    /// Index of the item under surface-local logical `x`, if any.
    #[must_use]
    pub fn icon_at(&self, x: f32) -> Option<usize> {
        self.magnified().icon_at(&self.layout, x, self.metrics.gap)
    }

    /// Icon rects for drawing, in surface-local logical pixels.
    #[must_use]
    pub fn icon_rects(&self) -> Vec<Rect> {
        self.magnified()
            .rects
            .iter()
            .zip(&self.layout.slots)
            .filter(|(_, slot)| slot.kind == ItemKind::Icon)
            .map(|(rect, _)| *rect)
            .collect()
    }
}

#[cfg(test)]
// Tests unwrap deliberately: the fixture parses one inline entry.
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn entry(id: &str) -> DesktopEntry {
        muelle_xdg::desktop_entry::parse_text(
            &format!("[Desktop Entry]\nType=Application\nName={id}\nExec=/bin/true\n"),
            None,
        )
        .unwrap()
    }

    fn scene(count: usize) -> Scene {
        let items: Vec<DockItem> = (0..count)
            .map(|i| DockItem::from_entry(&entry(&format!("app{i}"))))
            .collect();
        Scene::new(items, 48, true, 64)
    }

    #[test]
    fn resting_scene_has_no_magnification() {
        let scene = scene(3);
        let resting = scene.magnified();
        assert_eq!(resting.left, 0.0);
        for (rect, slot) in resting.rects.iter().zip(&scene.layout.slots) {
            assert_eq!(rect, &slot.rect);
        }
    }

    #[test]
    fn hover_grows_the_icon_under_the_cursor() {
        let mut scene = scene(3);
        scene.pointer_motion(24.0); // centre of the first icon
        scene.amount.value = 1.0;
        scene.amount.velocity = 0.0;
        let hovered = scene.icon_at(24.0);
        assert_eq!(hovered, Some(0));
        let rects = scene.icon_rects();
        assert!(rects[0].width > scene.metrics.icon);
    }

    #[test]
    fn leave_settles_back_to_rest() {
        let mut scene = scene(2);
        scene.pointer_motion(24.0);
        for _ in 0..240 {
            scene.step(1.0 / 60.0);
        }
        scene.pointer_leave();
        for _ in 0..240 {
            scene.step(1.0 / 60.0);
        }
        assert!(!scene.animating());
        assert_eq!(scene.magnified().left, 0.0);
    }

    #[test]
    fn magnification_off_never_grows() {
        let items = vec![DockItem::from_entry(&entry("a"))];
        let mut scene = Scene::new(items, 48, false, 64);
        scene.pointer_motion(24.0);
        scene.step(1.0 / 60.0);
        assert_eq!(scene.amount.value, 0.0);
    }
}
