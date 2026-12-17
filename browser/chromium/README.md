# Executor Browse on Chromium: vanilla 156.0.8078.47

Executor Browse is built from **upstream Chromium 156.0.8078.47** with no Helium code
(`chrome --version` prints `Executor Browse 156.0.8078.47`). This directory is the
single source of truth for that build. See the [Windows x64 build and verification guide](windows.md) for the experimental Windows port.

- `chromium_version.txt`: the Chromium version the stack applies to.
- `series` lists 88 patches, applied in order with `patch -p1 -F0`.
- `patches/`: the patches. `squishy-shell.patch` and `squishy-sync.patch`
  hold only the hooks into Chromium's own files.
- `src/`: Executor Browse's first-party sources, as plain files at their Chromium
  paths. They are copied over the tree after the series:
  - `chrome/browser/ui/views/squishy_shell/`: the shell
    (`--malleable-shell`), macOS (AppKit window chrome) and Linux
    (Views/Aura: X11, Wayland and headless), plus Windows (Views/Aura);
  - `chrome/browser/executor/squishy_sync/`: the sync client
    (`--malleable-sync-url`), macOS, Linux and Windows;
  - `chrome/browser/executor/malleable_config/`: the `config.json` reader
    both use;
  - `chrome/browser/ui/views/executor/tab_targets.{h,cc}`: tab target ids
    the sync client shares with the Executor domain.
- `tools/apply-and-verify.sh <vanilla src> [--dry-run] [--compare <tree>]`:
  applies `series` strictly (any offset, fuzz or reject stops the run), then
  copies `src/`. With `--compare`, every file the series and `src/` give must
  be byte-identical in a built tree. It runs on macOS's stock `/bin/bash` 3.2
  and BSD userland; it needs GNU patch (`gpatch` from Homebrew is preferred
  when present).
- `branding/` contains the native icons generated from `browser/shell/public/mark.svg`.
  Regenerate with `browser/chromium/tools/generate-icons.sh` on macOS (Xcode 26+, librsvg and
  ImageMagick). The recipe installs them automatically. To refresh a patched tree,
  run `browser/chromium/tools/install-icons.sh "$SRC"`, apply any changed source patches,
  verify with `--dry-run --compare`, and rerun Ninja in the existing output directory.
- `tools/gen-malleable-branding.py <vanilla src> <out>`: regenerates
  `malleable-branding.patch`, so a Chromium bump does not need a hand rebase.
- `tools/syntax-check-mac-only.sh <src>`: compiles the `.cc` files of
  `views/executor` (macOS-only) and `squishy_shell` with Linux flags.
- `tools/e2e-active-pane-x11.mjs` uses Xvfb and XTEST on Linux to check
  `activePane`, `overlayFullWindow`, the shell pages' zoom lock and native
  prompt buttons in short and narrow windows. Point `CHROME` at a built `chrome` and
  `PYTHON` at an interpreter with python-xlib.
- `tools/e2e-import.mjs` checks Linux import, including quitting during a
  250,000-visit history write and reopening the same profile immediately.
  Build the shell first and run with `CHROME` pointing at the browser.
- `args/linux-dev.gn`: GN args for the Linux dev build: a privacy base (no
  Google API keys, no Safe Browsing, no field trials) plus a fast,
  non-official Linux config.
- `design/`: the shell and context-partition designs.

To change Executor Browse's own code, edit `src/` and rebuild. To change a hook,
edit the patch, then rerun `tools/apply-and-verify.sh <vanilla> --dry-run`:
every patch must still apply at `-F0`.

The branding patch sets display names independently of storage and registration.
Keep the macOS bundle ID and Keychain item, desktop profile paths, Windows
registration keys and sync recovery label stable across product renames.

## Source

The source is the imput.net split tarballs of Chromium 156.0.8078.47:
`chromium-156.0.8078.47-base.tar.zst` (sha256 `d086d3b8…6a10be`) and
`-linux-x64.tar.zst` (sha256 `7a4026f4…780c0a`).

- These are the official Chromium source, repackaged per platform. Some test
  data is stripped, so `gn check` over the whole tree reports missing
  `v8/test` sources.
- They contain no Helium code. Helium's patches, resources, pruning and
  `downloads.ini` assets (uBlock, onboarding, search-engine data) are never
  applied.
- Clang, the Debian sysroot, gn and ninja come in the tarballs.

## What is in the stack

| Group                                                                                              | Patches | Lines  | License                             |
| -------------------------------------------------------------------------------------------------- | ------- | ------ | ----------------------------------- |
| `malleable-branding.patch` (generated)                                                             | 1       | 3,086  | new, Malleable                      |
| `context-partition`                                                                                | 1       | 2,171  | Malleable (see "Licensing")         |
| `squishy-shell` and `squishy-sync` hooks                                                       | 2       | 2,979  | Malleable (see "Licensing")         |
| `squishy-runtime`, `squishy-traffic-lights`, `squishy-windows`, `squishy-mac-fullscreen`           | 4       | 697    | Malleable (see "Licensing")         |
| `squishy-short-dialogs` and `squishy-linux-profile-shutdown`                                       | 2       | 355    | Malleable (see "Licensing")         |
| ungoogled-chromium: de-Google, MV2, build fixes                                                    | 17      | 15,800 | BSD-3-Clause                        |
| `upstream-fixes/`, `inox-patchset/`, `iridium-browser/`, `debian/` (shipped by ungoogled-chromium) | 9       | 702    | BSD-3-Clause                        |
| `executor/`: Executor CDP domain and silent-agent behaviour                                        | 52      | 19,725 | Executor-authored (see "Licensing") |

The patcher reports current line and source file counts. Executor Browse also vendors
[cpp-httplib](src/third_party/cpp_httplib/README.chromium) under MIT.

### The hooks (`squishy-shell.patch`, `squishy-sync.patch`)

What the two patches change in Chromium's own files, beyond wiring `src/` into
the build (`BUILD.gn`, `chrome_browser_main.cc` extra parts, the `Executor`
CDP domain):

- **The shell's seam:** `BrowserView`, the tab `WebContentsDelegate`, the
  permission prompt factory, DevTools, bubble anchoring (`bubble_anchor_util`,
  `ToolbarView`, `AppMenuButton`) and the session crashed bubble call into
  `squishy_shell/squishy_shell_hooks.h`.
- **The config's `userDataDir` (macOS, Linux and Windows):**
  `ChromeMainDelegate::PreSandboxStartup()` calls
  `malleable_config::ApplyUserDataDir()` in the browser process before
  `InitializeUserDataDir()`; `//chrome:dependencies` and
  `//chrome/app:test_support` depend on `malleable_config`.
- **OS Mode over the notch (macOS):** `NativeWidgetMacNSWindow` gains
  `allowsFrameOverMenuBar`. When set, AppKit neither constrains the frame to
  the area below the menu bar (`constrainFrameRect:toScreen:`) nor adjusts it
  after a screen change (`_setFrame:fromAdjustmentToScreen:`).
  `squishy_shell/shell_mac.mm` sets it while a window is in OS Mode.
- **Fullscreen without stock top chrome (macOS):** while the shell UI is on,
  `BrowserFrameViewMac` keeps no fullscreen toolbar strip, and
  `ImmersiveModeControllerMac` moves no tab strip into its tab overlay widget:
  the shell hides the tab strip, so that widget would be sized 0×0, which
  views on macOS do not support (`DCHECK` on HTML5 or window fullscreen).
- **Tab fullscreen on macOS** waits for the expanded page to appear before
  AppKit captures the window for a same-display transition. If the compositor
  gives no feedback, the animation starts after 100 ms. Closing the window
  during this wait cancels entry. On exit the sidebar returns when AppKit
  finishes the transition. Green-button transitions use AppKit directly.
- **A frameless shell window (Linux):** `OpaqueBrowserFrameView` (the Linux
  frame) shows no title bar, icon or caption buttons while the shell UI is
  on, so the shell draws the whole window. A restored window keeps its border
  (resize edges and the client-drawn shadow the window manager knows about);
  maximized, tiled and fullscreen windows have none.
- **Click-through on Aura:** `NativeViewHostAura` implements
  `SetNativeViewMouseHitTestRects` with an `aura::WindowTargeter` on the
  hosted window. On Aura a hosted WebContents window is above every
  `views::View`, so Layer 2 takes input only in its `overlayRects` this way,
  as macOS does with `-hitTest:`.
- **IndexedDB sync:** `IndexedDBControl.SnapshotBucketFiles` and
  `ReplaceBucketFiles` (`indexed_db_control.mojom`,
  `indexed_db_context_impl`, `bucket_context`), and content-change
  notifications for upgrades and deletions (`transaction.cc`).
- **History recovery.** The browser saves a history revision after
  `HistoryBackend::PersistState()` commits the visits and deletions. A replay
  can update the title of a matching visit without adding a duplicate.
  Synced intranet links skip the typed-host lookup so a large import stays
  responsive and the omnibox only learns what the user actually typed.
- **Bookmarks written when sync applies them:**
  - `BookmarkModel::CommitPendingWrite()` (public; `BookmarkStorage::
SaveNowIfScheduled()` moves to public) starts a scheduled write now
    instead of after the 2.5 s save delay.
  - `AfterStartupTaskUtils::OnSquishySyncCaughtUp()` ends startup
    (`StartupIsCompleteReason::kSquishySyncCaughtUp`, also in
    `enums.xml`).
  - Why: vanilla runs no BEST_EFFORT task, the `Bookmarks` file write among
    them, until startup is complete: a visible page reached loaded-idle, or
    a 3-minute failsafe. A headless sync device whose page never settles
    applied the hub's tree to its model but did not write it. The state file
    recorded the revision as applied anyway, so a kill lost the tree.
  - Now `squishy_sync` commits the write right after it applies a tree. A
    headless device ends startup once it has caught up with its hub.
  - Checked with a headless device whose only tab never finishes loading.
    Before, `Bookmarks` was not written in 25 s; now it is written within
    1 s.

## Executor Browse's config file

Chromium reads the same `config.json` as `packages/config`, so a bare launch of
the app gets the launcher's switches (`malleable_config`):

- **Where:** `$MALLEABLE_CONFIG`; else
  `${XDG_CONFIG_HOME:-~/.config}/malleable/config.json`, unless only the
  legacy `~/.malleable/config.json` exists.
- **No file:** nothing changes, and nothing is logged.
- **Invalid file:** invalid JSON, an unknown field or an invalid value. The
  file is logged and ignored as a whole.
- **What it sets:** each field sets its switch only when the command line
  lacks it. The command line always wins.
  - A browser launched directly with only sync settings uses native browser chrome.
    Supply a shell setting to opt into the custom interface.
  - `shellUrl`, else `http://127.0.0.1:<shellPort, default 7535>`, sets
    `--malleable-shell` (not under `--headless`);
  - `fallbackUrl` sets `--malleable-shell-fallback` ("Shell fallback");
  - `capabilities` sets `--malleable-shell-capabilities`;
  - `osMode: true` sets `--malleable-os-mode`;
  - `syncUrl` sets `--malleable-sync-url`;
  - `deviceId` and `deviceRole` set `--malleable-device-id` and
    `--malleable-device-role`;
  - `userDataDir` sets `--user-data-dir` (`~` and `~/...` in the home
    directory, any other relative path in the config's directory). It is
    applied in `ChromeMainDelegate::PreSandboxStartup()`, before
    `InitializeUserDataDir()`, so the ProcessSingleton, `Local State` and the
    profiles are there, and a second launch finds the running browser. On
    Linux `CHROME_USER_DATA_DIR` wins too, and `--headless` keeps its own
    throwaway directory. This lets the OS launch the app directly (a default
    browser opening a link, a crash-reporter relaunch) on the right profile,
    with no wrapper script.
- **The token (`syncTokenFile`):**
  - It is resolved against the config's directory. It must be a regular file
    with mode 0600, not a symlink, holding one line.
  - It is used only when `syncUrl` is the URL in use: a
    `--malleable-sync-url` to another hub never gets it.
  - It never goes on the command line, which `chrome://version` shows.
  - `--malleable-sync-token` and `MALLEABLE_SYNC_TOKEN` win over it.

## Shell capabilities and guards

`--malleable-shell-capabilities=<comma-separated>` (or `capabilities` in the
config) opts a trusted shell into the powerful parts of
`window.__malleableShell`:

- A call without its capability answers
  `Capability '<name>' is not enabled in Executor Browse config`.
- Unknown names are logged and ignored.

| Capability          | Gates                                                                                        | Without it                       |
| ------------------- | -------------------------------------------------------------------------------------------- | -------------------------------- |
| `cdp`               | `cdp.send`, `cdp.subscribe`, `cdp.unsubscribe`                                               |                                  |
| `extensions.manage` | `extensions.loadUnpacked`, `extensions.setEnabled`, `extensions.remove`, `extensions.reload` | `list` and `triggerAction` work  |
| `permissions`       | `permissions.respond`; the shell gets `PermissionRequested`                                  | Chromium's own permission bubble |
| `dialogs`           | `dialog.respond`; the shell gets JavaScript and `beforeunload` dialogs                       | Chromium's own dialogs           |
| `context-menu`      | `contextMenu.runAction`; the shell gets `ContextMenuRequested`                               | Chromium's own context menus     |
| `capture`           | `tabs.captureThumbnail`                                                                      |                                  |
| `inspector`         | `inspector.startElementPicker`, `inspector.cancelElementPicker`                              |                                  |
| `global-shortcuts`  | `shortcuts.register` with `global: true`                                                     | window shortcuts work            |

Always on: `tabs.create` and `tabs.navigate` refuse `javascript:` URLs
(`javascript: URLs are not allowed from shell UI`).

On Linux, `global-shortcuts` passes the gate and `shortcuts.register` with
`global: true` then answers `Global shortcuts are not supported on Linux yet`
(X11 grabs and the Wayland GlobalShortcuts portal differ too much from the
macOS hotkeys the API promises). Window shortcuts work on both.

## Shell fallback

A broken shell never leaves a window unusable:

- **Failure:** Layer 0 fails to load (any network error but `ERR_ABORTED`, or
  HTTP 5xx), or its renderer goes away abnormally. The overlay and titlebars
  share Layer 0's renderer, so Layer 0 decides.
- **Once:** all shell pages reload after 500 ms (a dev server restarting).
- **Twice within 10 seconds:** the window switches to
  `--malleable-shell-fallback` (`fallbackUrl` in the config): a new
  SiteInstance, Layer 0 and Layer 2, and the new shell lays the tabs out
  again. Without a fallback, or when the fallback fails twice too, the window
  goes to stock Chromium UI. Each switch is logged (`LOG(ERROR)`).
- **Back:** `window.reloadShell`, Ctrl+Alt+Shift+R (Cmd on macOS) and
  Shell ▸ Reload Shell load the window's own shell again (and turn the
  shell UI back on after a stock fallback).
- `window.getState` reports `shellUrl` and `shellSource` (`primary`,
  `fallback` or `stock`).

## Linux

`squishy_shell` builds on Linux (Views/Aura) from the same sources as
macOS; only `window_input_mac.mm` / `window_input_aura.cc` (a
`WindowInputPlatform`) and the macOS menu differ.

| Call                                      | macOS                                         | Linux                                                                       |
| ----------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| `window.setTrafficLights`                 | moves / hides the traffic lights              | ok, nothing to move                                                         |
| `window.setVibrancy`                      | `NSVisualEffectView` behind the window        | ok for a known material; the window stays opaque                            |
| `window.setOsMode`                        | the whole screen, over the menu bar and notch | a fullscreen window; `safeAreaTop: 0`; off restores the bounds from before  |
| `window.zoom`                             | the green button's zoom                       | maximize / restore                                                          |
| `-webkit-app-region: drag`                | AppKit window drag                            | `HTCAPTION`, which the desktop window tree host hands to the window manager |
| a titlebar's drag areas (`PaneDragDelta`) | the views `DragHandle`                        | a pre-target handler on the titlebar's `aura::Window`                       |
| `shortcuts.register {global: true}`       | system hotkeys                                | `Global shortcuts are not supported on Linux yet`                           |
| recovery accelerator                      | Cmd+Alt+Shift+R and the Shell menu            | Ctrl+Alt+Shift+R (no app menu bar)                                          |

`window.setBounds`, `minimize`, `setFullscreen`, `setAlwaysOnTop`,
`getState`, `create` and `list` use `views::Widget` and `display::Screen` on
both. The theme and accent color come from the native theme (GTK or the
desktop portal).

## The other patches

### De-Google and MV2 (BSD-3-Clause, from ungoogled-chromium)

- **Manifest V2:** `extensions-manifestv2`.
- **Sign-in and Google nags:**
  - `disable-gaia`, which turns off Chrome sign-in;
  - `disable-tos-dialog`;
  - `debian/disable-google-api-warning`, which removes the missing-API-keys
    infobar.
- **Telemetry and pings:**
  - `disable-domain-reliability`, `disable-gcm`, `disable-webrtc-log-uploader`,
    `disable-network-time-tracker`, `disable-google-host-detection`,
    `disable-intranet-redirect-detector`;
  - `disable-profile-avatar-downloading`, `disable-mei-preload`;
  - `inox/disable-update-pings`, `inox/disable-rlz`,
    `inox/disable-autofill-download-manager`;
  - `iridium/safe-browsing-disable-reporting`,
    `iridium/updater-disable-auto-update`.
- **AI and privacy sandbox:** `disable-ai`, `disable-privacy-sandbox`.
- **Build fixes the args need:**
  - `fix-building-without-safebrowsing` (both copies), needed by
    `safe_browsing_mode=0`;
  - `remove-unused-preferences-fields`. The ungoogled
    `fix-building-without-safebrowsing` compiles only with it: the safe
    browsing `ExtendedReportingLevel` plumbing and the
    `SBLocalDatabaseManager` constructor. The build proved this;
    `context-partition` and `squishy-shell` were written on top of it;
  - `move-js-optimizer-unfamiliar-sites`, which puts back the JS-optimizer
    pref that `fix-building-without-safebrowsing` removes from the safe
    browsing prefs;
  - `fix-building-without-mdns-and-service-discovery`;
  - `upstream-fixes/*`.

Every ungoogled-chromium UI and flag patch (`add-flag-*`,
`add-ungoogled-flag-headers`, `remove-uneeded-ui`,
`prepopulated-search-engines`, …) is left out. So are its domain-blocking
patches that need its domain-substitution pass (`block-requests`,
`block-trk-and-subdomains`, `disable-untraceable-urls`).

The bromite patches are GPL-3.0, so they are dropped. None of them is needed:

- Without `--variations-server-url`, a non-Google build never fetches field
  trials (`variations_service.cc` `IsFetchingEnabled()`).
- The two fingerprinting flags are UI.

The brave patches (MPL-2.0: importer, MRU tab cycling) are dropped too.

### Executor domain kept (52 patches)

`squishy-sync` and `context-partition` extend the `Executor` CDP domain
(`chrome/browser/ui/views/executor`). The agent server drives every window
through it. So the domain core is kept:

- `executor-api`, `devtools-executor-domain`, `ui-automation`,
  `views-agent-input`;
- `agent-sessions`: `agent_tabs.cc` and the session registry, which
  `context-partition` and `squishy-sync` patch;
- `agent-downloads`, `native-surfaces`, `native-window-controls`,
  `agent-file-dialogs`, `file-dialog-source-contents`,
  `agent-unpacked-extensions`;
- `agent-input-attribution`, `agents-navigation`, and
  `agents-sessions-internal` (filtered; see the next list);
- the silent-agent fixes:
  - activation and focus: `fix-no-freeze-devtools-attached`,
    `fix-agent-background-tab-blockers`, `fix-agent-activation-leaks`,
    `fix-agent-tab-modal-no-activation`,
    `fix-agent-webauthn-sheet-no-activation`;
  - input and keys: `fix-ui-*`, `fix-agent-cdp-*`;
  - the remaining fixes: `agent-keyboard-quit-confirm`,
    `fix-agent-beforeunload-tab-modal`, `fix-agent-bookmark-bubble`,
    `fix-agent-menu-close-reported`, `fix-agent-download-temp-dir`,
    `fix-devtools-*`, `fix-permission-allow-this-time-offered`,
    `fix-webauthn-agent-tabs-no-bluetooth`, `fix-minimized-capture-active-tab`,
    `fix-stitched-capture-overflow`, `fix-context-menu-reload-own-tab`,
    `fix-list-commands-window-state`, `fix-child-widgets-off-space`,
    `fix-advertise-agents-feature`, `executor-test-hooks`.

Which patches need `agent-sessions`:

- **They need it** because they patch its `agent_registry` or `agent_tabs`, or
  read `IsAgentOpenedContents()`:
  - `agents-navigation`: agent-opened popups and links open as background tabs
    and never take focus;
  - `agent-input-attribution`: what the person's own input opens is theirs;
  - `fix-agent-activation-leaks`, `fix-agent-background-tab-blockers`,
    `fix-agent-tab-modal-no-activation`,
    `fix-agent-webauthn-sheet-no-activation`, `fix-agent-beforeunload-tab-modal`,
    `agent-downloads`;
  - `context-partition` and `squishy-sync`, which patch `agent_tabs.{h,cc}`.
- **`agents-sessions-internal`** is kept with its settings-page files removed
  (`settings_strings.grdp`, `resources/settings/agents_page/*`,
  `webui/settings/executor_agents_handler.*`). It changed the CDP protocol:
  `AgentSession` lost `label` and the avatar fields, `setAttention` gained
  `shown`, and `endSessionRequested` was removed. Without it, the current
  agent server's `upsertSession` would not match the protocol.

### Dropped (and why)

| Dropped                                                                                                                         | Why                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| all 256 `helium/*`                                                                                                              | GPL-3.0                                                                                                                                                                                  |
| `feedback-*` (7 patches, 12,395 lines)                                                                                          | Executor feedback dialog and replay                                                                                                                                                      |
| `branding`, `branding-links`, `webui-product-logo`                                                                              | Executor/Helium branding; replaced by `malleable-branding`                                                                                                                               |
| `helium-services`, `remove-nonfree-assets`                                                                                      | Helium services and assets, which do not exist on vanilla                                                                                                                                |
| `share-services`, `agent-server-supervisor`, `settings-agents-page`                                                             | Executor product features. The supervisor was referenced only from `executor_browser_main_extra_parts` and feedback.                                                                     |
| `agents-tab-filter`, `agents-tab-list`, `agents-tab-cycle`, `agents-session-restore`, `fix-agents-recently-closed-after-detach` | The Agents section in the stock tab strip, its MRU cycle and its session-file sync. They are built on Helium's tab and vertical-tab views, and SquishyShell hides the stock tab strip. |
| `fix-side-panel-commands-enabled`                                                                                               | Works around Helium removing Journeys and read-later; vanilla has both                                                                                                                   |
| `fix-cws-crx-prodversion`                                                                                                       | Fixes Helium's `CRX_DUMMY` Web Store spoof. Vanilla already sends `prodversion` through the update delegate.                                                                             |
| `internal-favicon-theming`                                                                                                      | Executor UI polish                                                                                                                                                                       |
| bromite (GPL-3.0), brave (MPL-2.0), and 56 ungoogled-chromium UI/flag patches                                                   | see above                                                                                                                                                                                |

## Verification (Linux build host, 2026-12-14)

- **Apply:** `apply-and-verify.sh <pristine> --dry-run --compare <built src>`.
  - `<pristine>` holds the 584 files the stack touches, extracted fresh from
    the two tarballs, whose sha256 sums matched.
  - All 82 patches apply with 0 fuzz, 0 offsets and 0 rejects. Then the 79
    `src/` files are copied.
  - All 728 resulting files are byte-identical to the built tree.
  - The same run passes under `bash` 3.2.57 with BusyBox coreutils (the
    `bash:3.2` image plus GNU patch), where the previous script stopped at
    `mapfile: command not found`.
- **Build:**
  - `chrome` builds with no warnings in Malleable code; `squishy_shell` is
    now part of the Linux build.
  - `gn check` passes on `//chrome/browser/executor/*`,
    `//chrome/browser/executor/squishy_sync/*`,
    `//chrome/browser/executor/malleable_config/*`,
    `//chrome/browser/ui/views/executor/*`,
    `//chrome/browser/ui/views/squishy_shell/*`,
    `//chrome/browser/ui/views/frame/*`, `//ui/views:views`,
    `//content/browser/indexed_db/*`, `//components/bookmarks/browser/*` and
    `//chrome/browser:after_startup_task_utils`.
    - `browser_tabstrip.h` is included `// nogncheck`: only
      `//chrome/browser/ui:ui` has it, and that target depends on
      `//chrome/browser`, which depends on the shell.
  - `chrome --version` prints `Executor Browse 156.0.8078.47`.
- **macOS guardrail:**
  - `syntax-check-mac-only.sh` compiles 38/38 translation units with Linux
    flags.
  - `agent_file_dialogs.cc` is skipped: it needs the macOS-only
    remote_cocoa mojom.
  - Its one warning (`-Wshadow` in `views/executor/key_parser.cc`) comes
    from the Executor patches, not Malleable code. The Linux build compiles
    that file too now (`views/executor:shell_helpers`) and shows the same
    warning.
  - Linux cannot build the `.mm` files. `window_input_mac.mm` keeps its
    AppKit code (event monitor, traffic lights, OS Mode, vibrancy) and only
    moved behind `WindowInputPlatform`; every `mac::` symbol and bridge call
    it makes was checked against `shell_mac.h` and `window_input_bridge.h`.
- **Live shell (Linux):** `tools/e2e-shell/e2e-shell-linux.mjs` in the build
  tree, 66/66. Every shell is served on an ephemeral port; each browser gets
  its own profile and `--remote-debugging-port=0`.
  - Boot: Layer 0 (`?win=`) and Layer 2 (`?layer=overlay`) load with the
    bridge; the warm pool holds 2 primed titlebars and refills after a pane
    takes one.
  - One renderer: an allocation in Layer 0 shows in Layer 2's and a
    titlebar's V8 heap (`--enable-precise-memory-info`); a tab on another
    origin does not see it.
  - `tabs.create` / `list` / `navigate` / `move`; `shell.setLayout` with
    `contentInsets` (the tab's page is the pane minus its insets) and a
    `windowId` pane, whose titlebar follows a tab swap through
    `PaneTabChanged` without reloading.
  - `window.getState` / `setOsMode` (fullscreen over the display, bounds
    restored) / `setBounds` / `zoom` / `setAlwaysOnTop` / `list` /
    `toggleStockChrome`, and the traffic-light and vibrancy no-ops.
  - The 7 capability gates refuse with the exact message under the default
    config; `tabs.list`, `extensions.list`, `bookmarks.tree` and
    `window.getState` work. With the switch granting `cdp`, `capture` and
    `inspector`, `cdp.send`, `tabs.captureThumbnail` and the element picker
    work and the other four stay gated. A `MALLEABLE_CONFIG` with `shellUrl`
    and `capabilities` (a headful browser on the headless Ozone platform)
    boots the shell and grants exactly its capabilities.
  - `javascript:` URLs are refused by `tabs.create` and `tabs.navigate`.
  - Fallback: an unreachable shell switches to
    `--malleable-shell-fallback`; without one, to stock chrome (the tab is
    shown under the stock toolbar), and Ctrl+Alt+Shift+R loads the shell
    again once it is up. One renderer crash reloads in place; two within
    10 s fall back; so does HTTP 503 twice.
- **Real X11 input:** `tools/e2e-shell/e2e-shell-x11.mjs`, 9/9: Chrome on
  `--ozone-platform=x11` under Xvfb, with pointer events from XTEST
  (`xinput.py`, python-xlib). Headless CDP input goes straight to one
  renderer, so only this exercises Aura's window targeting.
  - Layer 2 takes a press only inside its `overlayRects`; beside them the
    press reaches Layer 0.
  - Dragging Layer 0's `-webkit-app-region: drag` strip sends
    `_NET_WM_MOVERESIZE` (move) to the window manager; dragging the page
    below it does not. As on any Linux titlebar, the press itself still
    reaches the page.
  - Dragging a titlebar's drag area emits `PaneDragDelta` start / move / end
    (+90, +50), and the titlebar page never sees that press; below its drag
    strip it does.
  - A screenshot shows the shell drawing the whole window: no stock title
    bar or caption buttons.
- **Live sync:** the TypeScript hub of the time (since replaced by the Rust
  `sq` daemon) on ephemeral ports, with two headless devices.
  - `e2e.mjs`: 32/32. Cookies (default and UUID contexts, no cross-context
    leak), contexts, storage leases, history, bookmarks and command routing.
  - `e2e-eval.mjs`: 51/51. `browser_eval` and `browser_snapshot`.
  - `e2e-indexeddb.mjs`: 32/32. This includes a 16.8 MB blob, and an
    incremental sync that uploads 1 of 5 files and reuses 4.
  - A config-file run: 9/9. A device with only `MALLEABLE_CONFIG` connects
    with the config's URL, token and device id. The XDG and legacy paths
    work. The command line wins, and the token never goes to a
    `--malleable-sync-url` hub. A non-0600 token, an unknown field and a
    missing file are handled.
  - No `--enable-features` or timeout flags are passed.
- **Headless:**
  `chrome --headless=new --no-sandbox --password-store=basic --dump-dom https://example.com`
  prints "Example Domain".

## Licensing

[Chromium](../../release/browser/licenses/LICENSE.chromium) and the [ungoogled-chromium patches](../../release/browser/licenses/LICENSE.ungoogled-chromium) use
BSD-3-Clause. Third-party components retain their own licenses.

The Malleable and Executor additions marked MIT in `src/` and in new files
created by the patches use the [MIT license](LICENSE). The existing BSD-style
notices in `tools/`, `src/chrome/browser/executor/malleable_config/` and the
generated branding patch still apply. The stack includes no Helium code.

## Native browser host

A packaged Executor Browse ships the Rust `sq` daemon and runs it as its
sidecar (`sq serve --sidecar`) on a loopback port.
`SquishyHostController` starts and supervises it, hands it a per-session
control token through a 0600 file, and points the sync client at its
`/v1/client/ws`. The daemon owns sync storage, vaults, agent access and iroh
pairing. Shell settings RPCs reach its `/v1` API through the browser, which
validates them and filters the replies
([design notes](design/squishy-shell.md#installed-shell-and-background-hosting)).

The `squishy-runtime.patch` entry selects the persistent profile before
headless startup. A build without a bundled `sq` keeps Chromium's own
behavior.

Build and run `squishy_host_unittests` in the same output directory as `chrome`. Follow the [release guide](../../release/browser/README.md) to test the packaged browser with the sandbox enabled.

## Build and verify (Linux, Linux build host)

```sh
SRC=~/agent-workspace/malleable-chromium-upstream/src   # vanilla, from the two tarballs
browser/chromium/tools/apply-and-verify.sh "$SRC"
cp browser/chromium/args/linux-dev.gn "$SRC/out/Default/args.gn"
(cd "$SRC" && buildtools/linux64/gn gen out/Default && third_party/ninja/ninja -C out/Default chrome)
browser/chromium/tools/syntax-check-mac-only.sh "$SRC"
```

After editing `src/` or a hook in a built tree, copy the edit back here and
prove the recipe still makes the tree:
`browser/chromium/tools/apply-and-verify.sh <pristine> --dry-run --compare "$SRC"`.

On a host with no Secret Service, pass `--password-store=basic`. Without it,
cookie-store load stalls and `--dump-dom` hangs.

## macOS

Use a fresh tree. Do not patch an old Helium tree.

1. Extract the imput `base` and `mac-arm64` tarballs of 156.0.8078.47 (or
   fetch the 156.0.8078.47 tag).
2. Run `tools/apply-and-verify.sh`.
3. Set `args.gn` to `args/linux-dev.gn`, with `target_cpu="arm64"`,
   `use_sysroot` removed, and the Mac component-build settings used today.
4. Build `chrome`.
5. Run the SquishyShell live smoke from `design/squishy-shell.md` and the
   native checks in `AGENTS.md` (OS Mode over the notch included). This
   build moved the macOS window chrome behind `WindowInputPlatform`
   (`window_input_mac.mm`), which only a Mac build compiles: check traffic
   lights, vibrancy, OS Mode and the three-finger swipe there.

## History: the rebase off Helium

Each patch was applied in order to the vanilla files. Any patch with a reject
was resolved by hand; patches with offsets or fuzz were regenerated. The
result is checked against two references:

1. **The original series.** Vanilla plus all 424 old Helium-era patches was
   the reference. In it, `squishy_sync/` was byte-identical to this stack,
   and `squishy_shell/` differed only in `inspector_replay_bridge` (see
   below).
   In every other Executor-owned file, the only differences are the dropped
   features (the `.pdl` differs only by `share*` and `feedback*`).
2. **Fuzz audit.** Every hunk that applied with fuzz was reviewed by hand.
3. **Compile oracle.**
   - Linux builds `chrome`.
   - `tools/syntax-check-mac-only.sh` compiles every macOS-only `.cc` of
     `views/executor` and `squishy_shell` with Linux flags.
   - Every `.mm` the stack touches was checked by grep for symbols of the
     dropped patches.

Helium lines that `squishy-shell` and `squishy-sync` depended on, and what
replaced them (the hook patches and `src/` carry these now):

- **`browser_frame_view_mac.mm` `SetCaptionButtonsOpacity()`, i.e.
  `helium_fullscreen_controls_.alphaValue` (Helium's traffic-light fade):** the
  hunk is gone. Vanilla has no such fade, so there is nothing to guard.
- **`browser_view.cc` `Layout()`:** the context line
  `GetFrameView()->UpdateHeliumFullscreenWindowControls()` is now vanilla's
  `GetFrameView()->UpdateMinimumSize()`. The new code lands in the same place.
- **`browser_view.cc` `NonClientHitTest()`:** the shell hit test sat after
  Helium's AppKit teardown guard (`toolbar-window-frame-hit-test.patch`). Fuzz
  put it in the wrong place, splitting an `#if BUILDFLAG(IS_MAC)` block. It
  was rebased by hand to the top of vanilla's function. Teardown is safe
  because `~BrowserView` resets `squishy_shell_` first.
- **`browser_view.cc` `~BrowserView()`:** the context was Helium's
  `browser_shortcut_service_` (custom keyboard shortcuts). The reset now opens
  vanilla's destructor.
- **`browser_view.cc` `AddedToWidget()`:** Helium's
  `kBrowserDialogAnchorElementId` context is now vanilla's
  `kFallbackPopupAnchorElementId`.
- **`browser_command_controller.cc`:** the include context was the
  side-panel includes of the dropped `fix-side-panel-commands-enabled`.
- **`chrome_browser_main.cc`:** Helium's `helium_crash_reporting.h` include
  (`crash-reporting-prefs.patch`) is gone. So is the old `gn check` error on
  it.
- **`views/executor/BUILD.gn`:** `squishy-sync` rewrites the whole file. It
  was rebased as the post-image minus the entries only dropped patches added:
  `feedback/*`, `share_services_mac.*`, `agent_session_restore_sync.*`,
  `:agent_server`, the media/viz/jpeg/crypto/gpu/display deps, and the
  CoreMedia/CoreVideo/IOKit/Security/VideoToolbox frameworks.
- **`inspector_protocol_config.json` async list and `kFeatures`:** `shareTab`,
  `share` and `feedback` are removed. Every patch's own entries are kept
  (`answerFileDialog`, `loadUnpackedExtension`, `reloadExtension`, the
  context-cookie and `contextFetch` commands, `getContextStorage`,
  `setContextStorage`, `fileDialogs`, `extensions`, `contexts`,
  `context-storage`).
- **`squishy_shell/inspector_replay_bridge.cc` (macOS only)** read the
  feedback patches' `RecentEvents` (console errors, timeline) and
  `ReplayRecorder`. That dead code is gone:
  - `replay.getRecent` stays as a stub that returns
    `{events: [{type: "replay", state: "unavailable"}]}`. That is the
    no-recorder answer notes/07 already defines; `browser/shell`'s element picker
    still calls it and handles it.
  - `inspector` picks return `consoleErrors: []`.
- **`executor_browser_main_extra_parts.cc` (macOS only):**
  `agent-file-dialogs` calls `base::CommandLine` but got its include from the
  dropped `agent-server-supervisor`. The include is now added in
  `agent-file-dialogs`.
- **`context-partition`:** the session-restore and live-tab-context includes
  and deps sat next to `agents-session-restore`'s `agent_registry` lines. The
  context-partition lines are kept on their own.

Then the four changes `main` made to the Helium-era `squishy-shell` and
`squishy-sync` patches after the rebase were ported, and the two patches
were split into `src/` and their hooks:

- `59eaabf`: one shell `SiteInstance` for Layer 0, Layer 2 and `/chrome/*`, a
  warm pool of two `/chrome/*` titlebars, and full-frame z-ordered panes
  (`contentInsets`, `windowId`, `PaneTabChanged`, `PaneDragDelta.windowId`).
- `3a62be6`: OS Mode windows cover the notch band (`allowsFrameOverMenuBar`).
  Its private LaunchServices rename (`_LSSetApplicationInformationItem`) is
  not ported: `malleable-branding.patch` already names the bundle
  `Executor Browse`.
- `f39dc29`: `page_eval` (`browser_eval` and `browser_snapshot` over
  `/v1/sync`).
- `da7928c`: `indexeddb_sync` and its IndexedDB hooks.
