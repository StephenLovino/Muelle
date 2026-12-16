//! The Linux compositor layer: Wayland registry and capability detection,
//! layer-shell surfaces per output, the frame scheduler, shm buffer pool,
//! blur, input region, drag and drop, activation tokens and the toplevel
//! backends (KDE, wlroots family, COSMIC). See plan-linux.md §7.2.
//!
//! Phase 0 skeleton: the modules land with the phases that need them.
#![cfg(target_os = "linux")]
