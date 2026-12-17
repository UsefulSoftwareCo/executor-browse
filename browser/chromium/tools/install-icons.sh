#!/bin/bash
# Copy only Chromium's product artwork. Print the relative paths for --compare.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
src=${1:?Chromium src required}
dest=${2:-$src}

icon() {
  local input="$here/branding/$1" path="chrome/app/theme/$2"
  if [[ $1 == mark.svg ]]; then input="$here/../shell/public/mark.svg"; fi
  [[ -f "$src/$path" && ! -L "$src/$path" ]] || { echo "Missing upstream icon: $path" >&2; exit 1; }
  if ! cmp -s "$input" "$dest/$path"; then
    mkdir -p "$dest/$(dirname "$path")"
    install -m 644 "$input" "$dest/$path"
  fi
  echo "$path"
}

icon mark.svg chromium/product_logo.svg
icon mark.svg chromium/product_logo_animation.svg
for size in 16 24 48 64 128 256; do
  icon "$size.png" "chromium/product_logo_$size.png"
  if [[ $size != 16 ]]; then icon "$size.png" "chromium/linux/product_logo_$size.png"; fi
done
for size in 16 32; do
  icon "$size.png" "default_100_percent/chromium/product_logo_$size.png"
  icon "$size.png" "default_100_percent/chromium/linux/product_logo_$size.png"
  icon "$((size * 2)).png" "default_200_percent/chromium/product_logo_$size.png"
done
icon 22-mono.png chromium/product_logo_22_mono.png
icon app.icns chromium/mac/app.icns
icon Assets.car chromium/mac/Assets.car
icon chromium.ico chromium/win/chromium.ico
icon tile-176.png chromium/win/tiles/SmallLogo.png
icon tile-600.png chromium/win/tiles/Logo.png
