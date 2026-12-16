#!/usr/bin/env bash
# Build and run the Linux dock from the source tree (plan-linux.md §8).
# The Settings app on Linux lands with the beta (§5.8); until then this runs
# the dock only.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec cargo run -p muelle-linux "$@"
