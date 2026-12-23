# Muelle for GNOME Shell

A macOS-style dock **inside** GNOME Shell: a dark glass strip pinned to the
bottom of the primary monitor with elastic magnification, seeded from the
same installed-app candidate list as `apps/dock-linux`.

**Status (2026-12-17): this extension is the primary Linux dock.** GNOME
implements no layer-shell, so the Rust `dock-linux` cannot run in a GNOME
session at all — it is paused (still applicable to KDE/Sway). Future work
(running indicators, window switching, menus, search) lands here.

## Settings

The gear icon next to the extension in Extension Manager opens the settings
window, mirroring the Windows dock settings: icon size, icon spacing
(Compact/Normal/Spacious), magnified size, the magnify toggle and the
magnifier range / spring stiffness sliders, plus pins add/remove/reorder.
Changes are written to `~/.config/muelle/gnome-dock.json`
and applied **live** — the shell extension watches that file, so no restart
is needed for prefs; only new extension *code* needs logout/login.
Right-clicking a dock icon opens a small menu (Open / Remove from Dock);
removing the last pin leaves an empty dock until you add one back.

## Window previews

Hovering a running app shows a card for each of its open windows (two Chrome
profiles, say) with a live picture and the window's title. Click a card to
switch to that window, including a minimized one or one on another workspace;
the x or a middle click closes it. With more windows than fit (at most 5
cards), scroll over the panel for the rest. A group shows its members' windows
together. Settings → *Window previews on hover* picks Always, Only with
several windows, or Never.

The pictures are `Clutter.Clone`s of mutter's window actors: nothing is
captured or stored, and they exist only while the panel is open.

GNOME's Mutter implements neither layer-shell nor any docking protocol for
third parties (plan-linux.md §4.3), so this is option B of that section: the
dock re-implemented in GJS/St on top of `Main.layoutManager.addChrome`.
Everything model-side — the seed list, the elastic-band magnification, the
critically damped spring, the palette and metrics — is a line-by-line port of
the Rust code (`app_config.rs`, `scene.rs`, `muelle-core::{magnify,spring}`,
`draw.rs`), verified against the Rust test fixtures.

## Install (development)

```sh
scripts/linux/install-gnome-extension.sh
gnome-extensions enable muelle-linux@stephenlovino.github.com
```

Then **log out and back in**: Wayland GNOME cannot hot-load a new extension
into the running shell. To test without leaving your session, run a nested
shell instead: `gnome-shell --nested` (it loads the same extensions; disable
`dash-to-dock` first if its dock would overlap the strip).

## Deviations from the Rust dock (plan-linux.md §20)

- **Pins**: the settings window edits `~/.config/muelle/gnome-dock.json`
  (read live by the extension). The Rust dock's TOML config is a different
  file and is not shared yet; without a prefs file the dock seeds from
  `SEED_CANDIDATES` exactly like the Rust first run.
- **Motion defaults are softer than the Rust scene** (range 3·icon = 144 px
  vs 4.4·icon, spring omega 16 vs 30): the Rust numbers made the whole strip
  dance on a ~10-icon dock. Both are sliders in the settings window.
- **Window previews default to Always**; Windows defaults to *Only with several
  windows*. Not ported: the full-size peek while hovering a card, and Escape to
  dismiss (the focused app keeps the keyboard).
- **Monitors**: the primary monitor only; per-output docks land later.
- **Reserved strip**: the chrome actor carries the magnification headroom,
  so mutter reserves ~82 px instead of the Rust exclusive zone (57 px resting
  glass); magnified icons stay inside the reserved band.
- **No running-app indicators** yet — Phase 2 parity is icons only.
- **Dark glass only**, like the Rust Phase 2 palette.
- **Right-click menu is minimal** (Open / Remove from Dock); window-list
  submenus and running-app indicators land later.

## Known limits

- `shell-version` is `["46"]` (Zorin OS 18.2 / Ubuntu 24.04 generation).
  Other GNOME releases may need API updates (plan risk R4).
- Launching follows dash semantics: a running app's newest window is
  focused, a stopped app gets `open_new_window(-1)`, with a `Gio.AppInfo`
  fallback; `Terminal=true` entries are not wrapped in a terminal emulator
  yet, same as the Rust dock's Phase 2 note.
- A headless test shell can be driven with a Clutter virtual pointer
  (`gnome-shell --headless` under `dbus-run-session`); the transform/hit-test math was probe-verified on
  mutter 46.
