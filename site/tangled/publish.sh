#!/usr/bin/env bash
set -euo pipefail
source_dir=$(realpath "${1:?Provide the built browser directory, with both catalogs}")
cd "$(dirname "$0")/../cloudflare"
umask 077
base=$(mktemp -d /dev/shm/squishy-release.XXXXXXXX)
trap 'rm -rf "$base"' EXIT
dest="$base/site/browser"
mkdir -p "$dest/releases"
for file in SKILL.md releases.json native-releases.json index.html squishy.png; do
  src="$source_dir/$file"
  [[ -f $src && ! -L $src && -s $src ]] || { echo "Invalid release file: $src" >&2; exit 1; }
  install -m 644 "$src" "$dest/$file"
done
install -m 644 "$source_dir/../index.html" "$base/site/index.html"
extension=chrome/squishy-chrome-extension.zip
archive="$source_dir/../$extension"
[[ -f $archive && ! -L $archive && -s $archive ]] || { echo "Invalid extension: $archive" >&2; exit 1; }
install -Dm 644 "$archive" "$base/site/$extension"
cp -a "$source_dir/releases/." "$dest/releases/"
test ! -e "$dest/releases/updates.json"
for channel in appcast.xml apt; do
  if [[ -e $source_dir/$channel ]]; then
    cp -a "$source_dir/$channel" "$dest/"
  fi
done
agent-vault run --env "UPDATE_SEED=${UPDATE_SEED_REF:?Set the vault reference}" -- \
  python3 ../../release/browser/updater/catalog.py sign "$dest/native-releases.json" "$dest/native-updates.json" --origin "$dest"

cloud="CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN_REF:?Set the vault reference}"
knot="KNOT_MASTER_KEY=${KNOT_MASTER_KEY_REF:?Set the vault reference}"
agent-vault run --env "$cloud" --env "$knot" -- python3 release.py restore "$base"
agent-vault run --env "PUBLISHER_KEY=${PUBLISHER_KEY_REF:?Set the vault reference}" --env "$knot" -- \
  python3 candidate.py "$base"
generation=$(agent-vault run --env "$cloud" --env "$knot" -- python3 release.py stage "$base")
agent-vault run --env "$cloud" -- python3 release.py promote "$base" "$generation"
python3 check.py "$base"
