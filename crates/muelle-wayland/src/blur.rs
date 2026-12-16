//! Background blur for the dock's glass, through whichever protocol the
//! compositor advertises (plan-linux.md §7.2): `ext-background-effect`
//! (Cosmic, Hyprland) or `org_kde_kwin_blur` (KWin). Compositors without
//! either get the translucent fill only.

use wayland_client::{
    Dispatch, QueueHandle,
    protocol::{wl_compositor, wl_region, wl_surface},
};
use wayland_protocols::ext::background_effect::v1::client::{
    ext_background_effect_manager_v1, ext_background_effect_surface_v1,
};
use wayland_protocols_plasma::blur::client::{org_kde_kwin_blur, org_kde_kwin_blur_manager};

/// An applied `ext-background-effect`: the region and the effect object,
/// kept alive so the compositor keeps blurring behind the surface.
pub struct ExtBlur {
    #[allow(dead_code)]
    region: wl_region::WlRegion,
    #[allow(dead_code)]
    effect: ext_background_effect_surface_v1::ExtBackgroundEffectSurfaceV1,
}

impl ExtBlur {
    /// Creates a full-surface blur region and applies it to `surface`.
    pub fn new<Q>(
        compositor: &wl_compositor::WlCompositor,
        manager: &ext_background_effect_manager_v1::ExtBackgroundEffectManagerV1,
        surface: &wl_surface::WlSurface,
        qh: &QueueHandle<Q>,
        width: i32,
        height: i32,
    ) -> Self
    where
        Q: 'static
            + Dispatch<wl_region::WlRegion, ()>
            + Dispatch<ext_background_effect_surface_v1::ExtBackgroundEffectSurfaceV1, ()>,
    {
        let region = compositor.create_region(qh, ());
        region.add(0, 0, width, height);
        let effect = manager.get_background_effect(surface, qh, ());
        effect.set_blur_region(Some(&region));
        Self { region, effect }
    }
}

/// An applied KDE blur object.
pub struct KdeBlur {
    #[allow(dead_code)]
    blur: org_kde_kwin_blur::OrgKdeKwinBlur,
}

impl KdeBlur {
    /// Binds the KDE blur manager's blur to `surface` and commits it. A null
    /// region means "the whole surface".
    pub fn new<Q>(
        manager: &org_kde_kwin_blur_manager::OrgKdeKwinBlurManager,
        surface: &wl_surface::WlSurface,
        qh: &QueueHandle<Q>,
    ) -> Self
    where
        Q: 'static + Dispatch<org_kde_kwin_blur::OrgKdeKwinBlur, ()>,
    {
        let blur = manager.create(surface, qh, ());
        blur.set_region(None);
        blur.commit();
        Self { blur }
    }
}
