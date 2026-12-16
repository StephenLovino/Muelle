//! The Linux desktop integrations: portals, logind, systemd user units,
//! UPower, NetworkManager, StatusNotifierItem, MPRIS, BlueZ, GeoClue and
//! global shortcuts, each a small module that subscribes and unsubscribes.
//! See plan-linux.md §5.7.
//!
//! Phase 0 skeleton: the modules land with the phases that need them.
#![cfg(target_os = "linux")]
