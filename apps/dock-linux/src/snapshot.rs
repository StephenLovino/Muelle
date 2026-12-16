//! `muelle-linux --snapshot <path> [--scale N]`: render the dock headlessly
//! to a PNG. Useful on compositors without layer-shell (GNOME/Mutter) and in
//! CI, where no display exists (plan-linux.md §7.2).

use std::{error::Error, path::Path};

use crate::{app_config::AppConfig, draw, icons::IconCache, scene::Scene};

/// Renders the configured dock and writes it to `path`.
///
/// # Errors
/// When the PNG cannot be written.
pub fn run(path: &Path, scale: u32) -> Result<(), Box<dyn Error>> {
    let config = AppConfig::load();
    let items: Vec<_> = config
        .items
        .iter()
        .map(crate::scene::DockItem::from_entry)
        .collect();
    let scene = Scene::new(
        items,
        config.icon_size,
        config.magnification,
        config.magnified_size,
    );
    let mut icons = IconCache::new();
    let pixmap = draw::render(&scene, &mut icons, scale as f32, config.dark);
    pixmap.save_png(path)?;
    crate::log_msg!(
        "INFO",
        "snapshot: {} icons at scale {scale} -> {}",
        scene.items.len(),
        path.display()
    );
    Ok(())
}
