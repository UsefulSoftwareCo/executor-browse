#!/usr/bin/env bash
# Run unprivileged on a Debian/Ubuntu host with the browser dependencies.
# Only the installed dependency list is copied. No system APT sources or hooks.
set -euo pipefail
export LC_ALL=C
if [[ $# != 3 || $EUID == 0 ]]; then
  echo "Usage (non-root): $0 <older.deb> <newer.deb> <newer.tar.gz>" >&2
  exit 2
fi
release=$(realpath -e "$(dirname "$0")")
old=$(realpath -e "$1")
new=$(realpath -e "$2")
archive=$(realpath -e "$3")
older=$(dpkg-deb -f "$old" Version)
newer=$(dpkg-deb -f "$new" Version)
dpkg --compare-versions "$older" lt "$newer"
work=$(mktemp -d /tmp/executor-browse-apt.XXXXXXXX)
export GNUPGHOME=$work/gnupg HOME=$work
trap 'gpgconf --kill gpg-agent || true; rm -rf "$work"' EXIT
cd "$work"
mkdir -m 0700 "$GNUPGHOME"

# Check the actual archive metadata (extraction here cannot set root ownership).
dpkg-deb -c "$new" > contents
grep -Eq '^-rwsr-xr-x root/root .+ \./opt/squishy-browser/chrome-sandbox$' contents
[[ $(grep -c '^[^ ]*[sS]' contents) == 1 ]]
dpkg-deb -R "$new" root

# Check the declared minimum against strong imports, including the Rust helper.
glibc=$(
  cd root/opt/squishy-browser
  readelf --wide --dyn-syms chrome chrome-sandbox chrome_crashpad_handler \
    libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 sq |
    awk '$5 == "GLOBAL" && $7 == "UND" && $8 ~ /@GLIBC_[0-9]/ { sub(/.*@GLIBC_/, "", $8); print $8 }' |
    sort -Vu | tail -1
)
declared=$(dpkg-deb -f "$new" Depends | tr ',' '\n' | awk '$1 == "libc6" { print $1, $2, $3 }')
[[ $declared == "libc6 (>= $glibc)" ]] || {
  echo "Expected libc6 (>= $glibc) from the packaged binaries, got '$declared'" >&2
  exit 1
}

tar -xzf "$archive" --no-same-owner
diff -qr malleable-browser root/opt/squishy-browser
(cd root/opt/squishy-browser && sha256sum --check --quiet SHA256SUMS)
(cd root && md5sum --check --quiet DEBIAN/md5sums)
for launcher in executor-browse squishy; do
  [[ root/usr/bin/$launcher -ef root/opt/squishy-browser/$launcher && -x root/usr/bin/$launcher ]]
done
cmp root/usr/bin/executor-browse root/usr/bin/squishy
grep -Fxq 'Maintainer: Useful Software Company <rhys@executor.sh>' root/DEBIAN/control
grep -Fxq 'Description: Executor Browse' root/DEBIAN/control
grep -Fxq 'Homepage: https://executor.sh/browse' root/DEBIAN/control
grep -Fxq 'Name=Executor Browse' root/usr/share/applications/squishy-browser.desktop
grep -Fxq 'Icon=squishy-browser' root/usr/share/applications/squishy-browser.desktop
grep -Fxq 'Exec=/usr/bin/executor-browse run %U' root/usr/share/applications/squishy-browser.desktop
[[ -s root/usr/share/icons/hicolor/scalable/apps/squishy-browser.svg ]]
cmp "$release/../../browser/shell/public/mark.svg" root/usr/share/icons/hicolor/scalable/apps/squishy-browser.svg
cmp malleable-browser/resources/shell/mark.svg root/usr/share/icons/hicolor/scalable/apps/squishy-browser.svg
grep -Fq 'profile squishy-browser /opt/squishy-browser/chrome ' root/usr/share/squishy-browser.apparmor
if [[ -f /etc/apparmor.d/abi/4.0 && -x /sbin/apparmor_parser ]]; then
  /sbin/apparmor_parser --skip-kernel-load --skip-cache root/usr/share/squishy-browser.apparmor
fi
for script in root/DEBIAN/{postinst,prerm}; do
  sh -n "$script"
done

mkdir -p etc/{apt.conf.d,sources.list.d,trusted.gpg.d,preferences.d} state/lists/partial cache/archives/partial log
export APT_CONFIG=$work/apt.conf
cat > "$APT_CONFIG" <<CONFIG
Dir::Etc "$work/etc";
Dir::State "$work/state";
Dir::State::status "$work/status";
Dir::Cache "$work/cache";
Dir::Cache::pkgcache "";
Dir::Cache::srcpkgcache "";
Dir::Log "$work/log";
APT::Architecture "amd64";
Acquire::Languages "none";
CONFIG

gpg --batch --passphrase '' --quick-gen-key 'Executor Browse test <test@example.invalid>' ed25519 cert 1d
fingerprint=$(gpg --batch --with-colons --list-keys | awk -F: '$1=="fpr"{print $10}')
gpg --batch --passphrase '' --quick-add-key "$fingerprint" ed25519 sign 1d
"$release/apt-repo.sh" --out apt --fingerprint "$fingerprint" "$new" "$old"
if "$release/apt-repo.sh" --out invalid --fingerprint "${fingerprint: -16}" "$old" 2> invalid.log; then
  echo 'Accepted a short GPG key ID' >&2
  exit 1
fi
if "$release/apt-repo.sh" --out invalid --fingerprint "$fingerprint" "$old" "$old" 2> invalid.log; then
  echo 'Accepted duplicate package version' >&2
  exit 1
fi
[[ ! -e invalid ]]

cmp apt/executor-browse.gpg apt/squishy-browser.gpg
grep -Fxq 'Origin: Squishy Software' apt/dists/stable/Release
grep -Fxq 'Label: Squishy Browser' apt/dists/stable/Release
awk -v RS='' -v ORS='\n\n' '$1!="Package:" || $2!="squishy-browser"' /var/lib/dpkg/status > base
cp base status
check_source() {
  local name=$1 url=$2 sources=etc/sources.list.d/browser.sources
  diff -u "apt/$name.sources" - <<SOURCE
Types: deb
URIs: $url
Suites: stable
Components: main
Architectures: amd64
Signed-By: /etc/apt/keyrings/$name.gpg
SOURCE
  sed -e "s|^URIs: .*|URIs: file:$work/apt/|" \
      -e "s|/etc/apt/keyrings/|$work/apt/|" "apt/$name.sources" > "$sources"
  grep -Fxq "URIs: file:$work/apt/" "$sources"
  grep -Fxq "Signed-By: $work/apt/$name.gpg" "$sources"
  apt-get update --error-on=any
  apt-cache policy squishy-browser | grep -F "Candidate: $newer"
}
check_source squishy-browser https://squishy.software/browser/apt/
check_source executor-browse https://executor.sh/browse/apt/
apt-get -s install squishy-browser | grep -F "Inst squishy-browser ($newer "
for version in "$older" "$newer"; do
  apt-get download "squishy-browser=$version"
done
cmp "$old" "squishy-browser_${older}_amd64.deb"
cmp "$new" "squishy-browser_${newer}_amd64.deb"

simulate_installed() {
  cp base status
  dpkg-deb -f "$1" | sed '/^Package:/a Status: install ok installed' >> status
}
simulate_installed "$old"
apt-get -s install --only-upgrade squishy-browser | grep -F "Inst squishy-browser [$older] ($newer "
simulate_installed "$new"
apt-get -s --allow-downgrades install "squishy-browser=$older" | grep -F "Inst squishy-browser [$newer] ($older "

# Keep the file length and corrupt a byte covered by the signed package index.
file=squishy-browser_${newer}_amd64.deb
rm "$file"
printf X | dd of="apt/pool/main/s/squishy-browser/$file" conv=notrunc status=none
if apt-get download "squishy-browser=$newer" > invalid.log 2>&1; then
  echo 'Accepted a modified package' >&2
  exit 1
fi
grep -Fq 'Hash Sum mismatch' invalid.log || { cat invalid.log; exit 1; }

# A modified signed index must fail even if a previous list was available.
sed -i 's/^Label: Squishy Browser$/Label: Tampered/' apt/dists/stable/InRelease
if apt-get update --error-on=any > invalid.log 2>&1; then
  echo 'Accepted tampered APT metadata' >&2
  exit 1
fi
grep -Eq 'BADSIG|invalid signature|signatures were invalid|Bad signature' invalid.log || { cat invalid.log; exit 1; }
echo 'Debian package and signed APT upgrade and rollback tests passed'
