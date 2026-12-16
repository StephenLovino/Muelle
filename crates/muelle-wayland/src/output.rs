//! What the app knows about one `wl_output`: its name, position and current
//! mode, filled from the output's events as they arrive (plan-linux.md §7.2).

/// One display's geometry, updated from `wl_output` events.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OutputInfo {
    /// `wl_output.name` (protocol v2+); empty until the event arrives.
    pub name: String,
    /// Global coordinates of the output's top-left corner.
    pub x: i32,
    pub y: i32,
    /// Current mode, in physical pixels.
    pub width: u32,
    pub height: u32,
    /// Integer scale factor from the `scale` event; 1 until it arrives.
    pub scale: i32,
}

impl OutputInfo {
    #[must_use]
    pub fn width(&self) -> u32 {
        self.width
    }

    #[must_use]
    pub fn height(&self) -> u32 {
        self.height
    }

    /// Effective integer scale, clamped to at least 1.
    #[must_use]
    pub fn integer_scale(&self) -> u32 {
        self.scale.max(1) as u32
    }
}
