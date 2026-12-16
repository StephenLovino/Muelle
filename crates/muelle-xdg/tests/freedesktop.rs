//! Integration tests over the fixtures of plan-linux.md §7.7: Steam, PWAs,
//! Flatpak ids, Snap, Electron with a wrong id, Wine, plus a robustness pass
//! over the real system desktop files when the machine has them.

use std::path::{Path, PathBuf};

use muelle_xdg::{desktop_entry, icon_theme, matcher};

fn fixture_desktop() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/desktop")
}

fn fixture_icons() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/icons")
}

fn fixture_index() -> matcher::DesktopIndex {
    matcher::DesktopIndex::scan(&[fixture_desktop()])
}

#[test]
fn steam_games_match_by_their_app_id() {
    let index = fixture_index();
    let m = index
        .match_app("steam_app_228980")
        .expect("steam game matches");
    assert_eq!(m.reason, matcher::MatchReason::Steam);
    assert_eq!(m.entry.icon.as_deref(), Some("steam_icon_228980"));
}

#[test]
fn chromium_pwas_match_by_startup_wm_class() {
    let index = fixture_index();
    let m = index.match_app("crx_abc123").expect("PWA matches");
    assert_eq!(m.reason, matcher::MatchReason::WmClass);
    assert_eq!(m.entry.id, "chrome-abc123-Default");
}

#[test]
fn flatpak_ids_match_their_desktop_file_id() {
    let index = fixture_index();
    let m = index
        .match_app("org.gimp.GIMP")
        .expect("flatpak id matches");
    assert_eq!(m.entry.id, "org.gimp.GIMP");
    // The WM_CLASS GIMP sets also resolves.
    assert!(index.match_app("Gimp").is_some());
}

#[test]
fn snap_name_app_ids_match() {
    let index = fixture_index();
    let m = index
        .match_app("firefox_firefox")
        .expect("snap app matches");
    assert_eq!(m.entry.id, "firefox_firefox");
}

#[test]
fn electron_with_a_wrong_id_matches_by_exec_basename() {
    let index = fixture_index();
    // The window claims the executable name, not the desktop file id.
    let m = index.match_app("notes").expect("electron matches");
    assert_eq!(m.reason, matcher::MatchReason::ExecBase);
    assert_eq!(m.entry.id, "electron-notes");
}

#[test]
fn wine_executables_match_their_exe_basename() {
    let index = fixture_index();
    let m = index.match_app("retro.exe").expect("wine app matches");
    assert_eq!(m.reason, matcher::MatchReason::ExecBase);
    assert_eq!(m.entry.id, "wine-game");
}

#[test]
fn unknown_apps_do_not_match_anything() {
    let index = fixture_index();
    assert!(index.match_app("definitely-not-installed").is_none());
    assert!(index.match_app("").is_none());
}

#[test]
fn localized_names_fall_back_when_the_locale_is_not_the_users() {
    // `xx` is not a real locale, so the bare `Name` must win whatever the
    // test process's locale is.
    let entry = desktop_entry::parse_file(&fixture_desktop().join("localized-name.desktop"))
        .expect("parses");
    assert_eq!(entry.name, "English Name");
}

#[test]
fn icon_lookup_follows_the_theme_chain_to_hicolor() {
    let theme = icon_theme::build(&[fixture_icons()], "Adwaita");
    let found = theme.lookup("fixture-icon", 48).expect("theme icon");
    assert_eq!(
        found,
        icon_theme::IconFile::Png(fixture_icons().join("Adwaita/48x48/apps/fixture-icon.png"))
    );
    // Not in Adwaita: the chain must reach hicolor.
    let found = theme.lookup("fallback-icon", 48).expect("hicolor icon");
    assert!(found.path().starts_with(fixture_icons().join("hicolor")));
    assert!(theme.lookup("no-such-icon", 48).is_none());
}

#[test]
fn real_system_desktop_files_parse_without_panicking() {
    // The robustness pass: every file the system ships must parse (or be
    // skipped cleanly), and the well-known ones must be recognizable.
    let dirs = muelle_xdg::base_dirs::applications_dirs();
    let mut parsed = 0usize;
    let mut failures = Vec::new();
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        for entry in desktop_entry::scan_dir(&dir) {
            parsed += 1;
            assert!(!entry.id.is_empty(), "{} has no id", entry.path.display());
            if matches!(entry.entry_type, desktop_entry::EntryType::Application)
                && entry.exec.is_none()
                && entry.url.is_none()
                && !entry.dbus_activatable
                // Infrastructure entries (Xwayland and friends) are hidden
                // and never launch candidates.
                && !entry.no_display
                && !entry.hidden
            {
                failures.push(entry.path.display().to_string());
            }
        }
    }
    assert!(parsed > 0, "no desktop files found at all");
    assert!(
        failures.is_empty(),
        "applications without Exec, URL or activation: {failures:?}"
    );
}

#[test]
fn the_index_matches_a_real_well_known_app_when_present() {
    // Zorin ships gnome-system-monitor and friends; on machines without
    // them the test is a no-op.
    let index = matcher::DesktopIndex::scan_system();
    if index.is_empty() {
        return;
    }
    for candidate in [
        "org.gnome.SystemMonitor",
        "org.gnome.Nautilus",
        "firefox",
        "firefox_firefox",
    ] {
        if index.by_id(candidate).is_some() {
            assert!(index.match_app(candidate).is_some());
        }
    }
}
