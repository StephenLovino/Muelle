//! The Linux compositor layer: capability detection, the layer-shell dock
//! surface per output, shm buffers and the glass blur (plan-linux.md §7.2).
//!
//! The event loop itself lives in `apps/dock-linux`; this crate provides the
//! pieces it assembles. Pure Rust throughout: `wayland-client` speaks the
//! wire protocol without `libwayland` (D-03).
#![cfg(target_os = "linux")]

pub mod blur;
pub mod buffer;
pub mod capabilities;
pub mod layer;
pub mod output;

pub use wayland_client::protocol::{
    wl_buffer, wl_callback, wl_compositor, wl_output, wl_pointer, wl_region, wl_registry, wl_seat,
    wl_shm, wl_shm_pool, wl_surface,
};
pub use wayland_client::{Connection, Dispatch, QueueHandle};
pub use wayland_protocols_wlr::layer_shell::v1::client::{
    zwlr_layer_shell_v1, zwlr_layer_surface_v1,
};

/// Connect to the compositor of the current session.
///
/// # Errors
/// When `WAYLAND_DISPLAY`/`XDG_RUNTIME_DIR` are missing or the socket refuses
/// the connection; the caller turns this into the "no Wayland session" or
/// "no layer-shell" diagnostic.
pub fn connect() -> Result<Connection, wayland_client::ConnectError> {
    Connection::connect_to_env()
}
