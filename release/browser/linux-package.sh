#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
umask 022
usage() {
  echo "Usage: $0 --build <Chromium out/Release> --out <version directory> [--deb-out <separate directory>]" >&2
  exit 2
}
build=''
out=''
deb_out=''
while (( $# )); do
  (( $# >= 2 )) || usage
  case "$1" in
    --build) build=$2 ;;
    --out) out=$2 ;;
    --deb-out) deb_out=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ -n $build && -n $out ]] || usage
build=$(realpath -e "$build")
src=$(realpath -e "$build/../..")
release=$(realpath -e "$(dirname "$0")")
mkdir -p "$out"
out=$(realpath -e "$out")
if [[ -n $deb_out ]]; then
  version=${SQUISHY_VERSION:-$(basename "$out")}
  [[ $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
    { echo "Expected SQUISHY_VERSION=x.y.z or --out ending in x.y.z" >&2; exit 2; }
  deb_out=$(realpath -m "$deb_out")
  [[ $deb_out/ != "$out/"* ]] || usage
fi
stage=$(mktemp -d "$out/.linux-package.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle=$stage/malleable-browser
mkdir "$bundle"

fail() {
  echo "$*" >&2
  exit 1
}

# Copy only named runtime files from this build. Never follow a symlink out
# of the build or recursively ship a directory from a developer checkout.
install_runtime() {
  local input=$build/$1 mode=$2 dest=$bundle/${3:-$1}
  [[ -f $input && -s $input && $(realpath -e "$input") == "$input" ]] ||
    fail "Missing, empty or linked runtime file: $1"
  install -D -m "$mode" "$input" "$dest"
  if [[ $mode == 0755 ]]; then
    "${STRIP:-strip}" --strip-unneeded "$dest"
  fi
}

if grep -Eq '^[[:space:]]*is_(debug|component_build)[[:space:]]*=[[:space:]]*true([[:space:]#]|$)' "$build/args.gn"; then
  fail "Use a non-component release build of Chromium"
fi
readelf -h "$build/chrome" | grep -E 'Machine: +Advanced Micro Devices X86-64$' >/dev/null ||
  fail "Expected a Linux x86-64 Chromium build"
install_runtime chrome 0755
install_runtime chrome_crashpad_handler 0755
# Only the root-owned Debian installation uses a setuid helper.
install_runtime chrome_sandbox 0755 chrome-sandbox
for lib in libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1; do
  install_runtime "$lib" 0755
done
for lib in libqt5_shim.so libqt6_shim.so; do
  if [[ -e $build/$lib ]]; then
    install_runtime "$lib" 0755
  fi
done
for data in chrome_{100,200}_percent.pak resources.pak icudtl.dat \
            v8_context_snapshot.bin vk_swiftshader_icd.json; do
  install_runtime "$data" 0644
done

# Chromium 156 desktop locales, excluding the ar-XB and en-XA test packs.
locales=(
  af am ar bg bn ca cs da de el en-GB en-US es es-419 et fa "fi" fil fr gu he hi hr hu
  id it ja kn ko lt lv ml mr ms nb nl pl pt-BR pt-PT ro ru sk sl sr sv sw ta te th
  tr uk ur vi zh-CN zh-TW
)
for locale in "${locales[@]}"; do
  for pak in "locales/$locale"{,_FEMININE,_MASCULINE,_NEUTER}.pak; do
    if [[ -e $build/$pak || $pak == locales/en-US.pak ]]; then
      install_runtime "$pak" 0644
    fi
  done
done

install -m 0644 "$release/../../browser/chromium/LICENSE" "$bundle/LICENSE"
install -m 0644 "$src/LICENSE" "$bundle/LICENSE.chromium"
install -m 0644 "$release/licenses/NOTICE" "$bundle/"

# Non-official builds may embed sample_credits.html. Use Chromium's own
# Linux credits action outside the build tree in that case.
credits=gen/components/resources/about_credits.html
if [[ -f $build/$credits ]] && grep -qF '<div class="license">' "$build/$credits"; then
  install_runtime "$credits" 0644 THIRD_PARTY_NOTICES.html
else
  echo "Generating third-party notices from Chromium sources" >&2
  python3 -B "$src/tools/licenses/licenses.py" credits --target-os=linux "$bundle/THIRD_PARTY_NOTICES.html"
fi
grep -qF '<div class="license">' "$bundle/THIRD_PARTY_NOTICES.html" ||
  fail "Missing Chromium third-party license notices"

install -m 0644 "$release/licenses/LICENSE.ungoogled-chromium" "$bundle/"

cat > "$bundle/executor-browse" <<'WRAPPER'
#!/bin/sh
set -eu
dir=$(dirname "$(readlink -f "$0")")
export LD_LIBRARY_PATH="$dir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$dir/chrome" --squishy-local-backend "$@"
WRAPPER
chmod 0755 "$bundle/executor-browse"
"$release/bundle-runtime.sh" "$bundle/resources" "$bundle"
for launcher in malleable-browser squishy; do
  install -m 0755 "$bundle/executor-browse" "$bundle/$launcher"
done
find "$bundle/resources" -type d -exec chmod 0755 {} +
find "$bundle/resources" -type f -exec chmod 0644 {} +
[[ -z $(find "$bundle" \( -name sqlite3 -o -name LICENSE.go -o -name go \) -print -quit) ]] ||
  fail "Unexpected sqlite3 or Go runtime in browser package"
(
  cd "$bundle"
  find . -type f ! -path ./SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
)
archive=malleable-browser-linux.tar.gz
tar --sort=name --mtime="@${SOURCE_DATE_EPOCH:-0}" --owner=0 --group=0 --numeric-owner \
  -C "$stage" -cf - malleable-browser | gzip -n > "$stage/$archive"
mv "$stage/$archive" "$out/$archive"
(cd "$out" && sha256sum "$archive" > SHA256SUMS)
echo "$out/$archive"
if [[ -n $deb_out ]]; then
  "$release/deb-package.sh" "$bundle" "$src" "$version" "$deb_out"
fi
