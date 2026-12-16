//! The layer-shell dock surface: one per output, anchored to the bottom edge
//! of its output, on the `top` layer (plan-linux.md §7.2).
//!
//! Event handling (configure acks, closed) lives in the app's `State`; this
//! module owns construction and the surface-side state.

use wayland_client::{
    Dispatch, QueueHandle,
    protocol::{wl_compositor, wl_output, wl_region, wl_surface},
};
use wayland_protocols_wlr::layer_shell::v1::client::{zwlr_layer_shell_v1, zwlr_layer_surface_v1};

/// Namespace the compositor sees for Muelle's layer surfaces.
pub const NAMESPACE: &str = "muelle";

/// One dock instance bound to one output.
pub struct DockSurface {
    surface: wl_surface::WlSurface,
    layer_surface: zwlr_layer_surface_v1::ZwlrLayerSurfaceV1,
    /// Size in surface-local pixels from the latest configure, if any.
    configured: Option<(u32, u32)>,
}

impl DockSurface {
    /// Creates the surface, assigns the layer role and sends the initial
    /// geometry requests. The compositor answers with a configure event; the
    /// app acks it there and calls [`DockSurface::mark_configured`].
    #[allow(clippy::too_many_arguments)]
    pub fn new<Q>(
        compositor: &wl_compositor::WlCompositor,
        layer_shell: &zwlr_layer_shell_v1::ZwlrLayerShellV1,
        qh: &QueueHandle<Q>,
        output: &wl_output::WlOutput,
        width: u32,
        height: u32,
        exclusive_zone: i32,
        bottom_margin: i32,
    ) -> Self
    where
        Q: 'static + Dispatch<wl_surface::WlSurface, ()> + Dispatch<wl_region::WlRegion, ()>,
        Q: 'static + Dispatch<zwlr_layer_surface_v1::ZwlrLayerSurfaceV1, ()>,
    {
        let surface = compositor.create_surface(qh, ());
        let layer_surface = layer_shell.get_layer_surface(
            &surface,
            Some(output),
            zwlr_layer_shell_v1::Layer::Top,
            String::from(NAMESPACE),
            qh,
            (),
        );
        layer_surface.set_size(width, height);
        layer_surface.set_anchor(zwlr_layer_surface_v1::Anchor::Bottom);
        layer_surface.set_exclusive_zone(exclusive_zone);
        layer_surface
            .set_keyboard_interactivity(zwlr_layer_surface_v1::KeyboardInteractivity::None);
        layer_surface.set_margin(0, 0, bottom_margin, 0);
        // Initial commit without a buffer, as the protocol requires before
        // the first configure.
        surface.commit();
        Self {
            surface,
            layer_surface,
            configured: None,
        }
    }

    #[must_use]
    pub fn surface(&self) -> &wl_surface::WlSurface {
        &self.surface
    }

    #[must_use]
    pub fn layer_surface(&self) -> &zwlr_layer_surface_v1::ZwlrLayerSurfaceV1 {
        &self.layer_surface
    }

    /// Awaits a configure with this serial.
    pub fn ack(&self, serial: u32) {
        self.layer_surface.ack_configure(serial);
    }

    /// Resizes the surface for the next commit.
    pub fn set_size(&self, width: u32, height: u32) {
        self.layer_surface.set_size(width, height);
    }

    /// Records the size from a configure event.
    pub fn mark_configured(&mut self, width: u32, height: u32) {
        self.configured = Some((width, height));
    }

    /// Size reported by the latest configure, in surface-local pixels.
    #[must_use]
    pub fn configured_size(&self) -> Option<(u32, u32)> {
        self.configured
    }

    #[must_use]
    pub fn is_configured(&self) -> bool {
        self.configured.is_some()
    }
}
