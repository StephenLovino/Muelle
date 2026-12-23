// Muelle settings window — the gear icon next to the extension in
// Extension Manager. The pages mirror the Windows dock settings
// (muelle-config: icon size, density/spacing, magnified size, magnification).
// Everything here is written to ~/.config/muelle/gnome-dock.json, which the
// shell extension watches and applies live (no restart): pins and size/spacing
// changes rebuild the strip, motion sliders retune the animation in place.
//
// The config shape and defaults mirror extension.js (loadConfig there), and
// SEED_CANDIDATES/SEED_LIMIT mirror app_config seeding, so the pin list
// shown on a first run matches what the dock actually displays.

// GNOME 45+ serves the extension API from the org.gnome.Shell.Extensions
// bundle. The prefs loader (ExtensionPrefsDialog, run by the extensions
// service outside the shell process) only registers that bundle, so the
// shell's own resource:///org/gnome/shell/… namespace is NOT importable
// from prefs.js — importing ExtensionPreferences from it fails with
// "resource does not exist". (extension.js runs inside the shell, where
// the lowercase namespace is fine; prefs.js runs outside.)
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

const CONFIG_DIR = `${GLib.get_user_config_dir()}/muelle`;
const CONFIG_PATH = `${CONFIG_DIR}/gnome-dock.json`;

// Mirror of extension.js: separator ids stand in the pin list.
const SEPARATOR_PREFIX = 'muelle:separator:';
const GROUP_PREFIX = 'muelle:group:';

// Mirror of extension.js (muelle-config PinnedFolder, dock.rs).
const FOLDER_VIEWS = ['fan', 'list', 'grid'];
const FOLDER_SORTS = ['dateAdded', 'dateModified', 'kind', 'name'];
const FOLDER_VIEW_DEFAULT = 'grid';
const FOLDER_SORT_DEFAULT = 'name';

/** Mirror of extension.js normalizeFolderPath (folders.rs
 * normalize_folder_path): trim, strip trailing slashes, reject empty and
 * control characters (C0, DEL, C1). */
function normalizeFolderPath(path) {
    if (typeof path !== 'string')
        return null;
    const trimmed = path.trim().replace(/\/+$/, '');
    if (trimmed.length === 0)
        return null;
    for (const c of trimmed) {
        const code = c.codePointAt(0);
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f))
            return null;
    }
    return trimmed;
}

/** Mirror of extension.js normalizeFolders: keep {path, view, sort}, drop
 * the junk, normalize + exact-dedup paths (Linux is case-sensitive; Rust
 * matches case-insensitively — deviation, plan-linux.md §20). */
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

// Mirror of extension.js.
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
const SEED_LIMIT = 10;
const DEFAULTS = {
    magnify: true, range: 144, stiffness: 16,
    iconSize: 48, magnifiedSize: 64, density: 'normal',
    showIndicators: true, showLabels: true, windowPreviews: 'always',
    // muelle-config DockPosition::default() = Bottom; dock_edge_gap 0..32, 8.
    position: 'bottom', edgeGap: 8,
    // muelle-config auto_hide defaults to false; DockAutoHideSpeed::default()
    // = Fast.
    autoHide: false, autoHideSpeed: 'fast',
    // muelle-config show_trash / separate_pinned both default to true.
    showTrash: true, separatePinned: true,
};
const DENSITIES = ['compact', 'normal', 'spacious'];
const DENSITY_LABELS = ['Compact', 'Normal', 'Spacious'];
const POSITIONS = ['bottom', 'left', 'right'];
const POSITION_LABELS = ['Bottom', 'Left', 'Right'];
const PREVIEWS = ['always', 'multiple', 'never'];
const PREVIEW_LABELS = ['Always', 'Only with several windows', 'Never'];
const SPEEDS = ['smooth', 'normal', 'fast'];
const SPEED_LABELS = ['Smooth', 'Normal', 'Fast'];
const ICON_SIZE_MIN = 24;
const ICON_SIZE_MAX = 96;
const MAGNIFIED_SIZE_MAX = 160;
const EDGE_GAP_MIN = 0;
const EDGE_GAP_MAX = 32;

function clampInt(value, lo, hi, fallback) {
    const n = Math.round(
        typeof value === 'number' && Number.isFinite(value) ? value : fallback);
    return Math.min(Math.max(n, lo), hi);
}

function loadConfig() {
    let raw = {};
    try {
        const file = Gio.File.new_for_path(CONFIG_PATH);
        if (file.query_exists(null)) {
            const [ok, bytes] = file.load_contents(null);
            if (ok)
                raw = JSON.parse(new TextDecoder().decode(bytes));
        }
    } catch (e) {
        logError(e, 'muelle: could not read config; showing defaults');
    }
    const iconSize = clampInt(raw.iconSize, ICON_SIZE_MIN, ICON_SIZE_MAX,
                              DEFAULTS.iconSize);
    return {
        pins: Array.isArray(raw.pins) ? raw.pins.slice() : null,
        // Round-trip the groups field so saving other settings never drops
        // group membership (extension.js normalizeGroups shape).
        groups: (Array.isArray(raw.groups) ? raw.groups : [])
            .filter(g => g && typeof g.id === 'string' && Array.isArray(g.apps))
            .map(g => ({id: g.id, apps: g.apps.filter(a => typeof a === 'string')})),
        // Round-trip pinnedFolders so saving other settings never drops them
        // (extension.js normalizeFolders shape).
        pinnedFolders: normalizeFolders(raw.pinnedFolders),
        magnify: typeof raw.magnify === 'boolean' ? raw.magnify : DEFAULTS.magnify,
        range: typeof raw.range === 'number' ? raw.range : iconSize * 3.0,
        stiffness: typeof raw.stiffness === 'number' ? raw.stiffness
                                                      : DEFAULTS.stiffness,
        iconSize,
        density: DENSITIES.includes(raw.density) ? raw.density : DEFAULTS.density,
        magnifiedSize: clampInt(raw.magnifiedSize, iconSize, MAGNIFIED_SIZE_MAX,
                                DEFAULTS.magnifiedSize),
        showIndicators: typeof raw.showIndicators === 'boolean'
            ? raw.showIndicators : DEFAULTS.showIndicators,
        showLabels: typeof raw.showLabels === 'boolean'
            ? raw.showLabels : DEFAULTS.showLabels,
        windowPreviews: PREVIEWS.includes(raw.windowPreviews)
            ? raw.windowPreviews : DEFAULTS.windowPreviews,
        position: POSITIONS.includes(raw.position)
            ? raw.position : DEFAULTS.position,
        edgeGap: clampInt(raw.edgeGap, EDGE_GAP_MIN, EDGE_GAP_MAX,
                          DEFAULTS.edgeGap),
        autoHide: typeof raw.autoHide === 'boolean'
            ? raw.autoHide : DEFAULTS.autoHide,
        autoHideSpeed: SPEEDS.includes(raw.autoHideSpeed)
            ? raw.autoHideSpeed : DEFAULTS.autoHideSpeed,
        showTrash: typeof raw.showTrash === 'boolean'
            ? raw.showTrash : DEFAULTS.showTrash,
        separatePinned: typeof raw.separatePinned === 'boolean'
            ? raw.separatePinned : DEFAULTS.separatePinned,
    };
}

function saveConfig(cfg) {
    try {
        GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
        const bytes = new TextEncoder().encode(`${JSON.stringify(cfg, null, 2)}\n`);
        Gio.File.new_for_path(CONFIG_PATH).replace_contents(
            bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    } catch (e) {
        logError(e, 'muelle: could not save config');
    }
}

/** Installed apps as {id, name}, de-duplicated, sorted by name. */
function installedApps() {
    const byId = new Map();
    for (const info of Gio.AppInfo.get_all()) {
        const raw = info.get_id();
        if (!raw)
            continue;
        // GLib 2.80 dropped g_app_info_should_show (probe: not a function);
        // hidden entries are filtered by the known-id seed list anyway.
        const id = raw.endsWith('.desktop') ? raw.slice(0, -8) : raw;
        if (!byId.has(id))
            byId.set(id, {id, name: info.get_display_name() ?? id});
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The pins a fresh dock would show: the user's GNOME favorites first
 * (installed-only, in order — what the Zorin dock and dash-to-dock read),
 * falling back to SEED_CANDIDATES. Mirrors extension.js favoritePins(). */
function seedPins() {
    const installed = new Set(installedApps().map(a => a.id));
    const favorites = [];
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.shell'});
        for (const fav of settings.get_strv('favorite-apps')) {
            const id = fav.endsWith('.desktop') ? fav.slice(0, -8) : fav;
            if (id && !favorites.includes(id))
                favorites.push(id);
        }
    } catch (e) {
        // No readable favorites: fall through to the candidate list.
    }
    const pool = favorites.filter(id => installed.has(id));
    const ids = [];
    for (const candidate of pool.length > 0 ? pool : SEED_CANDIDATES) {
        if (installed.has(candidate) && !ids.includes(candidate))
            ids.push(candidate);
        if (ids.length >= SEED_LIMIT)
            break;
    }
    return ids;
}

export default class MuellePreferences extends ExtensionPreferences {
    constructor(metadata) {
        super(metadata);
    }

    fillPreferencesWindow(window) {
        const cfg = loadConfig();
        if (!cfg.pins)
            cfg.pins = seedPins(); // show the effective first-run set
        const save = () => saveConfig(cfg);
        const byId = new Map(installedApps().map(a => [a.id, a]));
        // Separator and group ids are not installed apps: label them, don't
        // leak the raw id into the pin list. A group shows its members.
        const groupById = new Map(cfg.groups.map(g => [g.id, g]));
        const nameOf = id => {
            if (id.startsWith(SEPARATOR_PREFIX))
                return 'Separator';
            const group = groupById.get(id);
            if (group) {
                const names = group.apps.map(m => byId.get(m)?.name ?? m);
                return names.length > 0 ? names.join(', ') : id;
            }
            return byId.get(id)?.name ?? id;
        };

        // --- Dock page (mirrors the Windows dock settings) --------------------
        const general = new Adw.PreferencesPage({
            title: 'Dock',
            icon_name: 'preferences-system-symbolic',
        });

        // Placement mirrors muelle-config DockPosition + dock_edge_gap.
        const placement = new Adw.PreferencesGroup({
            title: 'Placement',
            description: 'Which screen edge the dock hugs, and how far off it.',
        });
        const positionModel = new Gtk.StringList();
        for (const label of POSITION_LABELS)
            positionModel.append(label);
        const positionRow = new Adw.ComboRow({
            title: 'Dock position',
            subtitle: 'Left and Right run the strip vertically.',
            model: positionModel,
        });
        positionRow.selected = Math.max(POSITIONS.indexOf(cfg.position), 0);
        positionRow.connect('notify::selected', () => {
            cfg.position = POSITIONS[positionRow.get_selected()]
                ?? DEFAULTS.position;
            save();
        });
        placement.add(positionRow);

        const edgeGapRow = new Adw.SpinRow({
            title: 'Edge gap (px)',
            subtitle: 'Space between the dock and the screen edge (0–32).',
            adjustment: new Gtk.Adjustment({
                lower: EDGE_GAP_MIN, upper: EDGE_GAP_MAX,
                step_increment: 2, page_increment: 8, value: cfg.edgeGap,
            }),
        });
        edgeGapRow.set_digits(0);
        edgeGapRow.connect('notify::value', () => {
            cfg.edgeGap = edgeGapRow.get_value();
            save();
        });
        placement.add(edgeGapRow);
        general.add(placement);

        // Auto-hide mirrors muelle-config auto_hide + dock_auto_hide_speed
        // (DockAutoHideSpeed::omega).
        const autoHide = new Adw.PreferencesGroup({
            title: 'Auto-hide',
            description: 'Hide the dock until the pointer reaches the screen '
                + 'edge; it slides away shortly after the pointer leaves.',
        });
        const autoHideRow = new Adw.SwitchRow({
            title: 'Automatically hide the dock',
        });
        autoHideRow.set_active(cfg.autoHide);
        autoHideRow.connect('notify::active', () => {
            cfg.autoHide = autoHideRow.get_active();
            save();
        });
        autoHide.add(autoHideRow);

        const speedModel = new Gtk.StringList();
        for (const label of SPEED_LABELS)
            speedModel.append(label);
        const speedRow = new Adw.ComboRow({
            title: 'Slide speed',
            subtitle: 'How fast the dock slides in and out.',
            model: speedModel,
        });
        speedRow.selected = Math.max(SPEEDS.indexOf(cfg.autoHideSpeed), 0);
        speedRow.connect('notify::selected', () => {
            cfg.autoHideSpeed = SPEEDS[speedRow.get_selected()]
                ?? DEFAULTS.autoHideSpeed;
            save();
        });
        autoHide.add(speedRow);
        general.add(autoHide);

        // Content toggles mirroring muelle-config show_trash / separate_pinned.
        const content = new Adw.PreferencesGroup({
            title: 'Content',
            description: 'What sits on the strip besides the pinned apps.',
        });
        const trashRow = new Adw.SwitchRow({
            title: 'Show Trash',
            subtitle: 'A trash entry at the end of the dock; right-click '
                + 'opens or empties it.',
        });
        trashRow.set_active(cfg.showTrash);
        trashRow.connect('notify::active', () => {
            cfg.showTrash = trashRow.get_active();
            save();
        });
        content.add(trashRow);
        const separateRow = new Adw.SwitchRow({
            title: 'Separate pinned from running',
            subtitle: 'A divider between pinned apps and running apps that '
                + 'are not pinned.',
        });
        separateRow.set_active(cfg.separatePinned);
        separateRow.connect('notify::active', () => {
            cfg.separatePinned = separateRow.get_active();
            save();
        });
        content.add(separateRow);
        general.add(content);

        const sizing = new Adw.PreferencesGroup({
            title: 'Size and spacing',
            description: 'Icon size, spacing and the size under the cursor.',
        });
        const iconSizeRow = new Adw.SpinRow({
            title: 'Icon size',
            subtitle: 'Icon side at rest, in pixels.',
            adjustment: new Gtk.Adjustment({
                lower: ICON_SIZE_MIN, upper: ICON_SIZE_MAX,
                step_increment: 4, page_increment: 12, value: cfg.iconSize,
            }),
        });
        iconSizeRow.set_digits(0);
        iconSizeRow.connect('notify::value', () => {
            cfg.iconSize = iconSizeRow.get_value();
            save();
        });
        sizing.add(iconSizeRow);

        // Gtk.StringList via append, not the {strings:} property: same
        // GObject-only rule as the add-dialog below.
        const densityModel = new Gtk.StringList();
        for (const label of DENSITY_LABELS)
            densityModel.append(label);
        const densityRow = new Adw.ComboRow({
            title: 'Icon spacing',
            subtitle: 'Compact packs the icons, Spacious gives them room.',
            model: densityModel,
        });
        densityRow.selected = Math.max(DENSITIES.indexOf(cfg.density), 0);
        densityRow.connect('notify::selected', () => {
            cfg.density = DENSITIES[densityRow.get_selected()] ?? DEFAULTS.density;
            save();
        });
        sizing.add(densityRow);

        const magnifiedSizeRow = new Adw.SpinRow({
            title: 'Magnified size',
            subtitle: 'Side of the icon under the cursor. Never below Icon size.',
            adjustment: new Gtk.Adjustment({
                lower: ICON_SIZE_MIN, upper: MAGNIFIED_SIZE_MAX,
                step_increment: 4, page_increment: 12, value: cfg.magnifiedSize,
            }),
        });
        magnifiedSizeRow.set_digits(0);
        magnifiedSizeRow.connect('notify::value', () => {
            cfg.magnifiedSize = magnifiedSizeRow.get_value();
            save();
        });
        sizing.add(magnifiedSizeRow);
        general.add(sizing);

        const behavior = new Adw.PreferencesGroup({
            title: 'Magnification',
            description: 'How the dock reacts to the pointer.',
        });
        const magnifyRow = new Adw.SwitchRow({
            title: 'Magnify icons on hover',
            subtitle: 'The elastic-band effect; off gives a plain strip.',
        });
        magnifyRow.set_active(cfg.magnify);
        magnifyRow.connect('notify::active', () => {
            cfg.magnify = magnifyRow.get_active();
            save();
        });
        behavior.add(magnifyRow);

        // muelle-config show_indicators (default true) and the Windows
        // hover-label behaviour (WindowPreviews::Never).
        const indicatorsRow = new Adw.SwitchRow({
            title: 'Show running indicators',
            subtitle: 'A dot under every app that is running.',
        });
        indicatorsRow.set_active(cfg.showIndicators);
        indicatorsRow.connect('notify::active', () => {
            cfg.showIndicators = indicatorsRow.get_active();
            save();
        });
        behavior.add(indicatorsRow);

        const labelsRow = new Adw.SwitchRow({
            title: 'Show app name on hover',
            subtitle: 'The name label above the icon under the cursor.',
        });
        labelsRow.set_active(cfg.showLabels);
        labelsRow.connect('notify::active', () => {
            cfg.showLabels = labelsRow.get_active();
            save();
        });
        behavior.add(labelsRow);

        // muelle-config window_previews.
        const previewsRow = new Adw.ComboRow({
            title: 'Window previews on hover',
            subtitle: 'Live pictures of the app\'s open windows; '
                + 'click one to switch to it.',
            model: Gtk.StringList.new(PREVIEW_LABELS),
        });
        previewsRow.set_selected(PREVIEWS.indexOf(cfg.windowPreviews));
        previewsRow.connect('notify::selected', () => {
            cfg.windowPreviews = PREVIEWS[previewsRow.get_selected()];
            save();
        });
        behavior.add(previewsRow);

        const motion = new Adw.PreferencesGroup({
            title: 'Motion',
            description: 'Tune the magnifier live — the dock updates as you drag.',
        });
        const rangeRow = new Adw.SpinRow({
            title: 'Magnifier range (px)',
            subtitle: 'How far from the cursor the magnification reaches. '
                + 'Smaller means less movement.',
            adjustment: new Gtk.Adjustment({
                lower: 96, upper: 288, step_increment: 8,
                page_increment: 32, value: cfg.range,
            }),
        });
        rangeRow.set_digits(0);
        rangeRow.connect('notify::value', () => {
            cfg.range = rangeRow.get_value();
            save();
        });
        motion.add(rangeRow);

        const stiffnessRow = new Adw.SpinRow({
            title: 'Spring stiffness',
            subtitle: 'Higher is snappier, lower is slower and smoother.',
            adjustment: new Gtk.Adjustment({
                lower: 8, upper: 40, step_increment: 1,
                page_increment: 4, value: cfg.stiffness,
            }),
        });
        stiffnessRow.set_digits(0);
        stiffnessRow.connect('notify::value', () => {
            cfg.stiffness = stiffnessRow.get_value();
            save();
        });
        motion.add(stiffnessRow);
        general.add(motion);

        // --- Pins page -------------------------------------------------------
        const pinsPage = new Adw.PreferencesPage({
            title: 'Pins',
            icon_name: 'user-bookmarks-symbolic',
        });
        const pinsGroup = new Adw.PreferencesGroup({
            title: 'Pinned apps',
            description: 'Dock order, left to right. Removing every pin '
                + 'leaves the dock empty; delete the config file to reseed.',
        });
        pinsPage.add(pinsGroup);

        const list = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
            margin_top: 6, margin_bottom: 6,
            margin_start: 12, margin_end: 12,
        });
        pinsGroup.add(list);

        const refreshList = () => {
            let child = list.get_first_child();
            while (child) {
                const next = child.get_next_sibling();
                list.remove(child);
                child = next;
            }
            cfg.pins.forEach((id, i) => {
                const row = new Gtk.Box({
                    orientation: Gtk.Orientation.HORIZONTAL,
                    spacing: 6,
                });
                const label = new Gtk.Label({label: nameOf(id), xalign: 0, hexpand: true});
                const up = new Gtk.Button({
                    icon_name: 'go-up-symbolic', tooltip_text: 'Move up'});
                const down = new Gtk.Button({
                    icon_name: 'go-down-symbolic', tooltip_text: 'Move down'});
                const remove = new Gtk.Button({
                    icon_name: 'user-trash-symbolic', tooltip_text: 'Remove pin'});
                up.set_sensitive(i > 0);
                down.set_sensitive(i < cfg.pins.length - 1);
                up.connect('clicked', () => {
                    const swap = cfg.pins[i - 1];
                    cfg.pins[i - 1] = cfg.pins[i];
                    cfg.pins[i] = swap;
                    save();
                    refreshList();
                });
                down.connect('clicked', () => {
                    const swap = cfg.pins[i + 1];
                    cfg.pins[i + 1] = cfg.pins[i];
                    cfg.pins[i] = swap;
                    save();
                    refreshList();
                });
                remove.connect('clicked', () => {
                    const removed = cfg.pins.splice(i, 1)[0];
                    // roster.unpin on a group id deletes the group with it
                    // (members go un-pinned), mirroring the dock's menu.
                    if (removed.startsWith(GROUP_PREFIX))
                        cfg.groups = cfg.groups.filter(g => g.id !== removed);
                    save();
                    refreshList();
                });
                row.append(label);
                row.append(up);
                row.append(down);
                row.append(remove);
                list.append(row);
            });
        };

        const addButton = new Gtk.Button({label: 'Add app…'});
        addButton.connect('clicked',
            () => this._openAddDialog(window, cfg, save, refreshList));
        pinsGroup.add(addButton);

        refreshList();

        // --- Folders page ----------------------------------------------------
        // folders.rs: pinned folders trail the dock entries; their sort/view
        // live on the dock's folder menu, so this page only adds/removes.
        const foldersPage = new Adw.PreferencesPage({
            title: 'Folders',
            icon_name: 'folder-symbolic',
        });
        const foldersGroup = new Adw.PreferencesGroup({
            title: 'Pinned folders',
            description: 'Folders shown after the pinned apps. Right-click '
                + 'one in the dock to sort it or open it.',
        });
        foldersPage.add(foldersGroup);

        const folderList = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 4,
            margin_top: 6, margin_bottom: 6,
            margin_start: 12, margin_end: 12,
        });
        foldersGroup.add(folderList);

        const refreshFolders = () => {
            let child = folderList.get_first_child();
            while (child) {
                const next = child.get_next_sibling();
                folderList.remove(child);
                child = next;
            }
            cfg.pinnedFolders.forEach((folder, i) => {
                const row = new Gtk.Box({
                    orientation: Gtk.Orientation.HORIZONTAL,
                    spacing: 6,
                });
                const label = new Gtk.Label({
                    label: folder.path, xalign: 0, hexpand: true,
                    ellipsize: 3, // Pango.EllipsizeMode.END
                });
                label.set_tooltip_text(folder.path);
                const remove = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    tooltip_text: 'Remove folder'});
                remove.connect('clicked', () => {
                    cfg.pinnedFolders.splice(i, 1);
                    save();
                    refreshFolders();
                });
                row.append(label);
                row.append(remove);
                folderList.append(row);
            });
        };

        const addFolderButton = new Gtk.Button({label: 'Add Folder to Dock…'});
        addFolderButton.connect('clicked', () =>
            this._openFolderDialog(window, cfg, save, refreshFolders));
        foldersGroup.add(addFolderButton);

        refreshFolders();
        window.add(general);
        window.add(pinsPage);
        window.add(foldersPage);
    }

    _openAddDialog(window, cfg, save, onChanged) {
        const dialog = new Adw.Window({
            transient_for: window,
            modal: true,
            title: 'Add an app',
            default_width: 420,
            default_height: 460,
        });
        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_top: 12, margin_bottom: 12,
            margin_start: 12, margin_end: 12,
        });
        dialog.set_content(box);

        const entry = new Gtk.Entry({placeholder_text: 'Search apps…', hexpand: true});
        box.append(entry);

        // Gtk.StringList, not Gio.ListStore: a ListStore only accepts
        // GObjects (plain {id, name} objects are rejected), so `rows`
        // below keeps the app objects parallel to the store indices.
        const store = new Gtk.StringList();
        const rows = [];
        const selection = new Gtk.SingleSelection({model: store, autoselect: true});
        const factory = new Gtk.SignalListItemFactory();
        factory.connect('setup', (_f, item) => {
            const label = new Gtk.Label({xalign: 0});
            item.set_child(label);
        });
        factory.connect('bind', (_f, item) => {
            // Gtk.StringList items arrive as Gtk.StringObject wrappers, not
            // plain strings (probe: set_label got a GObject and flooded).
            const value = item.get_item();
            item.get_child().set_label(typeof value === 'string'
                ? value : value.get_string());
        });
        const listView = new Gtk.ListView({
            factory,
            model: selection,
            single_click_activate: true,
        });
        const scroll = new Gtk.ScrolledWindow({vexpand: true});
        scroll.set_child(listView);
        box.append(scroll);

        const all = installedApps();
        const refresh = () => {
            const q = entry.get_text().toLowerCase();
            // Gtk.StringList has no remove_all() in GTK4 (probe: TypeError);
            // splice(position, n_prepared, additions[]) removes n_prepared
            // items when additions is empty.
            store.splice(0, store.get_n_items(), []);
            rows.length = 0;
            for (const app of all) {
                if (cfg.pins.includes(app.id))
                    continue;
                if (q && !app.name.toLowerCase().includes(q)
                        && !app.id.toLowerCase().includes(q))
                    continue;
                rows.push(app);
                store.append(app.name);
            }
        };
        entry.connect('changed', refresh);

        const addSelected = position => {
            // After a search refresh the SingleSelection can hold the
            // invalid position (rows[huge] is undefined), so fall back to
            // the first visible row; an empty result stays a no-op.
            const sel = position ?? selection.get_selected();
            const app = rows[sel] ?? rows[0];
            if (!app)
                return;
            cfg.pins.push(app.id);
            save();
            onChanged();
            dialog.close();
        };

        const buttons = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL, spacing: 6});
        buttons.set_halign(Gtk.Align.END);
        const cancel = new Gtk.Button({label: 'Cancel'});
        cancel.connect('clicked', () => dialog.close());
        const add = new Gtk.Button({label: 'Add', css_classes: ['suggested-action']});
        add.connect('clicked', () => addSelected());
        buttons.append(cancel);
        buttons.append(add);
        box.append(buttons);

        listView.connect('activate', (_lv, position) => addSelected(position));
        refresh();
        dialog.present();
    }

    /** folders.rs pin_folder via a folder chooser: push {path, view, sort}
     * with the muelle-config defaults (Grid/Name); duplicates are skipped
     * (exact path — Linux is case-sensitive, §20). */
    _openFolderDialog(window, cfg, save, onChanged) {
        const dialog = new Gtk.FileChooserDialog({
            title: 'Add Folder to Dock',
            action: Gtk.FileChooserAction.SELECT_FOLDER,
            transient_for: window,
            modal: true,
        });
        dialog.add_button('Cancel', Gtk.ResponseType.CANCEL);
        dialog.add_button('Add', Gtk.ResponseType.OK);
        dialog.connect('response', (_d, response) => {
            if (response === Gtk.ResponseType.OK) {
                const file = dialog.get_file();
                const path = file ? normalizeFolderPath(file.get_path()) : null;
                if (path !== null
                        && !cfg.pinnedFolders.some(f => f.path === path)) {
                    cfg.pinnedFolders.push({
                        path, view: FOLDER_VIEW_DEFAULT, sort: FOLDER_SORT_DEFAULT,
                    });
                    save();
                    onChanged();
                }
            }
            dialog.destroy();
        });
        dialog.present();
    }
}
