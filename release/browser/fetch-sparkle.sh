#!/bin/bash
# Extract only a verified, pinned release into a new private directory.
set -euo pipefail
dest=${1:?Pass a new directory}
version=2.11.0
digest=34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e
mkdir -m 700 "$dest"
if [[ -n ${SPARKLE_ARCHIVE:-} ]]; then
  cp "$SPARKLE_ARCHIVE" "$dest/release.tar.xz"
else
  curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
    "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz" \
    -o "$dest/release.tar.xz"
fi
cd "$dest"
echo "$digest  release.tar.xz" | shasum -a 256 -c -
tar -xJf release.tar.xz ./Sparkle.framework ./LICENSE ./bin
