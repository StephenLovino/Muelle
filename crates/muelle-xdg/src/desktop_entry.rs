//! Desktop Entry Specification 1.5 parsing: grouped key-value files with
//! localized keys, list values, `Desktop Action` groups and the visibility
//! keys. Real-world `.desktop` files are messy, so parsing is lenient about
//! malformed lines and strict only about the parts the specification makes
//! mandatory (plan-linux.md §7.2).

use std::{
    fmt, fs,
    path::{Path, PathBuf},
};

use crate::exec::ExecLine;

/// What the entry describes. Only `Application` entries launch apps; the
/// others exist in the system too and are kept so callers can filter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EntryType {
    Application,
    ApplicationShortcut,
    Link,
    Directory,
    /// Any other value, kept verbatim so unknown types survive a round trip.
    Other(String),
}

/// One `[Desktop Action name]` group: a jump-list item of an app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopAction {
    /// The action name from the group header.
    pub id: String,
    /// Its localized `Name`, when the group has one.
    pub name: Option<String>,
    /// Its `Exec` line.
    pub exec: Option<ExecLine>,
    /// Its `Icon`, when it has one.
    pub icon: Option<String>,
}

/// A parsed `.desktop` file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopEntry {
    /// Where the file was found; used for `%k` and for pin stability.
    pub path: PathBuf,
    /// The desktop-file ID: the file stem, e.g. `org.gnome.Nautilus`.
    pub id: String,
    pub entry_type: EntryType,
    /// The localized `Name`; falls back to the raw key, then to the ID.
    pub name: String,
    pub generic_name: Option<String>,
    pub comment: Option<String>,
    pub keywords: Vec<String>,
    pub categories: Vec<String>,
    pub exec: Option<ExecLine>,
    pub icon: Option<String>,
    pub actions: Vec<DesktopAction>,
    pub startup_wm_class: Option<String>,
    pub terminal: bool,
    pub no_display: bool,
    pub hidden: bool,
    pub only_show_in: Vec<String>,
    pub not_show_in: Vec<String>,
    /// `URL` of `Type=Link` entries.
    pub url: Option<String>,
    pub dbus_activatable: bool,
    pub try_exec: Option<String>,
}

/// Why a file could not be parsed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    pub path: Option<PathBuf>,
    pub message: String,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.path {
            Some(path) => write!(f, "{}: {}", path.display(), self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for ParseError {}

/// Reads and parses one `.desktop` file.
pub fn parse_file(path: &Path) -> Result<DesktopEntry, ParseError> {
    let text = fs::read_to_string(path).map_err(|source| ParseError {
        path: Some(path.to_path_buf()),
        message: source.to_string(),
    })?;
    parse_text(&text, Some(path))
}

/// Parses `.desktop` text. `path` only feeds the entry and error messages.
#[must_use = "check the error; malformed files are skipped when scanning"]
pub fn parse_text(text: &str, path: Option<&Path>) -> Result<DesktopEntry, ParseError> {
    let id = path
        .map(|path| {
            path.file_stem()
                .map_or_else(String::new, |stem| stem.to_string_lossy().into_owned())
        })
        .unwrap_or_default();

    // (section, key) -> value. Sections: "" (header junk), "entry", "action:<id>".
    let mut values: Vec<(String, String, String)> = Vec::new();
    let mut section = String::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(header) = line
            .strip_prefix('[')
            .and_then(|rest| rest.strip_suffix(']'))
        {
            section = match header {
                "Desktop Entry" => "entry".to_owned(),
                other => match other.strip_prefix("Desktop Action ") {
                    Some(action) => format!("action:{action}"),
                    None => String::new(),
                },
            };
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        values.push((section.clone(), key.to_owned(), value.trim().to_owned()));
    }

    let get = |section: &str, key: &str| -> Option<&str> {
        values
            .iter()
            .rev()
            .find(|(s, k, _)| s == section && k == key)
            .map(|(_, _, v)| v.as_str())
    };
    // Localized lookup: `Key[locale]` for the best locale of the user, then
    // the bare `Key`. The spec's locale grammar is matched loosely: full
    // locale first, then language only.
    let get_localized = |section: &str, key: &str| -> Option<String> {
        for locale in locale_candidates() {
            let localized = format!("{key}[{locale}]");
            if let Some(value) = get(section, &localized) {
                return Some(value.to_owned());
            }
        }
        get(section, key).map(str::to_owned)
    };

    let entry_type = match get("entry", "Type") {
        Some("Application") => EntryType::Application,
        Some("ApplicationShortcut") => EntryType::ApplicationShortcut,
        Some("Link") => EntryType::Link,
        Some("Directory") => EntryType::Directory,
        Some(other) => EntryType::Other(other.to_owned()),
        // The specification requires Type; without it the file is not a
        // desktop entry at all.
        None => {
            return Err(ParseError {
                path: path.map(Path::to_path_buf),
                message: "missing Type".to_owned(),
            });
        }
    };

    let bool_of = |key: &str| get("entry", key).is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let list_of = |section: &str, key: &str| -> Vec<String> {
        get(section, key)
            .map(|value| {
                value
                    .split(';')
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };

    let name = get_localized("entry", "Name").unwrap_or_else(|| id.clone());
    let exec = get("entry", "Exec").and_then(ExecLine::parse);

    let mut actions = Vec::new();
    let action_ids: Vec<String> = get("entry", "Actions")
        .map(|value| {
            value
                .split(';')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    for action_id in action_ids {
        let section = format!("action:{action_id}");
        actions.push(DesktopAction {
            id: action_id,
            name: get_localized(&section, "Name"),
            exec: get(&section, "Exec").and_then(ExecLine::parse),
            icon: get(&section, "Icon").map(str::to_owned),
        });
    }

    Ok(DesktopEntry {
        path: path.map_or_else(PathBuf::new, Path::to_path_buf),
        id,
        entry_type,
        name,
        generic_name: get_localized("entry", "GenericName"),
        comment: get_localized("entry", "Comment"),
        keywords: list_of("entry", "Keywords"),
        categories: list_of("entry", "Categories"),
        exec,
        icon: get("entry", "Icon").map(str::to_owned),
        actions,
        startup_wm_class: get("entry", "StartupWMClass").map(str::to_owned),
        terminal: bool_of("Terminal"),
        no_display: bool_of("NoDisplay"),
        hidden: bool_of("Hidden"),
        only_show_in: list_of("entry", "OnlyShowIn"),
        not_show_in: list_of("entry", "NotShowIn"),
        url: get("entry", "URL").map(str::to_owned),
        dbus_activatable: bool_of("DBusActivatable"),
        try_exec: get("entry", "TryExec").map(str::to_owned),
    })
}

/// Parses every readable `.desktop` file of one directory, skipping files
/// that fail to parse. Files are returned in name order for determinism.
#[must_use]
pub fn scan_dir(dir: &Path) -> Vec<DesktopEntry> {
    let mut entries = Vec::new();
    let Ok(read) = fs::read_dir(dir) else {
        return entries;
    };
    let mut paths: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "desktop"))
        .collect();
    paths.sort();
    for path in paths {
        if let Ok(entry) = parse_file(&path) {
            entries.push(entry);
        }
    }
    entries
}

/// Whether the entry should appear in the current desktop's menus, honoring
/// `OnlyShowIn`/`NotShowIn` against `$XDG_CURRENT_DESKTOP` (which may hold
/// several colon-separated names, e.g. `zorin:GNOME`).
#[must_use]
pub fn visible_on(entry: &DesktopEntry) -> bool {
    let current: Vec<String> = std::env::var("XDG_CURRENT_DESKTOP")
        .unwrap_or_default()
        .split(':')
        .map(|name| name.trim().to_lowercase())
        .filter(|name| !name.is_empty())
        .collect();
    let listed = |names: &[String]| {
        names.iter().any(|name| {
            current
                .iter()
                .any(|desktop| desktop == &name.to_lowercase())
        })
    };
    if !entry.only_show_in.is_empty() && !listed(&entry.only_show_in) {
        return false;
    }
    if listed(&entry.not_show_in) {
        return false;
    }
    true
}

/// The user's locales, best first: full locales (`es_MX`) from `LANGUAGE`,
/// then their languages, then `LANG`/`LC_*` stripped of their codeset.
fn locale_candidates() -> Vec<String> {
    let mut candidates: Vec<String> = Vec::new();
    let push = |locale: String, candidates: &mut Vec<String>| {
        if !locale.is_empty() && !candidates.contains(&locale) {
            candidates.push(locale);
        }
    };
    if let Ok(language) = std::env::var("LANGUAGE") {
        for locale in language.split(':').map(str::trim) {
            let locale = locale.split('.').next().unwrap_or(locale);
            push(locale.to_owned(), &mut candidates);
            if let Some((language, _)) = locale.split_once('_') {
                push(language.to_owned(), &mut candidates);
            }
        }
    }
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(locale) = std::env::var(var) {
            let locale = locale.split('.').next().unwrap_or(&locale).to_owned();
            if locale != "C" && locale != "POSIX" {
                push(locale.clone(), &mut candidates);
                if let Some((language, _)) = locale.split_once('_') {
                    push(language.to_owned(), &mut candidates);
                }
            }
        }
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASIC: &str = "\
[Desktop Entry]
Type=Application
Name=Text Editor
GenericName=Editor
Comment=Write text
Keywords=editor;text;word;
Categories=Utility;TextEditor;
Exec=/usr/bin/editor %F
Icon=accessories-text-editor
Terminal=false
";

    #[test]
    fn parse_should_read_core_keys() {
        let entry = parse_text(BASIC, Some(Path::new("/x/text-editor.desktop"))).expect("parses");
        assert_eq!(entry.id, "text-editor");
        assert_eq!(entry.name, "Text Editor");
        assert_eq!(entry.generic_name.as_deref(), Some("Editor"));
        assert_eq!(entry.categories, ["Utility", "TextEditor"]);
        assert_eq!(entry.keywords, ["editor", "text", "word"]);
        assert_eq!(
            entry
                .exec
                .expect("exec")
                .expand(&crate::exec::LaunchContext::default()),
            ["/usr/bin/editor"]
        );
        assert!(!entry.no_display && !entry.hidden);
    }

    #[test]
    fn parse_should_reject_files_without_type() {
        assert!(parse_text("[Desktop Entry]\nName=x\n", None).is_err());
    }

    #[test]
    fn parse_should_read_visibility_and_launch_keys() {
        let entry = parse_text(
            "[Desktop Entry]\nType=Application\nName=x\nExec=x\nNoDisplay=true\nHidden=false\nOnlyShowIn=KDE;\nNotShowIn=GNOME;\nTerminal=true\nStartupWMClass=X\nDBusActivatable=true\nTryExec=/bin/x\n",
            None,
        )
        .expect("parses");
        assert!(entry.no_display);
        assert!(!entry.hidden);
        assert!(entry.terminal);
        assert!(entry.dbus_activatable);
        assert_eq!(entry.startup_wm_class.as_deref(), Some("X"));
        assert_eq!(entry.try_exec.as_deref(), Some("/bin/x"));
    }

    #[test]
    fn parse_should_read_desktop_actions() {
        let text = "[Desktop Entry]\nType=Application\nName=x\nExec=x\nActions=new;open;\n[Desktop Action new]\nName=New Window\nExec=x --new\nIcon=x-new\n";
        let entry = parse_text(text, None).expect("parses");
        assert_eq!(entry.actions.len(), 2);
        assert_eq!(entry.actions[0].id, "new");
        assert_eq!(entry.actions[0].name.as_deref(), Some("New Window"));
        assert!(entry.actions[0].exec.is_some());
        assert_eq!(entry.actions[0].icon.as_deref(), Some("x-new"));
        assert!(entry.actions[1].exec.is_none());
    }

    #[test]
    fn parse_should_keep_link_urls() {
        let entry = parse_text(
            "[Desktop Entry]\nType=Link\nName=Site\nURL=https://example.com\n",
            None,
        )
        .expect("parses");
        assert_eq!(entry.url.as_deref(), Some("https://example.com"));
        assert_eq!(entry.entry_type, EntryType::Link);
    }

    #[test]
    fn scan_dir_should_skip_unreadable_files() {
        let dir = std::env::temp_dir().join(format!("muelle-xdg-scan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");
        fs::write(
            dir.join("good.desktop"),
            "[Desktop Entry]\nType=Application\nName=G\nExec=g\n",
        )
        .expect("write");
        fs::write(dir.join("bad.desktop"), "not a desktop file\n").expect("write");
        fs::write(dir.join("ignored.txt"), "x").expect("write");
        let entries = scan_dir(&dir);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "good");
        let _ = fs::remove_dir_all(&dir);
    }
}
