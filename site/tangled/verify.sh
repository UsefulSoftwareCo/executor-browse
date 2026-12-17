#!/usr/bin/env bash
set -euo pipefail
expected=
if (( $# )); then expected=$(realpath "$1"); fi
cd "$(dirname "$0")"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
origin=https://squishy.software
knot=https://git.squishy.software
test "$(curl -fsS "$origin/.well-known/atproto-did")" = did:web:squishy.software
git clone --quiet "$knot/squishy.software/browser" "$work/catalog"
head=$(git -C "$work/catalog" rev-parse HEAD)
files=(SKILL.md releases.json)
if [[ -f $work/catalog/native-releases.json ]]; then
  files=(SKILL.md native-releases.json releases.json)
elif [[ -n $expected && -f $expected/native-releases.json ]]; then
  echo "Missing native catalog" >&2
  exit 1
fi
test "$(git -C "$work/catalog" ls-tree -r --name-only HEAD)" = "$(printf '%s\n' "${files[@]}")"
node src/verify.ts "$head"
for file in "${files[@]}"; do
  curl -fsS "$origin/browser/$file" | cmp - "$work/catalog/$file"
  if [[ -n $expected ]]; then cmp "$expected/$file" "$work/catalog/$file"; fi
done
curl -fsS "$origin/browser/releases/updates.json" > "$work/updates.json"
python3 ../../release/browser/updater/catalog.py verify "$work/catalog/releases.json" "$work/updates.json"
curl -fsS "$origin/browser/" > "$work/index"
if [[ -f $work/catalog/native-releases.json ]]; then
  curl -fsS "$origin/browser/native-updates.json" > "$work/native-updates.json"
  python3 ../../release/browser/updater/catalog.py verify "$work/catalog/native-releases.json" "$work/native-updates.json"
  grep -q 'href="/browser/native-releases.json"' "$work/index"
fi
grep -q 'href="/browser/releases.json"' "$work/index"
grep -q 'href="/browser/SKILL.md"' "$work/index"
if [[ -n $expected ]]; then cmp "$expected/index.html" "$work/index"; fi
echo "Signed publisher, repository, Git head and website agree at $head."
