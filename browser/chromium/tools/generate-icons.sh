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

# Keep the E's hairlines legible at toolbar sizes.
rsvg-convert -w 2048 "$mark" -o mark.png
sed 's/transform="[^"]*"/transform="translate(327.43 190) scale(.62)"/' "$mark" > small.svg
for size in 16 24 32; do
  echo "path { stroke: #f3efe7; stroke-width: $((680 / size)); stroke-linejoin: round; }" > small.css
  rsvg-convert -w 1024 -s small.css small.svg | magick - -resize "$size" -strip "PNG32:$out/$size.png"
done
for size in 48 64 128 256; do
  magick mark.png -resize "$size" -strip "PNG32:$out/$size.png"
done
for size in 16 32 48 128; do
  cp "$out/$size.png" "$extension/icon-$size.png"
done
cp "$mark" "$extension/mark.svg"

echo 'circle { display: none; } path { fill: black; stroke: black; stroke-width: 20; }' > mono.css
rsvg-convert -w 1024 -s mono.css "$mark" | magick - -trim +repage -resize x18 \
  -background none -gravity center -extent 22x22 -strip "PNG32:$out/22-mono.png"
magick "$out/256.png" "$out/48.png" "$out/32.png" "$out/16.png" "$out/chromium.ico"
for size in 176 600; do
  magick mark.png -resize "$((size * 3 / 4))" -background none -gravity center \
    -extent "${size}x${size}" -strip "PNG32:$out/tile-$size.png"
done

# Let macOS supply the icon mask. AppIcon is the name in both Chromium plists.
echo 'circle { display: none; }' > layer.css
rsvg-convert -w 1024 -s layer.css "$mark" -o AppIcon.icon/Assets/Executor.png
cat > AppIcon.icon/icon.json <<'JSON'
{
  "fill": {"solid": "srgb:0.00000,0.00000,0.00000,1.00000"},
  "groups": [{
    "layers": [{"glass": false, "image-name": "Executor.png", "name": "Executor"}],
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
