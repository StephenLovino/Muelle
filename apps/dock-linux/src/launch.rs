//! Launching a pinned app: expand its `Exec` line with the dock's launch
//! context and spawn it with null stdio (plan-linux.md §7.2).
//!
//! Phase 2 notes (recorded in §20): `Terminal=true` entries spawn directly
//! instead of through a terminal emulator, and the systemd user scope is not
//! used yet (Phase 3), so the child outlives the dock only by process-group
//! defaults.

use std::{
    io,
    os::unix::process::CommandExt,
    process::{Command, Stdio},
};

use muelle_xdg::{desktop_entry::DesktopEntry, exec::LaunchContext};

/// BTN_LEFT as the pointer protocol numbers it.
const BUTTON_LEFT: u32 = 0x111;

#[must_use]
pub const fn is_left_press(button: u32, pressed: bool) -> bool {
    button == BUTTON_LEFT && pressed
}

/// Spawns the entry's app. Returns the child's pid on success.
///
/// # Errors
/// When the entry has no runnable `Exec`/`Url`, the program is missing or the
/// spawn fails.
pub fn launch(entry: &DesktopEntry) -> io::Result<u32> {
    if let Some(exec) = &entry.exec {
        let context = LaunchContext {
            name: Some(&entry.name),
            desktop_file: Some(&entry.path),
            icon: entry.icon.as_deref(),
            terminal: entry.terminal,
        };
        let argv = exec.expand(&context);
        let Some((program, args)) = argv.split_first() else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{}: Exec expands to nothing", entry.id),
            ));
        };
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // Detach from the dock's process group so a dock restart does not
        // take running apps with it.
        unsafe {
            command.pre_exec(|| match libc::setsid() {
                -1 => Err(io::Error::last_os_error()),
                _ => Ok(()),
            });
        }
        let child = command.spawn()?;
        Ok(child.id())
    } else if let Some(url) = entry.url.as_deref() {
        let child = Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        Ok(child.id())
    } else {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{}: no Exec or URL", entry.id),
        ))
    }
}
