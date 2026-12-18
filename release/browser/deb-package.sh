#!/usr/bin/env bash
# Called by linux-package.sh after writing the portable archive.
set -euo pipefail
export LC_ALL=C
umask 022
bundle=$1
src=$2
version=$3
out=$4
mkdir -p "$out"
work=$(mktemp -d "$out/.deb.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
root=$work/root
app=$root/opt/squishy-browser
mkdir -p "$root"/{DEBIAN,opt,usr/bin,usr/share/applications,usr/share/doc/squishy-browser}
cp -a --reflink=auto "$bundle" "$app"
chmod 4755 "$app/chrome-sandbox"
for launcher in executor-browse squishy; do
  ln -s "../../opt/squishy-browser/$launcher" "$root/usr/bin/$launcher"
done

# Match Chromium's Debian dependency calculation against its build sysroot,
# including dlopen dependencies, excluding optional Qt theme shims.
installer=$src/chrome/installer/linux
sysroot=$src/build/linux/debian_bullseye_amd64-sysroot
for binary in chrome chrome-sandbox chrome_crashpad_handler libEGL.so libGLESv2.so libvk_swiftshader.so libvulkan.so.1 sq; do
  python3 -B "$installer/debian/calculate_package_deps.py" "$app/$binary" "$sysroot" x64 "$work/$binary.deps"
done

# sq is built outside Chromium's sysroot. Its newer glibc symbols can be
# missing from the sysroot's package database. Weak versions are optional.
glibc=$(
  readelf --wide --version-info "$app/sq" |
    awk '$2 == "Name:" && $3 ~ /^GLIBC_[0-9]/ && $5 == "none" { print substr($3, 7) }' |
    sort -Vu | tail -1
)
[[ -n $glibc ]] || { echo "Cannot determine glibc requirement for sq" >&2; exit 1; }
echo "libc6 (>= $glibc)" >> "$work/sq.deps"

python3 -B "$installer/debian/merge_package_versions.py" "$work/depends" \
  "$installer/debian/additional_deps" "$work"/*.deps

cat > "$root/usr/share/applications/squishy-browser.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Executor Browse
GenericName=Web Browser
Exec=/usr/bin/executor-browse run %U
Icon=squishy-browser
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;application/xhtml+xml;x-scheme-handler/http;x-scheme-handler/https;
DESKTOP
install -Dm644 "$app/resources/shell/mark.svg" "$root/usr/share/icons/hicolor/scalable/apps/squishy-browser.svg"
cat "$app"/{NOTICE,LICENSE,LICENSE.chromium,LICENSE.ungoogled-chromium} \
  > "$root/usr/share/doc/squishy-browser/copyright"

# Ubuntu restricts user namespaces. Only activate the upstream profile where
# AppArmor supports it, preserving any local administrator's replacement.
sed -e 's/@@usr_bin_symlink_name/squishy-browser/g' -e 's|@@INSTALLDIR|/opt/squishy-browser|g' \
    -e 's/@@PROGNAME/chrome/g' "$installer/common/apparmor.template" > "$root/usr/share/squishy-browser.apparmor"
cat > "$root/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -eu
profile=/etc/apparmor.d/squishy-browser
source=/usr/share/squishy-browser.apparmor
if [ "$1" = configure ] && [ -f /etc/apparmor.d/abi/4.0 ] && [ -x /sbin/apparmor_parser ]; then
  if [ ! -e "$profile" ] && [ ! -L "$profile" ]; then
    ln -s "$source" "$profile"
  fi
  if [ "$(readlink "$profile")" = "$source" ] && [ -d /sys/kernel/security/apparmor ]; then
    /sbin/apparmor_parser -r "$profile"
  fi
fi
POSTINST
cat > "$root/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -eu
profile=/etc/apparmor.d/squishy-browser
if [ "$1" = remove ] && [ "$(readlink "$profile")" = /usr/share/squishy-browser.apparmor ]; then
  if [ -x /sbin/apparmor_parser ] && [ -d /sys/kernel/security/apparmor ]; then
    /sbin/apparmor_parser -R "$profile" || echo "Could not unload $profile" >&2
  fi
  rm "$profile"
fi
PRERM
chmod 0755 "$root/DEBIAN"/{postinst,prerm}

cat > "$root/DEBIAN/control" <<CONTROL
Package: squishy-browser
Version: $version
Architecture: amd64
Maintainer: Useful Software Company <rhys@executor.sh>
Section: web
Priority: optional
Homepage: https://executor.sh/browse
Installed-Size: $(du -sk --apparent-size "$root" | cut -f1)
Depends: $(paste -sd, "$work/depends" | sed 's/,/, /g')
Provides: www-browser
Description: Executor Browse
 Chromium-based web browser with a built-in local backend for desktop and
 headless use.
CONTROL
(cd "$root" && find opt usr -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)
file=squishy-browser_${version}_amd64.deb
dpkg-deb --root-owner-group -Zxz -z3 --build "$root" "$work/$file"
mv "$work/$file" "$out/$file"
echo "$out/$file"
