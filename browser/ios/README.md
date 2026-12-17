# Executor Browse for iPhone

[Executor Browse](https://executor.sh/browse) uses SwiftUI and WebKit on iOS 17 or later. The same Rust code that runs the desktop `sq` daemon runs inside the app. No computer or separate server is required for local browsing.

## Build and run

Use an Apple Silicon Mac with Xcode, the iOS SDK, an installed iPhone simulator runtime, Homebrew and a recent stable Rust toolchain. For iPhone Duo, use Xcode 27.3 or later. The 27.0 beta SDK puts the app in a shorter window on the unfolded display. The build script prefers `/Applications/Xcode.app` when installed. Set `DEVELOPER_DIR` to select another Xcode.

Run these commands from the repository root.

```sh
brew install xcodegen
rustup target add aarch64-apple-ios-sim aarch64-apple-ios
```

Build, install and open the app on an available iPhone 17 Pro simulator with one command.

```sh
browser/ios/run.sh sim
```

Append a simulator UDID to use another device. Run the hosted XCTest suite and the UI flow with the following command.

```sh
browser/ios/run.sh test
```

For a phone, sign in to Xcode, connect and trust the iPhone, and enable Developer Mode. Use the phone identifier from `xcrun xctrace list devices` and your Apple development team ID. Replace all three example values with your own. Xcode manages signing and provisioning.

```sh
BUNDLE_ID=com.example.browse browser/ios/run.sh device YOUR_PHONE_UDID YOUR_TEAM_ID
```

The script runs XcodeGen and builds the app. The app target invokes Cargo with the appropriate arm64 target and links the static library. The simulator uses Debug and a phone uses Release. To work in Xcode, run `cd browser/ios && xcodegen generate && open Squishy.xcodeproj`. The generated project and derived products are ignored.

## TestFlight

The [company App Store Connect record](https://appstoreconnect.apple.com/apps/6848562119/testflight/ios) for Executor Browse uses `sh.executor.squishy.browser`. Archive with that bundle ID as a build override so local installations retain their own identifier. From `browser/ios` on a Mac signed into the Useful Software Company team, run the following commands.

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
xcodegen generate
xcodebuild archive -project Squishy.xcodeproj -scheme Squishy -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$PWD/build/Squishy.xcarchive" \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=LYG573WH7F \
  PRODUCT_BUNDLE_IDENTIFIER=sh.executor.squishy.browser
```

Use App Store Connect distribution. Uploading a build and assigning it to a beta group are separate steps. Keep the build number from `project.yml` and verify the team and bundle before upload. The embedded Rust library includes AES-256-GCM and encrypted peer transport. Review Apple’s export questions for the build.

The iOS target links the system SQLite library. Bundled SQLite calls disk-space APIs to determine filesystem locking behavior. The app’s privacy manifest covers app-local preferences and file metadata inside its container.

## Browsing and pairing

- On Home, tap the search field to open a page. The book opens the current Space’s **Library**, where you can search favorites and history. Swipe left on an entry to remove it.
- Tap the domain to edit the address. The page menu to its left opens site controls, including **Favorite**, **Share** and **Find**. On iPhone Duo the toolbar sits at the top. Unfold the phone to see a row of open tabs when you have more than one. Scroll down to collapse the controls into the domain, then tap it or scroll up to restore them.
- Swipe across the address bar to switch tabs. Swipe left on the last tab to start a new one, or tap the overlapping squares and choose **New tab**. Hold the squares for shortcuts to a new tab, Spaces and Settings.
- In **Tabs**, tap a Space or swipe across **Open tabs** to switch Spaces. Use **Reorder** to move tabs. Tap the × to close a tab or swipe left on its row to reveal **Close**. Tap **Other devices** to show synced tabs and pull down to refresh. Tap **+** beside the Space names to create a separate Identity.
- Open **Settings → Pair a device**. On the desktop, use `sq pair --share personal` to create a private code. Scan a QR code or paste the ticket on iPhone and confirm the link. To invite a desktop from iPhone, select the Identities, generate a code and use `sq join` with the code on standard input. Tickets expire after 15 minutes and work once.
- Pair only trusted devices. Sharing an Identity grants access to the entire shared vault, including any site data stored by other clients. Re-pairing replaces the previous grants. Revocation stops future sync and leaves previously shared data on both devices.
- Device sync starts off. Pairing enables it. Pausing in Settings stops peer traffic while allowing local edits. Excluding a host prevents future history entries and omits its tabs from snapshots in that Space. Existing visits and explicit favorites remain. Excluded tabs are also absent from restart snapshots.

## Boundaries and lifecycle

Each iPhone Space maps to one vault. Its persistent WebKit store identifier is derived from the vault ID and the local instance ID. Renaming a Space preserves its store. Recreating an Identity gets a different store. For a desktop vault with multiple Space records, the most recently updated live record supplies its appearance on iPhone.

The app syncs full per-site auth and storage bundles (`site-bundles`) alongside bookmarks, history, tab snapshots, and Space metadata. Cookies (including `HttpOnly`, `Secure`, `SameSite`, host-only vs. domain-scoped, and session/persistent cookies) sync through each Space’s isolated `WKHTTPCookieStore`. Origin storage (`localStorage`, IndexedDB, OPFS, and mirrored non-extractable `CryptoKey` values) syncs in the shared `__sq_t` wire format via `SiteStorageBridge`: staged `localStorage` is injected synchronously at `.atDocumentStart`, and IndexedDB/OPFS hydrate atomically with rollback on page load. Conflict actions apply to the daemon’s shared vault and propagate directly into the Space’s WebKit store.

The C interface in `Core/sq_ios.h` starts an embedded daemon on an ephemeral IPv4 loopback port and exposes `sq_ios_site_key` backed by the same Rust Public Suffix List. Each launch generates a fresh bearer token held in memory. The daemon directory under Application Support is excluded from backup. The iOS build excludes Chromium, native messaging, desktop services, MCP and remote browser commands.

The iOS WebSocket client negotiates full core v1 capabilities (`site-bundles`, `flush`, `apply-bundle`, `bookmarks`, `history`) plus `tabs-sync`, `multi-vault`, `space-metadata`, `cookie-snapshots`, and `session-cookie-preservation`, sending known `siteHeads` on `Hello` for incremental catch-up. Before loading a site, the browser cooperatively activates it (`SiteActivate`) and waits for any in-flight cookie hydration; when another paired device activates a site, the client responds to `FlushRequest` with a live capture and `FlushAck`. Excluding a host stops syncing its cookies, origin storage, tabs, and new visits in that Space. Entering the background flushes open sites, drains edits and snapshots, waits for a protocol Pong, closes the socket and stops the runtime. Foregrounding reconnects to the same vaults and catches up. There is no always-on background service.

## Verification

The simulator suite uses two real embedded daemons with loopback iroh transport, disposable data directories and distinct identities. It exercises pairing, revocation, selective grants, Space metadata, history, favorites, tab snapshots, restart, WebKit store isolation, `SiteKey` PSL canonicalization, `CookieCodec` round-trips, live P2P `HttpOnly` cookie + `localStorage` + IndexedDB syncing, cookie deletion/sign-out, `preserveOrigins` cookie-only updates, and cooperative `FlushRequest` / `FlushAck` handoffs. The UI flow uses a fresh simulator profile and navigates to the public Swift and Rust sites. Use a physical phone to exercise live camera scanning and connectivity across networks.

Rust can also be built independently on the Mac.

```sh
IPHONEOS_DEPLOYMENT_TARGET=17.0 cargo build --locked --lib --target aarch64-apple-ios-sim
IPHONEOS_DEPLOYMENT_TARGET=17.0 cargo build --locked --lib --target aarch64-apple-ios
```
