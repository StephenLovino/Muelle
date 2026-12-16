# Muelle for GNOME Shell

A macOS-style dock **inside** GNOME Shell: a dark glass strip pinned to the
bottom of the primary monitor with elastic magnification, seeded from the
same installed-app candidate list as `apps/dock-linux`.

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

- **Pins**: seeded from `SEED_CANDIDATES` exactly like the Rust first run;
  the config file (`$XDG_CONFIG_HOME/muelle/config.json`) is **not** read yet,
  so the two docks seed identically but do not share edited pins.
- **Monitors**: the primary monitor only; per-output docks land later.
- **Reserved strip**: the chrome actor carries the magnification headroom,
  so mutter reserves ~82 px instead of the Rust exclusive zone (57 px resting
  glass); magnified icons stay inside the reserved band.
- **No running-app indicators** yet — Phase 2 parity is icons only.
- **Dark glass only**, like the Rust Phase 2 palette.

## Known limits

- `shell-version` is `["46"]` (Zorin OS 18.2 / Ubuntu 24.04 generation).
  Other GNOME releases may need API updates (plan risk R4).
- Launching goes through `Shell.App` (activate semantics, GPU preference)
  with a `Gio.AppInfo` fallback; `Terminal=true` entries are not wrapped in a
  terminal emulator yet, same as the Rust dock's Phase 2 note.
