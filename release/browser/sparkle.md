# Executor Browse updates on macOS

Install the first native release manually. Quit the alpha launcher, verify the notarized DMG and copy `Executor Browse.app` to Applications. Launch that app directly. For CLI commands use `"/Applications/Executor Browse.app/Contents/MacOS/Executor Browse"`. Sparkle runs in the desktop browser process. Headless servers and CLI commands need a separate installation step to update. An app running from a mounted DMG cannot replace itself.

### Existing installations

Sparkle replaces the app at its installed path. Older installations can retain their original filename in Finder and macOS notifications. For CLI commands, use the installed app’s actual path followed by `/Contents/MacOS/Executor Browse`. The app’s name in the menu bar and update dialog should be **Executor Browse**. Leave the profile and Keychain entries in place.

## Bootstrap on the signing Mac

From the repository root, use Python 3.11+ and the Apple command line tools. The fetch script verifies the official Sparkle 2.11.0 tarball against the pinned SHA-256 before extracting it. Set `SPARKLE_ARCHIVE` to an absolute path to use a previously downloaded copy with the same verification.

Use the existing Ed25519 key in the signing Mac's login Keychain. Run the lookup in the logged-in desktop session. An SSH session can have a different Keychain search list and lock state. If the lookup fails, recover the original key from the release vault before continuing. Generating another key would break installed clients. Keep the alpha catalog key separate.

```sh
set -eu
stage=$(mktemp -d)
release/browser/fetch-sparkle.sh "$stage/sparkle"
SPARKLE_PUBLIC_ED_KEY=$("$stage/sparkle/bin/generate_keys" --account dev.malleable.browser -p)
test "$SPARKLE_PUBLIC_ED_KEY" = 'U2h+gu3CduDSGBByYsKVL2pRAKwuTymTAs1IN1dgFDs='
export SPARKLE_PUBLIC_ED_KEY
```

## Build and sign a release

Use the same Keychain account for all releases. Build the shell and browser web bundles and a non-component arm64 Chromium app first. Set `MACOS_SIGNING_IDENTITY` and `MACOS_NOTARY_PROFILE` for the Developer ID and notarization. Use a fresh staging directory and a new, strictly increasing release version for every release, including repackaged builds of the same Chromium revision. Both outer bundle version strings use this version. Chromium's internal framework and helpers retain their original versions.

```sh
: "${SQUISHY_VERSION:?Set a new release version}"
: "${SQ_BIN:?Set the reviewed arm64 sq executable}"
export SQUISHY_VERSION SQ_BIN
release/browser/macos-package-notarize.sh --app "$app" --out "$stage/builds/$SQUISHY_VERSION"
python3 site/build-site.py "$stage/builds" "$stage/public"
python3 release/browser/sparkle_appcast.py "$stage/public/browser"
```

For a browser-only correction, pin the helper from the verified previous DMG or its matching build. Compare its hash before packaging, since the packager signs it again. A fresh Cargo build may change the helper and its sync protocol. Rebuild Chromium when the native launcher changes.

Here `app` is the absolute path to the built app. Include the other reviewed release directories under `builds` before building the site. The generator verifies the staged hashes, the newest native Mac DMG's Developer ID team and stapled ticket, then mounts the image read-only. The app must pass deep signature validation and Gatekeeper and have Developer ID team `A7SQ9BT93Y` and identifier `dev.malleable.browser`. The generator uses the Keychain to sign and verify the feed and enclosure and checks the bundle ID, version, size and URL.

For unattended signing, `sparkle_appcast.py --ed-key-stdin` accepts the same base64-encoded 32-byte seed over a private pipe from the release vault. It passes the seed directly to Sparkle's tools on stdin. Keep it out of arguments, terminal output, logs and files.

Serve the exact staged DMG at `https://squishy.software/browser/releases/<version>/Squishy-Browser.dmg` before promoting `https://squishy.software/browser/appcast.xml`. Keep XML bytes unchanged. This feed advertises the newest native Mac release only. Retain the previously signed feed for releases without a newer Mac build, or regenerate it from the same immutable DMG. The app requires signed feeds and verifies updates before extraction. Signature failures never expire into unsigned checks.

## Verification

Run `release/browser/test-macos-package.sh "$app"` for a disposable ad hoc package. It verifies the native entry point, browser and helper entitlements, embedded Sparkle services, release metadata and bundled resources. It signs the DMG and feed with an RFC 8032 test vector passed over stdin, verifies both signatures and checks that tampering fails. The test makes no notarization submission and needs no signing credentials.

The ad hoc test and appcast generator both require the mounted browser to launch before feed signing. On macOS with library validation, an ad hoc browser may abort in `dlopen` because the executable and framework have no matching Team ID. This blocks the ad hoc test before its Sparkle checks. Keep library validation enabled and repeat verification with the real Developer ID build.

For a private runtime check, use a disposable copy of the Chromium build with its original linker signatures. Stage the same reviewed helper and shell assets with `release/browser/bundle-runtime.sh "$copy/Contents/Resources" "$copy/Contents/Helpers"` and run the smoke test on that copy. This checks startup only. It cannot validate Developer ID, Sparkle updates, Gatekeeper or Keychain continuity.

The [sidecar smoke test](smoke_macos_sidecar.py) requires a single bundled `Contents/Helpers/sq`, a healthy sidecar and an authenticated native browser connection. It uses a temporary profile, a free loopback port and no helper override. To repeat it against a verified app, run `python3 -B release/browser/smoke_macos_sidecar.py "$app"`.

Also launch a fresh desktop installation normally in a disposable account. Open **Connect an agent** and verify **Local MCP ready**. For a 0.2.0 upgrade, record the profile path and save a localStorage marker on a loopback page before updating. The Mac desktop app keeps Chromium’s existing profile selection. With no explicit path or configuration it opens `~/Library/Application Support/Malleable`. Verify that the same page still reads the marker and that the profile path is unchanged. Stop rollout if either check fails.

Before rollout, test a real upgrade in an isolated Mac account with the previous notarized app installed on a writable volume. Use **Check for Updates…**, verify the expected release, install and relaunch. Confirm that the existing profile opens, the browser version advanced and the new app passes `codesign --verify --deep --strict` and `spctl --assess --type execute`. A second check should report no newer version.

Check 1Password desktop integration manually with a test account. The user must approve the signed Executor Browse app as a custom trusted browser in 1Password. Confirm the extension connects to the desktop app before and after the upgrade. The presence of a native messaging manifest alone does not establish trust.
