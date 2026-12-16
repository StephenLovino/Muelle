#!/usr/bin/env bash
# Installs the Muelle GNOME Shell extension (apps/dock-gnome) into the user's
# extension directory. Enabling and the logout/login needed to load new code
# are left to the caller; see apps/dock-gnome/README.md. Prefs changes
# (~/.config/muelle/gnome-dock.json) apply live, no restart.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
src="$repo/apps/dock-gnome"
dest="$HOME/.local/share/gnome-shell/extensions/muelle-linux@stephenlovino.github.com"

mkdir -p "$dest"
cp "$src/metadata.json" "$src/extension.js" "$src/prefs.js" "$src/stylesheet.css" "$dest/"

echo "installed: $dest"
echo "enable with: gnome-extensions enable muelle-linux@stephenlovino.github.com"
echo "then log out and back in (Wayland GNOME cannot hot-load new extensions)"
