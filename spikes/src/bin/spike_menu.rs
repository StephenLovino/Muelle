//! Thin binary target for the Windows-only implementation in
//! `src/impl/spike_menu.rs`, cfg-gated so the crate compiles empty on Linux
//! (plan-linux.md §7.3). The implementation file is unchanged.

#[cfg(windows)]
#[path = "../impl/spike_menu.rs"]
mod imp;

// The pulled-in dock modules reach for `crate::appearance`, `crate::gfx` and
// `crate::scene`; re-export them at the crate root for those paths. `mascot`
// and `app` exist only under `cargo test` in this probe.
#[cfg(windows)]
pub(crate) use imp::{appearance, gfx, scene};

#[cfg(all(windows, test))]
pub(crate) use imp::{app, mascot};

#[cfg(windows)]
fn main() {
    imp::main();
}

#[cfg(not(windows))]
fn main() {}
