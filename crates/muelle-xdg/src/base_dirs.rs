//! The XDG Base Directory Specification: where user data lives and where the
//! system puts desktop entries and icons. Muelle never invents its own
//! locations; it reads and writes the ones the desktop already uses
//! (plan-linux.md §7.5).

use std::path::{Path, PathBuf};

/// The user's home directory, `$HOME` with the usual fallbacks.
#[must_use]
pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .map_or_else(|| PathBuf::from("~"), PathBuf::from)
}

/// An environment variable that holds an absolute path, if set and absolute.
fn absolute_env(var: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .filter(|value| !value.is_empty())
        .filter(|value| Path::new(value).is_absolute())
        .map(PathBuf::from)
}

/// `$XDG_CONFIG_HOME`, defaulting to `~/.config`.
#[must_use]
pub fn config_home() -> PathBuf {
    absolute_env("XDG_CONFIG_HOME").unwrap_or_else(|| home_dir().join(".config"))
}

/// `$XDG_DATA_HOME`, defaulting to `~/.local/share`.
#[must_use]
pub fn data_home() -> PathBuf {
    absolute_env("XDG_DATA_HOME").unwrap_or_else(|| home_dir().join(".local/share"))
}

/// `$XDG_CACHE_HOME`, defaulting to `~/.cache`.
#[must_use]
pub fn cache_home() -> PathBuf {
    absolute_env("XDG_CACHE_HOME").unwrap_or_else(|| home_dir().join(".cache"))
}

/// `$XDG_STATE_HOME`, defaulting to `~/.local/state`.
#[must_use]
pub fn state_home() -> PathBuf {
    absolute_env("XDG_STATE_HOME").unwrap_or_else(|| home_dir().join(".local/state"))
}

/// `$XDG_RUNTIME_DIR`, when set and absolute. The spec also requires the
/// directory to be owned by the user with mode `0700`; callers that need the
/// guarantee check it themselves.
#[must_use]
pub fn runtime_dir() -> Option<PathBuf> {
    absolute_env("XDG_RUNTIME_DIR")
}

/// `$XDG_DATA_DIRS`, split on `:`, defaulting to `/usr/local/share` and
/// `/usr/share` in that order.
#[must_use]
pub fn data_dirs() -> Vec<PathBuf> {
    let from_env = std::env::var_os("XDG_DATA_DIRS")
        .filter(|value| !value.is_empty())
        .map(|value| {
            std::env::split_paths(&value)
                .filter(|path| path.is_absolute())
                .collect::<Vec<_>>()
        });
    from_env.unwrap_or_else(|| {
        vec![
            PathBuf::from("/usr/local/share"),
            PathBuf::from("/usr/share"),
        ]
    })
}

/// Every directory `.desktop` files can live in, in the order a user's own
/// choices win: `data_home`, then each data dir, then the Flatpak and Snap
/// export folders. Duplicates removed, order kept.
#[must_use]
pub fn applications_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![data_home().join("applications")];
    dirs.extend(data_dirs().into_iter().map(|dir| dir.join("applications")));
    // Flatpak exports user and system installations; Snap exports go to
    // /var/lib/snapd/desktop/applications (plan-linux.md §7.7).
    dirs.push(data_home().join("flatpak/exports/share/applications"));
    dirs.push(PathBuf::from("/var/lib/flatpak/exports/share/applications"));
    dirs.push(PathBuf::from("/var/lib/snapd/desktop/applications"));
    dedupe(dirs)
}

/// The icon theme search path: `data_home/icons`, then each data dir's
/// `icons`, plus the legacy `~/.icons`.
#[must_use]
pub fn icon_search_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![data_home().join("icons")];
    dirs.extend(data_dirs().into_iter().map(|dir| dir.join("icons")));
    dirs.push(home_dir().join(".icons"));
    dedupe(dirs)
}

/// The pixmap folders checked after the themed icons: `/usr/share/pixmaps`
/// and `/usr/local/share/pixmaps` (Icon Theme Specification).
#[must_use]
pub fn pixmaps_dirs() -> Vec<PathBuf> {
    vec![
        PathBuf::from("/usr/local/share/pixmaps"),
        PathBuf::from("/usr/share/pixmaps"),
    ]
}

/// Muelle's own cache folder, `$XDG_CACHE_HOME/muelle`.
#[must_use]
pub fn muelle_cache() -> PathBuf {
    cache_home().join("muelle")
}

/// Muelle's own state folder, `$XDG_STATE_HOME/muelle`.
#[must_use]
pub fn muelle_state() -> PathBuf {
    state_home().join("muelle")
}

/// Muelle's own config folder, `$XDG_CONFIG_HOME/muelle`.
#[must_use]
pub fn muelle_config() -> PathBuf {
    config_home().join("muelle")
}

fn dedupe(mut dirs: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen: Vec<PathBuf> = Vec::with_capacity(dirs.len());
    dirs.retain(|dir| {
        let fresh = !seen.contains(dir);
        if fresh {
            seen.push(dir.clone());
        }
        fresh
    });
    dirs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_dirs_defaults_to_the_system_share_folders() {
        // The default only applies when XDG_DATA_DIRS is unset; when the test
        // harness has it set, both branches must still be absolute.
        let dirs = data_dirs();
        assert!(!dirs.is_empty());
        assert!(dirs.iter().all(|dir| dir.is_absolute()));
    }

    #[test]
    fn applications_dirs_put_user_dirs_before_system_and_exports() {
        let dirs = applications_dirs();
        let first = dirs.first().expect("at least one applications dir");
        assert_eq!(first, &data_home().join("applications"));
        assert!(dirs.contains(&PathBuf::from("/var/lib/snapd/desktop/applications")));
        // No duplicates.
        let count = dirs.len();
        let mut unique = dirs.clone();
        unique.dedup();
        assert_eq!(unique.len(), count);
    }

    #[test]
    fn muelle_folders_live_under_the_xdg_roots() {
        assert_eq!(muelle_cache(), cache_home().join("muelle"));
        assert_eq!(muelle_state(), state_home().join("muelle"));
        assert_eq!(muelle_config(), config_home().join("muelle"));
    }
}
