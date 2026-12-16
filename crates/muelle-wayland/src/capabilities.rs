//! Compositor capability detection from the advertised globals
//! (plan-linux.md §7.2). The dock needs `wl_compositor`, `wl_shm` and
//! `zwlr_layer_shell_v1` to draw at all; everything else is an enhancement
//! (blur, fractional scale, viewport).

/// How the compositor wants its background blur applied, if at all.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum BlurSupport {
    /// No blur protocol advertised.
    #[default]
    None,
    /// `ext-background-effect` (Cosmic, Hyprland, newer wlroots forks).
    ExtBackgroundEffect,
    /// `org_kde_kwin_blur` (KWin, KDE-compatible compositors).
    KdeBlur,
}

/// What the compositor of the current session offers, decided once from the
/// registry globals.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Capabilities {
    pub compositor: bool,
    pub shm: bool,
    pub seat: bool,
    pub layer_shell: bool,
    pub blur: BlurSupport,
    pub fractional_scale: bool,
    pub viewporter: bool,
}

impl Capabilities {
    /// Decides from the `(interface, version)` pairs the registry announced.
    #[must_use]
    pub fn from_globals(globals: &[(String, u32)]) -> Self {
        let has = |name: &str| globals.iter().any(|(interface, _)| interface == name);
        let blur = if has("ext_background_effect_manager_v1") {
            BlurSupport::ExtBackgroundEffect
        } else if has("org_kde_kwin_blur_manager") {
            BlurSupport::KdeBlur
        } else {
            BlurSupport::None
        };
        Self {
            compositor: has("wl_compositor"),
            shm: has("wl_shm"),
            seat: has("wl_seat"),
            layer_shell: has("zwlr_layer_shell_v1"),
            blur,
            fractional_scale: has("wp_fractional_scale_manager_v1"),
            viewporter: has("wp_viewporter"),
        }
    }

    /// Whether the dock can draw at all.
    #[must_use]
    pub fn usable(&self) -> bool {
        self.compositor && self.shm && self.layer_shell
    }

    /// One-line human summary for the log and the diagnostics message.
    #[must_use]
    pub fn describe(&self) -> String {
        let blur = match self.blur {
            BlurSupport::None => "no blur".to_owned(),
            BlurSupport::ExtBackgroundEffect => "ext-background-effect blur".to_owned(),
            BlurSupport::KdeBlur => "KDE blur".to_owned(),
        };
        format!(
            "layer-shell: {}, compositor: {}, shm: {}, seat: {}, {blur}, fractional-scale: {}, viewporter: {}",
            yes(self.layer_shell),
            yes(self.compositor),
            yes(self.shm),
            yes(self.seat),
            yes(self.fractional_scale),
            yes(self.viewporter),
        )
    }
}

fn yes(value: bool) -> &'static str {
    if value { "yes" } else { "no" }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn global(name: &str) -> (String, u32) {
        (name.to_owned(), 1)
    }

    #[test]
    fn detects_the_full_stack() {
        let caps = Capabilities::from_globals(&[
            global("wl_compositor"),
            global("wl_shm"),
            global("wl_seat"),
            global("zwlr_layer_shell_v1"),
            global("ext_background_effect_manager_v1"),
            global("wp_fractional_scale_manager_v1"),
            global("wp_viewporter"),
        ]);
        assert!(caps.usable());
        assert_eq!(caps.blur, BlurSupport::ExtBackgroundEffect);
        assert!(caps.fractional_scale && caps.viewporter && caps.seat);
    }

    #[test]
    fn kde_blur_is_the_fallback() {
        let caps = Capabilities::from_globals(&[
            global("wl_compositor"),
            global("wl_shm"),
            global("zwlr_layer_shell_v1"),
            global("org_kde_kwin_blur_manager"),
        ]);
        assert_eq!(caps.blur, BlurSupport::KdeBlur);
    }

    #[test]
    fn mutter_without_layer_shell_is_not_usable() {
        // GNOME/Mutter advertises the core globals but no layer shell.
        let caps = Capabilities::from_globals(&[
            global("wl_compositor"),
            global("wl_shm"),
            global("wl_seat"),
            global("wl_output"),
        ]);
        assert!(!caps.usable());
        assert_eq!(caps.blur, BlurSupport::None);
    }

    #[test]
    fn describe_mentions_every_feature() {
        let text = Capabilities::default().describe();
        for word in ["layer-shell", "compositor", "shm", "seat", "blur"] {
            assert!(text.contains(word), "{text} lacks {word}");
        }
    }
}
