//! Thin binary target for the Windows-only implementation in
//! `src/impl/spike_device_battery.rs`, cfg-gated so the crate compiles empty on Linux
//! (plan-linux.md §7.3). The implementation file is unchanged.

#[cfg(windows)]
#[path = "../impl/spike_device_battery.rs"]
mod imp;

#[cfg(windows)]
fn main() {
    imp::main();
}

#[cfg(not(windows))]
fn main() {}
