//! Icon loading: resolve the entry's `Icon=` through the theme chain
//! (muelle-xdg), decode SVG with resvg and PNG with tiny-skia, and cache the
//! result per (spec, size) so animation frames never re-decode (plan-linux.md
//! §5.5, §7.2).

use std::{collections::HashMap, fs, sync::Arc};

use muelle_xdg::icon_theme::{self, IconFile, IconTheme};
use tiny_skia::Pixmap;

/// Decoded icons, keyed by (icon spec, requested size).
pub struct IconCache {
    theme: IconTheme,
    cache: HashMap<(String, u32), Arc<Option<Pixmap>>>,
}

impl IconCache {
    /// Builds the cache from the desktop's current icon theme.
    #[must_use]
    pub fn new() -> Self {
        Self {
            theme: icon_theme::current(None),
            cache: HashMap::new(),
        }
    }

    /// The decoded icon for `spec` at `size`, decoding and caching on miss.
    /// `None` (also cached) when the spec cannot be resolved or decoded.
    pub fn get(&mut self, spec: &str, size: u32) -> Option<Arc<Option<Pixmap>>> {
        let key = (spec.to_owned(), size);
        if let Some(hit) = self.cache.get(&key) {
            return Some(Arc::clone(hit));
        }
        let decoded = Arc::new(self.decode(spec, size));
        self.cache.insert(key, Arc::clone(&decoded));
        Some(decoded)
    }

    fn decode(&self, spec: &str, size: u32) -> Option<Pixmap> {
        let file = self.theme.resolve(spec, size)?;
        if !file.decodable() {
            return None;
        }
        let bytes = fs::read(file.path()).ok()?;
        match file {
            IconFile::Svg(_) => svg_to_pixmap(&bytes, size),
            IconFile::Png(_) => Pixmap::decode_png(&bytes).ok(),
            IconFile::Xpm(_) => None,
        }
    }
}

/// Renders an SVG into a `size`×`size` pixmap, centred with contain fit.
fn svg_to_pixmap(bytes: &[u8], size: u32) -> Option<Pixmap> {
    let options = resvg::usvg::Options::default();
    let tree = resvg::usvg::Tree::from_data(bytes, &options).ok()?;
    let view = tree.size();
    let width = f64::from(view.width()).max(1.0);
    let height = f64::from(view.height()).max(1.0);
    let scale = (f64::from(size) / width).min(f64::from(size) / height);
    let dx = (f64::from(size) - width * scale) / 2.0;
    let dy = (f64::from(size) - height * scale) / 2.0;
    let transform =
        tiny_skia::Transform::from_row(scale as f32, 0.0, 0.0, scale as f32, dx as f32, dy as f32);
    let mut pixmap = Pixmap::new(size, size)?;
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    Some(pixmap)
}
