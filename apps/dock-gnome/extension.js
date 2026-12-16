// Muelle — the macOS-style dock, as a GNOME Shell extension.
//
// Mutter offers no layer-shell and no docking protocol to third parties
// (plan-linux.md §4.3), so this port lives inside the shell itself: option B
// of §4.3, a GJS/St re-implementation of `apps/dock-linux`. The model is a
// line-by-line port of the Rust side — pinned desktop entries
// (`app_config.rs`), the elastic-band magnification (`muelle-core::magnify`)
// and the critically damped spring (`muelle-core::spring`) — rendered as an
// St glass strip with the same palette and metrics.
//
// Deviations from the Rust dock, recorded in plan-linux.md §20:
// - pins come from ~/.config/muelle/gnome-dock.json, written by prefs.js
//   (the settings window); without that file the dock seeds from the
//   candidate list below, so both docks behave identically on a first run;
// - single monitor (the primary one); per-output docks land later;
// - the chrome actor carries the magnification headroom, so the reserved
//   strip is a bit taller than the Rust exclusive zone;
// - no running-app indicators yet (Phase 2 parity: icons only).

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// --- model constants: apps/dock-linux/src/{app_config,scene}.rs -----------

/** Apps to seed when the config has no pins yet, in preference order. Ids
 * that are not installed are skipped, so one list serves every distro. */
const SEED_CANDIDATES = [
    'org.gnome.Nautilus',
    'firefox',
    'firefox_firefox',
    'org.mozilla.firefox',
    'chromium',
    'chromium-browser',
    'google-chrome',
    'org.gnome.TextEditor',
    'org.gnome.Terminal',
    'org.gnome.Settings',
    'gnome-control-center',
    'org.gnome.SystemMonitor',
    'org.gnome.FileRoller',
    'file-roller',
    'org.gnome.Evince',
    'evince',
    'thunar',
    'org.xfce.Thunar',
    'nemo',
    'dolphin',
    'org.kde.dolphin',
    'konsole',
    'org.kde.konsole',
    'code',
    'codium',
    'spotify',
    'vlc',
    'org.videolan.VLC',
    'gimp',
    'org.gimp.GIMP',
    'inkscape',
    'org.inkscape.Inkscape',
    'blender',
    'org.blender.Blender',
    'steam',
];

/** How many seeded pins the dock shows on a first run. */
const SEED_LIMIT = 10;

const ICON_SIZE = 48; // Metrics.icon default
const GAP = 12; // Metrics.gap
const PADDING = 9; // Metrics.padding
const MAGNIFIED_SIZE = 64; // config default magnified_size
const REST_DISTANCE = 0.001; // spring.rs
const REST_VELOCITY = 0.01; // spring.rs

// Animation defaults, softer than scene.rs (4.4·icon range, omega 30): on a
// ~10-icon strip those made the whole dock dance ("too much jumping").
// Both are tunable live from prefs.js.
const MAGNIFY_DEFAULT = true;
const RANGE_DEFAULT = ICON_SIZE * 3.0; // falloff reaches ~3 icons
const STIFFNESS_DEFAULT = 16.0; // spring omega, rad/s

// Derived geometry, mirroring scene.rs::Scene::new.
const MAX_SCALE = MAGNIFIED_SIZE / ICON_SIZE;
const VERTICAL_GROWTH = (MAX_SCALE - 1.0) * ICON_SIZE; // headroom above glass
const GLASS_HEIGHT = ICON_SIZE + PADDING * 2; // 66
const DOCK_HEIGHT = GLASS_HEIGHT + VERTICAL_GROWTH; // 82

// --- math ports: muelle-core::{magnify,spring} ----------------------------

/** `f(d) = 1 − 3d² + 2d³`: 1 under the cursor, 0 from `d = 1` onward. */
function falloff(d) {
    d = Math.min(Math.abs(d), 1.0);
    return 1.0 - 3.0 * d * d + 2.0 * d * d * d;
}

/** Integral of `falloff` from 0 to `u`, odd and clamped at ±1/2. */
function falloffIntegral(u) {
    const d = Math.min(Math.abs(u), 1.0);
    const v = d - d * d * d + d * d * d * d / 2.0;
    return u < 0.0 ? -v : v;
}

/** Config range guard: the prefs sliders stay sane, but a hand-edited
 * config must not be able to break the geometry. */
function clampRange(range) {
    return Math.min(Math.max(range, 48.0), 512.0);
}

/** Critically damped spring; the exact solution, stable at any dt
 * (port of muelle-core::spring::Spring). */
class Spring {
    constructor(value, omega = STIFFNESS_DEFAULT) {
        this.value = value;
        this.velocity = 0.0;
        this.target = value;
        this.omega = omega;
    }

    isSettled() {
        return this.value === this.target && this.velocity === 0.0;
    }

    step(dt) {
        const distance = this.value - this.target;
        const c = this.velocity + this.omega * distance;
        const decay = Math.exp(-this.omega * dt);
        const next = (distance + c * dt) * decay;
        this.velocity = (c - this.omega * (distance + c * dt)) * decay;
        this.value = this.target + next;
        if (Math.abs(next) < REST_DISTANCE && Math.abs(this.velocity) < REST_VELOCITY) {
            this.value = this.target;
            this.velocity = 0.0;
        }
    }
}

/** Elastic-band magnification (port of muelle-core::magnify::magnify):
 * local stretch at distance `d` is `1 + a·f(d/R)`; accumulated displacement
 * has a closed form, so icons are positioned independently. Both dock ends
 * expand equally, keeping the dock centered. */
function magnify(restRects, restWidth, cursor, amount, range) {
    const strength = restRects.length > 0 ? (MAX_SCALE - 1.0) * amount : 0.0;
    const shiftOf = x => strength * range * falloffIntegral((x - cursor) / range);
    const shiftLeft = shiftOf(0.0);
    const shiftRight = shiftOf(restWidth);
    const centering = -(shiftLeft + shiftRight) / 2.0;
    const rects = restRects.map(rest => {
        const restCenter = rest.x + rest.width / 2.0;
        const center = restCenter + shiftOf(restCenter) + centering;
        const scale = 1.0 + strength * falloff((restCenter - cursor) / range);
        const width = rest.width * scale;
        const height = rest.height * scale;
        return {
            x: center - width / 2.0,
            y: rest.y + rest.height - height,
            width,
            height,
        };
    });
    return {
        left: shiftLeft + centering,
        right: restWidth + shiftRight + centering,
        rects,
    };
}

// --- the dock actor --------------------------------------------------------

// St.Widget, not Clutter.Actor: mutter 46's ClutterActor binding has no
// `track-hover` property (verified on GNOME 46 / mutter 46.2), while St
// widgets still expose it. St.Widget is a plain container (no layout
// manager), so children keep their manual set_position placement.
var MuelleDock = GObject.registerClass(class MuelleDock extends St.Widget {
    _init(apps, cfg, monitorIndex) {
        // reactive: without it the actor receives no pointer events at all
        // (no clicks, no hover). track_hover: enter/leave/motion drive the
        // magnifier.
        super._init({ reactive: true, track_hover: true });
        this._apps = apps;
        this._monitorIndex = monitorIndex;
        this._magnify = cfg.magnify;
        this._range = clampRange(cfg.range);

        // Resting layout (layout.rs): icons at PADDING, gap GAP apart.
        this._restRects = apps.map((_, i) => ({
            x: PADDING + i * (ICON_SIZE + GAP),
            y: PADDING,
            width: ICON_SIZE,
            height: ICON_SIZE,
        }));
        this._restWidth = apps.length > 0
            ? PADDING + apps.length * (ICON_SIZE + GAP) - GAP + PADDING
            : 0.0;

        // The actor spans the resting strip plus the magnification headroom
        // on both sides and above, so the pointer keeps tracking while
        // magnified icons and glass pop outward (the Rust surface does the
        // same, scene.rs surface_width/height).
        const growth = (MAX_SCALE - 1.0) * this._range;
        this._restOffset = growth / 2.0; // rest coords -> actor coords
        this.set_size(Math.ceil(this._restWidth + growth), Math.ceil(DOCK_HEIGHT));

        this._glass = new St.Bin({style_class: 'muelle-glass'});
        this.add_child(this._glass);
        this._iconActors = apps.map(app => {
            const icon = new St.Icon({
                gicon: app.gicon,
                icon_size: ICON_SIZE,
            });
            // Scale around the bottom-left corner so magnified icons grow
            // upward from the strip floor, like draw.rs bottom alignment.
            // The pivot is a 0..1 FRACTION of the actor size, not pixels —
            // passing ICON_SIZE (48) made icons fly up the screen.
            icon.set_pivot_point(0, 1);
            this.add_child(icon);
            return icon;
        });

        this._spring = new Spring(0.0, cfg.stiffness);
        this._cursor = null; // actor-local x, or null when the pointer left
        this._hover = false;
        this._timeline = null;
        this._timelineId = 0;
        this._lastTick = 0;
        this._current = magnify(this._restRects, this._restWidth, -10_000.0, 0.0);

        this.connect('enter-event', this._onEnter.bind(this));
        this.connect('motion-event', this._onMotion.bind(this));
        this.connect('leave-event', this._onLeave.bind(this));
        this.connect('button-press-event', this._onPress.bind(this));
        this.connect('destroy', () => this._stopTicks());

        this._updateGeometry();
    }

    // --- pointer handling ---------------------------------------------------

    _onEnter() {
        this._hover = true;
        if (!this._magnify)
            return Clutter.EVENT_PROPAGATE;
        this._spring.target = 1.0;
        this._startTicks();
        // Clutter enforces PROPAGATE for enter/leave handlers (runtime check
        // in clutter_actor_event); STOP there only logs warnings.
        return Clutter.EVENT_PROPAGATE;
    }

    _onMotion(actor, event) {
        // GNOME 46: Clutter.Event.get_stage_x/y are gone, and the
        // introspected get_position() throws ("at least 1 argument
        // required" — its out-params are not marked in the binding).
        // Read the pointer from the shell global instead (probe-verified).
        const [stageX, stageY] = global.get_pointer();
        // transform_stage_point returns [ok, localX, localY] (probe-verified
        // on mutter 46): x is index 1, NOT index 0 — taking the boolean as
        // x pinned the pointer at 1 and killed every click (index -1).
        const [, x] = this.transform_stage_point(stageX, stageY);
        this._cursor = x;
        if (!this._magnify)
            return Clutter.EVENT_PROPAGATE;
        this._spring.target = 1.0;
        this._startTicks();
        return Clutter.EVENT_PROPAGATE;
    }

    _onLeave() {
        this._hover = false;
        this._cursor = null;
        if (!this._magnify)
            return Clutter.EVENT_PROPAGATE;
        this._spring.target = 0.0;
        this._startTicks();
        return Clutter.EVENT_PROPAGATE;
    }

    _onPress(actor, event) {
        // Recompute from the pointer directly: never depend on a motion
        // event having been delivered first.
        const [stageX, stageY] = global.get_pointer();
        const [, x] = this.transform_stage_point(stageX, stageY);
        const cursor = x - this._restOffset;
        const index = this._iconIndexAt(cursor);
        log(`muelle:dbg press btn=${event.get_button()} ` +
            `x=${Math.round(x)} index=${index}`);
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        if (index >= 0)
            this._launch(index);
        return Clutter.EVENT_STOP;
    }

    /** Index of the icon under rest-local `x`, including half of each gap
     * (port of magnify.rs::icon_at). Hit-tests the magnified rects on
     * purpose: the user clicks where the icon is drawn, not where it rests. */
    _iconIndexAt(x) {
        const rects = this._current.rects;
        for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (x >= r.x - GAP / 2.0 && x < r.x + r.width + GAP / 2.0)
                return i;
        }
        return -1;
    }

    _launch(index) {
        const app = this._apps[index];
        if (!app)
            return;
        // Dash semantics: focus the newest window when the app is already
        // running; open_new_window(-1) alone can ask for a second window
        // even while it runs.
        try {
            if (app.shellApp) {
                const windows = app.shellApp.get_windows();
                log(`muelle:dbg launch ${app.id} running=${windows.length}`);
                if (windows.length > 0) {
                    windows[windows.length - 1].activate(global.get_current_time());
                    return;
                }
                app.shellApp.open_new_window(-1);
                return;
            }
        } catch (e) {
            logError(e, `muelle: shell launch failed for ${app.id}`);
        }
        // Fallback: GLib 2.80 g_app_info_launch(files, context|null).
        try {
            app.appInfo.launch([], null);
        } catch (e) {
            logError(e, `muelle: launch failed for ${app.id}`);
        }
    }

    // --- animation ------------------------------------------------------------

    _startTicks() {
        if (this._timeline)
            return;
        this._lastTick = GLib.get_monotonic_time();
        this._timeline = new Clutter.Timeline({duration: 16, repeat_count: -1});
        // A timeline without an actor attached cannot start (clutter runtime
        // check); bind it to the dock so new-frame ticks flow.
        this._timeline.actor = this;
        this._timelineId = this._timeline.connect('new-frame', () => this._onTick());
        this._timeline.start();
    }

    _stopTicks() {
        if (!this._timeline)
            return;
        this._timeline.disconnect(this._timelineId);
        this._timeline.stop();
        this._timeline = null;
    }

    _onTick() {
        const now = GLib.get_monotonic_time();
        // scene.rs clamps dt to 0..0.1 before stepping the spring.
        const dt = Math.min(Math.max((now - this._lastTick) / 1_000_000.0, 0.0), 0.1);
        this._lastTick = now;
        this._spring.step(dt);
        this._updateGeometry();
        if (this._spring.isSettled() && !this._hover)
            this._stopTicks();
    }

    /** Lays glass and icons out from the spring state (draw.rs::render). */
    _updateGeometry() {
        const cursor = this._cursor === null ? -10_000.0 : this._cursor - this._restOffset;
        const m = magnify(this._restRects, this._restWidth, cursor,
                          this._spring.value, this._range);
        this._current = m;

        this._glass.set_position(
            Math.round(this._restOffset + m.left),
            Math.round(VERTICAL_GROWTH));
        this._glass.set_size(
            Math.max(1, Math.round(m.right - m.left)),
            GLASS_HEIGHT);

        const floorY = Math.round(DOCK_HEIGHT - PADDING - ICON_SIZE);
        m.rects.forEach((r, i) => {
            const icon = this._iconActors[i];
            if (!icon)
                return;
            const scale = r.width / ICON_SIZE;
            icon.set_scale(scale, scale);
            icon.set_position(Math.round(this._restOffset + r.x), floorY);
        });
    }

    /** Applies new animation config in place (pins unchanged): no rebuild,
     * no flicker while the prefs sliders are being dragged. */
    setAnimParams(cfg) {
        this._magnify = cfg.magnify;
        this._range = clampRange(cfg.range);
        this._spring.omega = cfg.stiffness;
        const growth = (MAX_SCALE - 1.0) * this._range;
        this._restOffset = growth / 2.0;
        this.set_size(Math.ceil(this._restWidth + growth), Math.ceil(DOCK_HEIGHT));
        this._updateGeometry();
    }
});

// --- pins --------------------------------------------------------------------

/** First-run seed (app_config.rs::seed_ids): the candidate list restricted
 * to installed apps, in preference order, capped at SEED_LIMIT. */
function collectApps(configuredPins) {
    const byId = new Map();
    for (const info of Gio.AppInfo.get_all()) {
        const raw = info.get_id();
        if (!raw)
            continue;
        // Gio ids carry the `.desktop` suffix; the seed list (and the Rust
        // DesktopIndex) uses bare ids, so normalize before matching.
        const id = raw.endsWith('.desktop') ? raw.slice(0, -8) : raw;
        if (!byId.has(id))
            byId.set(id, info);
    }
    let ids = [];
    if (Array.isArray(configuredPins) && configuredPins.length > 0) {
        for (const pin of configuredPins) {
            const id = pin.endsWith('.desktop') ? pin.slice(0, -8) : pin;
            if (byId.has(id) && !ids.includes(id))
                ids.push(id);
        }
        if (ids.length === 0)
            log('muelle: no configured pin is installed; falling back to seed');
    }
    if (ids.length === 0) {
        for (const candidate of SEED_CANDIDATES) {
            if (byId.has(candidate) && !ids.includes(candidate))
                ids.push(candidate);
            if (ids.length >= SEED_LIMIT)
                break;
        }
        if (ids.length > 0)
            log(`muelle: seeded ${ids.length} pins from installed apps`);
    } else {
        log(`muelle: using ${ids.length} configured pins`);
    }
    return ids.map(id => {
        const appInfo = byId.get(id);
        return {
            id,
            name: appInfo.get_display_name() ?? id,
            // GLib 2.80 introspection exposes `get_icon` (the `get_gicon`
            // spelling is not bound in gjs 1.80); both return the GIcon.
            gicon: appInfo.get_icon(),
            appInfo,
            shellApp: Shell.AppSystem.get_default().lookup_app(`${id}.desktop`),
        };
    });
}

// --- config: ~/.config/muelle/gnome-dock.json -------------------------------

// Shape written by prefs.js (kept in sync by hand; both ship from here):
//   {pins: [ids] | null, magnify: bool, range: px, stiffness: omega}
// pins null/empty -> seed from SEED_CANDIDATES (first-run behavior).

function configDirPath() {
    return `${GLib.get_user_config_dir()}/muelle`;
}

function loadConfig() {
    const defaults = {
        pins: null,
        magnify: MAGNIFY_DEFAULT,
        range: RANGE_DEFAULT,
        stiffness: STIFFNESS_DEFAULT,
    };
    try {
        const file = Gio.File.new_for_path(`${configDirPath()}/gnome-dock.json`);
        if (!file.query_exists(null))
            return defaults;
        const [ok, bytes] = file.load_contents(null);
        if (!ok)
            return defaults;
        const raw = JSON.parse(new TextDecoder().decode(bytes));
        return {
            pins: Array.isArray(raw.pins) ? raw.pins : null,
            magnify: typeof raw.magnify === 'boolean' ? raw.magnify : defaults.magnify,
            range: typeof raw.range === 'number' ? raw.range : defaults.range,
            stiffness: typeof raw.stiffness === 'number' ? raw.stiffness : defaults.stiffness,
        };
    } catch (e) {
        logError(e, 'muelle: config unreadable; using defaults');
        return defaults;
    }
}

// --- extension entry points ---------------------------------------------------

export default class MuelleExtension extends Extension {
    enable() {
        const cfg = loadConfig();
        const apps = collectApps(cfg.pins);
        if (apps.length === 0) {
            log('muelle: no pinned apps found; dock not added');
        } else {
            this._addDock(apps, cfg);
        }
        this._startConfigPoll();
        Main.layoutManager.connectObject('monitors-changed', () => this._reposition(), this);
    }

    _addDock(apps, cfg) {
        const monitor = Main.layoutManager.primaryMonitor;
        this._pinKey = apps.map(a => a.id).join('\u0000');
        this._dock = new MuelleDock(apps, cfg, monitor.index);
        this._placeDock(monitor);
        Main.layoutManager.addChrome(this._dock, {
            trackFullscreen: true,
            affectsStruts: true,
        });
        log(`muelle: dock placed on monitor ${monitor.index} ` +
            `(${monitor.width}x${monitor.height})`);
    }

    // --- config watching ------------------------------------------------------

    /** Debounced reload: one prefs save fires several file events. */
    _scheduleApply() {
        if (this._applyId)
            GLib.source_remove(this._applyId);
        this._applyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._applyId = 0;
            this._applyConfig();
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyConfig() {
        const cfg = loadConfig();
        const apps = collectApps(cfg.pins);
        if (apps.length === 0) {
            log('muelle: no pinned apps left; dock removed');
            if (this._dock) {
                Main.layoutManager.removeChrome(this._dock);
                this._dock.destroy();
                this._dock = null;
            }
            return;
        }
        if (!this._dock) {
            this._addDock(apps, cfg);
            return;
        }
        const key = apps.map(a => a.id).join('\u0000');
        if (key !== this._pinKey) {
            // Pin set changed: rebuild the strip.
            Main.layoutManager.removeChrome(this._dock);
            this._dock.destroy();
            this._addDock(apps, cfg);
            return;
        }
        // Same pins: retune animation in place (slider drags).
        this._dock.setAnimParams(cfg);
        this._placeDock(Main.layoutManager.primaryMonitor);
    }

    /** Current config contents as the change stamp (null when absent). */
    _configStamp() {
        try {
            const file = Gio.File.new_for_path(`${configDirPath()}/gnome-dock.json`);
            if (!file.query_exists(null))
                return null;
            const [ok, bytes] = file.load_contents(null);
            return ok ? new TextDecoder().decode(bytes) : null;
        } catch (e) {
            return null;
        }
    }

    /** Poll the config contents every second. Gio.FileMonitor's async
     * constructor is not introspectable from gjs 1.80 (verified in the
     * nested shell: _promisify tries to call the constructor), and 1 s
     * granularity is irrelevant for prefs. */
    _startConfigPoll() {
        try {
            GLib.mkdir_with_parents(configDirPath(), 0o755);
        } catch (e) {
            logError(e, 'muelle: could not create config dir');
        }
        this._lastStamp = this._configStamp();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 1, () => {
            const stamp = this._configStamp();
            if (stamp !== this._lastStamp) {
                this._lastStamp = stamp;
                this._scheduleApply();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _placeDock(monitor) {
        // Monitor coordinates, not the work area: with `affectsStruts` the
        // work area shrinks by the strut, and deriving the position from it
        // would loop (position -> strut -> work area -> position), the same
        // trap dash-to-dock documents in _resetPosition.
        this._dock.set_position(
            Math.round(monitor.x + (monitor.width - this._dock.get_width()) / 2),
            Math.round(monitor.y + monitor.height - this._dock.get_height()));
    }

    _reposition() {
        if (!this._dock)
            return;
        // Re-add so mutter recomputes the strut for the new position.
        Main.layoutManager.removeChrome(this._dock);
        this._placeDock(Main.layoutManager.primaryMonitor);
        Main.layoutManager.addChrome(this._dock, {
            trackFullscreen: true,
            affectsStruts: true,
        });
    }

    disable() {
        if (this._applyId) {
            GLib.source_remove(this._applyId);
            this._applyId = 0;
        }
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._dock) {
            Main.layoutManager.removeChrome(this._dock);
            this._dock.destroy();
            this._dock = null;
        }
        Main.layoutManager.disconnectObject(this);
    }
}
