//! The live dock: Wayland connection, capability check, one layer-shell
//! surface per output, the calloop event loop and the frame-driven drawing
//! (plan-linux.md §7.2).
//!
//! Frames are requested only while the magnification animates or the pointer
//! moved, so an idle dock costs nothing. All dispatch data is `()`; docks are
//! found by object id.

use std::{collections::HashMap, os::fd::AsFd, time::Instant};

use calloop::{EventLoop, Interest, Mode, PostAction, generic::Generic};
use muelle_wayland::{
    blur::{ExtBlur, KdeBlur},
    buffer::Pool,
    capabilities::Capabilities,
    layer::DockSurface,
    output::OutputInfo,
};
use wayland_client::{
    Connection, Dispatch, Proxy, QueueHandle, WEnum,
    backend::ObjectId,
    protocol::{
        wl_buffer, wl_callback, wl_compositor, wl_output, wl_pointer, wl_region, wl_registry,
        wl_seat, wl_shm, wl_shm_pool, wl_surface,
    },
};
use wayland_protocols::ext::background_effect::v1::client::ext_background_effect_manager_v1;
use wayland_protocols_plasma::blur::client::org_kde_kwin_blur_manager;
use wayland_protocols_wlr::layer_shell::v1::client::{zwlr_layer_shell_v1, zwlr_layer_surface_v1};

use crate::{
    app_config::AppConfig,
    draw,
    icons::IconCache,
    launch,
    scene::{DockItem, Scene},
};

/// Generated-code version ceilings; binds never exceed what the client can
/// actually send.
const COMPOSITOR_VERSION: u32 = 7;
const SHM_VERSION: u32 = 3;
const SEAT_VERSION: u32 = 11;
const OUTPUT_VERSION: u32 = 4;
const LAYER_SHELL_VERSION: u32 = 4;
const EXT_BLUR_VERSION: u32 = 1;
const KDE_BLUR_VERSION: u32 = 2;

/// One output's dock instance.
struct Dock {
    output: wl_output::WlOutput,
    layer: DockSurface,
    #[allow(dead_code)]
    blur_ext: Option<ExtBlur>,
    #[allow(dead_code)]
    blur_kde: Option<KdeBlur>,
    pool: Option<Pool>,
    frame_pending: bool,
    needs_draw: bool,
    configured: bool,
    closed: bool,
    scale: u32,
}

/// Everything the dispatch handlers share.
struct App {
    conn: Connection,
    qh: QueueHandle<App>,
    caps: Capabilities,
    globals: Vec<(String, u32)>,
    compositor: Option<wl_compositor::WlCompositor>,
    shm: Option<wl_shm::WlShm>,
    seat: Option<wl_seat::WlSeat>,
    layer_shell: Option<zwlr_layer_shell_v1::ZwlrLayerShellV1>,
    ext_blur_mgr: Option<ext_background_effect_manager_v1::ExtBackgroundEffectManagerV1>,
    kde_blur_mgr: Option<org_kde_kwin_blur_manager::OrgKdeKwinBlurManager>,
    seat_pointer_bound: bool,
    outputs: Vec<(wl_output::WlOutput, OutputInfo)>,
    docks: Vec<Dock>,
    dock_by_surface: HashMap<ObjectId, usize>,
    pointer_dock: Option<usize>,
    pointer_x: f64,
    scene: Scene,
    icons: IconCache,
    index: muelle_xdg::matcher::DesktopIndex,
    dark: bool,
    running: bool,
    last_tick: Instant,
    /// How many `wl_output` globals have sent `Done`; wlroots compositors
    /// deliver output events after the startup sync, so the dock decides on
    /// `Done`, not after the roundtrip.
    outputs_done: usize,
}

/// Runs the dock until every output's surface closes or the loop errors.
///
/// # Errors
/// When the session has no Wayland socket, the compositor lacks layer-shell,
/// no output reports geometry, or the event loop fails.
pub fn run(config: &AppConfig) -> Result<(), String> {
    let conn = muelle_wayland::connect()
        .map_err(|error| format!("cannot connect to a Wayland compositor: {error}"))?;
    let mut queue = conn.new_event_queue();
    let qh = queue.handle();
    let items: Vec<DockItem> = config.items.iter().map(DockItem::from_entry).collect();
    crate::log_msg!(
        "INFO",
        "dock items: {}",
        items
            .iter()
            .map(|item| item.name.as_str())
            .collect::<Vec<&str>>()
            .join(", ")
    );
    let scene = Scene::new(
        items,
        config.icon_size,
        config.magnification,
        config.magnified_size,
    );
    let mut app = App {
        conn: conn.clone(),
        qh,
        caps: Capabilities::default(),
        globals: Vec::new(),
        compositor: None,
        shm: None,
        seat: None,
        layer_shell: None,
        ext_blur_mgr: None,
        kde_blur_mgr: None,
        seat_pointer_bound: false,
        outputs: Vec::new(),
        docks: Vec::new(),
        dock_by_surface: HashMap::new(),
        pointer_dock: None,
        pointer_x: 0.0,
        scene,
        icons: IconCache::new(),
        index: muelle_xdg::matcher::DesktopIndex::scan_system(),
        dark: config.dark,
        running: true,
        last_tick: Instant::now(),
        outputs_done: 0,
    };

    // Collect and bind the globals; the roundtrip flushes everything the
    // server announces before our sync object.
    conn.display().get_registry(&app.qh, ());
    // The queue's roundtrip dispatches the globals into `app`; the plain
    // connection roundtrip only waits for the sync reply.
    queue
        .roundtrip(&mut app)
        .map_err(|error| format!("Wayland roundtrip failed: {error}"))?;
    // The roundtrip dispatches the registry globals — and with them creates
    // every bind request — but returns as soon as the sync callback lands,
    // which can happen before those requests are flushed. Without this flush
    // the compositor never learns about the binds (wl_output in particular)
    // and sends no further events, so the fd source below would never fire.
    queue
        .flush()
        .map_err(|error| format!("flushing the global binds: {error}"))?;
    app.caps = Capabilities::from_globals(&app.globals);
    crate::log_msg!("INFO", "capabilities: {}", app.caps.describe());
    if !app.caps.usable() {
        return Err(no_layer_shell_message(&app.caps));
    }

    // Synchronous servers (events before the sync) get their docks here;
    // wlroots sends output events after the roundtrip and the `Done`
    // dispatch places them there. Outputs without geometry yet are left to
    // the `Done` path so the warning in `create_dock` stays meaningful.
    let count = app.outputs.len();
    for index in 0..count {
        if app.outputs[index].1.width > 0 {
            app.create_dock(index);
        }
    }

    // calloop polls a duplicate of the Wayland fd; the callback owns the
    // queue, the app state and the loop signal. The give-up message travels
    // out through a shared cell because the closure owns everything else.
    let outcome = std::rc::Rc::new(std::cell::RefCell::new(None));
    let outcome_cb = std::rc::Rc::clone(&outcome);
    let fd = queue
        .as_fd()
        .try_clone_to_owned()
        .map_err(|error| format!("duplicating the Wayland fd: {error}"))?;
    let mut event_loop =
        EventLoop::<()>::try_new().map_err(|error| format!("event loop: {error}"))?;
    let signal = event_loop.get_signal();
    event_loop
        .handle()
        .insert_source(
            Generic::new(fd, Interest::READ, Mode::Level),
            move |_readiness, _fd, _data| {
                // The guard must be consumed: dropping it cancels the read.
                if let Some(guard) = queue.prepare_read()
                    && let Err(error) = guard.read()
                {
                    let would_block = matches!(
                        &error,
                        wayland_client::backend::WaylandError::Io(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                    );
                    if !would_block {
                        crate::log_msg!("ERROR", "Wayland read failed: {error}");
                        return Ok(PostAction::Remove);
                    }
                }
                if let Err(error) = queue.dispatch_pending(&mut app) {
                    crate::log_msg!("ERROR", "Wayland dispatch failed: {error:?}");
                    return Ok(PostAction::Remove);
                }
                app.conn.flush().ok();
                if !app.running {
                    if app.docks.is_empty() {
                        *outcome_cb.borrow_mut() = Some(
                            "no wl_output reported geometry; cannot place the dock".to_owned(),
                        );
                    }
                    signal.stop();
                    return Ok(PostAction::Remove);
                }
                Ok(PostAction::Continue)
            },
        )
        .map_err(|error| format!("event loop source: {error}"))?;
    event_loop
        .run(None, &mut (), |_| {})
        .map_err(|error| format!("event loop: {error}"))?;
    if let Some(message) = outcome.borrow().clone() {
        return Err(message);
    }
    Ok(())
}

fn no_layer_shell_message(caps: &Capabilities) -> String {
    format!(
        "this compositor does not advertise zwlr_layer_shell_v1, so the dock cannot attach \
         to the screen ({}). GNOME/Mutter — Zorin OS's default — has no layer-shell support: \
         run Muelle on a wlroots compositor such as sway, or wait for the GNOME extension \
         port (plan-linux.md §7.2, post-beta).",
        caps.describe()
    )
}

impl App {
    fn create_dock(&mut self, output_index: usize) {
        let Some((output, info)) = self.outputs.get(output_index) else {
            return;
        };
        if info.width == 0 || info.height == 0 {
            crate::log_msg!("WARN", "output {} has no mode yet; skipping", info.name);
            return;
        }
        if self
            .docks
            .iter()
            .any(|dock| dock.output.id() == output.id())
        {
            return;
        }
        let (Some(compositor), Some(layer_shell)) = (&self.compositor, &self.layer_shell) else {
            return;
        };
        let scale = info.integer_scale();
        let (surface_w, surface_h) = self.scene.surface_size();
        let zone = self.scene.rest_height().ceil() as i32;
        let layer = DockSurface::new(
            compositor,
            layer_shell,
            &self.qh,
            output,
            surface_w.ceil() as u32,
            surface_h.ceil() as u32,
            zone,
            0,
        );
        let blur_ext = self.ext_blur_mgr.as_ref().map(|manager| {
            ExtBlur::new(
                compositor,
                manager,
                layer.surface(),
                &self.qh,
                surface_w.ceil() as i32,
                surface_h.ceil() as i32,
            )
        });
        let blur_kde = self
            .kde_blur_mgr
            .as_ref()
            .map(|manager| KdeBlur::new(manager, layer.surface(), &self.qh));
        let index = self.docks.len();
        self.docks.push(Dock {
            output: output.clone(),
            layer,
            blur_ext,
            blur_kde,
            pool: None,
            frame_pending: false,
            needs_draw: false,
            configured: false,
            closed: false,
            scale,
        });
        self.dock_by_surface
            .insert(self.docks[index].layer.surface().id(), index);
        crate::log_msg!(
            "INFO",
            "dock placed on output {} ({}x{})",
            info.name,
            info.width,
            info.height
        );
    }

    fn dock_for_surface(&self, surface: &wl_surface::WlSurface) -> Option<usize> {
        self.dock_by_surface.get(&surface.id()).copied()
    }

    fn dock_for_layer(&self, layer: &zwlr_layer_surface_v1::ZwlrLayerSurfaceV1) -> Option<usize> {
        self.docks
            .iter()
            .position(|dock| dock.layer.layer_surface().id() == layer.id())
    }

    /// Asks for a frame on the dock's surface unless one is already pending.
    fn request_frame(&mut self, index: usize) {
        let Some(dock) = self.docks.get(index) else {
            return;
        };
        if dock.frame_pending || !dock.configured || dock.closed {
            return;
        }
        dock.layer.surface().frame(&self.qh, ());
        self.docks[index].frame_pending = true;
        self.docks[index].needs_draw = true;
    }

    /// Renders one frame into the dock's pool, attaches and commits it.
    fn draw(&mut self, index: usize) {
        let scale = self.docks[index].scale as f32;
        let (surface_w, surface_h) = self.scene.surface_size();
        let width = (surface_w * scale).ceil().max(1.0) as u32;
        let height = (surface_h * scale).ceil().max(1.0) as u32;
        let Some(shm) = self.shm.clone() else {
            return;
        };
        if self.docks[index]
            .pool
            .as_ref()
            .is_none_or(|pool| pool.size() != (width, height))
        {
            match Pool::new(&shm, &self.qh, width, height, "muelle-frame") {
                Ok(pool) => self.docks[index].pool = Some(pool),
                Err(error) => {
                    crate::log_msg!("ERROR", "shm pool for {width}x{height}: {error}");
                    return;
                }
            }
        }
        let pixmap = draw::render(&self.scene, &mut self.icons, scale, self.dark);
        let dock = &mut self.docks[index];
        let Some(pool) = dock.pool.as_mut() else {
            return;
        };
        if let Err(error) = pool.write_frame(pixmap.data()) {
            crate::log_msg!("ERROR", "frame write: {error}");
            return;
        }
        let surface = dock.layer.surface();
        surface.attach(Some(pool.buffer()), 0, 0);
        surface.commit();
        surface.frame(&self.qh, ());
        dock.frame_pending = true;
        dock.needs_draw = false;
    }
}

// Objects whose events the dock ignores.
wayland_client::delegate_noop!(App: ignore wl_compositor::WlCompositor);
wayland_client::delegate_noop!(App: ignore wl_surface::WlSurface);
wayland_client::delegate_noop!(App: ignore wl_shm::WlShm);
wayland_client::delegate_noop!(App: ignore wl_shm_pool::WlShmPool);
wayland_client::delegate_noop!(App: ignore wl_buffer::WlBuffer);
wayland_client::delegate_noop!(App: ignore wl_region::WlRegion);
wayland_client::delegate_noop!(App: ignore
    wayland_protocols::ext::background_effect::v1::client::ext_background_effect_surface_v1::ExtBackgroundEffectSurfaceV1);
wayland_client::delegate_noop!(App: ignore
    wayland_protocols_plasma::blur::client::org_kde_kwin_blur::OrgKdeKwinBlur);
wayland_client::delegate_noop!(App: ignore zwlr_layer_shell_v1::ZwlrLayerShellV1);
wayland_client::delegate_noop!(App: ignore
    wayland_protocols::ext::background_effect::v1::client::ext_background_effect_manager_v1::ExtBackgroundEffectManagerV1);
wayland_client::delegate_noop!(App: ignore
    wayland_protocols_plasma::blur::client::org_kde_kwin_blur_manager::OrgKdeKwinBlurManager);

impl Dispatch<wl_registry::WlRegistry, ()> for App {
    fn event(
        state: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let wl_registry::Event::Global {
            name,
            interface,
            version,
        } = event
        else {
            return;
        };
        state.globals.push((interface.clone(), version));
        match interface.as_str() {
            "wl_compositor" => {
                state.compositor = Some(registry.bind::<wl_compositor::WlCompositor, _, _>(
                    name,
                    version.min(COMPOSITOR_VERSION),
                    qh,
                    (),
                ));
            }
            "wl_shm" => {
                state.shm = Some(registry.bind::<wl_shm::WlShm, _, _>(
                    name,
                    version.min(SHM_VERSION),
                    qh,
                    (),
                ));
            }
            "wl_seat" => {
                state.seat = Some(registry.bind::<wl_seat::WlSeat, _, _>(
                    name,
                    version.min(SEAT_VERSION),
                    qh,
                    (),
                ));
            }
            "wl_output" => {
                let output = registry.bind::<wl_output::WlOutput, _, _>(
                    name,
                    version.min(OUTPUT_VERSION),
                    qh,
                    (),
                );
                state.outputs.push((output.clone(), OutputInfo::default()));
            }
            "zwlr_layer_shell_v1" => {
                state.layer_shell = Some(
                    registry.bind::<zwlr_layer_shell_v1::ZwlrLayerShellV1, _, _>(
                        name,
                        version.min(LAYER_SHELL_VERSION),
                        qh,
                        (),
                    ),
                );
            }
            "ext_background_effect_manager_v1" => {
                state.ext_blur_mgr = Some(
                    registry.bind::<
                        ext_background_effect_manager_v1::ExtBackgroundEffectManagerV1,
                        _,
                        _,
                    >(name, version.min(EXT_BLUR_VERSION), qh, ()),
                );
            }
            "org_kde_kwin_blur_manager" => {
                state.kde_blur_mgr = Some(
                    registry.bind::<org_kde_kwin_blur_manager::OrgKdeKwinBlurManager, _, _>(
                        name,
                        version.min(KDE_BLUR_VERSION),
                        qh,
                        (),
                    ),
                );
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_output::WlOutput, ()> for App {
    fn event(
        state: &mut Self,
        output: &wl_output::WlOutput,
        event: wl_output::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_output::Event::Done = event {
            // Geometry is complete; place the dock once the globals are
            // bound (the roundtrip may have ended before this output).
            state.outputs_done += 1;
            if state.caps.usable()
                && let Some(index) = state
                    .outputs
                    .iter()
                    .position(|(known, _)| known.id() == output.id())
            {
                state.create_dock(index);
            }
            // Every output answered and none could host a dock: give up
            // instead of idling forever.
            if state.outputs_done >= state.outputs.len() && state.docks.is_empty() {
                state.running = false;
            }
            return;
        }
        let Some((_, info)) = state
            .outputs
            .iter_mut()
            .find(|(known, _)| known.id() == output.id())
        else {
            return;
        };
        match event {
            wl_output::Event::Geometry { x, y, .. } => {
                info.x = x;
                info.y = y;
            }
            // The mode carries the pixel size. `Geometry`'s physical_width
            // is millimetres — and zero on wlroots — so it cannot be a size.
            wl_output::Event::Mode {
                width,
                height,
                flags,
                ..
            } if flags == wayland_client::WEnum::Value(wl_output::Mode::Current) => {
                info.width = width.max(0) as u32;
                info.height = height.max(0) as u32;
            }
            wl_output::Event::Scale { factor } => info.scale = factor,
            wl_output::Event::Name { name } => info.name = name,
            _ => {}
        }
    }
}

impl Dispatch<wl_seat::WlSeat, ()> for App {
    fn event(
        state: &mut Self,
        seat: &wl_seat::WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let wl_seat::Event::Capabilities { capabilities } = event else {
            return;
        };
        if state.seat_pointer_bound {
            return;
        }
        if matches!(capabilities, WEnum::Value(wl_seat::Capability::Pointer)) {
            state.seat_pointer_bound = true;
            let _ = seat.get_pointer(qh, ());
        }
    }
}

impl Dispatch<wl_pointer::WlPointer, ()> for App {
    fn event(
        state: &mut Self,
        _pointer: &wl_pointer::WlPointer,
        event: wl_pointer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            wl_pointer::Event::Enter {
                surface, surface_x, ..
            } => {
                if let Some(index) = state.dock_for_surface(&surface) {
                    state.pointer_dock = Some(index);
                    state.pointer_x = surface_x;
                    let scale = state.docks[index].scale.max(1) as f64;
                    state.scene.pointer_motion((surface_x / scale) as f32);
                    state.request_frame(index);
                }
            }
            wl_pointer::Event::Motion { surface_x, .. } => {
                let Some(index) = state.pointer_dock else {
                    return;
                };
                state.pointer_x = surface_x;
                let scale = state
                    .docks
                    .get(index)
                    .map_or(1.0, |dock| f64::from(dock.scale.max(1)));
                state.scene.pointer_motion((surface_x / scale) as f32);
                state.request_frame(index);
            }
            wl_pointer::Event::Leave { surface, .. } => {
                if let Some(index) = state.pointer_dock
                    && state.dock_for_surface(&surface) == Some(index)
                {
                    state.pointer_dock = None;
                    state.scene.pointer_leave();
                    state.request_frame(index);
                }
            }
            wl_pointer::Event::Button {
                button,
                state: pressed,
                ..
            } => {
                let pressed = matches!(pressed, WEnum::Value(wl_pointer::ButtonState::Pressed));
                if !launch::is_left_press(button, pressed) {
                    return;
                }
                let Some(index) = state.pointer_dock else {
                    return;
                };
                let scale = state
                    .docks
                    .get(index)
                    .map_or(1.0, |dock| f64::from(dock.scale.max(1)));
                let logical_x = (state.pointer_x / scale) as f32;
                if let Some(item) = state.scene.icon_at(logical_x)
                    && let Some(item) = state.scene.items.get(item)
                    && let Some(entry) = state.index.by_id(&item.id)
                {
                    match launch::launch(entry) {
                        Ok(pid) => {
                            crate::log_msg!("INFO", "launched {} (pid {pid})", item.id)
                        }
                        Err(error) => {
                            crate::log_msg!("ERROR", "launch {}: {error}", item.id)
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<zwlr_layer_surface_v1::ZwlrLayerSurfaceV1, ()> for App {
    fn event(
        state: &mut Self,
        layer: &zwlr_layer_surface_v1::ZwlrLayerSurfaceV1,
        event: zwlr_layer_surface_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            zwlr_layer_surface_v1::Event::Configure {
                serial,
                width,
                height,
            } => {
                let Some(index) = state.dock_for_layer(layer) else {
                    return;
                };
                state.docks[index].layer.ack(serial);
                state.docks[index].layer.mark_configured(width, height);
                state.docks[index].configured = true;
                state.draw(index);
            }
            zwlr_layer_surface_v1::Event::Closed => {
                let Some(index) = state.dock_for_layer(layer) else {
                    return;
                };
                state.docks[index].closed = true;
                crate::log_msg!("INFO", "dock surface closed on output {}", index);
                if state.docks.iter().all(|dock| dock.closed) {
                    state.running = false;
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_callback::WlCallback, ()> for App {
    fn event(
        state: &mut Self,
        _callback: &wl_callback::WlCallback,
        _event: wl_callback::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let dt = state.last_tick.elapsed().as_secs_f32();
        state.last_tick = Instant::now();
        state.scene.step(dt);
        let animating = state.scene.animating();
        for index in 0..state.docks.len() {
            if !state.docks[index].frame_pending {
                continue;
            }
            state.docks[index].frame_pending = false;
            let redraw = state.docks[index].configured
                && !state.docks[index].closed
                && (animating || state.docks[index].needs_draw);
            if redraw {
                state.draw(index);
            } else {
                state.docks[index].needs_draw = false;
            }
        }
    }
}
