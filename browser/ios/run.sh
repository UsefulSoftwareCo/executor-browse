#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
if [[ -z "${DEVELOPER_DIR:-}" && -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
bundle="${BUNDLE_ID:-app.squishy.browser}"
mode="${1:-sim}"
derived="$PWD/build"
xcodegen generate
common=(-project Squishy.xcodeproj -scheme Squishy -derivedDataPath "$derived" -jobs 8)

case "$mode" in
  sim|test)
    udid="${2:-$(xcrun simctl list devices available -j | python3 -c '
import json,sys
devices=[d for os,rows in json.load(sys.stdin)["devices"].items() if "iOS" in os for d in rows if d["name"]=="iPhone 17 Pro" and d["isAvailable"]]
if not devices: sys.exit("Pass the UDID of an available iOS 17+ simulator.")
print(next((d for d in devices if d["state"]=="Booted"), devices[-1])["udid"])
')}"
    xcrun simctl bootstatus "$udid" -b
    common+=(-configuration Debug -destination "platform=iOS Simulator,id=$udid")
    if [[ "$mode" == test ]]; then
      xcodebuild "${common[@]}" -parallel-testing-enabled NO test
    else
      xcodebuild "${common[@]}" build
      xcrun simctl install "$udid" "$derived/Build/Products/Debug-iphonesimulator/Executor Browse.app"
      xcrun simctl launch "$udid" app.squishy.browser
      open -a Simulator --args -CurrentDeviceUDID "$udid"
    fi
    ;;
  device)
    udid="${2:?Provide the connected iPhone UDID}"
    team="${3:?Provide your signing team ID}"
    xcodebuild "${common[@]}" -configuration Release -destination "platform=iOS,id=$udid" \
      -allowProvisioningUpdates DEVELOPMENT_TEAM="$team" PRODUCT_BUNDLE_IDENTIFIER="$bundle" build
    xcrun devicectl device install app --device "$udid" "$derived/Build/Products/Release-iphoneos/Executor Browse.app"
    xcrun devicectl device process launch --device "$udid" "$bundle"
    ;;
  *)
    echo "Usage: ./run.sh {sim [UDID]|test [UDID]|device UDID TEAM_ID}" >&2
    exit 2
    ;;
esac
