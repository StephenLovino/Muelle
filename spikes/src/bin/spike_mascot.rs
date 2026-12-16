//! Thin binary target for the Windows-only implementation in
//! `src/impl/spike_mascot.rs`, cfg-gated so the crate compiles empty on Linux
//! (plan-linux.md §7.3). The implementation file is unchanged.

#[cfg(windows)]
#[path = "../impl/spike_mascot.rs"]
mod imp;

// The pulled-in dock modules reach for `crate::gfx`, `crate::app` and
// `crate::mascot`; re-export them at the crate root for those paths.
#[cfg(windows)]
pub(crate) use imp::{app, gfx, mascot};

#[cfg(windows)]
fn main() {
    imp::main();
}

#[cfg(not(windows))]
fn main() {}
