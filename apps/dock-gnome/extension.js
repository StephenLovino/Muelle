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
// (WindowPreviews::Never: "magnifies the icon and names the app"). Hovering a
// running app opens live previews of its windows (MuellePreview below).

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
// Namespace import, like every system extension: the call sites use
// PopupMenu.PopupMenu / .PopupMenuItem / .PopupSeparatorMenuItem.
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
// The trash-empty confirmation (SHEmptyRecycleBinW's native dialog stands in).
// GNOME 46's ModalDialog takes {label, action, default} button infos and a
// MessageDialogContent body — no ButtonFlags enum (gresource probe, §20).
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';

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

/** The user's real pins: org.gnome.shell favorite-apps (the list the Zorin
 * dock and dash-to-dock read), bare ids, de-duplicated, in order. Empty if
 * the schema is unreadable — the caller then falls back to SEED_CANDIDATES
 * rather than assuming our seeds are what the user decided. */
function favoritePins() {
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        const ids = [];
        for (const fav of settings.get_strv('favorite-apps')) {
            const id = bareId(fav);
            if (id && !ids.includes(id))
                ids.push(id);
        }
        return ids;
    } catch (e) {
        log(`muelle: favorite-apps unreadable (${e.message ?? e}); using seed list`);
        return [];
    }
}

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
//
// DEVIATION (2026-12-17, user request): the Windows frequencies (16/24/36)
// are halved here. A critically damped spring is front-loaded — at the
// Windows smooth omega the slide is already ~83 % travelled in 200 ms — so
// "smooth" still read as fast on screen. Halving doubles every settle time
// (smooth ~750 ms, normal ~500 ms, fast ~333 ms) for a visibly gentler
// slide; the ordering and the 300 ms hide delay are unchanged.
const AUTO_HIDE_OMEGA = { smooth: 8.0, normal: 12.0, fast: 18.0 };
const AUTO_HIDE_SPEED_DEFAULT = 'fast';
const HIDE_DELAY_MS = 300;
const REVEAL_DWELL_MS = 180;
const REVEAL_STRIP = 2;
const HIDE_POLL_MS = 80;
const SHADOW_ROOM = 44.0;
// Hover-zone margin around the dock (app.rs LEAVE_HALO): the pointer here
// keeps the dock open — position-checked in the hide timer, since the
// actor's allocation never moves and enter-events can't see the slide.
const HOVER_HALO = 15.0;

// Drag-to-reorder (app/drag.rs): a press becomes a drag once the pointer
// moves past the system drag threshold (SM_CXDRAG, 4 px typical); pulling
// the icon more than REMOVE_DISTANCE icon sides beyond the screen-edge side
// of the dock marks it for unpinning on release. The reorder itself is the
// roster.pin_before semantics: the dragged icon lands before the first
// other icon whose centre is ahead of the pointer.
const DRAG_THRESHOLD = 4;

// Hover window previews (multi_window_view.rs): card metrics and the leave
// delay are the Windows ones; scaled by iconSize/48 like the folder stack.
const WINDOW_PREVIEWS = ['always', 'multiple', 'never'];
const WINDOW_PREVIEWS_DEFAULT = 'always';
const PREVIEW_PADDING = 6.0;
const PREVIEW_GAP = 6.0;
const PREVIEW_CARD_WIDTH = 216.0;
const PREVIEW_CARD_HEIGHT = 152.0;
const PREVIEW_CAPTION = 30.0;
const PREVIEW_INSET = 4.0;
const PREVIEW_HEADER = 24.0;
const PREVIEW_MAX_CARDS = 5; // per page; the wheel turns pages
const PREVIEW_OPEN_MS = 250; // hover dwell before the first panel
const PREVIEW_SWITCH_MS = 120; // from one icon to the next, panel open
const PREVIEW_LEAVE_MS = 400; // LEAVE_DELAY: time to reach the panel
const PREVIEW_POLL_MS = 100; // pointer check, only while a panel is open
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

// Trash (rendering.rs current_entries: Role::Trash, config show_trash
// defaults to true): the freedesktop trash as the dock's last fixed item.
// Windows opens the shell Recycle Bin and empties it through
// SHEmptyRecycleBinW's native confirmation; the port opens trash:/// and
// empties ~/.local/share/Trash behind a ModalDialog confirmation (§20).
const TRASH_ID = 'muelle:trash';
const TRASH_URI = 'trash:///';
const TRASH_FILES_DIR = `${GLib.get_home_dir()}/.local/share/Trash/files`;
const TRASH_INFO_DIR = `${GLib.get_home_dir()}/.local/share/Trash/info`;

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

/** recycle_bin::has_items: the freedesktop trash is non-empty while its
 * files directory holds anything (the info directory mirrors it). */
function trashHasItems() {
    try {
        const dir = Gio.File.new_for_path(TRASH_FILES_DIR);
        if (!dir.query_exists(null))
            return false;
        const children = dir.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
        try {
            return children.next_file(null) !== null;
        } finally {
            children.close(null);
        }
    } catch (e) {
        return false;
    }
}

/** SHEmptyRecycleBinW (no flags — the caller confirms first): delete every
 * file and info entry; a directory entry goes with delete_folder. */
function emptyTrash() {
    let removed = 0;
    for (const base of [TRASH_FILES_DIR, TRASH_INFO_DIR]) {
        let dir;
        try {
            dir = Gio.File.new_for_path(base);
            if (!dir.query_exists(null))
                continue;
        } catch (e) {
            continue;
        }
        const children = dir.enumerate_children('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = children.next_file(null)) !== null) {
            const child = dir.get_child(info.get_name());
            try {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    child.delete_folder(null);
                else
                    child.delete(null);
                removed++;
            } catch (e) {
                logError(e, `muelle: could not remove trash item ${info.get_name()}`);
            }
        }
        children.close(null);
    }
    return removed;
}

/** rendering.rs Role::Trash: the dock's last fixed entry. */
function makeTrashEntry() {
    return {
        id: TRASH_ID,
        name: 'Trash',
        gicon: null, appInfo: null, shellApp: null,
        trash: true,
    };
}

/** rendering.rs: trash trails every section when show_trash is on. */
function withTrash(entries, cfg) {
    return cfg && cfg.showTrash !== false ? [...entries, makeTrashEntry()]
                                          : entries;
}

// User groups (roster.rs GROUP_PREFIX): a group id stands in the pin list
// like an app; its member apps live in the separate `groups` config field
// (muelle-config DockGroup {id, apps}, camelCase) and never appear at the
// top level. Merging happens by dragging an app over the middle band of
// another pinned app or group (drag.rs MERGE_SIDE); the group's menu
// dissolves it back into the dock.
const GROUP_PREFIX = 'muelle:group:';
const GROUP_LABEL_CHARS = 48; // app.rs GROUP_LABEL_CHARS
const MERGE_SIDE = 0.25; // drag.rs: the middle band that swallows a drop

function isGroupId(id) {
    return typeof id === 'string' && id.startsWith(GROUP_PREFIX);
}

/** app.rs::shorten: ellipsize to `max` characters. */
function shortenLabel(text, max) {
    const chars = [...text];
    if (chars.length <= max)
        return text;
    return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** roster.group_of: the group `app` is in, if any. */
function groupOf(groups, app) {
    return groups.find(g => g.apps.includes(app)) ?? null;
}

/** roster.new_group_id: the first number neither grouped nor pinned. */
function newGroupId(pins, groups) {
    for (let number = 1; ; number++) {
        const id = `${GROUP_PREFIX}${number}`;
        if (!groups.some(g => g.id === id) && !pins.includes(id))
            return id;
    }
}

/** roster.tidy_groups: a group left with one app gives its place to that
 * app (when not already pinned); an empty one disappears. */
function tidyGroups(pins, groups) {
    let index = 0;
    while (index < groups.length) {
        if (groups[index].apps.length > 1) {
            index += 1;
            continue;
        }
        const [group] = groups.splice(index, 1);
        const at = pins.indexOf(group.id);
        const first = group.apps[0];
        const last = first !== undefined && !pins.includes(first) ? first : null;
        if (at >= 0 && last !== null)
            pins[at] = last;
        else if (at >= 0)
            pins.splice(at, 1);
        else if (last !== null)
            pins.push(last);
    }
}

/** roster.with_groups: mend what a hand-edited config can break — a group
 * missing from the pinned list gives its apps back to the dock, an app is
 * in one place only, and a group with fewer than two apps gives way to its
 * app. Returns a fresh {pins, groups} pair; the inputs are untouched. */
function withGroups(configuredPins, configuredGroups) {
    const pins = (Array.isArray(configuredPins) ? configuredPins : []).slice();
    const groups = [];
    for (const group of Array.isArray(configuredGroups) ? configuredGroups : []) {
        if (!group || typeof group.id !== 'string'
            || !Array.isArray(group.apps))
            continue;
        const apps = [];
        for (const app of group.apps) {
            if (typeof app !== 'string')
                continue;
            const taken = isGroupId(app) || isSeparatorId(app)
                || apps.includes(app) || pins.includes(app)
                || groups.some(other => other.apps.includes(app));
            if (!taken)
                apps.push(app);
        }
        const placed = isGroupId(group.id) && pins.includes(group.id)
            && !groups.some(other => other.id === group.id);
        if (placed)
            groups.push({id: group.id, apps});
        else
            pins.push(...apps);
    }
    // A group id in the pinned list survives only with its group, once.
    const seen = [];
    const kept = pins.filter(id => {
        if (!isGroupId(id))
            return true;
        const keep = groups.some(g => g.id === id) && !seen.includes(id);
        seen.push(id);
        return keep;
    });
    tidyGroups(kept, groups);
    return {pins: kept, groups};
}

/** roster.group_with: put `app` in a group with `target` — into `target`
 * when it is a group, else into a new group that takes `target`'s place,
 * `target` first. Returns the group id, or null (nothing changed) when
 * they cannot be grouped. */
function groupWith(pins, groups, app, target) {
    if (app === target
        || groups.some(g => g.id === app)
        || isSeparatorId(app) || isSeparatorId(target)
        || !pins.includes(target))
        return null;
    const at = pins.indexOf(app);
    if (at >= 0)
        pins.splice(at, 1);
    for (const group of groups)
        group.apps = group.apps.filter(member => member !== app);
    let id;
    if (groups.some(g => g.id === target)) {
        id = target;
    } else {
        id = newGroupId(pins, groups);
        const tAt = pins.indexOf(target);
        if (tAt >= 0)
            pins[tAt] = id;
        groups.push({id, apps: [target]});
    }
    const group = groups.find(g => g.id === id);
    group.apps.push(app);
    tidyGroups(pins, groups);
    tidySeparators(pins);
    return id;
}

/** roster.dissolve: a group's apps go back to the dock, in its place and in
 * its order (menus.rs CMD_UNGROUP — "Ungroup"). */
function dissolveGroup(pins, groups, id) {
    const at = groups.findIndex(g => g.id === id);
    if (at < 0)
        return;
    const [group] = groups.splice(at, 1);
    const pAt = pins.indexOf(id);
    if (pAt >= 0) {
        pins.splice(pAt, 1);
        pins.splice(pAt, 0, ...group.apps);
    } else {
        pins.push(...group.apps);
    }
}

/** display_apps.rs filter_entries: two separators in a row show as one and
 * a trailing separator is dropped (tidy_separators covers the mutations;
 * this is the render-level net for hand-edited configs). */
function dropAdjacentSeparators(entries) {
    const shown = [];
    for (const entry of entries) {
        if (entry.separator && shown.length > 0
            && shown[shown.length - 1].separator)
            continue;
        shown.push(entry);
    }
    if (shown.length > 0 && shown[shown.length - 1].separator)
        shown.pop();
    return shown;
}

/** Change stamp over the displayed entries: their ids, plus group
 * membership and a folder's view/sort — a merge changes no top-level id but
 * must rebuild, and so does re-sorting or re-viewing a folder (the popup
 * reads view/sort from the entry, so a change has to regenerate it). */
function pinStamp(apps) {
    return apps
        .map(a => {
            if (a.group)
                return `${a.id}>${a.members.join(',')}`;
            if (a.folder)
                return `${a.id}>${a.view}:${a.sort}`;
            return a.id;
        })
        .join('|');
}

// Pinned folders (muelle-config PinnedFolder {path, view, sort}, issue #176):
// real folders pinned to the dock's right section. A folder's id IS its path;
// it is never dragged (input.rs is_draggable is App|Group|Separator), never a
// merge target (drag.rs scans App|Group), and never a reorder anchor. Clicking
// opens its contents: List as a sorted popup menu, Grid/Fan in the detached
// glass stack panel (folder_stack_view.rs, ported below).
const FOLDER_VIEWS = ['fan', 'list', 'grid'];
const FOLDER_SORTS = ['dateAdded', 'dateModified', 'kind', 'name'];
const FOLDER_VIEW_DEFAULT = 'grid';
const FOLDER_SORT_DEFAULT = 'name';
const FOLDER_NAME_CHARS = 64; // folder_menu.rs NAME_CHARS

// folder_stack_view.rs metrics; every value multiplies by the stack scale
// (iconSize / 48 — the shell has no DPI scale of its own, deviation §20).
const STACK_LIFT = 12.0;
const STACK_MARGIN = 12.0;
const STACK_PANEL_RADIUS = 22.0; // CSS-fixed (stylesheet.css), not scaled
const STACK_GRID_PADDING = 16.0;
const STACK_GRID_GAP = 8.0;
const STACK_CELL_WIDTH = 84.0;
const STACK_CELL_HEIGHT = 84.0;
const STACK_ICON_SIZE = 48.0;
const STACK_ICON_TOP = 8.0;
const STACK_LABEL_GAP = 5.0;
const STACK_HEADER_HEIGHT = 32.0;
const STACK_FOOTER_HEIGHT = 34.0;
const STACK_MAX_VISIBLE_ROWS = 4;
const STACK_SCROLLBAR_WIDTH = 4.0;
const STACK_SCROLLBAR_MARGIN = 6.0;
const STACK_WHEEL_STEP = 56.0;
const STACK_OPEN_MS = 200; // OPEN_SECONDS 0.20, ease-out cubic
const STACK_STAGGER_MS = 22; // STAGGER_SECONDS 0.022 per fan item
const STACK_MAX_ITEMS = 500; // MAX_STACK_ITEMS
const FAN_MAX = 10;
const FAN_SPACING = 14.0;
const FAN_LABEL_MAX = 220.0;
const FAN_LABEL_GAP = 10.0;
const FAN_CURVE = 0.6;
const FAN_GLOW = 6.0;

/** app/folders.rs normalize_folder_path: trim, drop trailing separators,
 * reject empty and control characters. Linux paths have no drive root, so the
 * Windows `C:\` special case does not apply. */
function normalizeFolderPath(path) {
    if (typeof path !== 'string')
        return null;
    const trimmed = path.trim().replace(/\/+$/, '');
    if (trimmed.length === 0)
        return null;
    // char::is_control: C0 (U+0000..U+001F), DEL and C1 (U+007F..U+009F).
    for (const c of trimmed) {
        const code = c.codePointAt(0);
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f))
            return null;
    }
    return trimmed;
}

/** The basename a folder entry is labelled with: the last path segment. */
function folderBasename(path) {
    return path.slice(path.lastIndexOf('/') + 1);
}

/** StrCmpLogicalW stand-in (folder.rs logical_cmp / explorer_order): digit
 * runs compare as numbers ("2" before "10"), letters fold case (Explorer's
 * Name order is case-insensitive), tie-break on run count. */
function naturalCompare(a, b) {
    const ta = a.match(/\d+|\D+/g) || [];
    const tb = b.match(/\d+|\D+/g) || [];
    const n = Math.min(ta.length, tb.length);
    for (let k = 0; k < n; k++) {
        const x = ta[k], y = tb[k];
        const xNum = /^\d+$/.test(x), yNum = /^\d+$/.test(y);
        if (xNum && yNum) {
            const diff = Number(x) - Number(y);
            if (diff !== 0)
                return diff < 0 ? -1 : 1;
            continue; // equal value (leading zeros fold): next run
        }
        const xl = x.toLowerCase(), yl = y.toLowerCase();
        if (xl !== yl)
            return xl < yl ? -1 : 1;
    }
    return ta.length - tb.length;
}

/** List a folder's contents as {name, path, isDir, kind, modified}, skipping
 * dot-entries (the HIDDEN|SYSTEM stand-in — folder.rs list_stack). `kind` is
 * '' for a folder, else the lowercased extension. A symlink resolves like
 * Rust's fs::metadata (a link to a folder opens as one). Returns null when
 * the path cannot be listed (the popup then says "Folder unavailable").
 * `withIcons` adds each item's themed GIcon (standard::icon — the stack
 * panel's cells; the list popup does not need it). */
function listFolder(path, withIcons = false) {
    try {
        const dir = Gio.File.new_for_path(path);
        if (!dir.query_exists(null))
            return null;
        const base = path.replace(/\/+$/, '');
        const attrs = withIcons
            ? 'standard::name,standard::type,standard::icon,time::modified'
            : 'standard::name,standard::type,time::modified';
        const enumerable = dir.enumerate_children(
            attrs, Gio.FileQueryInfoFlags.NONE, null);
        const items = [];
        let child;
        while ((child = enumerable.next_file(null))) {
            const name = child.get_name();
            if (name.startsWith('.'))
                continue; // hidden (dotfiles) stand in for HIDDEN|SYSTEM
            const itemPath = `${base}/${name}`;
            let ftype = child.get_file_type();
            if (ftype === Gio.FileType.SYMBOLIC_LINK) {
                // Resolve the link's target type (Gio follows symlinks).
                try {
                    const link = Gio.File.new_for_path(itemPath);
                    ftype = link.query_info('standard::type',
                        Gio.FileQueryInfoFlags.NONE, null).get_file_type();
                } catch (e) {
                    ftype = Gio.FileType.UNKNOWN;
                }
            }
            const isDir = ftype === Gio.FileType.DIRECTORY;
            const mtime = child.get_modification_time().tv_sec * 1000;
            let kind = '';
            if (!isDir) {
                const at = name.lastIndexOf('.');
                if (at > 0)
                    kind = name.slice(at + 1).toLowerCase();
            }
            const item = {name, path: itemPath, isDir, kind, mtime};
            if (withIcons)
                item.icon = child.get_icon();
            items.push(item);
        }
        return items;
    } catch (e) {
        return null;
    }
}

/** folder.rs sort_stack: Name/Kind put folders first, the date sorts put the
 * newest first, all tie-break on the natural name. Linux has no creation time
 * via GLib, so DateAdded falls back to modified (deviation — §20). JS sort is
 * stable, matching Rust's sort_by. */
function sortFolderItems(items, sort) {
    const arr = items.slice();
    const byName = (a, b) => naturalCompare(a.name, b.name);
    const foldersFirst = (a, b) => (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0);
    if (sort === 'dateAdded' || sort === 'dateModified')
        arr.sort((a, b) => (b.mtime - a.mtime) || byName(a, b));
    else if (sort === 'kind')
        arr.sort((a, b) => foldersFirst(a, b)
            || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
            || byName(a, b));
    else // name (default)
        arr.sort((a, b) => foldersFirst(a, b) || byName(a, b));
    return arr;
}

// --- folder_stack_view.rs layout math (pure; unit-tested against the port) --

/** f32::round: halves away from zero (Math.round rounds half up). */
function roundHalfAway(v) {
    return v < 0 ? -Math.round(-v) : Math.round(v);
}

function stackContains(rect, x, y) {
    return x >= rect.left && x < rect.right
        && y >= rect.top && y < rect.bottom;
}

/** grid_dimensions: the preferred column count by item count, capped by the
 * room on screen; rows derive from the columns. */
function stackGridDimensions(count, maxCols, maxRows) {
    let preferred;
    if (count === 0) {
        preferred = 3;
    } else if (count <= 2) {
        preferred = 2;
    } else if (count === 3) {
        preferred = 3;
    } else if (count === 4) {
        preferred = 2;
    } else if (count <= 9) {
        preferred = 3;
    } else if (count <= 16) {
        preferred = 4;
    } else {
        preferred = 5;
    }
    const cols = Math.max(1, Math.min(preferred, Math.max(maxCols, 1)));
    const totalRows = count === 0 ? 1 : Math.ceil(count / cols);
    const visibleRows = Math.max(1, Math.min(totalRows, Math.max(maxRows, 1)));
    return [cols, totalRows, visibleRows];
}

/** compute_grid_layout: panel bounds per dock edge (anchor beside/above the
 * icon), cell metrics, viewport/content heights and the scroll range. All
 * `.round()`/`as usize` casts ported (saturating at 0, then clamped). */
function stackGridLayout(screen, anchor, edge, scale, count, hasHeader) {
    const margin = roundHalfAway(STACK_MARGIN * scale);
    const lift = roundHalfAway(STACK_LIFT * scale);
    const pad = roundHalfAway(STACK_GRID_PADDING * scale);
    const gap = roundHalfAway(STACK_GRID_GAP * scale);
    const cellW = roundHalfAway(STACK_CELL_WIDTH * scale);
    const cellH = roundHalfAway(STACK_CELL_HEIGHT * scale);
    const headerH = hasHeader ? roundHalfAway(STACK_HEADER_HEIGHT * scale) : 0;
    const footerH = roundHalfAway(STACK_FOOTER_HEIGHT * scale);

    const screenW = (screen.right - screen.left) - 2 * margin;
    const availH = Math.max(
        edge === 'bottom'
            ? (anchor.top - screen.top) - lift - margin
            : (screen.bottom - screen.top) - 2 * margin,
        cellH + 2 * pad + headerH + footerH);

    const maxCols = Math.min(5, Math.max(1,
        Math.floor((screenW - 2 * pad + gap) / (cellW + gap))));
    const maxRows = Math.min(STACK_MAX_VISIBLE_ROWS, Math.max(1,
        Math.floor((availH - headerH - footerH - 2 * pad + gap)
                   / (cellH + gap))));

    const [cols, totalRows, visibleRows] = stackGridDimensions(count, maxCols, maxRows);

    const width = roundHalfAway(2 * pad + cols * cellW
        + Math.max(0, cols - 1) * gap);
    const viewportHeight = roundHalfAway(2 * pad + visibleRows * cellH
        + Math.max(0, visibleRows - 1) * gap);
    const contentHeight = roundHalfAway(2 * pad + totalRows * cellH
        + Math.max(0, totalRows - 1) * gap);
    const maxScroll = Math.max(0, contentHeight - viewportHeight);
    const totalHeight = roundHalfAway(headerH + viewportHeight + footerH);

    const clampN = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    let left, top;
    if (edge === 'bottom') {
        const center = (anchor.left + anchor.right) / 2.0;
        left = clampN(roundHalfAway(center - width / 2.0),
                      screen.left + margin,
                      Math.max(screen.right - margin - width, screen.left + margin));
        top = Math.max(roundHalfAway(anchor.top - lift - totalHeight),
                       screen.top + margin);
    } else {
        const centerY = (anchor.top + anchor.bottom) / 2.0;
        top = clampN(roundHalfAway(centerY - totalHeight / 2.0),
                     screen.top + margin,
                     Math.max(screen.bottom - margin - totalHeight, screen.top + margin));
        if (edge === 'left')
            left = Math.min(roundHalfAway(anchor.right + lift),
                            Math.max(screen.right - margin - width, screen.left + margin));
        else
            left = Math.max(roundHalfAway(anchor.left - lift - width),
                            screen.left + margin);
    }

    return {
        bounds: {left, top, right: left + width, bottom: top + totalHeight},
        width, totalHeight, cols, totalRows, cellW, cellH, gap, pad,
        viewportTop: headerH, viewportHeight, contentHeight, maxScroll,
        headerRect: hasHeader
            ? {left: 0, top: 0, right: width, bottom: headerH} : null,
        footerRect: {
            left: 0,
            top: headerH + viewportHeight,
            right: width,
            bottom: totalHeight,
        },
    };
}

/** compute_fan_layout: the curved macOS fan above the anchor — icons ride
 * x = center − icon/2 + curve·ratio², one pitch apart upward; the bounds
 * reserve the label pill to the left and clamp to the screen. */
function stackFanLayout(screen, center, bottom, scale, icon, count) {
    const pitch = icon + FAN_SPACING * scale;
    const curve = FAN_CURVE * icon;
    const margin = STACK_MARGIN * scale;
    const left = center - icon / 2.0 - (FAN_LABEL_GAP + FAN_LABEL_MAX) * scale - margin;
    const right = center + curve + icon / 2.0 + margin;
    const top = bottom - Math.max(0, count - 1) * pitch - icon - margin;
    const width = Math.ceil(right - left);
    const fitted = Math.min(Math.max(roundHalfAway(left), screen.left),
                            Math.max(screen.right - width, screen.left));
    const bounds = {
        left: fitted,
        top: Math.floor(top),
        right: fitted + width,
        bottom: Math.ceil(bottom + margin),
    };
    const icons = [];
    for (let index = 0; index < count; index++) {
        const ratio = count > 1 ? index / (count - 1) : 0.0;
        const x = roundHalfAway(center - icon / 2.0 + curve * ratio * ratio
                                - bounds.left);
        const y = roundHalfAway(bottom - icon - index * pitch - bounds.top);
        icons.push({
            left: x, top: y,
            right: roundHalfAway(x + icon), bottom: roundHalfAway(y + icon),
        });
    }
    return {bounds, icons};
}

/** compute_layout: the fan only where Rust allows it — horizontal edge,
 * root level, 1..=FAN_MAX items that vertically fit above the anchor;
 * everything else (including Fan when it cannot fit) is the grid. */
function stackLayout(place, viewMode, count, hasHeader) {
    if (viewMode === 'fan' && !hasHeader
            && place.edge !== 'left' && place.edge !== 'right'
            && count > 0 && count <= FAN_MAX) {
        const center = (place.anchor.left + place.anchor.right) / 2.0;
        const bottom = place.anchor.top - STACK_LIFT * place.scale;
        const pitch = place.icon + FAN_SPACING * place.scale;
        const room = bottom - place.screen.top
                     - STACK_MARGIN * place.scale - place.icon;
        const fits = Math.max(Math.floor(room / pitch), -1) + 1;
        if (count <= fits) {
            const fan = stackFanLayout(place.screen, center, bottom,
                                       place.scale, place.icon, count);
            return {mode: 'fan', ...fan};
        }
    }
    const grid = stackGridLayout(place.screen, place.anchor, place.edge,
                                 place.scale, count, hasHeader);
    return {mode: 'grid', ...grid};
}

/** hit_grid: header (back) → footer (open) → cell by row/col with the
 * scroll offset; returns {target: 'back'|'footer'|'item', index?} | null. */
function stackHitGrid(grid, count, scrollY, x, y) {
    if (grid.headerRect && stackContains(grid.headerRect, x, y))
        return {target: 'back'};
    if (stackContains(grid.footerRect, x, y))
        return {target: 'footer'};
    if (count === 0)
        return null;
    if (y < grid.viewportTop || y >= grid.viewportTop + grid.viewportHeight)
        return null;
    const relX = x - grid.pad;
    const relY = (y - grid.viewportTop) + scrollY - grid.pad;
    if (relX < 0 || relY < 0)
        return null;
    const strideX = grid.cellW + grid.gap;
    const strideY = grid.cellH + grid.gap;
    const col = Math.floor(relX / strideX);
    const row = Math.floor(relY / strideY);
    if (col >= grid.cols || row >= grid.totalRows)
        return null;
    const inCellX = relX - col * strideX;
    const inCellY = relY - row * strideY;
    if (inCellX > grid.cellW || inCellY > grid.cellH)
        return null;
    const index = row * grid.cols + col;
    return index < count ? {target: 'item', index} : null;
}

/** visible_row_range: the rows inside the viewport, ±1 buffer (the Rust
 * virtualization keeps ±2/±3 around it when materializing cells). */
function stackVisibleRowRange(scrollY, viewportHeight, pad, cellH, gap, totalRows) {
    if (totalRows === 0)
        return [0, 0];
    const stride = Math.max(1.0, cellH + gap);
    const topRow = Math.max(0, Math.floor((scrollY - pad) / stride));
    const bottomRow = Math.max(0, Math.floor((scrollY + viewportHeight - pad) / stride));
    const first = Math.max(0, topRow - 1);
    const last = Math.min(totalRows - 1, bottomRow + 1);
    return [first, last];
}

function stackClampScroll(next, maxScroll) {
    return Math.min(Math.max(next, 0.0), Math.max(0.0, maxScroll));
}

function stackScrollbarThumbHeight(viewportHeight, contentHeight, minHeight) {
    if (contentHeight <= 0.0)
        return minHeight;
    const ratio = Math.min(Math.max(viewportHeight / contentHeight, 0.0), 1.0);
    return Math.min(Math.max(viewportHeight * ratio, minHeight), viewportHeight);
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
        // recycle_bin::has_items drives the user-trash-full icon; _syncRunning
        // keeps it fresh (1s poll) and _confirmEmptyTrash resets it.
        this._trashFull = trashHasItems();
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
            if (app.group) {
                // Group tile (gfx.rs::group_brush): a rounded plate holding
                // up to four member icons in a 2x2 grid; a fifth-or-more
                // member turns the last slot into a "+N" badge. Metrics are
                // fractions of the icon size, ported from group_brush.
                const tile = new St.Widget({style_class: 'muelle-group-tile'});
                const size = this._iconSize;
                const inset = size * 0.02;
                const side = size - 2 * inset;
                const radius = side * 0.225;
                const pad = side * 0.075;
                const slotGap = side * 0.05;
                const cell = (side - 2 * pad - slotGap) / 2;
                tile.set_style(`border-radius: ${radius}px;`);
                tile.set_size(size, size);
                const slotAt = index => ({
                    x: inset + pad + (index % 2) * (cell + slotGap),
                    y: inset + pad + Math.floor(index / 2) * (cell + slotGap),
                });
                const count = app.members.length;
                const shown = Math.min(count, count > 4 ? 3 : 4);
                for (let index = 0; index < shown; index++) {
                    const at = slotAt(index);
                    const gicon = app.memberGicons[index];
                    if (gicon) {
                        const icon = new St.Icon({gicon, icon_size: cell});
                        icon.set_position(at.x, at.y);
                        tile.add_child(icon);
                    } else {
                        // assets.rs: a member without an icon fills its slot.
                        const slot = new St.Widget({style_class: 'muelle-group-slot'});
                        slot.set_size(cell, cell);
                        slot.set_position(at.x, at.y);
                        tile.add_child(slot);
                    }
                }
                if (count > 4) {
                    // The fourth slot becomes the "+N" badge: the slot fill,
                    // then the ink text centered over it (measured like the
                    // hover label — ClutterText computes its preferred size
                    // from the layout, no allocation needed).
                    const at = slotAt(3);
                    const slot = new St.Widget({style_class: 'muelle-group-slot'});
                    slot.set_size(cell, cell);
                    slot.set_position(at.x, at.y);
                    tile.add_child(slot);
                    const badge = new St.Label({
                        text: `+${count - 3}`,
                        style_class: 'muelle-group-badge',
                    });
                    badge.set_style(`font-size: ${cell * 0.5}px;`);
                    const [nw, nh] = badge.get_preferred_size();
                    badge.set_position(at.x + (cell - nw) / 2,
                                        at.y + (cell - nh) / 2);
                    tile.add_child(badge);
                }
                // Same pivot as icons: magnified tiles grow inward from the
                // strip floor.
                if (this._position === 'left')
                    tile.set_pivot_point(0, 0);
                else if (this._position === 'right')
                    tile.set_pivot_point(1, 0);
                else
                    tile.set_pivot_point(0, 1);
                this.add_child(tile);
                return tile;
            }
            // A pinned folder has no app gicon (Gio.File.get_icon is gone from
            // GLib); the themed 'folder' icon stands in (Adwaita places). The
            // trash entry carries no gicon either: user-trash(-full) themed.
            const icon = app.folder
                ? new St.Icon({icon_name: 'folder', icon_size: this._iconSize})
                : app.trash
                    ? new St.Icon({icon_name: this._trashFull ? 'user-trash-full'
                                                              : 'user-trash',
                                   icon_size: this._iconSize})
                    : new St.Icon({gicon: app.gicon, icon_size: this._iconSize});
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
            if (app.separator || app.trash)
                return null; // separators and the trash are never running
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
        this._dragMerge = null; // entry id the drag hovers for a group merge
        this._notifyPins = null; // set by the extension; avoids a rebuild
        this._onSuppress = null; // drag/menu unpin of a running app
        this._onPin = null; // "Keep in Dock" on a running extra
        this._onExtraReorder = null; // extras' new display order after a drag
        this._folderStack = null; // the open Grid/Fan folder panel, if any

        // Hover window previews (see _trackPreview).
        this._previewMode = cfg.windowPreviews ?? WINDOW_PREVIEWS_DEFAULT;
        this._preview = null; // the open MuellePreview panel, if any
        this._previewWant = null; // id of the entry under the pointer
        this._previewTimer = 0; // one-shot open/switch delay

        this.connect('enter-event', this._onEnter.bind(this));
        this.connect('motion-event', this._onMotion.bind(this));
        this.connect('leave-event', this._onLeave.bind(this));
        this.connect('button-press-event', this._onPress.bind(this));
        this.connect('button-release-event', this._onRelease.bind(this));
        this.connect('destroy', () => {
            this._closeAppMenu();
            this._closeFolderStack();
            this._closePreview(true);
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
                // is_draggable is App | Group | Separator — a folder and the
                // trash entry are never dragged, so the gesture is inert
                // (no reorder, no unpin).
                if (index >= 0 && !this._apps[index].folder
                    && !this._apps[index].trash)
                    this._startDrag(index);
            }
        }
        this._trackPreview();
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
        this._trackPreview();
        if (this._isHidden())
            return Clutter.EVENT_PROPAGATE;
        // Auto-hide: away again unless the pointer stays (HIDE_DELAY_MS).
        // Restart the delay: the keep-alive re-arm (pointer was inside the
        // strip at its last check) would otherwise fire soon after the
        // pointer leaves, cutting the grace period short.
        this._cancelHide();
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
        // Any press is a decision about the icon: the previews get out of the
        // way and stay away until the pointer reaches another icon.
        this._closePreview();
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
        this._dragMerge = null;
    }

    /** Pointer distance across the strip, positive inward from the screen
     * edge — dock space v (frame.rs): Left measures from the actor's left,
     * Right from its right, Bottom from its bottom. */
    _acrossFromEdge(stageX, stageY) {
        if (this._position === 'left')
            return stageX - this._stageX;
        if (this._position === 'right')
            return this._dockHeight - (stageX - this._stageX);
        return this._dockHeight - (stageY - this._stageY);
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
        const dragApp = this._apps[this._dragIndex];
        // drag.rs: removing = pinned && above && !group && !from_group — a
        // group tile never leaves the dock this way (it is ungrouped from
        // its menu). Running extras join the removable set: the user asked
        // for macOS behaviour, drag-away removes them from the dock (§20).
        this._dragRemoving = !!dragApp && !dragApp.group
            && this._outsideDistance(stageX, stageY)
               > REMOVE_DISTANCE * this._iconSize;
        this._dragMerge = null;
        if (this._dragRemoving)
            return;
        const cursor = this._localAlong(stageX, stageY) - this._restOffset;
        // Merge (drag.rs::drag_to + group_drop_contains): held over the
        // middle band of another pinned app or group — the pointer inside
        // the icon band across the strip and not far beyond the screen edge
        // — the dragged app joins it on release instead of reordering.
        if (dragApp && !dragApp.group && !dragApp.separator && !dragApp.extra) {
            const across = this._acrossFromEdge(stageX, stageY);
            const rise = this._iconSize * (this._maxScale - 1.0);
            if (across >= -rise) {
                const rects = this._current.rects;
                for (let i = 0; i < this._apps.length; i++) {
                    if (i === this._dragIndex)
                        continue;
                    const other = this._apps[i];
                    // drag.rs merges into App | Group only — never a separator
                    // or a pinned folder. Running extras are not merge
                    // targets either (the merge target must be pinned,
                    // drag.rs), and the trash never merges.
                    if (other.separator || other.folder || other.extra
                        || other.trash)
                        continue;
                    const r = rects[i];
                    const band = r.width * MERGE_SIDE;
                    if (cursor >= r.x + band && cursor <= r.x + r.width - band
                        && across >= r.y && across < r.y + r.height) {
                        this._dragMerge = other.id;
                        break;
                    }
                }
                if (this._dragMerge !== null)
                    return; // no live reorder while a merge is offered
            }
        }
        // Live reorder (roster.pin_before semantics): the dragged icon lands
        // before the first other entry whose rest centre is ahead of the
        // pointer (centre > cursor) — equivalent to counting the others that
        // are not ahead (centre <= cursor). The <= matches Rust's tie rule:
        // an entry centred exactly on the pointer is not "ahead", so the
        // dragged icon lands after it. Separators are candidates too, but a
        // folder is not (the Rust role scan counts App, Group and Separator
        // only) — folders close the list and are never reordered among.
        const from = this._dragIndex;
        let to = 0;
        for (let i = 0; i < this._apps.length; i++) {
            if (i === from || this._apps[i].folder)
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
        const merge = this._dragMerge;
        this._dragIndex = -1;
        this._dragRemoving = false;
        this._dragMerge = null;
        if (removing && app) {
            // Unpin like the context menu (and drop running extras from the
            // strip right away — macOS behaviour, _unpinNow): the config poll
            // rebuilds.
            this._unpinNow(app.id);
            return;
        }
        if (merge && app && !app.group && !app.separator && !app.extra) {
            // drag.rs on_release: the dragged app joins the merge target —
            // into it when it is a group, else a new group taking the
            // target's place. The pins and groups both changed, so there is
            // no in-place stamp: the config poll rebuilds (≤1 s).
            const cfg = loadConfig();
            const {pins, groups} = withGroups(cfg.pins, cfg.groups);
            const id = groupWith(pins, groups, app.id, merge);
            if (id) {
                writeConfig({...cfg, pins, groups});
                log(`muelle: grouped ${app.id} with ${merge} -> ${id}`);
            }
            this._updateGeometry();
            return;
        }
        // Persist the order reached (Windows save_settings on release). The
        // drag may have left two separators side by side: tidy like the Rust
        // on_release does. When tidying drops one, the dock list no longer
        // matches the config, so skip the in-place stamp and let the poll
        // rebuild instead. Only the pinned layout persists: folders live in
        // `pinnedFolders`, running extras are runtime-only (roster.rs extra;
        // save_settings writes pinned/recent only) and the auto divider and
        // trash are not content — all four are left out of the persisted
        // order (and of the stamp compare). A dragged extra's new position
        // rides along in-memory through _onExtraReorder.
        const pinnedView = a => !a.folder && !a.extra && !a.auto && !a.trash;
        const ids = tidySeparators(this._apps.filter(pinnedView).map(a => a.id));
        const cfg = loadConfig();
        writeConfig({...cfg, pins: ids});
        this._onExtraReorder?.(this._apps.filter(a => a.extra).map(a => a.id));
        const current = this._apps.filter(pinnedView).map(a => a.id);
        if (this._notifyPins && ids.length === current.length
            && ids.every((id, i) => id === current[i]))
            this._notifyPins(pinStamp(this._apps));
        this._updateGeometry();
    }

    /** Click semantics ported from the Windows dock (app.rs): an app whose
     * window is focused minimizes when clicked again (click-front-to-
     * minimize); a running app focuses its newest window (Dash semantics:
     * open_new_window alone can ask for a second window while it runs); a
     * not-running app launches and bounces. A group tile instead unfolds
     * its members (input.rs on_click Role::Group). */
    _clickApp(index) {
        const app = this._apps[index];
        if (!app)
            return;
        if (app.separator)
            return; // input.rs on_click: Role::Separator does nothing
        if (app.trash) {
            // menus.rs Role::Trash "Open": the freedesktop trash as a Nautilus
            // window (Windows opens the shell Recycle Bin explorer view).
            this._openUri(TRASH_URI);
            return;
        }
        if (app.group) {
            this._openGroupView(index);
            return;
        }
        if (app.folder) {
            // input.rs on_click Role::PinnedFolder: open the folder's contents.
            this._openFolderView(index);
            return;
        }
        this._clickEntry(index, app.id, app.shellApp, app.appInfo);
    }

    /** Click on one app — a top-level entry or a group member (groups.rs
     * click_app). The bounce rides on the entry that owns the click: a
     * member launched from the unfolded view bounces its GROUP tile, since
     * rendering.rs lifts a group by the max over its members. */
    _clickEntry(bounceIndex, id, shellApp, appInfo) {
        let windows = [];
        try {
            windows = shellApp ? shellApp.get_windows() : [];
        } catch (e) {
            logError(e, `muelle: window query failed for ${id}`);
        }
        if (windows.length > 0) {
            const focus = global.display.get_focus_window();
            if (focus && windows.includes(focus)) {
                log(`muelle: minimize ${id} (front app clicked)`);
                try {
                    focus.minimize(global.get_current_time());
                } catch (e) {
                    logError(e, 'muelle: minimize failed');
                }
                return;
            }
            windows[windows.length - 1].activate(global.get_current_time());
            return;
        }
        this._startBounce(bounceIndex);
        this._launch(id, shellApp, appInfo);
    }

    _launch(id, shellApp, appInfo) {
        try {
            if (shellApp) {
                shellApp.open_new_window(-1);
                return;
            }
        } catch (e) {
            logError(e, `muelle: shell launch failed for ${id}`);
        }
        // Fallback: GLib 2.80 g_app_info_launch(files, context|null).
        try {
            if (appInfo)
                appInfo.launch([], null);
        } catch (e) {
            logError(e, `muelle: launch failed for ${id}`);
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
        this._closeFolderStack();
        this._closePreview();
        this._previewWant = null;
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
            const menuOpen = this._appMenu?.isOpen;
            if (this._hover || menuOpen || this._dragIndex >= 0
                    || this._folderStack || this._preview)
                return GLib.SOURCE_REMOVE;
            // Position check (Windows: leave_if_outside against hover_zone):
            // the actor's allocation never moves — the children slide inside
            // it — so a pointer already over the strip when the dock reveals
            // never fires a fresh enter-event, and _hover stays false. The
            // dock must not vanish from under it: re-arm while the pointer
            // is inside the strip, hide once it has genuinely left.
            if (this._pointerInDock()) {
                this._scheduleHide();
                return GLib.SOURCE_REMOVE;
            }
            this._hideDock();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** True while the pointer is inside the dock's hover zone: the actor's
     * allocation widened by the Windows hover halo (LEAVE_HALO, 15 px) on
     * the sides and rise, and out to the screen edge across it — the edge
     * gap and the 2 px reveal strip count as "at the dock", whatever the
     * configured gap. Stage coordinates, like _pollEdge. */
    _pointerInDock() {
        const [px, py] = global.get_pointer();
        const monitor = Main.layoutManager.monitors[this._monitorIndex];
        const halo = HOVER_HALO;
        let x0 = this._stageX - halo;
        let x1 = this._stageX + this.get_width() + halo;
        let y0 = this._stageY - halo;
        let y1 = this._stageY + this.get_height() + halo;
        if (monitor) {
            if (this._position === 'bottom')
                y1 = Math.max(y1, monitor.y + monitor.height);
            else if (this._position === 'top')
                y0 = Math.min(y0, monitor.y);
            else if (this._position === 'left')
                x0 = Math.min(x0, monitor.x);
            else
                x1 = Math.max(x1, monitor.x + monitor.width);
        }
        return px >= x0 && px < x1 && py >= y0 && py < y1;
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
            if (!app.folder && !app.trash) {
                try {
                    // roster.apps(): a group is running when any member is.
                    running = app.group
                        ? app.memberApps.some(a => !!(a && a.get_windows().length > 0))
                        : !!(app.shellApp && app.shellApp.get_windows().length > 0);
                } catch (e) {
                    running = false;
                }
            }
            this._running[i] = running;
        }
        this._updateGeometry();
    }

    // --- hover window previews ------------------------------------------------

    /** The entry's dock-level windows, oldest first, so a card keeps its
     * place while the user switches between windows (get_windows() sorts by
     * last use). A group shows the windows of all its members. */
    _previewWindows(app) {
        if (!app || app.separator || app.folder || app.trash)
            return [];
        const windows = [];
        for (const a of app.group ? app.memberApps : [app.shellApp]) {
            if (!a)
                continue;
            for (const w of a.get_windows()) {
                if (!w.skip_taskbar && !w.is_attached_dialog())
                    windows.push(w);
            }
        }
        return windows.sort((a, b) =>
            a.get_stable_sequence() - b.get_stable_sequence());
    }

    /** Whether the previews setting covers this many windows
     * (muelle-config WindowPreviews). */
    _previewsApply(count) {
        return this._previewMode === 'multiple' ? count > 1
            : this._previewMode === 'always' && count > 0;
    }

    /** Follows the hovered entry: a dwell opens its previews, a shorter one
     * moves an open panel to another icon. Leaving the dock only cancels a
     * pending open; the panel itself watches the pointer (_pollPointer). */
    _trackPreview() {
        const busy = this._press || this._dragIndex >= 0;
        const id = busy || this._hoverIndex < 0
            ? null : this._apps[this._hoverIndex]?.id ?? null;
        if (id === this._previewWant)
            return;
        this._previewWant = id;
        this._cancelPreviewTimer();
        if (id === null || this._previewMode === 'never'
            || this._preview?.entryId === id)
            return;
        this._previewTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._preview ? PREVIEW_SWITCH_MS : PREVIEW_OPEN_MS, () => {
                this._previewTimer = 0;
                this._openPreview(id);
                return GLib.SOURCE_REMOVE;
            });
    }

    _cancelPreviewTimer() {
        if (this._previewTimer) {
            GLib.source_remove(this._previewTimer);
            this._previewTimer = 0;
        }
    }

    _openPreview(id) {
        const index = this._apps.findIndex(a => a.id === id);
        const app = this._apps[index];
        const switching = this._preview !== null;
        this._closePreview(switching);
        if (!app || this._isHidden() || this._folderStack
            || this._appMenu?.isOpen
            || !this._previewsApply(this._previewWindows(app).length))
            return;
        const monitor = Main.layoutManager.monitors[this._monitorIndex];
        if (!monitor)
            return;
        // Anchored to the icon's resting centre and the dock's inner side, so
        // the panel holds still while the magnified icons move.
        const rest = this._restRects[index];
        this._preview = new MuellePreview({
            entryId: id,
            dock: this,
            monitor,
            edge: this._position,
            center: (this._vertical ? this._stageY : this._stageX)
                + this._restOffset + rest.x + rest.width / 2.0,
            scale: Math.max(1.0, this._iconSize / 48.0),
            apps: (app.group ? app.memberApps : [app.shellApp]).filter(a => a),
            listWindows: () => this._previewWindows(app),
            animate: !switching,
        });
        this._updateGeometry(); // the name label gives way to the panel
    }

    _closePreview(immediate = false) {
        this._cancelPreviewTimer();
        const panel = this._preview;
        if (!panel)
            return;
        this._preview = null;
        panel.close(immediate);
        this._scheduleHide(); // the open panel was holding the dock
    }

    // --- right-click menu ---------------------------------------------------

    /** Icon context menu (Open / Remove from Dock), anchored over the icon.
     * The user's journal showed right-clicks landing with nothing to show;
     * the legacy PopupMenu is present in this GNOME 46 build (probe). */
    _showAppMenu(index) {
        const app = this._apps[index];
        if (!app)
            return;
        if (app.auto)
            return; // the running-zone divider is not user content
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
        Main.uiGroup.add_child(menu.actor);
        if (app.separator) {
            // menus.rs Role::Separator: Remove from Dock only.
            const remove = new PopupMenu.PopupMenuItem('Remove from Dock');
            remove.connect('activate', () => {
                this._removePin(app.id);
                this._closeAppMenu();
            });
            menu.addMenuItem(remove);
        } else if (app.group) {
            // menus.rs Role::Group: Open, sep, [Add Separator After],
            // Ungroup. (Windows adds this row only when the app is not in a
            // group already — the group entry IS the top-level item here.)
            const open = new PopupMenu.PopupMenuItem('Open');
            open.connect('activate', () => {
                this._closeAppMenu();
                this._openGroupView(index);
            });
            menu.addMenuItem(open);
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            if (this._canAddSeparatorAfter(index)) {
                const separator = new PopupMenu.PopupMenuItem(
                    'Add Separator After');
                separator.connect('activate', () => {
                    this._addSeparatorAfter(index);
                    this._closeAppMenu();
                });
                menu.addMenuItem(separator);
            }
            const ungroup = new PopupMenu.PopupMenuItem('Ungroup');
            ungroup.connect('activate', () => {
                this._closeAppMenu();
                this._dissolveGroup(app.id);
            });
            menu.addMenuItem(ungroup);
        } else if (app.folder) {
            // menus.rs Role::PinnedFolder: Sort by (4) / View content as (3)
            // / Open / Remove from Dock. The current sort and view carry a
            // "✓ " prefix — this build's PopupMenuItem has no check-mark API
            // (deviation, §20). Choosing one writes the config; the poll
            // rebuilds (view/sort are in the pin stamp).
            const labeled = (label, value, current) =>
                (value === current ? '✓ ' : '') + label;
            menu.addMenuItem(new PopupMenu.PopupMenuItem('Sort by',
                {reactive: false, hover: false}));
            for (const [label, value] of [['Name', 'name'],
                    ['Date Added', 'dateAdded'],
                    ['Date Modified', 'dateModified'],
                    ['Kind', 'kind']]) {
                const item = new PopupMenu.PopupMenuItem(
                    labeled(label, value, app.sort));
                item.connect('activate', () => {
                    this._setFolderOption(app.path, 'sort', value);
                    this._closeAppMenu();
                });
                menu.addMenuItem(item);
            }
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            menu.addMenuItem(new PopupMenu.PopupMenuItem('View content as',
                {reactive: false, hover: false}));
            for (const [label, value] of [['Grid', 'grid'],
                    ['Fan', 'fan'], ['List', 'list']]) {
                const item = new PopupMenu.PopupMenuItem(
                    labeled(label, value, app.view));
                item.connect('activate', () => {
                    this._setFolderOption(app.path, 'view', value);
                    this._closeAppMenu();
                });
                menu.addMenuItem(item);
            }
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const open = new PopupMenu.PopupMenuItem('Open');
            open.connect('activate', () => {
                this._closeAppMenu();
                this._openPath(app.path);
            });
            menu.addMenuItem(open);
            const remove = new PopupMenu.PopupMenuItem('Remove from Dock');
            remove.connect('activate', () => {
                this._closeAppMenu();
                this._unpinFolder(app.path);
            });
            menu.addMenuItem(remove);
        } else if (app.trash) {
            // menus.rs Role::Trash: Open / sep / Empty Bin (enabled while the
            // bin has items). Windows confirms through SHEmptyRecycleBinW's
            // native dialog; the port confirms with a ModalDialog (§20).
            const open = new PopupMenu.PopupMenuItem('Open');
            open.connect('activate', () => {
                this._closeAppMenu();
                this._openUri(TRASH_URI);
            });
            menu.addMenuItem(open);
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            const empty = new PopupMenu.PopupMenuItem('Empty Trash');
            empty.set_sensitive(this._trashFull === true);
            empty.connect('activate', () => {
                this._closeAppMenu();
                this._confirmEmptyTrash();
            });
            menu.addMenuItem(empty);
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
            // menus.rs CMD_TOGGLE_PIN ("Keep in Dock", checked = pinned):
            // this build's PopupMenuItem has no check-mark API, so the state
            // rides in the label as "✓ " (folder sorts do the same, §20).
            // Unpinning a running app removes it from the dock right away —
            // macOS behaviour; Windows keeps it until the app closes (§20).
            const keep = new PopupMenu.PopupMenuItem(
                app.extra ? 'Keep in Dock' : '✓ Keep in Dock');
            keep.connect('activate', () => {
                this._closeAppMenu();
                if (app.extra)
                    this._pinApp(app.id);
                else
                    this._unpinNow(app.id);
            });
            menu.addMenuItem(keep);
        }
        this._presentMenu(menu);
    }

    /** The unfolded group (groups.rs::open_group_view): the member apps
     * beside the tile, click launches one (a focused member's window
     * minimizes, matching click_app). Windows detaches a real window and
     * supports dragging a member out of it; the GNOME popup closes on
     * select or dismiss instead, so drag-out stays in the group's menu
     * (deviation — see plan-linux.md §20). */
    _openGroupView(index) {
        const app = this._apps[index];
        if (!app || !app.group)
            return;
        this._closeAppMenu();
        const rect = this._current.rects[index] ?? this._restRects[index];
        const center = this._restOffset + rect.x + rect.width / 2.0;
        const span = this._vertical ? this.get_height() : this.get_width();
        const alignment = span > 0
            ? Math.min(Math.max(center / span, 0.0), 1.0)
            : 0.5;
        const side = this._position === 'left' ? St.Side.RIGHT
            : this._position === 'right' ? St.Side.LEFT : St.Side.TOP;
        const menu = new PopupMenu.PopupMenu(this, alignment, side);
        Main.uiGroup.add_child(menu.actor);
        app.members.forEach((member, k) => {
            const item = new PopupMenu.PopupMenuItem(app.memberNames[k]);
            item.connect('activate', () => {
                this._closeAppMenu();
                this._clickEntry(index, member, app.memberApps[k], null);
            });
            menu.addMenuItem(item);
        });
        this._presentMenu(menu);
        log(`muelle: group view opened for ${app.id} (${app.members.length} apps)`);
    }

    /** Click on a pinned folder opens its contents (input.rs on_click
     * Role::PinnedFolder → open_folder_stack). Grid/Fan open the detached
     * glass FolderStackView (MuelleFolderStack below); List opens the native
     * popup menu sorted by the folder's sort. Each item opens with the
     * desktop's default handler. An unlistable folder says "Folder
     * unavailable", an empty one "(empty)" (folder_menu.rs), both as inert
     * lines. */
    _openFolderView(index) {
        const app = this._apps[index];
        if (!app || !app.folder)
            return;
        if (app.view === 'grid' || app.view === 'fan') {
            this._openFolderStack(index);
            return;
        }
        this._closeAppMenu();
        const items = listFolder(app.path);
        const rect = this._current.rects[index] ?? this._restRects[index];
        const center = this._restOffset + rect.x + rect.width / 2.0;
        const span = this._vertical ? this.get_height() : this.get_width();
        const alignment = span > 0
            ? Math.min(Math.max(center / span, 0.0), 1.0)
            : 0.5;
        const side = this._position === 'left' ? St.Side.RIGHT
            : this._position === 'right' ? St.Side.LEFT : St.Side.TOP;
        const menu = new PopupMenu.PopupMenu(this, alignment, side);
        Main.uiGroup.add_child(menu.actor);
        if (items === null) {
            menu.addMenuItem(new PopupMenu.PopupMenuItem('Folder unavailable',
                {reactive: false, hover: false}));
        } else if (items.length === 0) {
            menu.addMenuItem(new PopupMenu.PopupMenuItem('(empty)',
                {reactive: false, hover: false}));
        } else {
            for (const item of sortFolderItems(items, app.sort)) {
                const menuItem = new PopupMenu.PopupMenuItem(
                    shortenLabel(item.name, FOLDER_NAME_CHARS));
                menuItem.connect('activate', () => {
                    this._closeAppMenu();
                    this._openPath(item.path);
                });
                menu.addMenuItem(menuItem);
            }
        }
        this._presentMenu(menu);
        log(`muelle: folder view opened for ${app.path} ` +
            `(${items === null ? 'unavailable' : `${items.length} items`})`);
    }

    /** The magnified icon's stage-space rect (folders.rs anchor: the panel
     * opens beside/above the icon it came from). Per-edge mapping mirrors
     * _updateLabel / _updateGeometry: bottom lays out along x with the floor
     * at dockHeight - padding; the side docks run along y with the floor at
     * the screen-edge wall. */
    _anchorRect(index) {
        const r = this._current.rects[index] ?? this._restRects[index];
        const along = this._restOffset + r.x;
        if (this._position === 'left') {
            const top = this._stageY + along;
            const left = this._stageX + this._padding;
            return {left, top, right: left + r.height, bottom: top + r.width};
        }
        if (this._position === 'right') {
            const top = this._stageY + along;
            const right = this._stageX + this._dockHeight - this._padding;
            return {left: right - r.height, top, right, bottom: top + r.width};
        }
        const left = this._stageX + along;
        const bottom = this._stageY + this._dockHeight - this._padding;
        return {left, top: bottom - r.height, right: left + r.width, bottom};
    }

    /** folders.rs open_folder_stack: Grid/Fan open the detached glass panel.
     * Closes any open menu/group view and the previous stack first; the
     * screen is the dock's monitor, the scale is iconSize/48 (the shell has
     * no DPI scale of its own — §20), and the dock stays put while it is up
     * (the _scheduleHide guard holds it). */
    _openFolderStack(index) {
        const app = this._apps[index];
        if (!app || !app.folder)
            return;
        this._closeAppMenu();
        this._closeFolderStack();
        const monitor = Main.layoutManager.primaryMonitor;
        const screen = {
            left: monitor.x, top: monitor.y,
            right: monitor.x + monitor.width,
            bottom: monitor.y + monitor.height,
        };
        const stack = new MuelleFolderStack({
            path: app.path,
            view: app.view,
            sort: app.sort,
            edge: this._position,
            screen,
            anchor: this._anchorRect(index),
            scale: Math.max(1.0, this._iconSize / 48.0),
            icon: this._iconSize,
            dock: this,
            onOpenPath: p => this._openPath(p),
            onClose: () => { this._folderStack = null; },
        });
        this._folderStack = stack;
        log(`muelle: folder stack opened (${app.view}) for ${app.path}`);
    }

    _closeFolderStack() {
        if (this._folderStack)
            this._folderStack._close();
        this._folderStack = null;
    }

    /** Open a path with the desktop's default handler (a folder item click,
     * or the folder's own "Open"). GLib 2.80: launch_default_for_uri(uri). */
    _openPath(path) {
        try {
            Gio.AppInfo.launch_default_for_uri(
                Gio.File.new_for_path(path).get_uri(), null);
        } catch (e) {
            logError(e, `muelle: could not open ${path}`);
        }
    }

    /** Like _openPath, for a URI that is not derived from a filesystem path:
     * trash:/// is a virtual location and new_for_path would mangle it. */
    _openUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, null);
        } catch (e) {
            logError(e, `muelle: could not open ${uri}`);
        }
    }

    /** Opens a dock menu under a PopupMenuManager, which closes it on Escape
     * or a click elsewhere. */
    _presentMenu(menu) {
        this._appMenu = menu;
        this._menuManager ??= new PopupMenu.PopupMenuManager(this);
        this._menuManager.addMenu(menu);
        menu.connect('open-state-changed', (_menu, open) => {
            if (!open && this._appMenu === menu)
                this._closeAppMenu();
        });
        menu.open();
    }

    _closeAppMenu() {
        if (!this._appMenu)
            return;
        const menu = this._appMenu;
        this._appMenu = null;
        menu.close();
        // Not now: this may run inside one of the menu's own signal handlers.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            menu.destroy();
            return GLib.SOURCE_REMOVE;
        });
        // The menu was holding the dock open (hide_if_unused hold list);
        // re-arm the away delay now that it is gone.
        this._scheduleHide();
    }

    /** Persist the pin list minus `id`; the config poll rebuilds the dock.
     * roster.unpin also tidies separators (a removal can leave two in a row). */
    _removePin(id) {
        const cfg = loadConfig();
        // pins null = first-run seed: persist what the seed put on the strip,
        // minus removed ids. The displayed list stands in, filtered to the
        // pinned layout — extras, the running-zone divider, trash and folders
        // live outside cfg.pins and must never materialize into it.
        const effective = Array.isArray(cfg.pins) && cfg.pins.length > 0
            ? cfg.pins
            : this._apps
                .filter(a => !a.folder && !a.extra && !a.auto && !a.trash)
                .map(a => a.id);
        const pins = tidySeparators(effective.filter(p => p !== id));
        // roster.unpin on a group id deletes the group with it — keeping
        // the group would let the with_groups repair re-pin its members.
        const groups = isGroupId(id)
            ? cfg.groups.filter(g => g.id !== id)
            : cfg.groups;
        writeConfig({...cfg, pins, groups});
        log(`muelle: removed pin ${id}; ${pins.length} left`);
    }

    /** menus.rs CMD_TOGGLE_PIN (pin side) / drag into the pinned zone: append
     * to the persisted pins; _onPin lifts any suppression and drops the app
     * from the runtime extras so the poll rebuilds it as pinned. */
    _pinApp(id) {
        const cfg = loadConfig();
        const pins = Array.isArray(cfg.pins) && cfg.pins.length > 0
            ? cfg.pins
            : this._apps
                .filter(a => !a.folder && !a.extra && !a.auto && !a.trash)
                .map(a => a.id);
        if (pins.includes(id))
            return; // already pinned
        pins.push(id);
        writeConfig({...cfg, pins: tidySeparators(pins)});
        this._onPin?.(id);
        log(`muelle: pinned ${id}; ${pins.length} pins`);
    }

    /** The unpin side of CMD_TOGGLE_PIN and the drag-away release. Windows
     * keeps a running app on the dock until it closes (roster.unpin →
     * extra.insert(0)); the user asked for macOS behaviour instead — dragging
     * away or unpinning removes it from the dock immediately, and _onSuppress
     * keeps _syncRunning from re-adding it while its windows are open
     * (deviation, plan-linux.md §20). */
    _unpinNow(id) {
        const entry = this._apps.find(a => a.id === id);
        if (!entry)
            return;
        const index = this._apps.indexOf(entry);
        if (!entry.extra)
            this._removePin(id);
        if (this._running[index])
            this._onSuppress?.(id);
    }

    /** SHEmptyRecycleBinW's confirmation dialog (that native dialog only
     * skips its own confirm with SHERM_NOCONFIRM): ModalDialog, Cancel /
     * Empty. */
    _confirmEmptyTrash() {
        const dialog = new ModalDialog.ModalDialog();
        const content = new Dialog.MessageDialogContent();
        content.title = 'Empty Trash?';
        content.description = 'This permanently removes everything in the '
            + 'trash.';
        dialog.contentLayout.add_child(content);
        dialog.addButton({label: 'Cancel', action: () => dialog.close()});
        dialog.addButton({
            label: 'Empty',
            default: true,
            action: () => {
                const removed = emptyTrash();
                log(`muelle: emptied trash (${removed} item(s))`);
                this._trashFull = false;
                this._refreshTrashIcon();
                dialog.close();
            },
        });
        dialog.open();
    }

    /** user-trash <-> user-trash-full on the trash icon (_trashFull state). */
    _refreshTrashIcon() {
        const index = this._apps.findIndex(a => a.trash);
        if (index < 0 || !this._iconActors[index])
            return;
        this._iconActors[index].set_icon_name(
            this._trashFull ? 'user-trash-full' : 'user-trash');
    }

    /** menus.rs CMD_UNGROUP ("Ungroup"): roster.dissolve — the group's apps
     * go back to the dock, in the group's place and in order. The config
     * poll rebuilds the dock from the new shape. */
    _dissolveGroup(id) {
        const cfg = loadConfig();
        const {pins, groups} = withGroups(cfg.pins, cfg.groups);
        dissolveGroup(pins, groups, id);
        writeConfig({...cfg, pins, groups});
        log(`muelle: dissolved ${id}; ${pins.length} pins, ` +
            `${groups.length} groups left`);
    }

    // --- pinned folders ------------------------------------------------------

    /** folders.rs set_folder_sort / set_folder_view: update one field of the
     * pinned folder in the config; the poll rebuilds (view/sort are in the
     * pin stamp). Linux paths are case-sensitive, so the lookup is exact
     * (Rust uses eq_ignore_ascii_case — deviation, §20). */
    _setFolderOption(path, field, value) {
        const cfg = loadConfig();
        const folders = cfg.pinnedFolders.map(f =>
            f.path === path ? {...f, [field]: value} : f);
        writeConfig({...cfg, pinnedFolders: folders});
        log(`muelle: folder ${path} ${field} -> ${value}`);
    }

    /** folders.rs unpin_folder (CMD_PINNED_FOLDER_REMOVE): drop the folder
     * from pinnedFolders; save only when it was there, and the poll rebuilds.
     * Exact path match (Linux is case-sensitive — §20). */
    _unpinFolder(path) {
        const cfg = loadConfig();
        const folders = cfg.pinnedFolders.filter(f => f.path !== path);
        if (folders.length === cfg.pinnedFolders.length)
            return; // not pinned; nothing changed
        writeConfig({...cfg, pinnedFolders: folders});
        log(`muelle: unpinned folder ${path}; ${folders.length} left`);
    }

    // --- separators -----------------------------------------------------------

    /** Whether roster.add_separator_after(this entry) would add one: the
     * entry is pinned and not a separator, and no separator already follows
     * it. Running extras live in the running zone (roster.rs), where Windows
     * offers no separator rows; neither does the trash. (Groups count as
     * their group here.) */
    _canAddSeparatorAfter(index) {
        const entry = this._apps[index];
        if (!entry || entry.separator || entry.extra || entry.trash)
            return false;
        const next = this._apps[index + 1];
        return !(next && next.separator);
    }

    /** Adds a separator right after `index` (menus.rs CMD_ADD_SEPARATOR:
     * save, and the refresh comes from the config poll rebuilding). The id
     * is the first number not already pinned, like roster.add_separator_after.
     * Only the pinned layout persists: extras, the running-zone divider,
     * trash and folders are not part of cfg.pins. */
    _addSeparatorAfter(index) {
        if (!this._canAddSeparatorAfter(index))
            return;
        const anchor = this._apps[index];
        const ids = this._apps
            .filter(a => !a.folder && !a.extra && !a.auto && !a.trash)
            .map(a => a.id);
        let number = 1;
        while (ids.includes(`${SEPARATOR_PREFIX}${number}`))
            number++;
        ids.splice(ids.indexOf(anchor.id) + 1, 0, `${SEPARATOR_PREFIX}${number}`);
        writeConfig({...loadConfig(), pins: ids});
        log(`muelle: added separator ${SEPARATOR_PREFIX}${number} after ${anchor.id}`);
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
            || this._slideSpring.value > 0.02
            // the panel's cards name the windows; a label would cover them
            || (this._preview
                && this._preview.entryId === this._apps[this._hoverIndex]?.id)) {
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
        this._previewMode = cfg.windowPreviews ?? WINDOW_PREVIEWS_DEFAULT;
        if (this._previewMode === 'never')
            this._closePreview();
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

// --- the folder stack panel (folder_stack_view.rs) --------------------------

// The detached glass panel a Grid/Fan pinned folder opens into: a topmost
// St.Widget on Main.uiGroup at stage coordinates, laid out by the pure
// stackLayout() math above. Grid shows a virtualized icon grid with an
// optional back header (only when navigated into a subfolder) and an "Open"
// footer; Fan arranges the items on a macOS-style arc above the anchor. Both
// close on Escape / Back (deeper), an outside click, or an open action.
var MuelleFolderStack = GObject.registerClass(class MuelleFolderStack
extends St.Widget {
    _init(opts) {
        // reactive so cells/rows get CSS :hover; the press itself is handled
        // by a global stage listener (one place decides panel vs dock vs
        // outside), so the panel never consumes a click from the dock.
        super._init({ reactive: true, style_class: 'muelle-stack' });
        this._opts = opts;
        this._path = opts.path;
        this._view = opts.view;
        this._sort = opts.sort;
        this._edge = opts.edge;
        this._screen = opts.screen;
        this._anchor = opts.anchor;
        this._scale = opts.scale;
        this._icon = opts.icon;
        this._onClose = opts.onClose;
        this._onOpenPath = opts.onOpenPath;
        this._navStack = [opts.path];
        this._scrollY = 0;
        this._cells = [];
        this._fanItems = [];
        this._layout = null;
        this._closed = false;
        this._timeline = null;
        this._timelineId = 0;

        this._loadCurrent();
        Main.uiGroup.add_child(this);
        this._connectGlobal();
        this.connect('scroll-event', this._onScroll.bind(this));
        this._rebuild();
        this._playOpen();
    }

    /** folder.rs list_stack + sort_stack, truncated at MAX_STACK_ITEMS. */
    _loadCurrent() {
        const listed = listFolder(this._path, true);
        this._items = listed === null
            ? [] : sortFolderItems(listed, this._sort).slice(0, STACK_MAX_ITEMS);
        this._unavailable = listed === null;
        return this._items.length;
    }

    _currentPath() {
        return this._navStack[this._navStack.length - 1];
    }

    _hasHeader() {
        return this._navStack.length > 1;
    }

    _place() {
        return {
            edge: this._edge,
            screen: this._screen,
            anchor: this._anchor,
            scale: this._scale,
            icon: this._icon,
        };
    }

    // --- build -------------------------------------------------------------

    _rebuild() {
        this._stopTimeline();
        for (const c of this._cells)
            c.actor.destroy();
        this._cells = [];
        for (const f of this._fanItems) {
            f.icon.destroy();
            if (f.label)
                f.label.destroy();
        }
        this._fanItems = [];
        // header/footer/scrollbar are plain children too; destroy them by
        // clearing every child that is not a cell/fan actor.
        this._clearDecor();

        const count = this._items.length;
        const hasHeader = this._hasHeader();
        const layout = stackLayout(this._place(), this._view, count, hasHeader);
        this._layout = layout;
        this.set_position(Math.round(layout.bounds.left),
                          Math.round(layout.bounds.top));
        this.set_size(Math.round(layout.bounds.right - layout.bounds.left),
                      Math.round(layout.bounds.bottom - layout.bounds.top));
        this.opacity = 255; // _playOpen ramps it from 0

        if (layout.mode === 'fan')
            this._buildFan(layout);
        else
            this._buildGrid(layout, count, hasHeader);
        this.show();
    }

    /** Remove the header/footer/scrollbar decor without touching cells. */
    _clearDecor() {
        if (this._decor) {
            for (const d of this._decor)
                d.destroy();
        }
        this._decor = [];
    }

    _buildGrid(layout, count, hasHeader) {
        const s = this._scale;
        if (hasHeader && layout.headerRect) {
            const hr = layout.headerRect;
            const bar = new St.Widget({style_class: 'muelle-stack-header'});
            bar.set_size(hr.right - hr.left, hr.bottom - hr.top);
            bar.set_position(hr.left, hr.top);
            const back = new St.Label({
                style_class: 'muelle-stack-back',
                text: '‹ ' + folderBasename(this._navStack[this._navStack.length - 2]),
            });
            back.set_position(Math.round(8 * s), Math.round(6 * s));
            bar.add_child(back);
            const title = new St.Label({
                style_class: 'muelle-stack-title',
                text: shortenLabel(folderBasename(this._currentPath()),
                                   FOLDER_NAME_CHARS),
            });
            title.set_position(Math.round(hr.left + 40 * s),
                               Math.round(6 * s));
            bar.add_child(title);
            this.add_child(bar);
            this._decor.push(bar);
        }
        this._buildCells(layout, count);
        // Footer: "Open" opens the current folder (folder_stack_view footer).
        const fr = layout.footerRect;
        const footer = new St.Label({
            style_class: 'muelle-stack-footer',
            text: this._unavailable ? 'Folder unavailable'
                : count === 0 ? '(empty)' : 'Open',
        });
        footer.set_position(Math.round(fr.left + 12 * s),
                            Math.round(fr.top + 8 * s));
        this.add_child(footer);
        this._decor.push(footer);
        if (layout.maxScroll > 0)
            this._buildScrollbar(layout);
    }

    _buildCells(layout, count) {
        const s = this._scale;
        const strideX = layout.cellW + layout.gap;
        const strideY = layout.cellH + layout.gap;
        let [first, last] = stackVisibleRowRange(this._scrollY,
            layout.viewportHeight, layout.pad, layout.cellH, layout.gap,
            layout.totalRows);
        first = Math.max(0, first - 1);
        last = Math.min(layout.totalRows - 1, last + 1);
        const vTop = layout.viewportTop;
        const vBot = layout.viewportTop + layout.viewportHeight;
        for (let r = first; r <= last; r++) {
            for (let c = 0; c < layout.cols; c++) {
                const index = r * layout.cols + c;
                if (index >= count)
                    continue;
                const x = layout.pad + c * strideX;
                const y = vTop + layout.pad + r * strideY - this._scrollY;
                if (y + layout.cellH < vTop || y > vBot)
                    continue; // outside the viewport (buffer overshoot)
                const item = this._items[index];
                const cell = new St.Widget({
                    style_class: 'muelle-stack-cell', reactive: true,
                });
                cell.set_size(layout.cellW, layout.cellH);
                cell.set_position(Math.round(x), Math.round(y));
                const iconSize = Math.round(this._icon);
                const icon = new St.Icon({
                    gicon: item.icon, icon_size: iconSize,
                });
                icon.set_position(Math.round((layout.cellW - iconSize) / 2),
                                  Math.round(STACK_ICON_TOP * s));
                cell.add_child(icon);
                const label = new St.Label({
                    style_class: 'muelle-stack-cell-label',
                    text: shortenLabel(item.name, FOLDER_NAME_CHARS),
                });
                label.set_position(0, Math.round(
                    STACK_ICON_TOP * s + iconSize + STACK_LABEL_GAP * s));
                label.set_width(layout.cellW);
                cell.add_child(label);
                this.add_child(cell);
                this._cells.push({actor: cell, index});
            }
        }
    }

    _buildScrollbar(layout) {
        const thumbH = stackScrollbarThumbHeight(layout.viewportHeight,
            layout.contentHeight, 24 * this._scale);
        const trackH = layout.viewportHeight;
        const travel = trackH - thumbH;
        const thumbY = layout.viewportTop
            + (this._scrollY / layout.maxScroll) * travel;
        const thumb = new St.Widget({style_class: 'muelle-stack-thumb'});
        thumb._isThumb = true;
        thumb.set_size(STACK_SCROLLBAR_WIDTH * this._scale,
                       Math.round(thumbH));
        thumb.set_position(
            Math.round(layout.bounds.right - layout.bounds.left
                       - STACK_SCROLLBAR_WIDTH * this._scale
                       - STACK_SCROLLBAR_MARGIN * this._scale),
            Math.round(thumbY));
        this.add_child(thumb);
        this._decor.push(thumb);
    }

    _buildFan(layout) {
        const s = this._scale;
        const iconSize = Math.round(this._icon);
        const labelW = Math.round(FAN_LABEL_MAX * s);
        const labelGap = Math.round(FAN_LABEL_GAP * s);
        for (let i = 0; i < this._items.length; i++) {
            const rect = layout.icons[i];
            const item = this._items[i];
            const icon = new St.Icon({
                gicon: item.icon, icon_size: iconSize,
                style_class: 'muelle-fan-icon',
            });
            icon.set_position(rect.left, rect.top);
            this.add_child(icon);
            const label = new St.Label({
                style_class: 'muelle-stack-cell-label muelle-fan-label',
                text: shortenLabel(item.name, FOLDER_NAME_CHARS),
            });
            label.set_width(labelW);
            label.set_position(rect.left - labelGap - labelW,
                               rect.top + Math.round((iconSize - 16) / 2));
            this.add_child(label);
            this._fanItems.push({
                icon, label, index: i,
                targetX: rect.left, targetY: rect.top,
                labelX: rect.left - labelGap - labelW,
                labelY: rect.top + Math.round((iconSize - 16) / 2),
            });
        }
    }

    // --- open animation (OPEN_SECONDS 0.20 ease-out-cubic) ------------------

    _playOpen() {
        const easeOut = t => 1 - Math.pow(1 - t, 3);
        if (this._layout.mode === 'grid') {
            this.opacity = 0;
            this._timeline = new Clutter.Timeline({duration: STACK_OPEN_MS});
            this._timeline.actor = this; // a timeline without an actor cannot start
            this._timelineId = this._timeline.connect('new-frame', () => {
                const t = Math.min(this._timeline.get_progress(), 1.0);
                this.opacity = Math.round(255 * easeOut(t));
                if (t >= 1.0)
                    this._stopTimeline();
            });
            this._timeline.start();
            return;
        }
        // Fan: each icon flies from the anchor to its arc slot, staggered.
        const dur = STACK_OPEN_MS
            + Math.max(0, this._fanItems.length - 1) * STACK_STAGGER_MS;
        const anchorX = this._anchor.left - this._layout.bounds.left;
        const anchorY = this._anchor.top - this._layout.bounds.top;
        for (const f of this._fanItems) {
            f.icon.set_position(anchorX, anchorY);
            f.icon.opacity = 0;
            f.label.set_position(anchorX, anchorY);
            f.label.opacity = 0;
        }
        this._timeline = new Clutter.Timeline({duration: dur});
        this._timeline.actor = this;
        this._timelineId = this._timeline.connect('new-frame', () => {
            const elapsed = this._timeline.get_progress() * dur;
            for (const f of this._fanItems) {
                const p = Math.min(Math.max(
                    (elapsed - f.index * STACK_STAGGER_MS) / STACK_OPEN_MS,
                    0), 1);
                const e = easeOut(p);
                f.icon.set_position(anchorX + (f.targetX - anchorX) * e,
                                    anchorY + (f.targetY - anchorY) * e);
                f.icon.opacity = Math.round(255 * e);
                f.label.set_position(anchorX + (f.labelX - anchorX) * e,
                                     anchorY + (f.labelY - anchorY) * e);
                f.label.opacity = Math.round(255 * e);
            }
            if (this._timeline.get_progress() >= 1.0)
                this._stopTimeline();
        });
        this._timeline.start();
    }

    _stopTimeline() {
        if (!this._timeline)
            return;
        this._timeline.disconnect(this._timelineId);
        this._timeline.stop();
        this._timeline = null;
        this._timelineId = 0;
    }

    // --- interaction ---------------------------------------------------------

    _connectGlobal() {
        this._pressId = global.stage.connect('button-press-event',
            this._onGlobalPress.bind(this));
        this._keyId = global.stage.connect('key-press-event',
            this._onGlobalKey.bind(this));
    }

    _disconnectGlobal() {
        if (this._pressId !== undefined) {
            global.stage.disconnect(this._pressId);
            this._pressId = undefined;
        }
        if (this._keyId !== undefined) {
            global.stage.disconnect(this._keyId);
            this._keyId = undefined;
        }
    }

    /** One listener decides: a click inside the panel is hit-tested and
     * dispatched; inside the dock or the anchor icon it is left alone;
     * anywhere else closes the stack (folder_stack_view dismiss). */
    _onGlobalPress(actor, event) {
        if (this._closed || !this._layout)
            return false;
        const [x, y] = global.get_pointer();
        const b = this._layout.bounds;
        if (stackContains(b, x, y)) {
            if (event.get_button() === 1)
                this._handlePanelClick(x - b.left, y - b.top);
            return Clutter.EVENT_STOP;
        }
        const dock = this._opts.dock;
        if (dock && stackContains({
                left: dock._stageX, top: dock._stageY,
                right: dock._stageX + dock.get_width(),
                bottom: dock._stageY + dock.get_height(),
            }, x, y))
            return false;
        if (stackContains(this._anchor, x, y))
            return false;
        this._close();
        return false;
    }

    _handlePanelClick(rx, ry) {
        if (this._layout.mode === 'fan') {
            for (const f of this._fanItems) {
                if (stackContains(this._layout.icons[f.index], rx, ry)) {
                    this._activateItem(this._items[f.index]);
                    return;
                }
            }
            return;
        }
        const hit = stackHitGrid(this._layout, this._items.length,
                                 this._scrollY, rx, ry);
        if (!hit)
            return;
        if (hit.target === 'back') {
            this._navigateBack();
        } else if (hit.target === 'footer') {
            this._openCurrent();
        } else if (hit.target === 'item') {
            this._activateItem(this._items[hit.index]);
        }
    }

    _activateItem(item) {
        if (!item)
            return;
        if (item.isDir)
            this._navigateTo(item.path); // push nav; stay open
        else {
            this._onOpenPath(item.path); // Open + close (folder_stack_view)
            this._close();
        }
    }

    _openCurrent() {
        this._onOpenPath(this._currentPath());
        this._close();
    }

    _navigateTo(path) {
        this._navStack.push(path);
        this._path = path;
        this._scrollY = 0;
        this._loadCurrent();
        this._rebuild();
    }

    _navigateBack() {
        if (this._navStack.length <= 1)
            return;
        this._navStack.pop();
        this._path = this._currentPath();
        this._scrollY = 0;
        this._loadCurrent();
        this._rebuild();
    }

    _onScroll(actor, event) {
        if (this._closed || !this._layout
                || this._layout.mode !== 'grid'
                || this._layout.maxScroll <= 0)
            return Clutter.EVENT_STOP;
        const d = event.get_scroll_direction();
        const direction = d === Clutter.ScrollDirection.DOWN ? 1
            : d === Clutter.ScrollDirection.UP ? -1 : 0;
        if (direction === 0)
            return Clutter.EVENT_STOP;
        const step = STACK_WHEEL_STEP * this._scale;
        this._scrollY = stackClampScroll(
            this._scrollY + direction * step, this._layout.maxScroll);
        // Re-materialize only the cells (header/footer/scrollbar unchanged).
        for (const c of this._cells)
            c.actor.destroy();
        this._cells = [];
        this._buildCells(this._layout, this._items.length);
        this._updateScrollbar();
        return Clutter.EVENT_STOP;
    }

    _updateScrollbar() {
        if (this._decor) {
            for (const d of this._decor) {
                if (d._isThumb) {
                    d.destroy();
                    this._decor = this._decor.filter(x => x !== d);
                }
            }
        }
        if (this._layout.maxScroll > 0)
            this._buildScrollbar(this._layout);
    }

    _onGlobalKey(actor, event) {
        if (this._closed)
            return false;
        const sym = event.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this._close();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_BackSpace && this._navStack.length > 1) {
            this._navigateBack();
            return Clutter.EVENT_STOP;
        }
        return false;
    }

    // --- teardown ------------------------------------------------------------

    _close() {
        if (this._closed)
            return;
        this._closed = true;
        this._stopTimeline();
        this._disconnectGlobal();
        const parent = this.get_parent();
        if (parent)
            parent.remove_child(this);
        this.destroy();
        if (this._onClose)
            this._onClose();
    }
});

// --- hover window previews (multi_window_view.rs) ----------------------------

/** Where the panel goes and how many cards fit on a page: above a bottom dock,
 * beside a side one, inside the monitor (MultiWindowLayout::new). */
function previewLayout(monitor, edge, dockRect, center, scale, count) {
    const pad = PREVIEW_PADDING * scale;
    const gap = PREVIEW_GAP * scale;
    const cardW = Math.round(PREVIEW_CARD_WIDTH * scale);
    const cardH = Math.round(PREVIEW_CARD_HEIGHT * scale);
    const room = edge === 'left' ? monitor.x + monitor.width - dockRect.right
        : edge === 'right' ? dockRect.left - monitor.x : monitor.width;
    const perPage = Math.min(Math.max(Math.floor(
        (room - 32 * scale - 2 * pad + gap) / (cardW + gap)), 1),
        PREVIEW_MAX_CARDS);
    const shown = Math.min(count, perPage);
    const header = count > perPage ? Math.round(PREVIEW_HEADER * scale) : 0;
    const width = Math.ceil(2 * pad + shown * cardW + (shown - 1) * gap);
    const height = Math.ceil(2 * pad + header + cardH);
    const clamp = (v, lo, hi) => Math.round(Math.max(lo, Math.min(v, hi)));
    const clampX = v => clamp(v, monitor.x, monitor.x + monitor.width - width);
    const clampY = v => clamp(v, monitor.y, monitor.y + monitor.height - height);
    let x, y;
    if (edge === 'left') {
        x = clampX(dockRect.right);
        y = clampY(center - height / 2);
    } else if (edge === 'right') {
        x = clampX(dockRect.left - width);
        y = clampY(center - height / 2);
    } else {
        x = clampX(center - width / 2);
        y = clampY(dockRect.top - height);
    }
    return {x, y, width, height, pad, gap, cardW, cardH, header, perPage};
}

/** A window title without the trailing app name every card would repeat
 * ("Inbox - Google Chrome" -> "Inbox"). */
function previewTitle(window, appNames) {
    const title = window.get_title() ?? '';
    for (const name of appNames) {
        for (const dash of ['-', '–', '—']) {
            const suffix = ` ${dash} ${name}`;
            if (title.length > suffix.length && title.endsWith(suffix))
                return title.slice(0, -suffix.length);
        }
    }
    return title || appNames[0] || '';
}

// One card per open window of the hovered app, each with a live picture (a
// Clutter.Clone of mutter's own window actor: nothing is captured or kept).
// Click switches to the window, the x or a middle click closes it, the wheel
// turns pages. The panel closes itself once the pointer has been away from
// both it and its icon for PREVIEW_LEAVE_MS.
var MuellePreview = GObject.registerClass(class MuellePreview extends St.Widget {
    _init(opts) {
        super._init({reactive: true, style_class: 'muelle-preview'});
        this._opts = opts;
        this.entryId = opts.entryId;
        this._names = opts.apps.map(a => a.get_name());
        this._page = 0;
        this._cards = [];
        this._closed = false;
        this._awaySince = 0;
        this._pollId = 0;

        // Chrome, so it takes input on every session type; no struts.
        Main.layoutManager.addTopChrome(this);
        for (const app of opts.apps)
            app.connectObject('windows-changed', () => this._rebuild(), this);
        this.connect('scroll-event', this._onScroll.bind(this));
        this.connect('destroy', () => this._stopPoll());
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PREVIEW_POLL_MS,
            () => this._pollPointer());
        if (opts.animate) {
            this.opacity = 0;
            this.ease({
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
        this._rebuild();
    }

    _rebuild() {
        if (this._closed)
            return;
        const windows = this._opts.listWindows();
        if (windows.length === 0) {
            this._opts.dock._closePreview();
            return;
        }
        this.destroy_all_children();
        const {dock, monitor, edge, center, scale} = this._opts;
        const layout = previewLayout(monitor, edge, {
            left: dock._stageX,
            top: dock._stageY,
            right: dock._stageX + dock.get_width(),
        }, center, scale, windows.length);
        this._pages = Math.ceil(windows.length / layout.perPage);
        this._page = Math.min(this._page, this._pages - 1);
        this.set_position(layout.x, layout.y);
        this.set_size(layout.width, layout.height);

        const first = this._page * layout.perPage;
        const shown = windows.slice(first, first + layout.perPage);
        if (layout.header > 0) {
            const label = new St.Label({
                style_class: 'muelle-preview-count',
                text: `${first + 1}–${first + shown.length} of ${windows.length}`
                    + ' · scroll for more',
            });
            this.add_child(label);
            label.set_position(Math.round(layout.pad + 8 * scale),
                               Math.round(layout.pad));
        }
        const focus = global.display.get_focus_window();
        this._cards = shown.map((window, i) => {
            const card = this._buildCard(window, layout, window === focus);
            card.set_position(
                Math.round(layout.pad + i * (layout.cardW + layout.gap)),
                Math.round(layout.pad + layout.header));
            return card;
        });
    }

    _buildCard(window, layout, focused) {
        const {scale} = this._opts;
        const {cardW, cardH} = layout;
        const inset = Math.round(PREVIEW_INSET * scale);
        const caption = Math.round(PREVIEW_CAPTION * scale);
        const card = new St.Button({
            style_class: 'muelle-preview-card',
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO,
        });
        if (focused)
            card.add_style_class_name('muelle-preview-focused');
        // On the stage before the title is measured: St has no style until then.
        this.add_child(card);
        card.set_size(cardW, cardH);
        const body = new St.Widget();
        body.set_size(cardW, cardH);
        card.set_child(body);

        const side = Math.round(20 * scale);
        const title = new St.Label({style_class: 'muelle-preview-title'});
        body.add_child(title);
        title.set_width(cardW - side - 4 * inset);
        const retitle = () => {
            const text = previewTitle(window, this._names);
            title.set_text(text);
            card.accessible_name = text;
            const [, height] = title.get_preferred_height(-1);
            title.set_position(2 * inset, Math.round((caption - height) / 2));
        };
        window.connectObject('notify::title', retitle, card);

        const picture = this._buildPicture(window,
            cardW - 2 * inset, cardH - caption - inset);
        body.add_child(picture);
        picture.set_position(
            Math.round((cardW - picture.width) / 2),
            Math.round(caption + (cardH - caption - inset - picture.height) / 2));

        const close = new St.Button({
            style_class: 'muelle-preview-close',
            accessible_name: 'Close window',
            child: new St.Icon({
                icon_name: 'window-close-symbolic',
                icon_size: Math.round(12 * scale),
            }),
        });
        close.set_size(side, side);
        body.add_child(close);
        close.set_position(cardW - side - inset,
                           Math.round((caption - side) / 2));
        close.connect('clicked', () => this._closeWindow(window));

        card.connect('clicked', (_card, button) => {
            if (button === Clutter.BUTTON_MIDDLE) {
                this._closeWindow(window);
                return;
            }
            this._opts.dock._closePreview();
            // Restores a minimized window and follows it to its workspace.
            Main.activateWindow(window);
        });
        retitle();
        return card;
    }

    /** The live picture, fitted into `maxW`x`maxH`. The window actor includes
     * the client's invisible shadow margins, so the clone is clipped to the
     * visible frame. A window without an actor shows its app's icon. */
    _buildPicture(window, maxW, maxH) {
        const source = window.get_compositor_private();
        const frame = window.get_frame_rect();
        if (!source || frame.width <= 0 || frame.height <= 0) {
            const app = Shell.WindowTracker.get_default().get_window_app(window);
            const icon = new St.Icon({
                gicon: app?.get_icon() ?? null,
                icon_size: Math.round(Math.min(maxW, maxH) / 2),
            });
            icon.set_size(icon.icon_size, icon.icon_size);
            return icon;
        }
        const buffer = window.get_buffer_rect();
        const fit = Math.min(1.0, maxW / frame.width, maxH / frame.height);
        const clip = new Clutter.Actor({
            clip_to_allocation: true,
            width: Math.round(frame.width * fit),
            height: Math.round(frame.height * fit),
        });
        clip.add_child(new Clutter.Clone({
            source,
            x: (buffer.x - frame.x) * fit,
            y: (buffer.y - frame.y) * fit,
            width: buffer.width * fit,
            height: buffer.height * fit,
        }));
        return clip;
    }

    /** Asks the window to close; the app may still prompt about unsaved work.
     * windows-changed rebuilds the panel once the window is gone. */
    _closeWindow(window) {
        window.delete(global.get_current_time());
    }

    _onScroll(actor, event) {
        const direction = event.get_scroll_direction();
        const step = [Clutter.ScrollDirection.DOWN,
            Clutter.ScrollDirection.RIGHT].includes(direction) ? 1
            : [Clutter.ScrollDirection.UP,
                Clutter.ScrollDirection.LEFT].includes(direction) ? -1 : 0;
        const page = Math.min(Math.max(this._page + step, 0), this._pages - 1);
        if (page !== this._page) {
            this._page = page;
            this._rebuild();
        }
        return Clutter.EVENT_STOP;
    }

    /** Position check, not enter/leave events: those miss a panel that opens
     * or resizes under a still pointer. */
    _pollPointer() {
        const [px, py] = global.get_pointer();
        const dock = this._opts.dock;
        const over = (px >= this.x && px < this.x + this.width
                && py >= this.y && py < this.y + this.height)
            || (dock._hover && dock._previewWant === this.entryId);
        const now = GLib.get_monotonic_time() / 1000;
        if (over) {
            this._awaySince = 0;
        } else if (this._awaySince === 0) {
            this._awaySince = now;
        } else if (now - this._awaySince >= PREVIEW_LEAVE_MS) {
            this._pollId = 0; // returning REMOVE drops the source
            dock._closePreview();
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    _stopPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    /** Only the dock calls this (_closePreview), so its state stays true. */
    close(immediate) {
        if (this._closed)
            return;
        this._closed = true;
        this._stopPoll();
        this.remove_all_transitions();
        if (immediate) {
            this.destroy();
            return;
        }
        // Fading out, it must not catch clicks meant for what is behind it.
        this.reactive = false;
        for (const card of this._cards)
            card.reactive = false;
        this.ease({
            opacity: 0,
            duration: 100,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this.destroy(),
        });
    }
});

// --- pins --------------------------------------------------------------------

/** Bare desktop id: Gio ids and hand-written configs carry the `.desktop`
 * suffix; the seed list, the roster and the Rust DesktopIndex use bare ids. */
function bareId(id) {
    return id.endsWith('.desktop') ? id.slice(0, -8) : id;
}

/** First-run seed (app_config.rs::seed_ids, GNOME deviation 2026-12-17):
 * the user's GNOME favorites first (favoritePins, installed-only), falling
 * back to the candidate list, capped at SEED_LIMIT. Display
 * entries in roster order: apps, groups (roster.rs apps() — a group id
 * stands in the pin list, its members never appear top-level), pinned
 * folders (rendering.rs: appended after the pin walk) and separators, after
 * the with_groups repair. */
function collectApps(configuredPins, configuredGroups, configuredFolders,
                     extra, cfg) {
    const byId = new Map();
    for (const info of Gio.AppInfo.get_all()) {
        const raw = info.get_id();
        if (!raw)
            continue;
        const id = bareId(raw);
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
    const {pins, groups} = withGroups(configuredPins, configuredGroups);
    // Walk the repaired pin list in order: separators and group ids stand
    // in the pinned list exactly where the user put them (roster.rs).
    const entries = [];
    const seen = new Set();
    for (const pin of pins) {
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
        const group = groups.find(g => g.id === pin);
        if (group) {
            if (seen.has(pin))
                continue;
            seen.add(pin);
            const members = [...new Set(group.apps.map(bareId))]
                .filter(m => !seen.has(m));
            for (const m of members)
                seen.add(m);
            const names = members.map(m =>
                byId.has(m) ? byId.get(m).get_display_name() ?? m : m);
            entries.push({
                id: pin,
                name: shortenLabel(names.join(', '), GROUP_LABEL_CHARS),
                gicon: null, appInfo: null, shellApp: null,
                group: true,
                members,
                // Tiles and the unfolded view draw every member, not only
                // the four on the tile (assets.rs).
                memberNames: names,
                memberGicons: members.map(m =>
                    byId.has(m) ? byId.get(m).get_icon() : null),
                memberApps: members.map(m =>
                    Shell.AppSystem.get_default().lookup_app(`${m}.desktop`)),
            });
            continue;
        }
        const id = bareId(pin);
        if (byId.has(id) && !seen.has(id)) {
            seen.add(id);
            entries.push(makeApp(id));
        }
    }
    // roster.rs extra: running apps that are not pinned, in first-observed
    // order. rendering.rs chains them onto the pinned apps (apps() =
    // pinned.chain(extra)) and rendering.rs pinned_divider_at separates the
    // two zones when separate_pinned is on (default true) — the port keeps
    // the divider out of the persisted pin list (auto: true, _endDrag).
    const extraIds = Array.isArray(extra) ? extra : [];
    if (extraIds.length > 0) {
        if (cfg && cfg.separatePinned !== false && entries.length > 0)
            entries.push({
                id: `${SEPARATOR_PREFIX}auto`,
                name: null, gicon: null,
                appInfo: null, shellApp: null,
                separator: true, auto: true,
            });
        for (const id of extraIds) {
            const bare = bareId(id);
            if (byId.has(bare) && !seen.has(bare)) {
                seen.add(bare);
                entries.push({...makeApp(bare), extra: true});
            }
        }
    }
    // folders.rs / rendering.rs: pinned folders trail the pin walk (Rust:
    // shortcuts -> folders -> downloads/Trash). They count toward appCount
    // (a folders-only dock is deliberate content, never a reseed) and carry
    // their view/sort for the popup menu; drag.rs keeps them out of merges
    // and reorder anchors (handled in _dragTo/_endDrag).
    const seenFolders = new Set();
    for (const folder of Array.isArray(configuredFolders) ? configuredFolders : []) {
        if (!folder || typeof folder.path !== 'string')
            continue;
        const path = normalizeFolderPath(folder.path);
        if (path === null || seenFolders.has(path))
            continue;
        seenFolders.add(path);
        entries.push({
            id: path,
            name: folderBasename(path),
            gicon: null, appInfo: null, shellApp: null,
            folder: true,
            path,
            view: FOLDER_VIEWS.includes(folder.view) ? folder.view : FOLDER_VIEW_DEFAULT,
            sort: FOLDER_SORTS.includes(folder.sort) ? folder.sort : FOLDER_SORT_DEFAULT,
        });
    }
    let appCount = 0;
    for (const e of entries)
        if (!e.separator)
            appCount++;
    if (appCount === 0) {
        if (pins.length === 0 && Array.isArray(configuredPins)) {
            // The user removed every pin on purpose: an empty dock is the
            // honest answer, not a surprise reseed. rendering.rs still
            // carries the Trash entry when show_trash is on.
            log('muelle: all pins removed; dock stays empty');
            return withTrash([], cfg);
        }
        if (entries.length > 0) {
            // Only separators survived: that is the user's deliberate layout
            // (removing apps never strips separators in roster.rs), so keep
            // them rather than reseeding.
            log(`muelle: keeping ${entries.length} separator(s), no apps`);
            return withTrash(dropAdjacentSeparators(entries), cfg);
        }
        log('muelle: no configured pin is installed; falling back to seed');
    }
    if (appCount === 0) {
        // Inherit the user's real pins first: GNOME favorites (favoritePins,
        // installed-only, in their order). The bundled candidate list is the
        // fallback for machines with no favorites — never the default, so a
        // fresh dock shows what the user already pinned to their shell dock.
        const favorites = favoritePins()
            .filter(id => byId.has(id) && !seen.has(id));
        const pool = favorites.length > 0 ? favorites : SEED_CANDIDATES;
        for (const candidate of pool) {
            if (byId.has(candidate) && !seen.has(candidate))
                entries.push(makeApp(candidate));
            if (entries.length >= SEED_LIMIT)
                break;
        }
        if (entries.length > 0)
            log(`muelle: seeded ${entries.length} pins from `
                + `${favorites.length > 0 ? 'GNOME favorites' : 'installed apps'}`);
        return withTrash(entries, cfg);
    }
    const out = withTrash(dropAdjacentSeparators(entries), cfg);
    log(`muelle: using ${out.length} dock entries (${appCount} apps)`);
    return out;
}

// --- config: ~/.config/muelle/gnome-dock.json -------------------------------

// Shape written by prefs.js (kept in sync by hand; both ship from here):
//   {pins: [ids] | null, groups: [{id, apps}], pinnedFolders: [{path, view, sort}],
//    magnify: bool, range: px, stiffness: omega, iconSize: px,
//    density: compact|normal|spacious, magnifiedSize: px,
//    showIndicators: bool, showLabels: bool, position: left|right|bottom,
//    edgeGap: 0..32 px, autoHide: bool, autoHideSpeed: smooth|normal|fast,
//    showTrash: bool, separatePinned: bool}
// pins null -> seed from SEED_CANDIDATES (first run); pins [] -> empty dock.
// Running unpinned apps (roster.rs extra) are runtime-only on Windows too —
// save_settings persists only pinned/recent — so they never touch this file.
// groups mirror muelle-config DockGroup (camelCase {id, apps}); with_groups
// mends them against the pin list on load (roster.rs).
// pinnedFolders mirror muelle-config PinnedFolder (camelCase {path, view,
// sort}; dock.rs): paths normalized + exact-deduped (Linux is case-
// sensitive — Rust's eq_ignore_ascii_case is a deviation, §20).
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

/** muelle-config DockGroup {id, apps} (camelCase): keep the shape, drop the
 * junk; with_groups mends the semantics. */
function normalizeGroups(raw) {
    if (!Array.isArray(raw))
        return [];
    return raw
        .filter(g => g && typeof g.id === 'string' && Array.isArray(g.apps))
        .map(g => ({id: g.id, apps: g.apps.filter(a => typeof a === 'string')}));
}

/** muelle-config PinnedFolder {path, view, sort} (camelCase, dock.rs): keep
 * the shape, drop the junk. Paths go through normalizeFolderPath (control
 * chars rejected — folders.rs); exact-path dedup keeps the list honest
 * (Linux paths are case-sensitive; Rust matches case-insensitively — §20). */
function normalizeFolders(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    const seen = new Set();
    for (const f of raw) {
        if (!f || typeof f.path !== 'string')
            continue;
        const path = normalizeFolderPath(f.path);
        if (path === null || seen.has(path))
            continue;
        seen.add(path);
        out.push({
            path,
            view: FOLDER_VIEWS.includes(f.view) ? f.view : FOLDER_VIEW_DEFAULT,
            sort: FOLDER_SORTS.includes(f.sort) ? f.sort : FOLDER_SORT_DEFAULT,
        });
    }
    return out;
}

function loadConfig() {
    const defaults = {
        pins: null,
        groups: [],
        pinnedFolders: [],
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
        // muelle-config window_previews; Windows defaults to 'multiple', this
        // dock to 'always' (README, Deviations).
        windowPreviews: WINDOW_PREVIEWS_DEFAULT,
        // DockPosition::default() = Bottom; dock_edge_gap default 8.
        position: 'bottom',
        edgeGap: EDGE_GAP_DEFAULT,
        // config.rs: auto_hide defaults to false; DockAutoHideSpeed defaults
        // to Fast (omega 36).
        autoHide: false,
        autoHideSpeed: AUTO_HIDE_SPEED_DEFAULT,
        // config.rs: show_trash defaults to true; separate_pinned defaults
        // to true (divider between pinned apps and running extras).
        showTrash: true,
        separatePinned: true,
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
            groups: normalizeGroups(raw.groups),
            pinnedFolders: normalizeFolders(raw.pinnedFolders),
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
            windowPreviews: WINDOW_PREVIEWS.includes(raw.windowPreviews)
                ? raw.windowPreviews : defaults.windowPreviews,
            position: ['left', 'right', 'bottom'].includes(raw.position)
                ? raw.position : defaults.position,
            edgeGap: clampInt(raw.edgeGap, EDGE_GAP_MIN, EDGE_GAP_MAX,
                              defaults.edgeGap),
            autoHide: typeof raw.autoHide === 'boolean'
                ? raw.autoHide : defaults.autoHide,
            autoHideSpeed: ['smooth', 'normal', 'fast'].includes(raw.autoHideSpeed)
                ? raw.autoHideSpeed : defaults.autoHideSpeed,
            showTrash: typeof raw.showTrash === 'boolean'
                ? raw.showTrash : defaults.showTrash,
            separatePinned: typeof raw.separatePinned === 'boolean'
                ? raw.separatePinned : defaults.separatePinned,
        };
    } catch (e) {
        logError(e, 'muelle: config unreadable; using defaults');
        return defaults;
    }
}

// --- extension entry points ---------------------------------------------------

export default class MuelleExtension extends Extension {
    enable() {
        // Roster state that lives outside the config file (roster.rs extra):
        // running unpinned apps in first-observed order, and the apps removed
        // from the dock while running (drag-away / unpin — macOS behaviour,
        // §20), which stay out until their windows close.
        this._extra = [];
        this._suppressed = [];
        const cfg = loadConfig();
        const apps = collectApps(cfg.pins, cfg.groups, cfg.pinnedFolders,
                                 this._extra, cfg);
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
        this._pinKey = pinStamp(apps);
        this._metricsKey = [cfg.iconSize, cfg.density, cfg.magnifiedSize,
                            cfg.position].join('|');
        this._dock = new MuelleDock(apps, cfg, monitor.index);
        this._dock._notifyPins = stamp => {
            // A drag persist reordered the pins: keep the stamp matching so
            // the config poll applies in place instead of rebuilding.
            this._pinKey = stamp;
        };
        this._dock._onSuppress = id => {
            // Dragged away or unpinned while running: out of the strip until
            // the app closes (_syncRunning lifts the suppression).
            if (!this._suppressed.includes(id))
                this._suppressed.push(id);
            this._syncRunning();
        };
        this._dock._onPin = id => {
            // "Keep in Dock": the app is pinned now; it leaves the extras and
            // any suppression so the rebuild renders it in the pinned zone.
            this._extra = this._extra.filter(x => x !== id);
            this._suppressed = this._suppressed.filter(x => x !== id);
            this._syncRunning();
        };
        this._dock._onExtraReorder = ids => {
            this._extra = ids;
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
        const apps = collectApps(cfg.pins, cfg.groups, cfg.pinnedFolders,
                                 this._extra, cfg);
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
        const key = pinStamp(apps);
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

    /** roster.rs sync(), minus the recent list (Recents lands later): sweep
     * mutter's windows for running apps; running unpinned apps join the
     * strip in first-observed order, closed ones drop out. Suppressed
     * apps (dragged away / unpinned while running) stay out until their
     * windows close, then the suppression lifts and a later launch re-adds
     * them. A changed extras list rebuilds the dock; otherwise the indicator
     * dots and the trash icon state refresh in place. */
    _syncRunning() {
        if (!this._extra) // enable() has not run yet (signal fired early)
            return;
        const cfg = loadConfig();
        const {pins, groups} = withGroups(cfg.pins, cfg.groups);
        const pinnedSet = new Set();
        for (const p of pins) {
            if (typeof p !== 'string' || isSeparatorId(p))
                continue;
            const group = groups.find(g => g.id === p);
            if (group) {
                for (const m of group.apps)
                    pinnedSet.add(bareId(m));
            } else {
                pinnedSet.add(bareId(p));
            }
        }
        // Sweep mutter's window list the way altTab.js's getWindows does and
        // map each taskbar-level window to its app: WindowTracker is the
        // canonical "which app owns this window" source (AppSystem's running
        // set came back empty in the nested probe).
        const running = [];
        try {
            const tracker = Shell.WindowTracker.get_default();
            for (const w of global.display.get_tab_list(
                    Meta.TabList.NORMAL_ALL, null)) {
                if (w.skip_taskbar)
                    continue; // popups and dialogs are not dock-level apps
                let app = null;
                try {
                    app = tracker.get_window_app(w);
                } catch (e) {
                    continue;
                }
                if (!app)
                    continue;
                const id = bareId(app.get_id());
                if (id && !running.includes(id))
                    running.push(id);
            }
        } catch (e) {
            logError(e, 'muelle: window sweep failed');
        }
        // roster.rs: extra retains running only — suppression lifts when the
        // windows close, so the next launch shows the app again.
        this._suppressed = this._suppressed.filter(id => running.includes(id));
        const before = this._extra.join(',');
        this._extra = this._extra.filter(id => running.includes(id)
            && !this._suppressed.includes(id));
        for (const id of running) {
            if (pinnedSet.has(id) || this._suppressed.includes(id)
                || this._extra.includes(id))
                continue;
            this._extra.push(id);
        }
        if (this._extra.join(',') !== before) {
            // _applyConfig handles both shapes: rebuild an existing strip, or
            // add one when the dock was removed (showTrash off, no pins).
            log(`muelle: running apps -> [${this._extra.join(', ')}]`);
            this._applyConfig();
            return; // the rebuilt dock refreshes its own state
        }
        if (!this._dock)
            return;
        this._dock._updateIndicators();
        // recycle_bin::has_items: keep the trash icon honest between menus.
        const full = trashHasItems();
        if (full !== this._dock._trashFull) {
            this._dock._trashFull = full;
            this._dock._refreshTrashIcon();
        }
    }

    /** Keep the indicator dots live and fold running unpinned apps into the
     * strip (roster.rs sync): refresh on mutter window events and poll every
     * second as the floor (one tab-list scan per tick). GNOME 46 has no
     * ui/windowTracker.js module; mutter's Meta.Display carries the window
     * signals instead. */
    _startIndicatorWatch() {
        this._wtIds = [];
        for (const signal of ['window-created', 'window-closed']) {
            try {
                this._wtIds.push(global.display.connect(signal, () => {
                    this._syncRunning();
                }));
            } catch (e) {
                // signal absent in this shell build; the poll covers it
            }
        }
        this._indPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 1,
            () => {
                this._syncRunning();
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
        // The monitor moved; an open stack's anchor is stale, so close it.
        this._dock._closeFolderStack();
        this._dock._closePreview(true);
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
