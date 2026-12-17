#!/bin/bash
set -euo pipefail
usage() {
  echo "Usage: $0 --app <Executor Browse.app> --out <dir> --identity <Developer ID> [--keychain <path>] [--entitlements-dir <src/chrome/app>] [--notary-profile <profile>]" >&2
  echo "Require SPARKLE_PUBLIC_ED_KEY and SQUISHY_VERSION=x.y.z (defaults to output directory name)." >&2
  echo "Defaults: MACOS_SIGNING_IDENTITY, MACOS_SIGNING_KEYCHAIN and MACOS_NOTARY_PROFILE" >&2
  echo "For API key notarization set MACOS_NOTARY_KEY (path), MACOS_NOTARY_KEY_ID and MACOS_NOTARY_ISSUER." >&2
  exit 2
}
app= out= entitlements=
identity=${MACOS_SIGNING_IDENTITY:-}
keychain=${MACOS_SIGNING_KEYCHAIN:-}
profile=${MACOS_NOTARY_PROFILE:-}
while (( $# )); do
  (( $# >= 2 )) || usage
  case "$1" in
    --app) app=$2 ;;
    --out) out=$2 ;;
    --identity) identity=$2 ;;
    --keychain) keychain=$2 ;;
    --entitlements-dir) entitlements=$2 ;;
    --notary-profile) profile=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ -d $app && -n $out && -n $identity ]] || usage
[[ $(uname -s) == Darwin ]] || { echo "Run this script on macOS." >&2; exit 1; }
id=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")
[[ $id == dev.malleable.browser ]] || { echo "Unexpected bundle identifier: $id" >&2; exit 1; }
if [[ -f $app/../args.gn ]] && grep -Eq '^[[:space:]]*is_component_build[[:space:]]*=[[:space:]]*true([[:space:]#]|$)' "$app/../args.gn"; then
  echo "Chromium component builds depend on libraries outside the app. Build with is_component_build=false." >&2
  exit 1
fi
version=${SQUISHY_VERSION:-$(basename "$out")}
: "${SPARKLE_PUBLIC_ED_KEY:?Set the dedicated Sparkle public key (see sparkle.md)}"
entitlements=${entitlements:-"$app/../../../chrome/app"}
for plist in app-entitlements.plist helper-renderer-entitlements.plist helper-gpu-entitlements.plist; do
  plutil -lint -s "$entitlements/$plist"
done
signing=(--force --sign "$identity" --timestamp)
if [[ -n $keychain ]]; then
  signing+=(--keychain "$keychain")
fi
notary=()
if [[ -n $profile ]]; then
  notary=(--keychain-profile "$profile")
  if [[ -n ${MACOS_NOTARY_KEYCHAIN:-} ]]; then
    notary+=(--keychain "$MACOS_NOTARY_KEYCHAIN")
  fi
elif [[ -n ${MACOS_NOTARY_KEY:-}${MACOS_NOTARY_KEY_ID:-}${MACOS_NOTARY_ISSUER:-} ]]; then
  [[ -f ${MACOS_NOTARY_KEY:-} && -n ${MACOS_NOTARY_KEY_ID:-} && -n ${MACOS_NOTARY_ISSUER:-} ]] || usage
  notary=(--key "$MACOS_NOTARY_KEY" --key-id "$MACOS_NOTARY_KEY_ID" --issuer "$MACOS_NOTARY_ISSUER")
fi
mkdir -p "$out"
stage=$(mktemp -d "$out/.macos-package.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/image"
bundle="$stage/image/Executor Browse.app"
ditto "$app" "$bundle"
release=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
"$release/bundle-runtime.sh" "$bundle/Contents/Resources" "$bundle/Contents/Helpers"
executable="$bundle/Contents/MacOS/Executor Browse"
[[ -x $executable && ! -L $executable && ! -e $bundle/Contents/MacOS/squishy ]] ||
  { echo "Expected native Executor Browse without a launcher" >&2; exit 1; }
lipo -verify_arch arm64 "$executable"
sq="$bundle/Contents/Helpers/sq"
lipo -verify_arch arm64 "$sq"
codesign "${signing[@]}" --options runtime --entitlements "$release/sq-entitlements.plist" "$sq"
python3 -B - "$bundle/Contents/Info.plist" "$version" "$release" <<'PYTHON'
import base64
import os
import plistlib
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[3])
from updater.catalog import NATIVE, catalog_for

path, version = Path(sys.argv[1]), sys.argv[2]
info = plistlib.loads(path.read_bytes())
for field in ("CFBundleExecutable", "CFBundleName", "CFBundleDisplayName"):
    if info.get(field) != "Executor Browse":
        sys.exit(f"Expected Executor Browse for {field}")
if catalog_for(version) != NATIVE:
    sys.exit("Expected a native release version")
key = os.environ["SPARKLE_PUBLIC_ED_KEY"]
try:
    raw = base64.b64decode(key, validate=True)
except ValueError:
    sys.exit("Invalid SPARKLE_PUBLIC_ED_KEY encoding")
if len(raw) != 32 or not any(raw) or base64.b64encode(raw).decode() != key:
    sys.exit("Expected a base64-encoded 32-byte Sparkle public key")
info.update(
    CFBundleVersion=version,
    CFBundleShortVersionString=version,
    SUFeedURL="https://squishy.software/browser/appcast.xml",
    SUPublicEDKey=key,
    SUEnableAutomaticChecks=True,
    SURequireSignedFeed=True,
    SURequireFeedBundleIdentifier=True,
    SUSignedFeedFailureExpirationInterval=0,
    SUVerifyUpdateBeforeExtraction=True,
    SUAllowsKeyRotationBeforeExtraction=False,
    SUAllowsPackageUpdates=False,
)
path.write_bytes(plistlib.dumps(info))
PYTHON
"$release/fetch-sparkle.sh" "$stage/sparkle"
licenses="$bundle/Contents/Resources/Licenses"
mkdir -p "$licenses"
install -m 644 "$release/../../browser/chromium/LICENSE" "$release/licenses/"* "$licenses/"
install -m 644 "$stage/sparkle/LICENSE" "$licenses/LICENSE.sparkle"
install -m 644 "$entitlements/../../LICENSE" "$licenses/LICENSE.chromium"
# Chromium embeds third-party notices in chrome://credits for release builds.
sed -i '' 's|THIRD_PARTY_NOTICES.html|chrome://credits|' "$licenses/NOTICE"
ln -s /Applications "$stage/image/Applications"

# Match chrome/installer/mac/signing/parts.py. The linker signatures lack entitlements.
full=restrict,kill,library,runtime
jit=restrict,kill,runtime
frameworks=("$bundle"/Contents/Frameworks/*.framework)
[[ ${#frameworks[@]} == 1 && -d ${frameworks[0]}/Helpers ]] || { echo "Expected one Chromium framework." >&2; exit 1; }
framework=${frameworks[0]}
for library in "$framework"/Libraries/*.dylib; do
  codesign "${signing[@]}" --options runtime "$library"
done
for helper in "$framework"/Helpers/*; do
  case "${helper##*/}" in
    *" Helper (Renderer).app"|*" Helper (Aperitif Renderer).app")
      codesign "${signing[@]}" --options "$jit" --entitlements "$entitlements/helper-renderer-entitlements.plist" "$helper" ;;
    *" Helper (GPU).app"|*" Helper (Aperitif GPU).app")
      codesign "${signing[@]}" --options "$jit" --entitlements "$entitlements/helper-gpu-entitlements.plist" "$helper" ;;
    web_app_shortcut_copier)
      codesign "${signing[@]}" --options "$full" --identifier "$id.web_app_shortcut_copier" "$helper" ;;
    *)
      codesign "${signing[@]}" --options "$full" "$helper" ;;
  esac
done
codesign "${signing[@]}" "$framework"

sparkle="$bundle/Contents/Frameworks/Sparkle.framework"
ditto "$stage/sparkle/Sparkle.framework" "$sparkle"
tools="$sparkle/Versions/B"
codesign "${signing[@]}" --options runtime "$tools/XPCServices/Installer.xpc"
codesign "${signing[@]}" --options runtime --preserve-metadata=entitlements "$tools/XPCServices/Downloader.xpc"
codesign "${signing[@]}" --options runtime "$tools/Autoupdate"
codesign "${signing[@]}" --options runtime "$tools/Updater.app"
codesign "${signing[@]}" --options runtime "$sparkle"
# Signing the bundle signs its main Mach-O and sets the browser entitlements.
codesign "${signing[@]}" --options "$full" --entitlements "$entitlements/app-entitlements.plist" "$bundle"
codesign --verify --deep --strict --verbose=2 "$bundle"
dmg="$stage/Executor-Browse.dmg"
hdiutil create -volname "Executor Browse" -srcfolder "$stage/image" -format UDZO -fs HFS+ "$dmg"
codesign "${signing[@]}" "$dmg"
codesign --verify --strict "$dmg"
if (( ${#notary[@]} )); then
  xcrun notarytool submit "$dmg" "${notary[@]}" --wait --output-format plist > "$stage/notary.plist"
  plutil -p "$stage/notary.plist"
  [[ $(plutil -extract status raw "$stage/notary.plist") == Accepted ]] || exit 1
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
fi
assess() {
  local report
  if ! report=$(spctl --assess --verbose=4 "$@" 2>&1); then
    echo "$report" >&2
    if (( ${#notary[@]} )) || [[ $report != *"Unnotarized Developer ID"* ]]; then
      return 1
    fi
    echo "No notary credentials supplied. Gatekeeper requires notarization for distribution." >&2
  fi
}
assess --type execute "$bundle"
assess --type open --context context:primary-signature "$dmg"
mv "$dmg" "$out/Executor-Browse.dmg"
echo "$out/Executor-Browse.dmg"
