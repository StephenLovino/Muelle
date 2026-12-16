//! Icon Theme Specification lookup: resolve an icon name to a file through
//! the current theme and its `Inherits` chain, ending at `hicolor`, plus the
//! `/usr/share/pixmaps` fallback (plan-linux.md §5.5).

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::base_dirs;

/// One theme folder that takes part in the lookup chain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThemeDir {
    pub name: String,
    pub path: PathBuf,
    /// Size folders the theme provides, e.g. `48x48`, `scalable`.
    pub sizes: Vec<String>,
}

/// The icon theme chain of the current desktop, ready to search.
#[derive(Clone, Debug)]
pub struct IconTheme {
    chain: Vec<ThemeDir>,
    pixmaps: Vec<PathBuf>,
}

/// An icon file found by the lookup.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IconFile {
    Svg(PathBuf),
    Png(PathBuf),
    /// XPM exists in old themes; Muelle does not decode it, so it is
    /// reported but callers should treat it as unusable.
    Xpm(PathBuf),
}

impl IconFile {
    #[must_use]
    pub fn path(&self) -> &Path {
        match self {
            Self::Svg(path) | Self::Png(path) | Self::Xpm(path) => path,
        }
    }

    /// Whether the rasterizers Muelle uses (resvg, png) can decode it.
    #[must_use]
    pub fn decodable(&self) -> bool {
        !matches!(self, Self::Xpm(_))
    }
}

/// Builds the theme chain for the desktop's current theme (or `None` to
/// detect it), following `Inherits` and ending at `hicolor`.
#[must_use]
pub fn current(theme: Option<&str>) -> IconTheme {
    let name = theme
        .map(str::to_owned)
        .or_else(current_theme_name)
        .unwrap_or_else(|| "Adwaita".to_owned());
    build(&base_dirs::icon_search_dirs(), &name)
}

/// Builds the theme chain for `name` within `search` folders, following
/// `Inherits` and ending at `hicolor`. Tests point this at fixture themes.
#[must_use]
pub fn build(search: &[PathBuf], name: &str) -> IconTheme {
    let mut chain: Vec<ThemeDir> = Vec::new();
    let mut queue = vec![name.to_owned()];
    while let Some(theme_name) = queue.first().cloned() {
        queue.remove(0);
        // Every search root carrying the theme joins the chain; lookup order
        // then prefers earlier roots, so a user folder shadows the system one.
        for root in search {
            let path = root.join(&theme_name);
            if !path.is_dir() || chain.iter().any(|dir| dir.path == path) {
                continue;
            }
            let inherits = index_inherits(&path);
            let sizes = index_sizes(&path);
            chain.push(ThemeDir {
                name: theme_name.clone(),
                path,
                sizes,
            });
            queue.extend(inherits);
        }
    }
    // hicolor is the specification's last resort: append any root that the
    // Inherits chain did not already reach.
    for root in search {
        let path = root.join("hicolor");
        if path.is_dir() && !chain.iter().any(|dir| dir.path == path) {
            let sizes = index_sizes(&path);
            chain.push(ThemeDir {
                name: "hicolor".to_owned(),
                path,
                sizes,
            });
        }
    }
    IconTheme {
        chain,
        pixmaps: base_dirs::pixmaps_dirs(),
    }
}

impl IconTheme {
    /// Resolves an icon name to a file. `size` is the desired side in
    /// device pixels; the spec prefers the exact size, then the next larger,
    /// then the next smaller, and `scalable` last.
    #[must_use]
    pub fn lookup(&self, name: &str, size: u32) -> Option<IconFile> {
        if name.is_empty() {
            return None;
        }
        // Special names the specification reserves (Icon Theme Spec §"Special
        // names"): map the user ones to their theme equivalents.
        let name = match name {
            "user-desktop" => "desktop",
            other => other,
        };
        for theme in &self.chain {
            for size_dir in ordered_sizes(&theme.sizes, size) {
                // `Directories=` entries are either bare size folders (the
                // fixture layout) or `size/context` paths (what shipped themes
                // like Zorin write); the latter are already complete.
                let base = theme.path.join(&size_dir);
                let dirs: Vec<PathBuf> = if size_dir.contains('/') {
                    vec![base]
                } else {
                    CONTEXTS.iter().map(|ctx| base.join(ctx)).collect()
                };
                for dir in dirs {
                    if let Some(file) = candidates(&dir, name) {
                        return Some(file);
                    }
                }
            }
        }
        // Pixmaps hold application icons without a theme (spec §"pixmaps").
        for dir in &self.pixmaps {
            if let Some(file) = candidates(dir, name) {
                return Some(file);
            }
        }
        None
    }

    /// Resolves the `Icon=` value of a desktop entry: an absolute path, a
    /// `file://` URI, a theme name, or a reserved name.
    #[must_use]
    pub fn resolve(&self, spec: &str, size: u32) -> Option<IconFile> {
        let spec = spec.trim();
        if spec.is_empty() {
            return None;
        }
        if let Some(uri) = spec.strip_prefix("file://") {
            return direct(Path::new(uri));
        }
        if spec.starts_with('/') {
            return direct(Path::new(spec));
        }
        self.lookup(spec, size)
    }
}

/// Context subdirectories searched inside a theme, in the order the
/// specification lists them.
const CONTEXTS: [&str; 9] = [
    "apps",
    "actions",
    "panels",
    "devices",
    "categories",
    "mimetypes",
    "places",
    "stock",
    "extensions",
];

fn direct(path: &Path) -> Option<IconFile> {
    if !path.is_file() {
        return None;
    }
    Some(match path.extension().and_then(|ext| ext.to_str()) {
        Some("svg") => IconFile::Svg(path.to_path_buf()),
        Some("png") => IconFile::Png(path.to_path_buf()),
        Some("xpm") => IconFile::Xpm(path.to_path_buf()),
        _ => return None,
    })
}

/// Files of one name in one folder, preferred extension first.
fn candidates(dir: &Path, name: &str) -> Option<IconFile> {
    for (ext, make) in [
        ("png", IconFile::Png as fn(PathBuf) -> IconFile),
        ("svg", IconFile::Svg),
        ("xpm", IconFile::Xpm),
    ] {
        let path = dir.join(format!("{name}.{ext}"));
        if path.is_file() {
            return Some(make(path));
        }
    }
    None
}

/// Size folders ordered for a requested size: exact, then larger ascending,
/// then smaller descending, `scalable` always last.
fn ordered_sizes(sizes: &[String], want: u32) -> Vec<String> {
    let parse = |size: &str| -> Option<(u32, bool)> {
        // Entries may carry a context suffix ("48x48/apps"); the size is the
        // part before the slash.
        let (head, _) = size.split_once('/').unwrap_or((size, ""));
        if head == "scalable" {
            return Some((u32::MAX, true));
        }
        let (side, _) = head.split_once('x')?;
        Some((side.parse().ok()?, false))
    };
    let mut scored: Vec<(u32, bool, String)> = sizes
        .iter()
        .filter_map(|size| parse(size).map(|(side, scalable)| (side, scalable, size.clone())))
        .collect();
    scored.sort_by(|(a_side, a_scalable, a), (b_side, b_scalable, b)| {
        let rank = |side: u32, scalable: bool| -> (u8, u32) {
            if scalable {
                (3, 0)
            } else if side == want {
                (0, 0)
            } else if side > want {
                (1, side)
            } else {
                // Smaller sizes come before scalable, closest first.
                (2, u32::MAX - side)
            }
        };
        // Exact and larger compare directly; smaller sorts by descending side
        // via the inverted key above, so a plain ascending sort works.
        rank(*a_side, *a_scalable)
            .cmp(&rank(*b_side, *b_scalable))
            .then(a.cmp(b))
    });
    scored.into_iter().map(|(_, _, size)| size).collect()
}

/// The theme named by the desktop: KDE's `kdeglobals`, then GTK's
/// `settings.ini`. The portal (`org.freedesktop.portal.Settings`) is the
/// live source at runtime; this is the file-based fallback.
fn current_theme_name() -> Option<String> {
    let config = base_dirs::config_home();
    if let Ok(text) = fs::read_to_string(config.join("kdeglobals")) {
        for line in text.lines() {
            if let Some(value) = line
                .trim()
                .strip_prefix("theme=")
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                return Some(value.to_owned());
            }
        }
    }
    if let Ok(text) = fs::read_to_string(config.join("gtk-3.0/settings.ini")) {
        for line in text.lines() {
            if let Some(value) = line
                .trim()
                .strip_prefix("gtk-icon-theme-name=")
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                return Some(value.to_owned());
            }
        }
    }
    None
}

/// `Inherits=` of one theme's `index.theme`.
fn index_inherits(theme_dir: &Path) -> Vec<String> {
    fs::read_to_string(theme_dir.join("index.theme"))
        .map(|text| {
            text.lines()
                .filter_map(|line| line.trim().strip_prefix("Inherits="))
                .flat_map(|value| value.split(','))
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// The size folders of one theme: `Directories=` of `index.theme`, or a scan
/// of `NxN` folders when the theme does not declare them.
fn index_sizes(theme_dir: &Path) -> Vec<String> {
    let declared = fs::read_to_string(theme_dir.join("index.theme")).ok();
    if let Some(text) = declared {
        if let Some(value) = text
            .lines()
            .filter_map(|line| line.trim().strip_prefix("Directories="))
            .next()
        {
            // Shipped themes separate `Directories=` with commas; the
            // specification example and some fixtures use semicolons.
            let sizes: Vec<String> = value
                .split([';', ','])
                .map(str::trim)
                .filter(|size| !size.is_empty())
                .map(str::to_owned)
                .collect();
            if !sizes.is_empty() {
                return sizes;
            }
        }
    }
    let Ok(read) = fs::read_dir(theme_dir) else {
        return Vec::new();
    };
    let mut sizes: Vec<String> = read
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name == "scalable" || is_size_folder(name))
        .collect();
    sizes.sort();
    sizes
}

fn is_size_folder(name: &str) -> bool {
    name.split_once('x')
        .is_some_and(|(side, _)| side.parse::<u32>().is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn theme_fixture(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("muelle-xdg-icons-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        // A theme with an Inherits chain and two sizes.
        let adwaita = dir.join("Adwaita");
        fs::create_dir_all(adwaita.join("48x48/apps")).expect("mkdir");
        fs::create_dir_all(adwaita.join("scalable/apps")).expect("mkdir");
        fs::create_dir_all(dir.join("hicolor/48x48/apps")).expect("mkdir");
        fs::write(
            adwaita.join("index.theme"),
            "[Icon Theme]\nName=Adwaita\nInherits=Extra\nDirectories=48x48;scalable\n",
        )
        .expect("write");
        fs::write(adwaita.join("48x48/apps/in-chain.png"), b"x").expect("write");
        fs::write(adwaita.join("scalable/apps/scalable-one.svg"), b"x").expect("write");
        fs::write(dir.join("hicolor/48x48/apps/only-hicolor.png"), b"x").expect("write");
        let extra = dir.join("Extra");
        fs::create_dir_all(extra.join("96x96/apps")).expect("mkdir");
        fs::write(extra.join("index.theme"), "[Icon Theme]\nName=Extra\n").expect("write");
        fs::write(extra.join("96x96/apps/big.png"), b"x").expect("write");
        dir
    }

    #[test]
    fn lookup_should_follow_the_inherits_chain() {
        let dir = theme_fixture("chain");
        // The fixture lives outside the real search path, so test the chain
        // resolution directly by pointing IconTheme at the fixture folder.
        let theme = IconTheme {
            chain: vec![
                ThemeDir {
                    name: "Adwaita".into(),
                    path: dir.join("Adwaita"),
                    sizes: vec!["48x48".into(), "scalable".into()],
                },
                ThemeDir {
                    name: "Extra".into(),
                    path: dir.join("Extra"),
                    sizes: vec!["96x96".into()],
                },
                ThemeDir {
                    name: "hicolor".into(),
                    path: dir.join("hicolor"),
                    sizes: vec!["48x48".into()],
                },
            ],
            pixmaps: Vec::new(),
        };
        assert_eq!(
            theme.lookup("in-chain", 48),
            Some(IconFile::Png(dir.join("Adwaita/48x48/apps/in-chain.png")))
        );
        assert_eq!(
            theme.lookup("big", 48),
            Some(IconFile::Png(dir.join("Extra/96x96/apps/big.png")))
        );
        assert_eq!(
            theme.lookup("only-hicolor", 48),
            Some(IconFile::Png(
                dir.join("hicolor/48x48/apps/only-hicolor.png")
            ))
        );
        assert_eq!(theme.lookup("missing", 48), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ordered_sizes_should_prefer_exact_then_larger_then_smaller() {
        let sizes = vec![
            "16x16".to_owned(),
            "32x32".to_owned(),
            "64x64".to_owned(),
            "scalable".to_owned(),
        ];
        assert_eq!(
            ordered_sizes(&sizes, 32).first().map(String::as_str),
            Some("32x32")
        );
        assert_eq!(
            ordered_sizes(&sizes, 48).first().map(String::as_str),
            Some("64x64")
        );
        assert_eq!(
            ordered_sizes(&sizes, 200).first().map(String::as_str),
            Some("64x64")
        );
        assert_eq!(
            ordered_sizes(&sizes, 8).last().map(String::as_str),
            Some("scalable")
        );
    }

    #[test]
    fn resolve_should_accept_paths_and_uris() {
        let dir = theme_fixture("resolve");
        let png = dir.join("direct.png");
        fs::write(&png, b"x").expect("write");
        let theme = IconTheme {
            chain: Vec::new(),
            pixmaps: Vec::new(),
        };
        assert_eq!(
            theme.resolve(png.to_str().expect("utf8"), 48),
            Some(IconFile::Png(png.clone()))
        );
        assert_eq!(
            theme.resolve(&format!("file://{}", png.display()), 48),
            Some(IconFile::Png(png))
        );
        assert_eq!(theme.resolve("", 48), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
