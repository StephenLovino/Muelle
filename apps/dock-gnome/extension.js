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
// - dark glass only (the light palette of scene.rs lands with the theme
//   setting).
//
// Phase 3 parity pieces ported from the Windows dock: the running-app
// indicator dots (scene.rs: 4px dot, 2px edge margin, under the icon),
// the click semantics (app.rs: front app minimizes, otherwise focus the
// newest window), the launch bounce, and the hover name label
// (WindowPreviews::Never: "magnifies the icon and names the app").

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PopupMenu} from 'resource:///org/gnome/shell/ui/popupMenu.js';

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

const REST_DISTANCE = 0.001; // spring.rs
const REST_VELOCITY = 0.01; // spring.rs

// Config defaults; ranges mirror muelle-config (crates/muelle-config/dock.rs:
// ICON_SIZE_RANGE 24..96, MAX_MAGNIFIED_SIZE 160, DockDensity::spacing).
const ICON_SIZE_DEFAULT = 48;
const ICON_SIZE_MIN = 24;
const ICON_SIZE_MAX = 96;
const MAGNIFIED_SIZE_DEFAULT = 64;
const MAGNIFIED_SIZE_MAX = 160;
const DENSITY_SPACING = {
    compact: [8.0, 6.0],
    normal: [12.0, 9.0],
    spacious: [16.0, 12.0],
};

// Animation defaults, softer than scene.rs (4.4·icon range, omega 30): on a
// ~10-icon strip those made the whole dock dance ("too much jumping").
// Both are tunable live from prefs.js.
const MAGNIFY_DEFAULT = true;
const STIFFNESS_DEFAULT = 16.0; // spring omega, rad/s

// Indicator dot (scene.rs: indicator_size = 4*scale px, indicator_edge_margin
// = 2*scale px; the dark-theme color rgba(255,255,255,215) is in the
// stylesheet). GNOME St works in logical pixels, so scale 1 is the base.
const DOT_SIZE = 4;
const DOT_MARGIN = 2;

// Launch bounce: two hops over ~half a second with a slight decay (macOS
// cadence), riding on top of the magnified layout.
const BOUNCE_HOPS = 2;
const BOUNCE_MS = 550;

// Screen-edge gap (muelle-config DOCK_EDGE_GAP_RANGE 0..32, default 8).
const EDGE_GAP_DEFAULT = 8;
const EDGE_GAP_MIN = 0;
const EDGE_GAP_MAX = 32;

// Auto-hide (app.rs + edge_watch.rs + DockAutoHideSpeed::omega): the slide
// spring frequency per speed setting (default Fast), the 300 ms hide delay
// after the pointer leaves, the 180 ms dwell at the edge before a hidden
// dock reveals, the 2 px edge strip that counts as "at the edge", the poll
// interval while hidden (edge_watch SAMPLE_MS), and SHADOW_ROOM which is
// part of slide_distance (dock.height + edge_gap + room).
const AUTO_HIDE_OMEGA = { smooth: 16.0, normal: 24.0, fast: 36.0 };
const AUTO_HIDE_SPEED_DEFAULT = 'fast';
const HIDE_DELAY_MS = 300;
const REVEAL_DWELL_MS = 180;
const REVEAL_STRIP = 2;
const HIDE_POLL_MS = 80;
const SHADOW_ROOM = 44.0;

// Drag-to-reorder (app/drag.rs): a press becomes a drag once the pointer
// moves past the system drag threshold (SM_CXDRAG, 4 px typical); pulling
// the icon more than REMOVE_DISTANCE icon sides beyond the screen-edge side
// of the dock marks it for unpinning on release. The reorder itself is the
// roster.pin_before semantics: the dragged icon lands before the first
// other icon whose centre is ahead of the pointer.
const DRAG_THRESHOLD = 4;
const REMOVE_DISTANCE = 0.8;

// User separators (roster.rs SEPARATOR_PREFIX, issue #152 — macOS-style
// spacer tiles): ids stand in the pinned list like an app, so they are
// reordered, dragged and removed like one, but they are no app. Layout
// (muelle-core/layout.rs): a 1px line with 7px margins, centred in the
// icon band at 80% of its height; magnify.rs "dividers only move" (scale
// 1.0) and icon_at ignores them (the hover room around the line counts).
const SEPARATOR_PREFIX = 'muelle:separator:';
const SEPARATOR_WIDTH = 1.0;
const SEPARATOR_MARGIN = 7.0;

function isSeparatorId(id) {
    return typeof id === 'string' && id.startsWith(SEPARATOR_PREFIX);
}

/** roster.tidy_separators: two separators in a row show as one — the second
 * goes. Called on drag release and unpin, like the Rust side. */
function tidySeparators(ids) {
    const out = [];
    let previous = false;
    for (const id of ids) {
        const separator = isSeparatorId(id);
        if (!(separator && previous))
            out.push(id);
        previous = separator;
    }
    return out;
}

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

/** Integer config guard with range and fallback. */
function clampInt(value, lo, hi, fallback) {
    const n = Math.round(
        typeof value === 'number' && Number.isFinite(value) ? value : fallback);
    return Math.min(Math.max(n, lo), hi);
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
function magnify(restRects, restWidth, cursor, amount, range, maxScale) {
    const strength = restRects.length > 0 ? (maxScale - 1.0) * amount : 0.0;
    const shiftOf = x => strength * range * falloffIntegral((x - cursor) / range);
    const shiftLeft = shiftOf(0.0);
    const shiftRight = shiftOf(restWidth);
    const centering = -(shiftLeft + shiftRight) / 2.0;
    const rects = restRects.map(rest => {
        const restCenter = rest.x + rest.width / 2.0;
        const center = restCenter + shiftOf(restCenter) + centering;
        // magnify.rs: "Icons grow from their base; dividers only move."
        const scale = rest.sep
            ? 1.0
            : 1.0 + strength * falloff((restCenter - cursor) / range);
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
        // No clip-to-content on St.Widget in this build (probe: the gjs
        // constructor rejects it); the slide distance overshoots past the
        // screen edge instead, and the children are hidden once fully out.
        super._init({ reactive: true, track_hover: true });
        this._apps = apps;
        this._monitorIndex = monitorIndex;
        this._magnify = cfg.magnify;
        this._range = clampRange(cfg.range);
        // muelle-config DockPosition: left/right run the strip vertically.
        // All layout math below stays in dock space (u along the strip, v
        // across it with v = dockHeight at the screen edge); the per-edge
        // mapping to actor coords is frame.rs::rect.
        this._position = ['left', 'right'].includes(cfg.position)
            ? cfg.position : 'bottom';
        this._vertical = this._position !== 'bottom';
        this._edgeGap = clampInt(cfg.edgeGap, EDGE_GAP_MIN, EDGE_GAP_MAX,
                                 EDGE_GAP_DEFAULT);

        // Configurable metrics (muelle-config: icon size, density spacing,
        // magnified size), and the glass strip derived from them (scene.rs).
        this._iconSize = clampInt(cfg.iconSize, ICON_SIZE_MIN, ICON_SIZE_MAX,
                                  ICON_SIZE_DEFAULT);
        const spacing = DENSITY_SPACING[cfg.density] ?? DENSITY_SPACING.normal;
        this._gap = spacing[0];
        this._padding = spacing[1];
        this._magnifiedSize = clampInt(cfg.magnifiedSize, this._iconSize,
                                       MAGNIFIED_SIZE_MAX, MAGNIFIED_SIZE_DEFAULT);
        this._maxScale = Math.max(1.0, this._magnifiedSize / this._iconSize);
        this._glassHeight = this._iconSize + this._padding * 2;
        this._verticalGrowth = (this._maxScale - 1.0) * this._iconSize;
        this._dockHeight = this._glassHeight + this._verticalGrowth;

        // Auto-hide state (app.rs): the slide spring runs 0 = shown to
        // 1 = hidden; slide_distance = dock.height + edge_gap + SHADOW_ROOM
        // (rendering.rs). The contents slide within the stationary actor
        // (the strut never churns) and end up fully off-screen.
        this._autoHide = cfg.autoHide === true;
        this._slideSpring = new Spring(
            this._autoHide ? 1.0 : 0.0,
            AUTO_HIDE_OMEGA[cfg.autoHideSpeed]
                ?? AUTO_HIDE_OMEGA[AUTO_HIDE_SPEED_DEFAULT]);
        this._slideDistance = this._dockHeight + this._edgeGap + SHADOW_ROOM;
        this._hideId = 0; // one-shot "away" timer (HIDE_DELAY_MS)
        this._watchId = 0; // edge poll while hidden (HIDE_POLL_MS)
        this._edgeSince = 0; // when the pointer entered the edge strip (ms)

        // Resting layout (layout.rs): icon slots advance by icon + gap;
        // separator slots (issue #152) advance by width + 2·margin + gap and
        // carry a thin line centred in the icon band.
        const sepAdvance = SEPARATOR_WIDTH + 2 * SEPARATOR_MARGIN;
        let layoutX = this._padding;
        this._restRects = apps.map(app => {
            const rect = app.separator
                ? {
                    x: layoutX + SEPARATOR_MARGIN,
                    y: this._padding + this._iconSize * 0.1,
                    width: SEPARATOR_WIDTH,
                    height: this._iconSize * 0.8,
                    sep: true,
                }
                : {
                    x: layoutX,
                    y: this._padding,
                    width: this._iconSize,
                    height: this._iconSize,
                };
            layoutX += (app.separator ? sepAdvance : this._iconSize)
                + this._gap;
            return rect;
        });
        this._restWidth = apps.length > 0
            ? layoutX - this._gap + this._padding
            : 0.0;

        // The actor spans the resting strip plus the magnification headroom
        // on both sides and above, so the pointer keeps tracking while
        // magnified icons and glass pop outward (the Rust surface does the
        // same, scene.rs surface_width/height).
        const growth = (this._maxScale - 1.0) * this._range;
        this._restOffset = growth / 2.0; // rest coords -> actor coords
        const alongSize = Math.ceil(this._restWidth + growth);
        const acrossSize = Math.ceil(this._dockHeight);
        this.set_size(this._vertical ? acrossSize : alongSize,
                      this._vertical ? alongSize : acrossSize);

        this._glass = new St.Bin({style_class: 'muelle-glass'});
        this.add_child(this._glass);
        this._iconActors = apps.map(app => {
            if (app.separator) {
                // User separator: a thin line in the icon band, drawn like
                // the dock's dividers (scene.rs theme.separator, dark:
                // rgba(255, 255, 255, 64) — stylesheet.css). Placed and
                // shown by _updateGeometry.
                const line = new St.Widget({style_class: 'muelle-separator'});
                this.add_child(line);
                return line;
            }
            const icon = new St.Icon({
                gicon: app.gicon,
                icon_size: this._iconSize,
            });
            // Scale anchored at the screen-edge side so magnified icons grow
            // inward from the strip floor (draw.rs bottom alignment; for the
            // side docks the floor is the screen-edge side wall). The pivot
            // is a 0..1 FRACTION of the actor size, not pixels — passing
            // ICON_SIZE (48) made icons fly up the screen.
            if (this._position === 'left')
                icon.set_pivot_point(0, 0);
            else if (this._position === 'right')
                icon.set_pivot_point(1, 0);
            else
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
        this._current = magnify(this._restRects, this._restWidth, -10_000.0,
                                0.0, this._range, this._maxScale);

        // Running-app indicator dots (scene.rs): one per app, hidden until
        // the app has windows; placed under the icon, inside the glass.
        this._showIndicators = cfg.showIndicators !== false;
        this._showLabels = cfg.showLabels !== false;
        this._running = apps.map(() => false);
        this._dotActors = apps.map(app => {
            if (app.separator)
                return null; // separators are never running
            const dot = new St.Widget({style_class: 'muelle-dot'});
            dot.set_size(DOT_SIZE, DOT_SIZE);
            dot.hide();
            this.add_child(dot);
            return dot;
        });

        // Hover name label (WindowPreviews::Never behaviour). It lives on
        // uiGroup, not on the dock: the label floats above the magnified
        // icon, outside the dock actor's headroom, and would be clipped.
        this._label = new St.Label({style_class: 'muelle-label'});
        this._label.hide();
        Main.uiGroup.add_child(this._label);
        this._labelText = '';
        this._hoverIndex = -1;
        this._stageX = 0; // dock origin in stage coords (set by _placeDock)
        this._stageY = 0;

        // Launch bounce state (see _startBounce).
        this._bounceIndex = -1;
        this._bounceOffset = 0.0;
        this._bounceTimeline = null;
        this._bounceId = 0;

        // Drag-to-reorder state (see _startDrag): a press is recorded on
        // button-press, becomes a drag past DRAG_THRESHOLD, and the order
        // reached is persisted on release (Windows save_settings).
        this._press = null; // {id, x, y} in stage coords
        this._dragIndex = -1;
        this._dragRemoving = false;
        this._notifyPins = null; // set by the extension; avoids a rebuild

        this.connect('enter-event', this._onEnter.bind(this));
        this.connect('motion-event', this._onMotion.bind(this));
        this.connect('leave-event', this._onLeave.bind(this));
        this.connect('button-press-event', this._onPress.bind(this));
        this.connect('button-release-event', this._onRelease.bind(this));
        this.connect('destroy', () => {
            this._closeAppMenu();
            this._cancelHide();
            this._stopWatch();
            this._stopTicks();
            this._stopBounce();
            try {
                Main.uiGroup.remove_child(this._label);
            } catch (e) {
                // already gone with the shell
            }
        });

        if (this._autoHide)
            this._startWatch();
        this._updateIndicators();
    }

    // --- pointer handling ---------------------------------------------------

    _onEnter() {
        // Hidden dock: the strip is invisible, so the pointer is not "on"
        // the dock (Windows: the surface is off-screen). Reveal comes from
        // the edge watch only.
        if (this._isHidden())
            return Clutter.EVENT_PROPAGATE;
        this._hover = true;
        this._cancelHide();
        if (!this._magnify)
            return Clutter.EVENT_PROPAGATE;
        this._spring.target = 1.0;
        this._startTicks();
        // Clutter enforces PROPAGATE for enter/leave handlers (runtime check
        // in clutter_actor_event); STOP there only logs warnings.
        return Clutter.EVENT_PROPAGATE;
    }

    /** Pointer's along-strip coordinate in actor-local space: local x for
     * the bottom dock, local y for the side docks. */
    _localAlong(stageX, stageY) {
        // transform_stage_point returns [ok, localX, localY] (probe-verified
        // on mutter 46): x is index 1, NOT index 0 — taking the boolean as
        // x pinned the pointer at 1 and killed every click (index -1).
        const [, x, y] = this.transform_stage_point(stageX, stageY);
        return this._vertical ? y : x;
    }

    _onMotion(actor, event) {
        if (this._isHidden())
            return Clutter.EVENT_PROPAGATE;
        // GNOME 46: Clutter.Event.get_stage_x/y are gone, and the
        // introspected get_position() throws ("at least 1 argument
        // required" — its out-params are not marked in the binding).
        // Read the pointer from the shell global instead (probe-verified).
        const [stageX, stageY] = global.get_pointer();
        const x = this._localAlong(stageX, stageY);
        this._cursor = x;
        this._hoverIndex = this._iconIndexAt(x - this._restOffset);
        if (this._dragIndex >= 0) {
            this._dragTo(stageX, stageY);
        } else if (this._press &&
                   (event.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
            // Past the system drag threshold the press becomes a drag.
            if (Math.abs(stageX - this._press.x) > DRAG_THRESHOLD
                || Math.abs(stageY - this._press.y) > DRAG_THRESHOLD) {
                const index = this._apps.findIndex(a => a.id === this._press.id);
                this._press = null;
                this._startDrag(index);
            }
        }
        if (!this._magnify) {
            // No ticks run with magnification off; relayout so the hover
            // label and dots still track the pointer.
            this._updateGeometry();
            return Clutter.EVENT_PROPAGATE;
        }
        this._spring.target = 1.0;
        this._startTicks();
        return Clutter.EVENT_PROPAGATE;
    }

    _onLeave() {
        // A drag holds the dock open and keeps tracking (Clutter's implicit
        // grab delivers motion outside the actor until release).
        if (this._dragIndex >= 0)
            return Clutter.EVENT_PROPAGATE;
        this._hover = false;
        this._hoverIndex = -1;
        this._cursor = null;
        if (this._isHidden())
            return Clutter.EVENT_PROPAGATE;
        // Auto-hide: away again unless the pointer stays (HIDE_DELAY_MS).
        this._scheduleHide();
        if (!this._magnify) {
            this._updateGeometry();
            return Clutter.EVENT_PROPAGATE;
        }
        this._spring.target = 0.0;
        this._startTicks();
        return Clutter.EVENT_PROPAGATE;
    }

    _onPress(actor, event) {
        if (this._isHidden())
            return Clutter.EVENT_PROPAGATE;
        // Recompute from the pointer directly: never depend on a motion
        // event having been delivered first.
        const [stageX, stageY] = global.get_pointer();
        const x = this._localAlong(stageX, stageY);
        const button = event.get_button();
        const cursor = x - this._restOffset;
        const index = this._iconIndexAt(cursor);
        if (button === 3) {
            if (index >= 0)
                this._showAppMenu(index);
            return Clutter.EVENT_STOP;
        }
        if (button !== 1)
            return Clutter.EVENT_PROPAGATE;
        // Windows launches on release (on_click), never on press: a press
        // only records, so a drag past DRAG_THRESHOLD can take over.
        if (index >= 0)
            this._press = {id: this._apps[index].id, x: stageX, y: stageY};
        return Clutter.EVENT_STOP;
    }

    _onRelease(actor, event) {
        if (event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        const press = this._press;
        this._press = null;
        if (this._dragIndex >= 0) {
            this._endDrag();
            return Clutter.EVENT_STOP;
        }
        if (!press)
            return Clutter.EVENT_PROPAGATE;
        // A release over a different icon must not launch (drag.rs).
        const [stageX, stageY] = global.get_pointer();
        const index = this._iconIndexAt(
            this._localAlong(stageX, stageY) - this._restOffset);
        if (index >= 0 && this._apps[index].id === press.id)
            this._clickApp(index);
        return Clutter.EVENT_STOP;
    }

    /** Index of the icon under rest-local `x`, including half of each gap
     * (port of magnify.rs::icon_at, which ignores separators; rendering.rs
     * separator_at then counts the room around a separator line — `gap`
     * wide, since the line itself is too thin to aim at). Hit-tests the
     * magnified rects on purpose: the user clicks where the icon is drawn,
     * not where it rests. */
    _iconIndexAt(x) {
        const rects = this._current.rects;
        for (let i = 0; i < rects.length; i++) {
            if (this._apps[i].separator)
                continue;
            const r = rects[i];
            if (x >= r.x - this._gap / 2.0 && x < r.x + r.width + this._gap / 2.0)
                return i;
        }
        for (let i = 0; i < rects.length; i++) {
            if (!this._apps[i].separator)
                continue;
            const r = rects[i];
            if (Math.abs(r.x + r.width / 2.0 - x) <= this._gap)
                return i;
        }
        return -1;
    }

    // --- drag to reorder -------------------------------------------------------

    _startDrag(index) {
        if (index < 0)
            return;
        // The bounce targets an index and cannot survive a reorder.
        this._bounceIndex = -1;
        this._dragIndex = index;
        this._dragRemoving = false;
    }

    /** Pointer distance beyond the screen-edge side of the dock; positive
     * outside (the removal cue measures away from the edge). */
    _outsideDistance(stageX, stageY) {
        if (this._position === 'left')
            return this._stageX - stageX;
        if (this._position === 'right')
            return stageX - (this._stageX + this.get_width());
        return stageY - (this._stageY + this.get_height());
    }

    _dragTo(stageX, stageY) {
        this._dragRemoving = this._outsideDistance(stageX, stageY)
            > REMOVE_DISTANCE * this._iconSize;
        if (this._dragRemoving)
            return;
        // Live reorder (roster.pin_before semantics): the dragged icon lands
        // before the first other entry whose rest centre is ahead of the
        // pointer (centre > cursor) — equivalent to counting the others that
        // are not ahead (centre <= cursor). The <= matches Rust's tie rule:
        // an entry centred exactly on the pointer is not "ahead", so the
        // dragged icon lands after it. Separators are candidates too (the
        // Rust role scan counts App, Group and Separator alike).
        const cursor = this._localAlong(stageX, stageY) - this._restOffset;
        const from = this._dragIndex;
        let to = 0;
        for (let i = 0; i < this._apps.length; i++) {
            if (i === from)
                continue;
            const r = this._restRects[i];
            if (r.x + r.width / 2.0 <= cursor)
                to++;
        }
        if (to !== from)
            this._moveEntry(from, to);
    }

    _moveEntry(from, to) {
        const move = arr => {
            const [item] = arr.splice(from, 1);
            arr.splice(to, 0, item);
        };
        move(this._apps);
        move(this._iconActors);
        move(this._dotActors);
        move(this._running);
        this._hoverIndex = -1; // stale after the move; next motion re-reads
        this._updateGeometry();
    }

    _endDrag() {
        const app = this._apps[this._dragIndex];
        const removing = this._dragRemoving;
        this._dragIndex = -1;
        this._dragRemoving = false;
        if (removing && app) {
            // Unpin like the context menu: the config poll rebuilds.
            this._removePin(app.id);
            return;
        }
        // Persist the order reached (Windows save_settings on release). The
        // drag may have left two separators side by side: tidy like the Rust
        // on_release does. When tidying drops one, the dock list no longer
        // matches the config, so skip the in-place stamp and let the poll
        // rebuild instead.
        const ids = tidySeparators(this._apps.map(a => a.id));
        const cfg = loadConfig();
        writeConfig({...cfg, pins: ids});
        const current = this._apps.map(a => a.id);
        if (this._notifyPins && ids.length === current.length
            && ids.every((id, i) => id === current[i]))
            this._notifyPins(ids);
        this._updateGeometry();
    }

    /** Click semantics ported from the Windows dock (app.rs): an app whose
     * window is focused minimizes when clicked again (click-front-to-
     * minimize); a running app focuses its newest window (Dash semantics:
     * open_new_window alone can ask for a second window while it runs); a
     * not-running app launches and bounces. */
    _clickApp(index) {
        const app = this._apps[index];
        if (!app)
            return;
        if (app.separator)
            return; // input.rs on_click: Role::Separator does nothing
        let windows = [];
        try {
            windows = app.shellApp ? app.shellApp.get_windows() : [];
        } catch (e) {
            logError(e, `muelle: window query failed for ${app.id}`);
        }
        if (windows.length > 0) {
            const focus = global.display.get_focus_window();
            if (focus && windows.includes(focus)) {
                log(`muelle: minimize ${app.id} (front app clicked)`);
                try {
                    focus.minimize(global.get_current_time());
                } catch (e) {
                    logError(e, 'muelle: minimize failed');
                }
                return;
            }
            log(`muelle:dbg launch ${app.id} running=${windows.length}`);
            windows[windows.length - 1].activate(global.get_current_time());
            return;
        }
        this._startBounce(index);
        this._launchApp(app);
    }

    _launchApp(app) {
        try {
            if (app.shellApp) {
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

    // --- launch bounce --------------------------------------------------------

    /** Two-hop bounce on the icon of an app that was not running (macOS
     * cadence); the offset rides on top of the magnified layout each frame. */
    _startBounce(index) {
        this._bounceIndex = index;
        if (!this._bounceTimeline) {
            this._bounceTimeline = new Clutter.Timeline({duration: BOUNCE_MS});
            this._bounceTimeline.actor = this;
            this._bounceId = this._bounceTimeline.connect('new-frame',
                                                          this._onBounceTick.bind(this));
        }
        this._bounceTimeline.stop();
        this._bounceTimeline.start();
    }

    _onBounceTick() {
        const t = Math.min(this._bounceTimeline.get_progress(), 1.0);
        const hop = Math.abs(Math.sin(Math.PI * BOUNCE_HOPS * t));
        this._bounceOffset = -this._iconSize * 0.9 * hop * (1.0 - 0.3 * t);
        if (t >= 1.0) {
            this._bounceOffset = 0.0;
            this._bounceIndex = -1;
        }
        this._updateGeometry();
    }

    _stopBounce() {
        if (!this._bounceTimeline)
            return;
        this._bounceTimeline.disconnect(this._bounceId);
        this._bounceTimeline.stop();
        this._bounceTimeline = null;
        this._bounceOffset = 0.0;
        this._bounceIndex = -1;
    }

    // --- auto-hide -------------------------------------------------------------

    /** True while the dock is hidden or sliding out: hover, clicks and the
     * label must do nothing (Windows: the surface is off-screen there). */
    _isHidden() {
        return this._slideSpring.target === 1.0;
    }

    /** Reveal (visibility.rs::reveal_dock): slide in and arm the hide delay
     * immediately — away again unless the pointer goes on into the dock. */
    _showDock() {
        this._cancelHide();
        this._stopWatch();
        this._slideSpring.target = 0.0;
        this._startTicks();
        this._scheduleHide();
    }

    _hideDock() {
        this._cancelHide();
        // Target first: _closeAppMenu re-arms the hide delay, which the
        // _isHidden() guard in _scheduleHide must skip.
        this._slideSpring.target = 1.0;
        this._closeAppMenu();
        this._hover = false;
        this._hoverIndex = -1;
        this._cursor = null;
        this._spring.target = 0.0;
        this._label.hide();
        this._startTicks();
        this._startWatch();
    }

    /** HIDE_DELAY_MS after the last chance to cancel (hover / open menu). */
    _scheduleHide() {
        if (!this._autoHide || this._hideId || this._isHidden())
            return;
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HIDE_DELAY_MS, () => {
            this._hideId = 0;
            const menuOpen = this._appMenu && this._appMenu.actor.get_mapped();
            if (this._hover || menuOpen || this._dragIndex >= 0)
                return GLib.SOURCE_REMOVE;
            this._hideDock();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelHide() {
        if (this._hideId) {
            GLib.source_remove(this._hideId);
            this._hideId = 0;
        }
    }

    /** Edge poll while hidden (edge_watch.rs): the pointer within
     * REVEAL_STRIP px of the screen edge, along the dock's span, for
     * REVEAL_DWELL_MS reveals the dock. */
    _startWatch() {
        if (this._watchId || !this._autoHide)
            return;
        this._edgeSince = 0;
        this._watchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, HIDE_POLL_MS,
            () => {
                this._pollEdge();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _stopWatch() {
        if (this._watchId) {
            GLib.source_remove(this._watchId);
            this._watchId = 0;
        }
        this._edgeSince = 0;
    }

    _pollEdge() {
        const monitor = Main.layoutManager.monitors[this._monitorIndex];
        if (!monitor)
            return;
        const [px, py] = global.get_pointer();
        let inZone = false;
        if (this._position === 'left') {
            inZone = px <= monitor.x + REVEAL_STRIP
                && py >= this._stageY && py < this._stageY + this.get_height();
        } else if (this._position === 'right') {
            inZone = px >= monitor.x + monitor.width - REVEAL_STRIP
                && py >= this._stageY && py < this._stageY + this.get_height();
        } else {
            inZone = py >= monitor.y + monitor.height - REVEAL_STRIP
                && px >= this._stageX && px < this._stageX + this.get_width();
        }
        const now = GLib.get_monotonic_time() / 1000.0;
        if (!inZone) {
            this._edgeSince = 0;
            return;
        }
        if (this._edgeSince === 0) {
            this._edgeSince = now;
            return;
        }
        if (now - this._edgeSince >= REVEAL_DWELL_MS / 1000.0)
            this._showDock();
    }

    // --- running indicators ---------------------------------------------------

    /** Running state per app: a dot under every app that has windows
     * (Phase 3 parity). The extension polls this each second and refreshes
     * immediately on window-created/closed signals. */
    _updateIndicators() {
        for (let i = 0; i < this._apps.length; i++) {
            const app = this._apps[i];
            let running = false;
            try {
                running = !!(app.shellApp && app.shellApp.get_windows().length > 0);
            } catch (e) {
                running = false;
            }
            this._running[i] = running;
        }
        this._updateGeometry();
    }

    // --- right-click menu ---------------------------------------------------

    /** Icon context menu (Open / Remove from Dock), anchored over the icon.
     * The user's journal showed right-clicks landing with nothing to show;
     * the legacy PopupMenu is present in this GNOME 46 build (probe). */
    _showAppMenu(index) {
        const app = this._apps[index];
        if (!app)
            return;
        this._closeAppMenu();
        const rect = this._current.rects[index] ?? this._restRects[index];
        const center = this._restOffset + rect.x + rect.width / 2.0;
        // Alignment runs along the strip; the menu opens on the interior
        // side (frame.rs::inward per edge).
        const span = this._vertical ? this.get_height() : this.get_width();
        const alignment = span > 0
            ? Math.min(Math.max(center / span, 0.0), 1.0)
            : 0.5;
        const side = this._position === 'left' ? St.Side.RIGHT
            : this._position === 'right' ? St.Side.LEFT : St.Side.TOP;
        const menu = new PopupMenu.PopupMenu(this, alignment, side);
        Main.uiGroup.add_actor(menu.actor);
        if (app.separator) {
            // menus.rs Role::Separator: Remove from Dock only.
            const remove = new PopupMenu.PopupMenuItem('Remove from Dock');
            remove.connect('activate', () => {
                this._removePin(app.id);
                this._closeAppMenu();
            });
            menu.addMenuItem(remove);
        } else {
            const header = new PopupMenu.PopupMenuItem(app.name,
                                                       {reactive: false, hover: false});
            menu.addMenuItem(header);
            const open = new PopupMenu.PopupMenuItem('Open');
            open.connect('activate', () => {
                this._clickApp(index);
                this._closeAppMenu();
            });
            menu.addMenuItem(open);
            if (this._canAddSeparatorAfter(index)) {
                // menus.rs Role::App: after the pin toggle, before the
                // window/quit rows — GNOME has neither yet.
                const separator = new PopupMenu.PopupMenuItem(
                    'Add Separator After');
                separator.connect('activate', () => {
                    this._addSeparatorAfter(index);
                    this._closeAppMenu();
                });
                menu.addMenuItem(separator);
            }
            const remove = new PopupMenu.PopupMenuItem('Remove from Dock');
            remove.connect('activate', () => {
                this._removePin(app.id);
                this._closeAppMenu();
            });
            menu.addMenuItem(remove);
        }
        this._appMenu = menu;
        menu.open();
    }

    _closeAppMenu() {
        if (!this._appMenu)
            return;
        const menu = this._appMenu;
        this._appMenu = null;
        try {
            menu.close();
        } catch (e) {
            // already closed; nothing to do
        }
        try {
            const parent = menu.actor.get_parent();
            if (parent)
                parent.remove_actor(menu.actor);
        } catch (e) {
            // actor already gone
        }
        // The menu was holding the dock open (hide_if_unused hold list);
        // re-arm the away delay now that it is gone.
        this._scheduleHide();
    }

    /** Persist the pin list minus `id`; the config poll rebuilds the dock.
     * roster.unpin also tidies separators (a removal can leave two in a row). */
    _removePin(id) {
        const cfg = loadConfig();
        const effective = Array.isArray(cfg.pins) && cfg.pins.length > 0
            ? cfg.pins
            : this._apps.map(a => a.id);
        const pins = tidySeparators(effective.filter(p => p !== id));
        writeConfig({...cfg, pins});
        log(`muelle: removed pin ${id}; ${pins.length} left`);
    }

    // --- separators -----------------------------------------------------------

    /** Whether roster.add_separator_after(this entry) would add one: the
     * entry is pinned and not a separator, and no separator already follows
     * it. (Groups count as their group here — no groups yet, so the entry
     * itself is the top-level item.) */
    _canAddSeparatorAfter(index) {
        const entry = this._apps[index];
        if (!entry || entry.separator)
            return false;
        const next = this._apps[index + 1];
        return !(next && next.separator);
    }

    /** Adds a separator right after `index` (menus.rs CMD_ADD_SEPARATOR:
     * save, and the refresh comes from the config poll rebuilding). The id
     * is the first number not already pinned, like roster.add_separator_after. */
    _addSeparatorAfter(index) {
        if (!this._canAddSeparatorAfter(index))
            return;
        const ids = this._apps.map(a => a.id);
        let number = 1;
        while (ids.includes(`${SEPARATOR_PREFIX}${number}`))
            number++;
        ids.splice(index + 1, 0, `${SEPARATOR_PREFIX}${number}`);
        writeConfig({...loadConfig(), pins: ids});
        log(`muelle: added separator ${SEPARATOR_PREFIX}${number} after ${ids[index]}`);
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
        this._slideSpring.step(dt);
        this._updateGeometry();
        if (this._spring.isSettled() && this._slideSpring.isSettled()
            && !this._hover)
            this._stopTicks();
    }

    /** Lays glass and icons out from the spring state (draw.rs::render).
     * The magnifier works in dock space (u along the strip, v across it,
     * v = dockHeight at the screen edge); the per-edge blocks below map it
     * to actor coordinates the way frame.rs::rect does. */
    _updateGeometry() {
        const cursor = this._cursor === null ? -10_000.0 : this._cursor - this._restOffset;
        const m = magnify(this._restRects, this._restWidth, cursor,
                          this._spring.value, this._range, this._maxScale);
        this._current = m;

        const alongLen = Math.max(1, Math.round(m.right - m.left));
        // Auto-hide slide (frame.rs::outward): contents move toward the
        // screen edge, ending fully off-screen (the distance overshoots by
        // SHADOW_ROOM). Once settled out, hide the children so the overshoot
        // never paints on a neighbouring monitor.
        const slide = this._slideSpring.value * this._slideDistance;
        const fullyHidden = this._slideSpring.value >= 1.0;
        let sx = 0.0;
        let sy = 0.0;
        if (this._position === 'left') {
            sx = -slide;
        } else if (this._position === 'right') {
            sx = slide;
        } else {
            sy = slide;
        }
        // show()/hide(), not set_visible (not bound for St in gjs 1.80).
        if (fullyHidden) {
            this._glass.hide();
        } else {
            this._glass.show();
        }
        if (this._vertical) {
            // Left: screen edge at x=0, interior at x=dockHeight.
            // Right: screen edge at x=dockHeight.
            const gx = this._position === 'left'
                ? 0 : this._dockHeight - this._glassHeight;
            this._glass.set_position(gx + sx,
                Math.round(this._restOffset + m.left) + sy);
            this._glass.set_size(this._glassHeight, alongLen);
        } else {
            this._glass.set_position(
                Math.round(this._restOffset + m.left) + sx,
                Math.round(this._verticalGrowth) + sy);
            this._glass.set_size(alongLen, this._glassHeight);
        }

        const bounce = i => (i === this._bounceIndex
                                 ? Math.round(this._bounceOffset) : 0);
        m.rects.forEach((r, i) => {
            const icon = this._iconActors[i];
            if (!icon)
                return;
            if (this._apps[i].separator) {
                // The separator line: moves with the band, never scales
                // (magnify.rs), centred in the icon band at 80% of its
                // height (layout.rs), on the same per-edge floor as icons.
                if (fullyHidden) {
                    icon.hide();
                } else {
                    icon.show();
                }
                const along = Math.round(this._restOffset + r.x);
                const inset = Math.round(this._iconSize * 0.1);
                const len = Math.round(this._iconSize * 0.8);
                const thick = Math.max(1, Math.round(r.width));
                if (this._vertical) {
                    // The line runs across the strip: Left's floor is the
                    // screen-edge wall at x = padding; Right mirrors it.
                    const across = this._position === 'left'
                        ? this._padding + inset
                        : this._dockHeight - this._padding
                            - Math.round(this._iconSize * 0.9);
                    icon.set_size(len, thick);
                    icon.set_position(across + sx, along + sy);
                } else {
                    const floorY = Math.round(this._dockHeight - this._padding
                                              - this._iconSize);
                    icon.set_size(thick, len);
                    icon.set_position(along + sx, floorY + inset + sy);
                }
                return;
            }
            const scale = r.width / this._iconSize;
            icon.set_scale(scale, scale);
            if (fullyHidden) {
                icon.hide();
            } else {
                icon.show();
            }
            const alongU = Math.round(this._restOffset + r.x);
            if (this._position === 'left') {
                // Floor = screen-edge side wall at x = padding; bounce hops
                // inward (+x). Magnified icons grow toward the interior.
                icon.set_position(this._padding - bounce(i) + sx, alongU + sy);
            } else if (this._position === 'right') {
                icon.set_position(
                    Math.round(this._dockHeight - this._padding
                               - this._iconSize) + bounce(i) + sx,
                    alongU + sy);
            } else {
                const floorY = Math.round(this._dockHeight - this._padding
                                          - this._iconSize);
                icon.set_position(alongU + sx, floorY + bounce(i) + sy);
            }
            const dot = this._dotActors[i];
            if (dot) {
                if (this._showIndicators && this._running[i] && !fullyHidden) {
                    const alongCenter = Math.round(this._restOffset + r.x
                                                   + r.width / 2.0
                                                   - DOT_SIZE / 2.0);
                    if (this._position === 'left')
                        dot.set_position(DOT_MARGIN + sx, alongCenter + sy);
                    else if (this._position === 'right')
                        dot.set_position(
                            this._dockHeight - DOT_MARGIN - DOT_SIZE + sx,
                            alongCenter + sy);
                    else
                        dot.set_position(alongCenter + sx,
                            this._dockHeight - DOT_SIZE - DOT_MARGIN + sy);
                    dot.show();
                } else {
                    dot.hide();
                }
            }
        });
        this._updateLabel(m);
    }

    /** Name label beside the hovered icon (Windows: hovering "names the
     * app"), on the interior side. Stage coordinates on uiGroup: dock
     * origin + local layout. */
    _updateLabel(m) {
        if (!this._showLabels || this._hoverIndex < 0 || !this._hover
            || this._slideSpring.value > 0.02) {
            this._label.hide();
            return;
        }
        const app = this._apps[this._hoverIndex];
        const r = m.rects[this._hoverIndex];
        // Separators have no name to show (pointed_at may still land on one).
        if (!app || app.separator || !r) {
            this._label.hide();
            return;
        }
        if (this._labelText !== app.name) {
            this._labelText = app.name;
            this._label.set_text(app.name);
        }
        const [nw, nh] = this._label.get_preferred_size();
        const alongCenter = this._restOffset + r.x + r.width / 2.0;
        let x, y;
        if (this._position === 'left') {
            // Interior side of the icon is +x.
            x = this._stageX + this._padding + r.height + 6;
            y = this._stageY + alongCenter - nh / 2.0;
        } else if (this._position === 'right') {
            x = this._stageX + this._dockHeight - this._padding - r.height
                - 6 - nw;
            y = this._stageY + alongCenter - nh / 2.0;
        } else {
            // Icon top = floor + iconSize - magnified height.
            const top = this._stageY + this._dockHeight - this._padding
                - r.height;
            x = this._stageX + alongCenter - nw / 2.0;
            y = top - nh - 6;
        }
        this._label.set_position(Math.round(x), Math.round(y));
        this._label.show();
    }

    /** Applies new animation config in place (pins unchanged): no rebuild,
     * no flicker while the prefs sliders are being dragged. */
    setAnimParams(cfg) {
        this._magnify = cfg.magnify;
        this._range = clampRange(cfg.range);
        this._spring.omega = cfg.stiffness;
        this._showIndicators = cfg.showIndicators !== false;
        this._showLabels = cfg.showLabels !== false;
        // Auto-hide retune (config.rs hides_automatically is polled every
        // frame; the 1 s config poll drives it here).
        const autoHide = cfg.autoHide === true;
        const omega = AUTO_HIDE_OMEGA[cfg.autoHideSpeed]
            ?? AUTO_HIDE_OMEGA[AUTO_HIDE_SPEED_DEFAULT];
        const wasHidden = this._isHidden();
        this._autoHide = autoHide;
        this._slideSpring.omega = omega;
        if (!autoHide) {
            this._cancelHide();
            this._stopWatch();
            if (wasHidden) {
                this._slideSpring.target = 0.0;
                this._startTicks();
            }
        } else if (!wasHidden) {
            this._scheduleHide();
        }
        const growth = (this._maxScale - 1.0) * this._range;
        this._restOffset = growth / 2.0;
        const alongSize = Math.ceil(this._restWidth + growth);
        const acrossSize = Math.ceil(this._dockHeight);
        this.set_size(this._vertical ? acrossSize : alongSize,
                      this._vertical ? alongSize : acrossSize);
        this._updateIndicators();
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
    const makeApp = id => {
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
    };
    // Walk the pin list in order: separators stand in the pinned list
    // exactly where the user put them (roster.rs), interleaved with apps.
    const entries = [];
    const seen = new Set();
    if (Array.isArray(configuredPins)) {
        for (const pin of configuredPins) {
            if (typeof pin !== 'string')
                continue;
            if (isSeparatorId(pin)) {
                if (seen.has(pin))
                    continue;
                seen.add(pin);
                entries.push({
                    id: pin,
                    name: null, gicon: null,
                    appInfo: null, shellApp: null,
                    separator: true,
                });
                continue;
            }
            const id = pin.endsWith('.desktop') ? pin.slice(0, -8) : pin;
            if (byId.has(id) && !seen.has(id)) {
                seen.add(id);
                entries.push(makeApp(id));
            }
        }
    }
    let appCount = 0;
    for (const e of entries)
        if (!e.separator)
            appCount++;
    if (appCount === 0) {
        if (Array.isArray(configuredPins) && configuredPins.length === 0) {
            // The user removed every pin on purpose: an empty dock is the
            // honest answer, not a surprise reseed.
            log('muelle: all pins removed; dock stays empty');
            return [];
        }
        if (entries.length > 0) {
            // Only separators survived: that is the user's deliberate layout
            // (removing apps never strips separators in roster.rs), so keep
            // them rather than reseeding.
            log(`muelle: keeping ${entries.length} separator(s), no apps`);
            return entries;
        }
        log('muelle: no configured pin is installed; falling back to seed');
    }
    if (appCount === 0) {
        for (const candidate of SEED_CANDIDATES) {
            if (byId.has(candidate) && !seen.has(candidate))
                entries.push(makeApp(candidate));
            if (entries.length >= SEED_LIMIT)
                break;
        }
        if (entries.length > 0)
            log(`muelle: seeded ${entries.length} pins from installed apps`);
        return entries;
    }
    log(`muelle: using ${entries.length} dock entries (${appCount} apps)`);
    return entries;
}

// --- config: ~/.config/muelle/gnome-dock.json -------------------------------

// Shape written by prefs.js (kept in sync by hand; both ship from here):
//   {pins: [ids] | null, magnify: bool, range: px, stiffness: omega,
//    iconSize: px, density: compact|normal|spacious, magnifiedSize: px,
//    showIndicators: bool, showLabels: bool, position: left|right|bottom,
//    edgeGap: 0..32 px, autoHide: bool, autoHideSpeed: smooth|normal|fast}
// pins null -> seed from SEED_CANDIDATES (first run); pins [] -> empty dock.
// position/edgeGap mirror DockPosition / dock_edge_gap (muelle-config);
// autoHide/autoHideSpeed mirror auto_hide / dock_auto_hide_speed.

function configDirPath() {
    return `${GLib.get_user_config_dir()}/muelle`;
}

/** Atomic-ish full write; the 1 s config poll in the extension notices. */
function writeConfig(cfg) {
    try {
        GLib.mkdir_with_parents(configDirPath(), 0o755);
        const bytes = new TextEncoder().encode(`${JSON.stringify(cfg, null, 2)}\n`);
        Gio.File.new_for_path(`${configDirPath()}/gnome-dock.json`).replace_contents(
            bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    } catch (e) {
        logError(e, 'muelle: could not write config');
    }
}

function loadConfig() {
    const defaults = {
        pins: null,
        magnify: MAGNIFY_DEFAULT,
        range: ICON_SIZE_DEFAULT * 3.0,
        stiffness: STIFFNESS_DEFAULT,
        iconSize: ICON_SIZE_DEFAULT,
        density: 'normal',
        magnifiedSize: MAGNIFIED_SIZE_DEFAULT,
        // muelle-config: show_indicators defaults to true; the hover label
        // mirrors the Windows WindowPreviews::Never behaviour.
        showIndicators: true,
        showLabels: true,
        // DockPosition::default() = Bottom; dock_edge_gap default 8.
        position: 'bottom',
        edgeGap: EDGE_GAP_DEFAULT,
        // config.rs: auto_hide defaults to false; DockAutoHideSpeed defaults
        // to Fast (omega 36).
        autoHide: false,
        autoHideSpeed: AUTO_HIDE_SPEED_DEFAULT,
    };
    try {
        const file = Gio.File.new_for_path(`${configDirPath()}/gnome-dock.json`);
        if (!file.query_exists(null))
            return defaults;
        const [ok, bytes] = file.load_contents(null);
        if (!ok)
            return defaults;
        const raw = JSON.parse(new TextDecoder().decode(bytes));
        const iconSize = clampInt(raw.iconSize, ICON_SIZE_MIN, ICON_SIZE_MAX,
                                  ICON_SIZE_DEFAULT);
        return {
            pins: Array.isArray(raw.pins) ? raw.pins : null,
            magnify: typeof raw.magnify === 'boolean' ? raw.magnify : defaults.magnify,
            range: typeof raw.range === 'number' ? raw.range : iconSize * 3.0,
            stiffness: typeof raw.stiffness === 'number' ? raw.stiffness
                                                          : defaults.stiffness,
            iconSize,
            density: Array.isArray(DENSITY_SPACING[raw.density])
                ? raw.density : defaults.density,
            magnifiedSize: clampInt(raw.magnifiedSize, iconSize,
                                    MAGNIFIED_SIZE_MAX, MAGNIFIED_SIZE_DEFAULT),
            showIndicators: typeof raw.showIndicators === 'boolean'
                ? raw.showIndicators : defaults.showIndicators,
            showLabels: typeof raw.showLabels === 'boolean'
                ? raw.showLabels : defaults.showLabels,
            position: ['left', 'right', 'bottom'].includes(raw.position)
                ? raw.position : defaults.position,
            edgeGap: clampInt(raw.edgeGap, EDGE_GAP_MIN, EDGE_GAP_MAX,
                              defaults.edgeGap),
            autoHide: typeof raw.autoHide === 'boolean'
                ? raw.autoHide : defaults.autoHide,
            autoHideSpeed: ['smooth', 'normal', 'fast'].includes(raw.autoHideSpeed)
                ? raw.autoHideSpeed : defaults.autoHideSpeed,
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
        this._startIndicatorWatch();
        Main.layoutManager.connectObject('monitors-changed', () => this._reposition(), this);
    }

    _addDock(apps, cfg) {
        const monitor = Main.layoutManager.primaryMonitor;
        this._pinKey = apps.map(a => a.id).join('\u0000');
        this._metricsKey = [cfg.iconSize, cfg.density, cfg.magnifiedSize,
                            cfg.position].join('|');
        this._dock = new MuelleDock(apps, cfg, monitor.index);
        this._dock._notifyPins = ids => {
            // A drag persist reordered the pins: keep the stamp matching so
            // the config poll applies in place instead of rebuilding.
            this._pinKey = ids.join('\u0000');
        };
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
        const metrics = [cfg.iconSize, cfg.density, cfg.magnifiedSize,
                         cfg.position].join('|');
        if (key !== this._pinKey || metrics !== this._metricsKey) {
            // Pin set or metrics changed: rebuild the strip.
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

    /** Keep the indicator dots live: refresh on mutter window events and
     * poll every second as the floor (the cost is one get_windows() per
     * pinned app). GNOME 46 has no ui/windowTracker.js module; mutter's
     * Meta.Display carries the window signals instead. */
    _startIndicatorWatch() {
        this._wtIds = [];
        for (const signal of ['window-created', 'window-closed']) {
            try {
                this._wtIds.push(global.display.connect(signal, () => {
                    if (this._dock)
                        this._dock._updateIndicators();
                }));
            } catch (e) {
                // signal absent in this shell build; the poll covers it
            }
        }
        this._indPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 1,
            () => {
                if (this._dock)
                    this._dock._updateIndicators();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _placeDock(monitor) {
        // Monitor coordinates, not the work area: with `affectsStruts` the
        // work area shrinks by the strut, and deriving the position from it
        // would loop (position -> strut -> work area -> position), the same
        // trap dash-to-dock documents in _resetPosition. Side docks centre
        // in the monitor height (StageKey::top_inset reserves a menu-bar
        // strip; GNOME's panel is chrome, not a strut source here).
        const w = this._dock.get_width();
        const h = this._dock.get_height();
        const gap = this._dock._edgeGap;
        let x, y;
        if (this._dock._position === 'left') {
            x = Math.round(monitor.x + gap);
            y = Math.round(monitor.y + (monitor.height - h) / 2);
        } else if (this._dock._position === 'right') {
            x = Math.round(monitor.x + monitor.width - w - gap);
            y = Math.round(monitor.y + (monitor.height - h) / 2);
        } else {
            x = Math.round(monitor.x + (monitor.width - w) / 2);
            y = Math.round(monitor.y + monitor.height - h - gap);
        }
        this._dock.set_position(x, y);
        // The hover label is a uiGroup child, so it needs the dock's origin
        // in stage coordinates.
        this._dock._stageX = x;
        this._dock._stageY = y;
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
        if (this._indPollId) {
            GLib.source_remove(this._indPollId);
            this._indPollId = 0;
        }
        if (this._wtIds.length) {
            for (const id of this._wtIds) {
                try {
                    global.display.disconnect(id);
                } catch (e) {
                    // already gone
                }
            }
            this._wtIds = [];
        }
        if (this._dock) {
            Main.layoutManager.removeChrome(this._dock);
            this._dock.destroy();
            this._dock = null;
        }
        Main.layoutManager.disconnectObject(this);
    }
}
