//! The freedesktop specifications Muelle follows on every desktop: desktop
//! entries, the `Exec` field codes, icon themes, the XDG base directories and
//! the app-identity matcher (plan-linux.md §7.2, §7.7).
//!
//! Pure file parsing and logic, so it builds and is tested on Windows and
//! Linux alike. Nothing here touches the display server.

pub mod base_dirs;
pub mod desktop_entry;
pub mod exec;
pub mod icon_theme;
pub mod matcher;
