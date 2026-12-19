#!/usr/bin/env bash
set -euo pipefail
browse=$(cd "$(dirname "$0")/../../.." && pwd -P)
src=$(cd "${1:?Pass a Chromium src directory after gclient sync and runhooks}" && pwd -P)
case "$(uname -sm)" in
  "Linux x86_64") platform=linux; gn=linux64; targets=(chrome squishy_host_unittests chrome_sandbox) ;;
  "Darwin arm64")
    xcrun metal --version >/dev/null
    platform=mac; gn=mac; targets=(chrome squishy_host_unittests) ;;
  *) echo "Use an arm64 Mac or x86-64 Linux builder" >&2; exit 1 ;;
esac

if [[ ! -f "$src/.malleable.stamp" ]]; then
  "$browse/browser/chromium/tools/apply-and-verify.sh" "$src" --dry-run
  "$browse/browser/chromium/tools/apply-and-verify.sh" "$src"
fi
cd "$src"
if ! grep -Ev '^[[:space:]]*(#|$)' "$browse/browser/chromium/series" | cmp -s - .malleable.stamp; then
  echo "Chromium tree has a different patch series. Use a clean source tree." >&2
  exit 1
fi
out=out/BrowseRelease
mkdir -p "$out"
cp "$browse/browser/chromium/args/$platform-release.gn" "$out/args.gn"
"buildtools/$gn/gn" gen "$out"
env -u GOROOT -u GOTOOLCHAIN third_party/ninja/ninja -C "$out" -j "${JOBS:-4}" "${targets[@]}"
"$out/squishy_host_unittests"
cd "$browse"
bun install --frozen-lockfile
bun run build:shell
cargo build --locked --release --bin sq
if [[ $platform == linux ]]; then
  release/browser/linux-package.sh --build "$src/$out" --out "$src/$out/bundle"
  release/browser/test-linux-package.sh "$src/$out/bundle/executor-browse-linux.tar.gz"
else
  app="$src/$out/Executor Browse.app"
  release/browser/bundle-runtime.sh "$app/Contents/Resources" "$app/Contents/Helpers"
fi
