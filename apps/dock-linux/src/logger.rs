//! Minimal logging: stderr always (journald captures it under systemd), plus
//! `$XDG_STATE_HOME/muelle/muelle.log` when running outside a service
//! (plan-linux.md §7.2, D-14 keeps the file side small).

use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

static LOG_FILE: OnceLock<Mutex<Option<File>>> = OnceLock::new();

/// Opens the log file when stderr is not already a journal stream.
pub fn init() {
    let file = if std::env::var_os("JOURNAL_STREAM").is_none() {
        let dir = muelle_xdg::base_dirs::muelle_state();
        if fs::create_dir_all(&dir).is_ok() {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("muelle.log"))
                .ok()
        } else {
            None
        }
    } else {
        None
    };
    let _ = LOG_FILE.set(Mutex::new(file));
}

/// Appends one already-formatted line to the log file, if open.
pub fn emit_line(line: &str) {
    if let Some(slot) = LOG_FILE.get() {
        // A poisoned lock only means a previous writer panicked; the log is
        // best-effort, so skip rather than propagate.
        if let Ok(mut guard) = slot.lock()
            && let Some(file) = guard.as_mut()
        {
            let _ = writeln!(file, "{line}");
        }
    }
}

fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0)
}

/// `log_msg!("INFO", "…", args…)` — stderr plus the log file.
#[macro_export]
macro_rules! log_msg {
    ($level:expr, $($arg:tt)+) => {{
        let line = format!(
            "{} {} {}",
            $crate::logger::epoch_secs(),
            $level,
            format!($($arg)+)
        );
        eprintln!("{line}");
        $crate::logger::emit_line(&line);
    }};
}

#[doc(hidden)]
pub fn epoch_secs() -> u64 {
    epoch()
}
