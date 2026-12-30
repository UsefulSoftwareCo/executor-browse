#!/bin/bash
set -euo pipefail
app=${1:?Pass a Chromium build at src/out/<configuration>/<name>.app}
packager=$(dirname "$0")/macos-package-notarize.sh
work=$(mktemp -d "${TMPDIR:-/tmp}/squishy-mac-test.XXXXXXXX")
mounted=false
cleanup() {
  if [[ $mounted == true ]]; then
    hdiutil detach "$work/mount" || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT

# Exercise the real codesigner and disk image tools without a signing identity or Apple submission.
unset MACOS_SIGNING_KEYCHAIN MACOS_NOTARY_PROFILE MACOS_NOTARY_KEY MACOS_NOTARY_KEY_ID MACOS_NOTARY_ISSUER
codesign() {
  if [[ $1 == --force ]]; then
    [[ $2 == --sign && $3 == - && $4 == --timestamp ]] || exit 1
    shift 4
    /usr/bin/codesign --force --sign - --timestamp=none "$@"
  else
    /usr/bin/codesign "$@"
  fi
}
xcrun() { echo "Unexpected Apple submission or stapling" >&2; exit 1; }
spctl() { echo "Unnotarized Developer ID" >&2; return 1; }
entitlements="$app/../../../chrome/app"
ditto "$app" "$work/Fixture.app"
echo 'is_component_build = true' > "$work/args.gn"
if ( source "$packager" --app "$work/Fixture.app" --out "$work" --identity - --entitlements-dir "$entitlements" ) 2>"$work/rejection"; then
  echo "Expected component build to be rejected" >&2
  exit 1
fi
grep -F 'is_component_build=false' "$work/rejection"
rm "$work/args.gn"
unset SPARKLE_PUBLIC_ED_KEY
if ( source "$packager" --app "$work/Fixture.app" --out "$work" --identity - --entitlements-dir "$entitlements" ) 2>"$work/rejection"; then
  echo "Expected missing public key to be rejected" >&2
  exit 1
fi
grep -F SPARKLE_PUBLIC_ED_KEY "$work/rejection"
"$(dirname "$0")/fetch-sparkle.sh" "$work/sparkle"
export SPARKLE_ARCHIVE="$work/sparkle/release.tar.xz"
# RFC 8032 section 7.1 test vector 1, for this disposable ad hoc build only.
export SPARKLE_PUBLIC_ED_KEY=$(printf '%s' d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a | xxd -r -p | base64)
export SQUISHY_VERSION=0.12.3
( source "$packager" --app "$work/Fixture.app" --out "$work" --identity - --entitlements-dir "$entitlements" )
hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$work/mount" "$work/Executor-Browse.dmg"
mounted=true
[[ $(diskutil info -plist "$work/mount" | plutil -extract VolumeName raw -) == "Executor Browse" ]]
[[ $(readlink "$work/mount/Applications") == /Applications ]]
bundle="$work/mount/Executor Browse.app"
codesign --verify --deep --strict "$bundle"
for name in LICENSE LICENSE.chromium LICENSE.ungoogled-chromium LICENSE.sparkle NOTICE; do
  test -s "$bundle/Contents/Resources/Licenses/$name"
done
python3 - "$bundle" "$entitlements" "$(dirname "$packager")/sq-entitlements.plist" <<'PY'
import os
import plistlib
import subprocess
import sys
from pathlib import Path

app, directory, sq_entitlements = map(Path, sys.argv[1:])

def check(bundle, expected=None):
    data = subprocess.check_output(["codesign", "-d", "--xml", "--entitlements", "-", bundle])
    actual = plistlib.loads(data) if data else {}
    wanted = plistlib.loads(expected.read_bytes()) if expected else {}
    assert actual == wanted, (bundle, actual, wanted)

info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
assert info["CFBundleIdentifier"] == "dev.malleable.browser"
assert info["CFBundleExecutable"] == info["CFBundleName"] == info["CFBundleDisplayName"] == "Executor Browse"
assert info["CFBundleVersion"] == info["CFBundleShortVersionString"] == os.environ["SQUISHY_VERSION"]
assert info["SUFeedURL"] == "https://squishy.software/browser/appcast.xml"
assert info["SUPublicEDKey"] == os.environ["SPARKLE_PUBLIC_ED_KEY"]
for name in ("SUEnableAutomaticChecks", "SURequireSignedFeed", "SURequireFeedBundleIdentifier",
             "SUVerifyUpdateBeforeExtraction"):
    assert info[name] is True, name
assert info["SUSignedFeedFailureExpirationInterval"] == 0
assert info["SUAllowsKeyRotationBeforeExtraction"] is False
assert info["SUAllowsPackageUpdates"] is False
executable = app / "Contents/MacOS/Executor Browse"
assert list(executable.parent.iterdir()) == [executable]
subprocess.run(["codesign", "--verify", "--strict", executable], check=True)
check(executable, directory / "app-entitlements.plist")
sq = app / "Contents/Helpers/sq"
subprocess.run(["codesign", "--verify", "--strict", sq], check=True)
help_text = subprocess.check_output([sq, "help", "click"], env={"PATH": "/nonexistent"})
assert b"sq click" in help_text
resources = app / "Contents/Resources"
for name in ("shell/index.html", "ublock/ublock.crx", "ublock/ublock.json", "ublock/LICENSE.txt", "ublock/SOURCE.txt"):
    assert (resources / name).stat().st_size > 0, name
branding = Path(sys.argv[3]).resolve().parents[2] / "browser/chromium/branding"
for icon in ("app.icns", "Assets.car"):
    assert (resources / icon).read_bytes() == (branding / icon).read_bytes(), icon
assert not (resources / "host").exists()
assert os.access(sq, os.X_OK)
check(sq, sq_entitlements)
assert not (resources / "sq.mjs").exists()
assert not (resources / "LICENSE.go").exists()

sparkle = app / "Contents/Frameworks/Sparkle.framework"
for name in (".", "Autoupdate", "Updater.app", "XPCServices/Installer.xpc", "XPCServices/Downloader.xpc"):
    code = (sparkle / name).resolve()
    subprocess.run(["codesign", "--verify", "--strict", code], check=True)
    details = subprocess.check_output(["codesign", "-dv", code], stderr=subprocess.STDOUT)
    assert b"runtime" in details, name
# The official non-sandboxed framework ships both XPC services without entitlements.
for service in ("Installer", "Downloader"):
    check((sparkle / f"XPCServices/{service}.xpc").resolve())
helpers, = app.glob("Contents/Frameworks/*.framework/Helpers")
assert len(list(helpers.glob("*.app"))) == 8
for helper in helpers.glob("*.app"):
    if helper.name.endswith("Renderer).app"):
        check(helper, directory / "helper-renderer-entitlements.plist")
    elif helper.name.endswith("GPU).app"):
        check(helper, directory / "helper-gpu-entitlements.plist")
    else:
        check(helper)
PY
python3 -B "$(dirname "$0")/smoke_macos_sidecar.py" "$bundle"
hdiutil detach "$work/mount"
mounted=false
CFFIXED_USER_HOME="$work" python3 -B "$(dirname "$0")/test-sparkle.py" "$work"
