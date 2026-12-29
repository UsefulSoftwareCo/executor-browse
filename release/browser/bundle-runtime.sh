#!/bin/bash
# Package only the release build products: the bundled shell UI, the compiled
# Rust `sq` sidecar and the pinned uBlock Origin package. Never load either from a UI override.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd -P)
resources=$1
bin=$2
mkdir -p "$resources" "$bin"

sq_source=${SQ_BIN:-$root/target/release/sq}
[[ -f $sq_source && -s $sq_source ]] || {
  echo "Set SQ_BIN to a non-empty compiled Rust sq binary as release/browser/README.md describes: $sq_source" >&2
  exit 1
}
sq_source=$(realpath "$sq_source")
python3 -B "$root/release/sq/bundled.py" "$sq_source"
[[ -f $root/browser/shell/dist/index.html ]] || {
  echo "Build the shell bundle in browser/shell before packaging" >&2
  exit 1
}
python3 -B "$root/browser/chromium/tools/runtime_assets.py" "$resources"
python3 -B "$root/browser/chromium/tools/ublock.py" "$resources"
install -m 0755 "$sq_source" "$bin/sq"
