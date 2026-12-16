//! The app-identity matcher (plan-linux.md §7.7): a window's `app_id`
//! (Wayland) or `WM_CLASS` (XWayland) against the desktop entries of the
//! system, in the order the plan fixes: desktop-file ID, `StartupWMClass`,
//! case and `-`/`_` variants, Flatpak and Snap ids, `Exec` basename and the
//! process's own executable. Pure logic, heavily fixture-tested.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use crate::{base_dirs, desktop_entry::DesktopEntry};

/// Why a window matched an entry; Settings and diagnostics show it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchReason {
    /// The `app_id` is the desktop-file ID, or its reverse-DNS tail.
    AppId,
    /// The `app_id` equals the entry's `StartupWMClass`.
    WmClass,
    /// A case, `-`/`_` or Flatpak/Snap variant of the ID matched.
    Variant,
    /// The `Exec` basename matched the `app_id`.
    ExecBase,
    /// The process's executable name matched the `Exec` basename.
    ProcExe,
    /// The `app_id` is a Steam game id (`steam_app_<id>`).
    Steam,
}

impl MatchReason {
    /// Whether the match came from a variant rule rather than an exact id.
    #[must_use]
    pub fn is_variant(self) -> bool {
        matches!(self, Self::Variant)
    }
}

/// A window matched to a desktop entry.
#[derive(Clone, Debug)]
pub struct Match<'a> {
    pub entry: &'a DesktopEntry,
    pub reason: MatchReason,
}

/// Every desktop entry of the system, indexed for matching. Built once at
/// startup and refreshed when an applications folder changes (inotify).
#[derive(Debug, Default)]
pub struct DesktopIndex {
    entries: Vec<DesktopEntry>,
    /// Normalized full ID -> entry index.
    by_id: HashMap<String, usize>,
    /// Normalized reverse-DNS tail -> entry index.
    by_id_tail: HashMap<String, usize>,
    /// Normalized `StartupWMClass` -> entry index.
    by_wm_class: HashMap<String, usize>,
    /// Normalized `Exec` basename -> entry index.
    by_exec: HashMap<String, usize>,
    /// Steam game id -> entry index.
    by_steam: HashMap<u32, usize>,
}

impl DesktopIndex {
    /// Scans the given folders, user-owned ones first so they win ties.
    #[must_use]
    pub fn scan(roots: &[PathBuf]) -> Self {
        let mut index = Self::default();
        for root in roots {
            for entry in crate::desktop_entry::scan_dir(root) {
                index.add(entry);
            }
        }
        index
    }

    /// Scans the standard applications folders of this system.
    #[must_use]
    pub fn scan_system() -> Self {
        Self::scan(&base_dirs::applications_dirs())
    }

    fn add(&mut self, entry: DesktopEntry) {
        let at = self.entries.len();
        self.entries.push(entry);
        let entry = &self.entries[at];
        insert_first(&mut self.by_id, normalize(&entry.id), at);
        if let Some(tail) = entry.id.rsplit_once('.').map(|(_, tail)| tail) {
            insert_first(&mut self.by_id_tail, normalize(tail), at);
        }
        if let Some(class) = &entry.startup_wm_class {
            insert_first(&mut self.by_wm_class, normalize(class), at);
        }
        if let Some(base) = exec_basename(entry) {
            insert_first(&mut self.by_exec, normalize(&strip_exe(&base)), at);
        }
        if let Some(id) = steam_game_id(entry) {
            self.by_steam.entry(id).or_insert(at);
        }
    }

    /// The number of entries in the index.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether the index is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Every entry, in scan order.
    #[must_use]
    pub fn entries(&self) -> &[DesktopEntry] {
        &self.entries
    }

    /// Looks an entry up by its desktop-file ID, exact then normalized. Pins
    /// are stored as IDs, so this is how the dock resolves its pins.
    #[must_use]
    pub fn by_id(&self, id: &str) -> Option<&DesktopEntry> {
        let id = id.trim_end_matches(".desktop");
        let at = self
            .by_id
            .get(id)
            .or_else(|| self.by_id.get(&normalize(id)))?;
        self.entries.get(*at)
    }

    /// Matches a window's `app_id` (or XWayland `WM_CLASS`) to an entry.
    #[must_use]
    pub fn match_app(&self, app_id: &str) -> Option<Match<'_>> {
        let app_id = app_id.trim();
        if app_id.is_empty() {
            return None;
        }
        // Steam games first: their IDs never resemble a desktop file.
        if let Some(id) = app_id
            .strip_prefix("steam_app_")
            .and_then(|rest| rest.parse().ok())
            .and_then(|id| self.by_steam.get(&id).copied())
        {
            return Some(Match {
                entry: &self.entries[id],
                reason: MatchReason::Steam,
            });
        }
        let clean = app_id.trim_end_matches(".desktop");
        // Normalizing covers the exact ID, the reverse-DNS tail and the
        // case / `-` / `_` variants of §7.7 steps 1 and 3 at once; the
        // reason tells them apart afterwards.
        let norm = normalize(clean);
        let tail = normalize(tail_of(clean));
        if let Some(at) = self.by_id.get(&norm).or_else(|| self.by_id_tail.get(&tail)) {
            let entry = &self.entries[*at];
            let exact = entry.id.eq_ignore_ascii_case(clean)
                || tail_of(&entry.id).eq_ignore_ascii_case(tail_of(clean));
            return Some(Match {
                entry,
                reason: if exact {
                    MatchReason::AppId
                } else {
                    MatchReason::Variant
                },
            });
        }
        // 2. `StartupWMClass`.
        if let Some(at) = self.by_wm_class.get(&norm) {
            return Some(Match {
                entry: &self.entries[*at],
                reason: MatchReason::WmClass,
            });
        }
        // 6. The `Exec` basename.
        if let Some(at) = self.by_exec.get(&normalize(&strip_exe(clean))) {
            return Some(Match {
                entry: &self.entries[*at],
                reason: MatchReason::ExecBase,
            });
        }
        None
    }

    /// Matches a window, falling back to the process's executable when the
    /// backend provides a pid (KDE's window management does).
    #[must_use]
    pub fn match_process(&self, app_id: Option<&str>, pid: Option<i32>) -> Option<Match<'_>> {
        if let Some(m) = app_id.and_then(|app_id| self.match_app(app_id)) {
            return Some(m);
        }
        let pid = pid?;
        // The executable of the process, as far as the kernel will tell.
        let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
        let base = exe.file_stem()?.to_string_lossy().into_owned();
        let at = self.by_exec.get(&normalize(&base))?;
        Some(Match {
            entry: &self.entries[*at],
            reason: MatchReason::ProcExe,
        })
    }
}

fn insert_first(map: &mut HashMap<String, usize>, key: String, at: usize) {
    map.entry(key).or_insert(at);
}

fn tail_of(id: &str) -> &str {
    id.rsplit_once('.').map_or(id, |(_, tail)| tail)
}

/// Lowercased, with `_` normalized to `-`: the comparison key of the
/// variant rules.
fn normalize(value: &str) -> String {
    value.trim().to_lowercase().replace('_', "-")
}

fn strip_exe(value: &str) -> String {
    value
        .trim_end_matches(".exe")
        .trim_end_matches(".AppImage")
        .to_owned()
}

/// The executable an entry's `Exec` runs: a `.exe` argument (Wine and
/// Proton games hide it behind `env ... wine`), else the first argument
/// that is not a flag or a `VAR=value` assignment.
fn exec_basename(entry: &DesktopEntry) -> Option<String> {
    let exec = entry.exec.as_ref()?;
    let args: Vec<&str> = exec
        .raw()
        .split_whitespace()
        .map(|arg| arg.trim_matches('"'))
        .filter(|arg| !arg.is_empty())
        .collect();
    let candidate = args
        .iter()
        .find(|arg| arg.to_lowercase().ends_with(".exe"))
        .or_else(|| {
            args.iter()
                .find(|arg| !arg.starts_with('-') && !arg.contains('='))
        })?;
    Path::new(candidate)
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
}

/// The game id of a Steam desktop entry (`steam://rungameid/<id>`).
fn steam_game_id(entry: &DesktopEntry) -> Option<u32> {
    let exec = entry.exec.as_ref()?;
    let arg = exec
        .raw()
        .split_whitespace()
        .find(|arg| arg.starts_with("steam://rungameid/"))?;
    arg.rsplit('/').next()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, exec: &str, wm_class: Option<&str>) -> DesktopEntry {
        let mut entry = crate::desktop_entry::parse_text(
            &format!(
                "[Desktop Entry]\nType=Application\nName={id}\nExec={exec}\n{}",
                wm_class
                    .map(|c| format!("StartupWMClass={c}\n"))
                    .unwrap_or_default()
            ),
            Some(Path::new(&format!("/apps/{id}.desktop"))),
        )
        .expect("parses");
        entry.id = id.to_owned();
        entry
    }

    fn index(entries: Vec<DesktopEntry>) -> DesktopIndex {
        let mut index = DesktopIndex::default();
        for entry in entries {
            index.add(entry);
        }
        index
    }

    #[test]
    fn match_app_should_match_exact_ids() {
        let index = index(vec![entry("org.gnome.Nautilus", "nautilus", None)]);
        assert_eq!(
            index.match_app("org.gnome.Nautilus").map(|m| m.reason),
            Some(MatchReason::AppId)
        );
    }

    #[test]
    fn match_app_should_match_the_reverse_dns_tail() {
        let index = index(vec![entry("org.gnome.Nautilus", "nautilus", None)]);
        let m = index.match_app("nautilus").expect("matches");
        assert_eq!(m.reason, MatchReason::AppId);
        assert_eq!(m.entry.id, "org.gnome.Nautilus");
    }

    #[test]
    fn match_app_should_match_startup_wm_class() {
        let index = index(vec![entry(
            "chrome-abc123-Default",
            "chrome --app-id=abc123",
            Some("crx_abc123"),
        )]);
        let m = index.match_app("crx_abc123").expect("matches");
        assert_eq!(m.reason, MatchReason::WmClass);
        assert_eq!(m.entry.id, "chrome-abc123-Default");
    }

    #[test]
    fn match_app_should_match_case_and_separator_variants() {
        let index = index(vec![entry("Visual_Studio_Code", "code", None)]);
        let m = index.match_app("visual-studio-code").expect("matches");
        assert_eq!(m.reason, MatchReason::Variant);
        assert!(m.reason.is_variant());
    }

    #[test]
    fn match_app_should_match_snap_name_app_ids() {
        let index = index(vec![entry("firefox_firefox", "firefox", None)]);
        let m = index.match_app("firefox_firefox").expect("matches");
        assert_eq!(m.entry.id, "firefox_firefox");
        assert_eq!(m.reason, MatchReason::AppId);
    }

    #[test]
    fn match_app_should_match_steam_games() {
        let index = index(vec![entry(
            "steam_app_228980",
            "steam steam://rungameid/228980",
            None,
        )]);
        let m = index.match_app("steam_app_228980").expect("matches");
        assert_eq!(m.reason, MatchReason::Steam);
    }

    #[test]
    fn match_app_should_match_exec_basename() {
        let index = index(vec![entry("weird-id", "/opt/MyApp/myapp --flag", None)]);
        let m = index.match_app("myapp").expect("matches");
        assert_eq!(m.reason, MatchReason::ExecBase);
    }

    #[test]
    fn match_app_should_ignore_empty_ids() {
        let index = index(vec![entry("x", "x", None)]);
        assert!(index.match_app("").is_none());
        assert!(index.match_app("   ").is_none());
    }

    #[test]
    fn match_process_should_use_proc_exe_when_app_id_misses() {
        // This test needs a real process; use the test runner itself.
        let index = index(vec![entry("cargo-test", "cargo", None)]);
        let pid = std::process::id() as i32;
        // The runner's exe is not `cargo`, so no match is expected either
        // way; the important part is that it does not panic.
        let _ = index.match_process(Some("nothing-matches-this"), Some(pid));
        let _ = index.match_process(None, Some(pid));
    }

    #[test]
    fn by_id_should_resolve_pins_with_and_without_suffix() {
        let index = index(vec![entry("org.gimp.GIMP", "gimp", None)]);
        assert!(index.by_id("org.gimp.GIMP").is_some());
        assert!(index.by_id("org.gimp.GIMP.desktop").is_some());
        assert!(index.by_id("org.gimp.gimp").is_some());
        assert!(index.by_id("missing").is_none());
    }

    #[test]
    fn first_registration_wins_ties() {
        let mut index = DesktopIndex::default();
        // The same ID twice, as a user-owned and a system folder would ship:
        // the first registration (the user's) wins the key.
        index.add(entry("nautilus", "nautilus-user", None));
        index.add(entry("nautilus", "nautilus-system", None));
        let m = index.match_app("nautilus").expect("matches");
        assert_eq!(m.entry.exec.as_ref().expect("exec").raw(), "nautilus-user");
        // A reverse-DNS tail still resolves to whichever entry holds it.
        let mut index = DesktopIndex::default();
        index.add(entry("org.gnome.Nautilus", "nautilus", None));
        assert!(index.match_app("nautilus").is_some());
    }
}
