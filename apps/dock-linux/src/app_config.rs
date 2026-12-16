//! The dock's view of `muelle-config`: pins, sizing and magnification, plus
//! the first-run seed that fills an empty pin list from the installed
//! applications (plan-linux.md §7.2, Phase 2).
//!
//! Deviations recorded in plan-linux.md §20:
//! - Only the `Bottom` position is honoured; `Left`/`Right` fall back to it
//!   with a log line until the side-anchored layout lands (Phase 3).
//! - The seed is memory-only: it is never written back to the config file.

use muelle_config::{Config, DockPosition};
use muelle_xdg::{desktop_entry::DesktopEntry, matcher::DesktopIndex};

/// Apps to seed when the config has no pins yet, in preference order. Ids
/// that are not installed are skipped, so one list serves every distro.
const SEED_CANDIDATES: &[&str] = &[
    "org.gnome.Nautilus",
    "firefox",
    "firefox_firefox",
    "org.mozilla.firefox",
    "chromium",
    "chromium-browser",
    "google-chrome",
    "org.gnome.TextEditor",
    "org.gnome.Terminal",
    "org.gnome.Settings",
    "gnome-control-center",
    "org.gnome.SystemMonitor",
    "org.gnome.FileRoller",
    "file-roller",
    "org.gnome.Evince",
    "evince",
    "thunar",
    "org.xfce.Thunar",
    "nemo",
    "dolphin",
    "org.kde.dolphin",
    "konsole",
    "org.kde.konsole",
    "code",
    "codium",
    "spotify",
    "vlc",
    "org.videolan.VLC",
    "gimp",
    "org.gimp.GIMP",
    "inkscape",
    "org.inkscape.Inkscape",
    "blender",
    "org.blender.Blender",
    "steam",
];

/// How many seeded pins the dock shows on a first run.
const SEED_LIMIT: usize = 10;

/// Everything the scene needs, resolved once at startup.
pub struct AppConfig {
    /// Resolved desktop entries in dock order.
    pub items: Vec<DesktopEntry>,
    pub icon_size: u32,
    pub magnification: bool,
    pub magnified_size: u32,
    /// `true` for the dark glass; Phase 2 uses dark until the portal theme
    /// detection lands (plan-linux.md §20).
    pub dark: bool,
}

impl AppConfig {
    /// Loads the config, seeds pins on a first run and drops everything the
    /// Phase 2 scene does not use yet.
    #[must_use]
    pub fn load() -> Self {
        let loaded = muelle_config::load(&muelle_config::default_path())
            .ok()
            .flatten()
            .map(Config::sanitized);
        let index = DesktopIndex::scan_system();
        let pinned: Vec<String> = loaded
            .as_ref()
            .map_or_else(Vec::new, |config| config.pinned.clone());
        let ids = if pinned.is_empty() {
            seed_ids(&index)
        } else {
            pinned
        };
        let items: Vec<DesktopEntry> = ids
            .iter()
            .filter_map(|id| index.by_id(id))
            .filter(|entry| !entry.hidden && !entry.no_display)
            .cloned()
            .collect();
        let position = loaded.as_ref().map_or(DockPosition::Bottom, |config| {
            config.dock_position_for(None)
        });
        if position != DockPosition::Bottom {
            crate::log_msg!(
                "WARN",
                "dock position {position:?} is not supported yet; using Bottom"
            );
        }
        let (icon_size, magnification, magnified_size) =
            loaded.as_ref().map_or((48, true, 64), |config| {
                (
                    config.effective_icon_size(),
                    config.magnification,
                    config.magnified_size,
                )
            });
        Self {
            items,
            icon_size,
            magnification,
            magnified_size,
            dark: true,
        }
    }
}

/// First-run seed: the candidate list restricted to installed apps.
fn seed_ids(index: &DesktopIndex) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut ids = Vec::new();
    for candidate in SEED_CANDIDATES {
        if seen.insert(*candidate) && index.by_id(candidate).is_some() {
            ids.push((*candidate).to_owned());
        }
        if ids.len() >= SEED_LIMIT {
            break;
        }
    }
    if !ids.is_empty() {
        crate::log_msg!("INFO", "seeded {} pins from installed apps", ids.len());
    }
    ids
}
