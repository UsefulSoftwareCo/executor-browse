#!/bin/bash
# Regenerate the desktop and extension icons on macOS with Xcode 26+, librsvg and ImageMagick.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
mark="$here/../shell/public/mark.svg"
out="$here/branding"
extension="$here/../../extension/icons"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out" "$work/AppIcon.icon/Assets"
cd "$work"
rsvg-convert -w 2048 "$mark" -o pip.png
for size in 16 24 32 48 64 128 256; do
  magick pip.png -resize "${size}x${size}" -strip "PNG32:$out/$size.png"
done
for size in 16 32 48 128; do
  cp "$out/$size.png" "$extension/icon-$size.png"
done
cp "$mark" "$extension/mark.svg"
cp "$mark" "$extension/squishy.svg"
python3 "$here/tools/generate-mochi.py" "$mark" "$extension/mochi.svg"

magick pip.png -fuzz 2% -transparent '#291519' -transparent '#ff6f78' -fill black -colorize 100 \
  -resize 22 -strip "PNG32:$out/22-mono.png"
magick "$out/256.png" "$out/48.png" "$out/32.png" "$out/16.png" "$out/chromium.ico"
for size in 176 600; do
  magick pip.png -resize "$((size * 3 / 4))" -background none -gravity center \
    -extent "${size}x${size}" -strip "PNG32:$out/tile-$size.png"
done

# AppIcon is the name in Chromium's app and notification helper plists.
magick pip.png -resize 768 -background none -gravity center -extent 1024x1024 \
  -strip PNG32:AppIcon.icon/Assets/Pip.png
cat > AppIcon.icon/icon.json <<'JSON'
{
  "fill": {"solid": "srgb:1.00000,0.98039,0.92157,1.00000"},
  "groups": [{
    "layers": [{"glass": false, "image-name": "Pip.png", "name": "Pip"}],
    "shadow": {"kind": "none", "opacity": 0.5},
    "specular": false,
    "translucency": {"enabled": false, "value": 0.5}
  }],
  "supported-platforms": {"squares": "shared"}
}
JSON
xcrun actool --compile . --platform macosx --target-device mac --minimum-deployment-target 12.0 \
  --app-icon AppIcon --output-partial-info-plist partial.plist AppIcon.icon
cp AppIcon.icns "$out/app.icns"
cp Assets.car "$out/Assets.car"
