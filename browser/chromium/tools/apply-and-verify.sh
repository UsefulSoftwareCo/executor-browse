#!/usr/bin/env bash
# Copyright 2026 The Malleable Authors
# Use of this source code is governed by a BSD-style license that can be
# found in the LICENSE file.
#
# Turns a vanilla Chromium tree into Executor Browse's, strictly:
#   1. applies chromium/series in order. Each patch is first dry-run at -F0
#      against the tree as patched so far; any offset, fuzz or reject stops the
#      run before that patch touches the tree.
#   2. copies chromium/src (the first-party sources) over the tree. None of its
#      files may exist in vanilla, and no patch may touch one.
#   3. replaces Chromium's product icons with the Executor mark and checks them alongside the sources.
#
# usage: apply-and-verify.sh <vanilla chromium src> [--dry-run] [--compare <tree>]
#   --dry-run         do it all on a scratch copy of only the files the series
#                     touches; the tree is not written.
#   --compare <tree>  after a --dry-run, require every file the series and
#                     chromium/src give to be byte-identical in <tree> (a
#                     built tree), and the tree to hold every chromium/src file.
#
# Portable to macOS's stock /bin/bash 3.2 and BSD userland. It needs GNU patch
# (offsets and fuzz must be reported): `gpatch` (Homebrew) when present, else
# `patch`.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
SRC=$(cd "${1:?vanilla chromium src}" && pwd)
shift
MODE=apply COMPARE=
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) MODE=--dry-run ;;
    --compare) COMPARE=$(cd "${2:?--compare needs a tree}" && pwd); shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
[ -z "$COMPARE" ] || [ "$MODE" = --dry-run ] || { echo "--compare needs --dry-run" >&2; exit 2; }
VERSION=$(cat "$HERE/chromium_version.txt")
IFS=. read -r MAJOR MINOR BUILD PATCH <<<"$VERSION"
for part in "MAJOR=$MAJOR" "MINOR=$MINOR" "BUILD=$BUILD" "PATCH=$PATCH"; do
  grep -qx "$part" "$SRC/chrome/VERSION" || { echo "not Chromium $VERSION: $SRC" >&2; exit 2; }
done
PATCH=patch
command -v gpatch >/dev/null 2>&1 && PATCH=gpatch
"$PATCH" --version 2>/dev/null | grep -q 'GNU patch' ||
  { echo "needs GNU patch (macOS: brew install gpatch)" >&2; exit 2; }
SERIES=() OWN=()
while IFS= read -r p; do SERIES+=("$p"); done \
  < <(grep -v '^[[:space:]]*#' "$HERE/series" | grep .)
while IFS= read -r f; do OWN+=("$f"); done \
  < <(cd "$HERE/src" && find . -type f | sed 's#^\./##' | LC_ALL=C sort)

TOUCHED=$(mktemp); trap 'rm -f "$TOUCHED"' EXIT
for p in "${SERIES[@]}"; do
  grep -E '^\+\+\+ ' "$HERE/patches/$p" | sed -E 's#^\+\+\+ (b/)?##; s#[[:space:]].*##'
done | LC_ALL=C sort -u > "$TOUCHED"
for f in "${OWN[@]}"; do
  grep -qxF "$f" "$TOUCHED" && { echo "a patch touches chromium/src/$f" >&2; exit 1; }
  [ ! -e "$SRC/$f" ] || { echo "chromium/src/$f exists in vanilla: $SRC/$f" >&2; exit 1; }
done

TARGET=$SRC
if [ "$MODE" = --dry-run ]; then
  TARGET=$(mktemp -d /tmp/malleable-verify.XXXXXX); trap 'rm -rf "$TARGET" "$TOUCHED"' EXIT
  while read -r f; do
    [ -f "$SRC/$f" ] && { mkdir -p "$TARGET/$(dirname "$f")"; cp -p "$SRC/$f" "$TARGET/$f"; }
  done < "$TOUCHED"
  mkdir -p "$TARGET/chrome"; cp -p "$SRC/chrome/VERSION" "$TARGET/chrome/VERSION"
elif [ -e "$SRC/.malleable.stamp" ]; then
  echo "already patched: $SRC/.malleable.stamp" >&2; exit 2
fi

n=0; lines=0
for p in "${SERIES[@]}"; do
  f="$HERE/patches/$p"
  out=$(cd "$TARGET" && "$PATCH" -p1 -F0 --dry-run --no-backup-if-mismatch < "$f" 2>&1) || {
    echo "REJECT $p"; echo "$out" | grep -E 'FAILED|can.t find|Reversed' >&2; exit 1; }
  if grep -qE 'offset|fuzz|FAILED|Reversed' <<<"$out"; then
    echo "NOT CLEAN $p"; grep -E 'offset|fuzz' <<<"$out" >&2; exit 1
  fi
  (cd "$TARGET" && "$PATCH" -p1 -F0 -s --no-backup-if-mismatch < "$f")
  n=$((n + 1)); lines=$((lines + $(wc -l < "$f")))
done
for f in "${OWN[@]}"; do
  mkdir -p "$TARGET/$(dirname "$f")"; cp -p "$HERE/src/$f" "$TARGET/$f"
done
"$HERE/tools/install-icons.sh" "$SRC" "$TARGET" >> "$TOUCHED"
own_lines=$(cd "$HERE/src" && cat "${OWN[@]}" | wc -l | tr -d ' ')
[ "$MODE" = --dry-run ] || printf '%s\n' "${SERIES[@]}" > "$SRC/.malleable.stamp"
echo "OK: $n patches ($lines lines) applied with 0 fuzz, 0 offsets, 0 rejects;" \
  "${#OWN[@]} chromium/src files ($own_lines lines) copied${MODE:+ ($MODE)}"

if [ -n "$COMPARE" ]; then
  diffs=0 files=0
  while read -r f; do
    files=$((files + 1))
    if [ -e "$TARGET/$f" ]; then
      cmp -s "$TARGET/$f" "$COMPARE/$f" || { echo "DIFFERS $f"; diffs=$((diffs + 1)); }
    elif [ -e "$COMPARE/$f" ]; then
      echo "EXTRA in $COMPARE: $f (the series deletes it)"; diffs=$((diffs + 1))
    fi
  done < <(LC_ALL=C sort -u "$TOUCHED" <(printf '%s\n' "${OWN[@]}"))
  [ "$diffs" -eq 0 ] || { echo "COMPARE FAILED: $diffs of $files files differ from $COMPARE" >&2; exit 1; }
  echo "COMPARE OK: all $files files byte-identical to $COMPARE"
fi
