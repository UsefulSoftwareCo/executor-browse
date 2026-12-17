#!/usr/bin/env bash
# Build a fresh repository from all supported releases, including rollback
# versions. Publish the resulting tree at https://executor.sh/browse/apt/.
set -euo pipefail
export LC_ALL=C
umask 022
usage() {
  echo "Usage: $0 --out <fresh directory> --fingerprint <primary GPG fingerprint> <deb>..." >&2
  exit 2
}
out=''
fingerprint=''
while (( $# >= 2 )); do
  case "$1" in
    --out) out=$2 ;;
    --fingerprint) fingerprint=${2^^} ;;
    *) break ;;
  esac
  shift 2
done
[[ $# -gt 0 && -n $out && $fingerprint =~ ^[0-9A-F]{40}$ ]] || usage
[[ ! -e $out && ! -L $out ]] || { echo "Output already exists: $out" >&2; exit 1; }
mkdir -p "$(dirname "$out")"
stage=$(mktemp -d "$(dirname "$out")/.apt.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
repo=$stage/apt
dist=$repo/dists/stable
index=$dist/main/binary-amd64
pool=$repo/pool/main/s/squishy-browser
mkdir -p "$index" "$pool"
for file in "$@"; do
  [[ -f $file && ! -L $file ]] || usage
  version=$(dpkg-deb -f "$file" Version)
  [[ $(dpkg-deb -f "$file" Package) == squishy-browser && $(dpkg-deb -f "$file" Architecture) == amd64 &&
     $version =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || usage
  dest=$pool/squishy-browser_${version}_amd64.deb
  [[ ! -e $dest ]] || { echo "Duplicate version: $version" >&2; exit 1; }
  install -m 0644 "$file" "$dest"
done

key=$repo/executor-browse.gpg
gpg --batch --export-options export-minimal --export "$fingerprint" > "$key"
primary=$(gpg --batch --with-colons --show-keys "$key" | awk -F: '$1=="pub"{p=1} $1=="fpr" && p{print $10;p=0}')
[[ $primary == "$fingerprint" ]] || { echo "Expected one matching primary key" >&2; exit 1; }
install -m 0644 "$key" "$repo/squishy-browser.gpg"
install -m 0644 "$(dirname "$0")"/{executor-browse,squishy-browser}.sources "$repo/"

(cd "$repo" && apt-ftparchive packages pool) > "$index/Packages"
gzip -n -c "$index/Packages" > "$index/Packages.gz"
# Existing APT clients require confirmation if Origin or Label changes.
apt-ftparchive \
  -o APT::FTPArchive::Release::Origin="Squishy Software" \
  -o APT::FTPArchive::Release::Label="Squishy Browser" \
  -o APT::FTPArchive::Release::Suite=stable \
  -o APT::FTPArchive::Release::Codename=stable \
  -o APT::FTPArchive::Release::Architectures=amd64 \
  -o APT::FTPArchive::Release::Components=main \
  release "$dist" > "$stage/Release"
mv "$stage/Release" "$dist/Release"
sign=(gpg --batch --local-user "$fingerprint" --digest-algo SHA256)
"${sign[@]}" --clearsign -o "$dist/InRelease" "$dist/Release"
"${sign[@]}" --armor --detach-sign -o "$dist/Release.gpg" "$dist/Release"
gpgv --keyring "$(realpath "$key")" "$dist/InRelease"
gpgv --keyring "$(realpath "$key")" "$dist/Release.gpg" "$dist/Release"
mv -T "$repo" "$out"
echo "$out"
