# SquishyShell: a web shell over a real browser window

Status: the shell's sources are `src/chrome/browser/ui/views/squishy_shell/`;
`patches/squishy-shell.patch` holds its hooks into Chromium's own files
(see [../README.md](../README.md)). It was first compiled, linked and run on
the build Mac on Chromium 156.0.8078.47 + Helium 0.20.1
(`is_component_build=true`) on 2026-12-13; the stack is now vanilla
156.0.8078.47. The protocol is
[browser/shell-protocol](../../shell-protocol/src/protocol.ts);
§5 there records the choices the native side made.

## Shape

- `//chrome/browser/ui/views/squishy_shell:hooks` is the seam stock code
  calls: `BrowserView` (creation, layout, stock-chrome predicates,
  `NonClientHitTest`, tab attach guards), `BrowserWebContentsDelegate`
  (keyboard, context menus, JS dialogs, new windows), the permission prompt
  factory and `DevtoolsUIController`. It depends on nothing of the browser.
- `//chrome/browser/ui/views/squishy_shell:squishy_shell` (macOS and Linux) is the
  shell: `SquishyShellHost` per normal window, `ShellHostView` (Layer 0,
  `PaneContainer`s, Layer 2), the DevTools-backed bridge (`ShellBridge`) and
  one module per protocol area. `SquishyShellMainExtraParts` registers the
  factory and the Malleable menu.
- content/views get one new API: `NativeViewHost::SetNativeViewMouseHitTestRects`
  → `ViewsHostableView::ViewsHostableSetMouseHitTestRects` →
  `WebContentsNSView.SetMouseHitTestRects` (mojom) →
  `WebContentsViewCocoa -hitTest:`. Layer 2 needs it: on macOS AppKit hands mouse events to the
  topmost web contents NSView whatever views targeting says.
- While the shell is on, the stock tab strip, toolbar and bookmarks bar report
  invisible, other stock children are hidden, and the child holding the stock
  contents views stays views-visible (the stock layout CHECKs it) at layer
  opacity 0 with no WebContents attached.

## Installed shell and background hosting

The browser loads `resources/shell/` next to the Linux executable or
`Contents/Resources/shell/` on macOS. Release packaging authenticates these
files. The development switch `--malleable-shell-bundled-dir` explicitly
replaces that root for testing.

`ShellAssets` registers the secure standard `squishy-shell` scheme: the
stock build at `squishy-shell://app/` and a developer override at
`squishy-shell://override/`. Browser-owned main frames receive navigation
factories pinned to their selected origin. Subresources and workers must
match the initiating origin. File reads walk directory descriptors without
following symlinks. Stock and override builds have separate origins and share
preferences through the native bridge.

`SquishyHostController` runs the bundled Rust `sq` daemon as the browser's
sidecar (`sq serve --sidecar`), including in headless mode:

- Before the browser's threads start it picks the daemon's data directory
  (`--squishy-data-dir`, `$SQ_DATA_DIR`, else `<user data>/squishy`) and
  loopback port (`--squishy-sidecar-port`, `$SQ_PORT`, else 7520). It points
  the sync client at `ws://127.0.0.1:<port>/v1/client/ws`.
- The browser keeps the bearer token in `<data dir>/control.token` (0600).
  A manually linked extension derives its local encryption key from that
  token and the Identity ID, so both browser and sidecar restarts reuse it.
  At startup the browser accepts only an owner-controlled regular file with
  one link and 32 bytes encoded as unpadded base64url. It replaces a missing,
  unreadable, linked or malformed token with a fresh one. Losing the original
  token leaves the old extension records locked. The browser passes only
  the file path to `sq`, which reads the token and leaves the file in place.
- The binary is `--squishy-sidecar-path`, `$SQ_BIN`, else the `sq` shipped
  with the browser. A build without one (or `--squishy-no-sidecar`) runs
  without a sidecar.
- A crashed daemon restarts with backoff from 1 to 30 seconds. On exit the
  browser sends SIGTERM, then SIGKILL after 3 seconds.
- Settings RPCs (`hosting.*`, `agentAccess.*`, `vaults.*`, `conflicts.*`)
  are validated and proxied to the daemon's `/v1` API with the bearer token
  (`sidecar::Translate()`). Replies are filtered to the shell protocol's
  fields (`sidecar::PublicReply()`).

Pairing uses iroh: `hosting.pair` returns an `sq-pair:` code, and
`hosting.connect` forwards only that code. There is no LAN host address.

Hosting defaults off. When it is on, the browser holds browser and profile
keepalives, so peers and agents keep reaching the device with no windows
open. `hosting.stop` releases them for the session. The daemon owns the
hosting role. The browser mirrors the daemon's role into
`squishy-host-config.json` (`hostEnabled`), which seeds it at the next
startup ahead of the config's `hostEnabled`.

Sync carries session cookies, localStorage, IndexedDB, bookmarks, history
and Space labels and colors (`ContextMetadata`). Open tabs, active tabs and
window layouts stay local. Reconnection uses the existing revision handshake
and exponential backoff capped at 30 seconds.

`squishy_host_unittests` covers the sidecar's launch, configuration and API
mapping; `squishy_sync_unittests` covers the sync client's protocol.

## Verification (build Mac, 2026-12-13, Helium-era tree)

This is the record of the macOS runs on the Helium-era tree. The vanilla stack
is verified as [../README.md](../README.md) "Verification" describes; on a Mac,
rerun the live smoke below.

- Phase 1: the Mac tree was the series at executor-browser `ef57fdf4` (all 62
  of its executor patches reverse-apply at `-F0`); the 76 executor patches of
  this series were installed on top (101 files changed, 22 added) and
  `chrome` built: `Build Succeeded: 56799 steps`, so `context-partition.patch`
  and the `feedback-*` patches compile and link on macOS as they are.
- `chrome` with this patch: `Build Succeeded`, no errors, no warnings in the
  touched files.
- `tools/dry-run-patch.sh squishy-shell.patch` against the series
  state of the 26 touched existing files: applies with no fuzz, offsets or
  rejects; the patched files are byte-identical to the tree that was built.
- Live smoke (`--malleable-shell=http://127.0.0.1:<port>`, throwaway
  `--user-data-dir`), 3+ consecutive clean runs, no crash or CHECK:
  - `window.__malleableShell` exists at the first script of Layer 0, Layer 2
    and titlebars (first load, a second shell window, and after the recovery
    reload); tab pages and a cross-origin iframe in the shell get neither the
    API nor the binding.
  - Every method of notes/07 §3 answered; errors are reported as rejections
    (bad contextId, a tab not in the window, an unknown method).
  - Contexts: a `contextId` tab's cookie is invisible to a default tab.
  - Layers, as hit-tested by the browser (`Executor.dispatchMouseEvent`): a
    pane point reaches the tab with `overlayRects: []`, the overlay inside an
    overlay rect, Layer 0 outside panes, and Layer 0's
    `-webkit-app-region: drag` bar is the window caption.
  - Composited captures (`Executor.screenshot`): rounded, shadowed panes with
    their titlebar inside the pane layer, DevTools docked in the pane, and
    stock chrome back after `window.toggleStockChrome`.
  - Events seen: TabsChanged, TabUpdated, TabClosed, FindResult,
    NewWindowRequested, ContextMenuRequested, DialogRequested/DialogClosed,
    PermissionRequested, NotificationCreated, ExtensionUpdated, MediaUpdated,
    WindowStateChanged, Accelerator. `contextMenu.runAction`,
    `dialog.respond` (the page's `confirm()` returned true) and
    `permissions.respond` (geolocation denied, `PERMISSION_DENIED` in the
    page) act on the page.
  - Recovery: `Cmd+Alt+Shift+R` typed into a tab reloads the shell.

## Not verified by machine

- Real pointer input through the NSView `-hitTest:` path (the test host may
  not post CGEvents); views-level targeting, which picks the NSView, was.
- `SwipeGesture`, `PaneDragDelta`, vibrancy and traffic-light placement need
  a trackpad, a mouse drag or the person's eyes (window captures leave out
  AppKit's traffic lights and `NSVisualEffectView`); their calls succeed.
- `MediaUpdated` with a playing session and `downloads.action` (no audio, no
  download in the smoke); the extension popup opens but is its own widget.
- Notifications: the test profile denies `Notification.requestPermission()`
  without a prompt, so `NotificationCreated` was checked after
  `Browser.grantPermissions`.

## OS Mode, traffic lights, window ids (2026-12-14)

- `window.setOsMode({enabled})` / `--malleable-os-mode`: the window fills its
  screen's whole `frame` (menu bar strip and camera housing included), is not
  movable, hides its traffic lights, and while it (or a bubble or sheet of
  it) is key the app sets `NSApplicationPresentationHideMenuBar |
HideDock`; AppKit shows both again for other apps. Leaving, stock chrome
  (`toggleStockChrome`) or closing the window restores the frame, the menu
  bar and the Dock. A request made while the shell UI is on survives a stock
  chrome round trip. `window.setBounds` and `window.zoom` refuse in OS Mode.
  The recovery is Malleable ▸ Toggle OS Mode (⌥⇧⌘M), whose key equivalent
  works with the menu bar hidden.
- `WindowState` adds `osMode`, `safeAreaTop`, `notchLeft` / `notchRight`
  (the menu bar strip either side of the camera housing, window coordinates;
  absent without a housing) and `trafficLights: {visible, bounds}` (what
  AppKit shows now). Screen changes emit `WindowStateChanged`.
- Traffic lights: AppKit lays the titlebar out again after a resize or frame
  change later than any window notification or deferred block (it put the
  buttons back at its own spot, here mostly above the window's top edge), and
  the stock frame view faded them with the hidden toolbar
  (`SetCaptionButtonsOpacity`). `TrafficLights` now re-applies on the
  titlebar views' own frame changes and after the layout pass, forces alpha
  (and macOS 27's reveal amount) back to 1, keeps the titlebar above the
  content view, and the frame view leaves the buttons to the shell while it
  is on.
- Layer 0 and Layer 2 load with `?win=<windowId>`; `shellUrl` never carries
  one.
- The app menu reads Malleable (title and About / Hide / Quit items). The
  menu bar draws the app menu's bold title from LaunchServices' display name,
  not from `NSMenuItem.title`, so the shell also sets that name
  (`_LSSetApplicationInformationItem` with `_kLSDisplayNameKey`, private,
  resolved with `dlsym`; it is a no-op if they are gone): the menu bar, the
  app switcher and the Dock say Malleable.
- Verified on the build Mac (headless, throwaway profile, `out/OsMode`):
  34/34 checks of the above plus pane layout, `tabs.move`, `focus: false`
  and `IDC_NEW_TAB` interception, twice; 4/4 with `--malleable-os-mode`. Not
  verified by machine: the presentation options and the app menu title
  (headless has no key window or visible menu bar).

## OS Mode on a notched display (2026-12-14)

- AppKit kept an OS Mode window below the camera housing: on a notched
  MacBook Pro `setFrame:screen.frame` came back 32 DIP down (bounds
  `0,32 1728x1085`, `notchLeft`/`notchRight` at `y = -32`), from
  `-[NSWindow constrainFrameRect:toScreen:]` and AppKit's screen layout
  adjustment (`_setFrame:fromAdjustmentToScreen:...`), which apply even
  while the menu bar is hidden. `NativeWidgetMacNSWindow` gains
  `allowsFrameOverMenuBar`: while set, it returns the requested frame
  unconstrained and skips the adjustment. OS Mode sets it before taking the
  screen's frame and clears it before restoring the saved one (and when it
  goes away still on).
- Layer 0's `Stage` bus message carries `top`, the OS top bar's height (0
  without one), and Layer 2's notice stack sits that far lower, so the
  frameless hint no longer covers the top bar's clock.
- Verified in the real GUI session of the build Mac (`out/OsModeNext`,
  throwaway profile, `--use-mock-keychain`, the branch's shell; lid closed,
  so pixels are `Executor.screenshot` composites, window frames from
  `CGWindowListCopyWindowInfo`):
  - OS Mode on: bounds `0,0 1728x1117` (the CG window frame too),
    `safeAreaTop` 32, `notchLeft` `{0,0,771,32}`, `notchRight`
    `{956,0,772,32}` (`auxiliaryTopLeftArea` / `auxiliaryTopRightArea` are
    `(0,1085,771,32)` / `(956,1085,772,32)` in screen coordinates); the
    system menu bar window moves off screen (`y = -33`) and the Dock's is
    off screen; the top bar draws at y 0-32 either side of the housing.
    The unfixed `out/OsMode` on the same run: `0,32 1728x1085`, notches at
    `y = -32`.
  - OS Mode off: the saved frame comes back exactly (maximized
    `0,34 1728x1083`, and a floating `200,120 1100x760` over three on/off
    cycles), the menu bar window is back at `y = 0`, the traffic lights are
    visible at `14,14 60x14`.
  - The frontmost app's `localizedName` is Malleable (the unfixed build:
    Executor Browser).
  - Normal maximized window, a floating window over it with its own
    `contentInsets` sidebar, frameless mode (reveal handle, hint toast,
    restore by clicking the handle through `Input.dispatchMouseEvent` on the
    overlay the browser hit-tests) look right in the composites.
- A freshly linked build is a new code identity to the Keychain: the first
  launch on the real profile asks for "Executor Browser Safe Storage", and
  every request (navigations included) waits on that prompt until it is
  answered.

## One shell renderer, warm titlebars, Desktop windows (2026-12-14)

- Every shell page of a window (Layer 0, Layer 2, every titlebar) is created
  on one `content::SiteInstance` the host makes for `shellUrl`
  (`SiteInstance::CreateForURL`), so they share one renderer process and V8
  isolate (and one BrowsingInstance). Before: one renderer per page (5 for
  Layer 0 + Layer 2 + 3 titlebars); after: 1. A crash of that renderer takes
  every shell page of the window down together; the recovery rail
  (`Cmd+Alt+Shift+R`, `window.reloadShell`) is unchanged.
- A pool of up to 2 warm titlebar `ShellWebContents` (about:blank on the
  shared SiteInstance, bridge installed); a pane with `chromeUrl` takes one
  (or makes one when it is empty) and navigates it. Since 2026-12-15 the
  pool is lazy: it fills (one per task, once Layer 0's bridge is ready) only
  after the window's first take, so a window whose shell lays out no
  `chromeUrl` pane makes no titlebar at all. The pool is emptied
  for stock chrome and when the window closes; a pane's titlebar is
  destroyed with its pane, never returned to the pool.
- `PaneLayout` gains two optional fields; without them nothing changes:
  - `contentInsets?: {top, left, right, bottom}` (each optional, default 0,
    negative clamps to 0): where the tab's page sits while the pane has a
    titlebar; omitted means `{top: chromeHeight}`. With only `top`, it is a
    `top`-high titlebar. Any `left`, `right` or `bottom` makes the titlebar
    page full-frame: it (and its drag areas) fills the pane behind the
    page, which sits in the inset hole, and has all four corners rounded;
    the page rounds only the pane corners it touches.
  - `windowId?: string` (non-empty): the pane is keyed by the Desktop window,
    not its tab. A new `tabId` for the same `windowId` swaps the page view's
    WebContents (and docked DevTools) in place; the titlebar page is not
    reloaded and gets `PaneTabChanged {tabId, windowId}` (also sent when a
    titlebar page becomes ready, so it never acts on a stale `?tabId=`). Its
    URL carries `?tabId=<first tab>&windowId=<id>`; titlebar URL changes
    that differ only in `tabId` do not navigate. Tabs may trade windows in
    one layout. When the shown tab closes or leaves the window, the pane
    lets go of it (`PaneTabChanged {windowId}` without `tabId`) and keeps its
    titlebar; a layout still naming the gone tab keeps the window's pane
    (skipped, not dropped). A `windowId` listed twice rejects the layout.
    `PaneDragDelta` carries `windowId` for such panes.
- Verified on the build Mac (headless, throwaway profile, `out/OsMode`,
  hit-tested with `Executor.dispatchMouseEvent` and `Executor.getViewTree`;
  headless window captures leave panes out, so pixels were not checked):
  45/45 checks twice and 46/46 with `--malleable-os-mode`, covering the
  single renderer (via `chrome://process-internals`), pool fill and refill
  to 2, the bridge at a pooled titlebar's first script, full-frame geometry
  (titlebar 500×360 behind the page at 220,40 280×320), z-order of
  overlapping Desktop windows before and after a zIndex swap, A→B→A tab
  swaps with the same titlebar document, tabs trading windows, closing the
  shown tab, and the earlier pane, layer, tabs, OS Mode and recovery
  checks.
- Not yet in notes/07 or `packages/shell` (`PaneLayout`, `PaneTabChanged`).

## Deliberate trust decisions

The shell origin is the person's own browser UI (they chose it with the
switch), so its CDP sessions are private Executor clients, may read/write
local files, and their key events may run browser shortcuts. The powerful
parts of the protocol are opt-in capabilities
(`--malleable-shell-capabilities`, [../README.md](../README.md) "Shell
capabilities and guards"); without `permissions` and `dialogs`, Chromium's own
permission bubbles and JavaScript dialogs ask. `tabs.create` and
`tabs.navigate` never load `javascript:` URLs. `replay.getRecent` answers
`unavailable`: the vanilla stack has no feedback recorder.
`tabs.openDevTools` sets the DevTools dock preference the way DevTools' own
dock menu does.

## Dogfood fixes: loading, Layer 2, context menus, fullscreen (2026-12-14)

- Loading: `TabSnapshot.loading` is `WebContents::ShouldShowLoadingUI()`, as
  the stock tab strip's throbber, not `IsLoading()`, which stays true while a
  single-page app's subframes or background fetches load (x.com spun
  forever). `loadProgress` is `1` when not loading. A `WebContentsObserver`
  per tab in the strip (`DidStartLoading`, `DidStopLoading`,
  `LoadProgressChanged`) sends `TabUpdated` through the batched flush, so
  the state clears as soon as loading stops.
- Layer 2 is hidden (`views::View::SetVisible(false)`) while the union of
  overlay rects is empty and during tab fullscreen, so the window composites
  without a full-window transparent layer over the panes (macOS could not
  promote the page's layers to direct display; the GPU process spent ~30% on
  scroll). On macOS a web contents is an NSView with its own CALayer tree,
  not a `ui::Layer`: hiding the views layer would not take it out of
  compositing; hiding the view does (`NativeViewHostMac::HideWidget` ->
  `ViewsHostableSetVisible(false)` -> `-setHidden:`). That also makes the
  WebContents `HIDDEN` (`-updateWebContentsVisibility`), which would stop
  `requestAnimationFrame`, and so the layout flush that sends the overlay
  rects that show Layer 2 again: Cmd+K would never appear. Layer 2 therefore
  holds a hidden capturer (`IncrementCapturerCount(stay_hidden=true,
stay_awake=true)`), Chromium's own mechanism for hidden pages that must keep
  rendering: the page is `kHiddenButPainting` (Blink's page scheduler counts
  it visible, so timers and rAF run; `document.visibilityState` is
  `hidden`), events and BroadcastChannel messages arrive as before, and its
  first frame is ready when it shows. If Layer 2 had the focus when its last
  rect went, the focus goes to the active tab.
- Context menus: `context-menu` joins the capabilities (as
  `packages/config`). Without it (the default) every tab gets Chromium's
  native menu (image and link items, spellcheck, extension items, Inspect)
  and `contextMenu.runAction` fails with the capability error; with it the
  shell gets `ContextMenuRequested` as before. Agent tabs always keep the
  native menu.
- Tab fullscreen (HTML5 video, `requestFullscreen()`): the host subscribes to
  the window's `FullscreenController` (`RegisterOnFullscreenStateChanged`),
  not `BrowserView::FullscreenStateChanged()`, because browser <-> tab
  fullscreen inside an already fullscreen window changes no window state and
  only the controller reports it. The controller exists only after
  `BrowserWindowFeatures::InitPostWindowConstruction()`, after the shell, so
  the host subscribes on its first task or layout. While
  `IsWindowFullscreenForTabOrPending()` (and not a screen-captured tab's
  fullscreen within the tab), the tab's pane fills the view with no radius,
  shadow, titlebar or insets; Layer 0, Layer 2 and the other panes hide. The
  shell's `setLayout` calls are kept and applied when fullscreen ends.
  `WindowState.tabFullscreen` reports it, with `WindowStateChanged` on each
  change. `Escape` reaches the browser's exclusive access manager before the
  shell's keyboard hook, and the shell's shortcuts never take it during tab
  fullscreen.
- macOS window fullscreen (green button, Ctrl+Cmd+F): stock immersive
  fullscreen gives AppKit a toolbar strip for the stock top chrome (the
  "Always Show Toolbar in Full Screen" style, or the autohide reveal), which
  the shell hides: it showed as black bands at the top and bottom. With the
  shell UI on, `BrowserFrameViewMac::UpdateFullscreenTopUI()` picks the
  content fullscreen style (`TOOLBAR_NONE`), as a fullscreen video does, so
  the shell fills the screen; toggling stock chrome while fullscreen picks
  the style again. AppKit still reveals the menu bar and titlebar at the top
  edge. `TrafficLights` used to leave the buttons hidden when the shell or
  OS Mode had hidden them, so that reveal had no green button and the window
  could not leave fullscreen: from `NSWindowWillEnterFullScreenNotification`
  until exit the buttons are shown and AppKit lays them out; exiting applies
  the shell's state again. `IDC_FULLSCREEN` is not a shell command, so
  Ctrl+Cmd+F always reaches stock chrome. OS Mode already hands the
  presentation options to AppKit on `WillEnterFullScreen` and does not touch
  the frame while fullscreen.
- Not verified on a Mac yet: everything above compiles (Linux
  `-fsyntax-only` of the `.cc` files; the `.mm` changes need the macOS SDK)
  and the patch applies at `-F0`; the live checks are Cmd+K latency with
  Layer 2 hidden, x.com's throbber, a YouTube fullscreen round trip with
  Escape, and green-button fullscreen in and out, with OS Mode on and off.

## Omnibox: instant answers, streamed suggestions, favicons (2026-12-14)

- `autocomplete.query` used to wait for `AutocompleteController::done()`, up
  to 600 ms, before answering, so every keystroke in the shell's omnibox
  waited on the network. `AutocompleteController::Start()` publishes the
  synchronous pass (history URL and quick, bookmarks, shortcuts, open tabs,
  keywords, the what-you-typed match and inline autocompletion) before it
  returns: that update type is flushed, not debounced. The RPC now answers
  right after `Start()` with `{ queryId, input, matches, done }`.
- Every later `OnResultChanged` for the active query (search suggestions,
  the last async pass) posts one coalesced `AutocompleteUpdated` with the
  same shape. `OnResultChanged` inside `Start()` is skipped, since the answer
  carries it; a newer query or `autocomplete.stop` cancels a queued update.
- Site matches (not a search type, `http(s)`) carry `faviconDataUrl`, read
  with `FaviconService::GetFaviconImageForPageURL` (the profile's favicon
  database, as the stock omnibox) and PNG-encoded with `PngDataUrl`, as tab
  favicons. A 256-entry LRU keyed by page URL attaches known icons in the
  answer itself; a miss starts one read per URL on a `CancelableTaskTracker`
  (cancelled by `autocomplete.stop` and destruction) and the icon arrives in
  an `AutocompleteUpdated` if the URL is still in the result. Misses are not
  cached, so a site visited later gets its icon.
- The input stays `metrics::OmniboxEventProto::OTHER`: a typed query on a
  page that is not the NTP, which runs every default provider and allows
  inline autocompletion; the NTP classifications are for zero-suggest.
- Verified on Linux (`out/Default`, headless): the RPC answers in 0.6-2.1 ms
  cold and warm (was up to 600 ms); after a typed visit to a local page with
  a favicon, `ex` returns its `history-url` match with
  `allowedToBeDefaultMatch`, `inlineAutocompletion` and a
  `data:image/png;base64,` favicon, first through `AutocompleteUpdated`,
  then in the answer from the cache; a bookmark-title match carries its
  favicon; no `AutocompleteUpdated` after `autocomplete.stop`.
  `e2e-shell-linux.mjs` 66/66.

## One focus owner, tab strip revisions, atomic close, bubble anchor, `debug.state` (2026-12-14)

- Stock `BrowserView::OnActiveTabChanged` treated every tab switch in a shell
  window as a change of the stock contents view (the shell leaves it empty),
  so it cleared the window's focus and restored the new tab's stored focus on
  every switch (always on macOS, where it skips the `IsActive()` check). The
  hook now leaves the focus alone while the shell UI is on: no
  `StoreFocus()`, `ClearFocus()`, `RestoreFocus()`, nor a restore on the next
  activation of an inactive window.
- `SquishyShellHost` declares one focus target: Layer 0 (`base`), Layer 2
  (`overlay`) or a tab's page (`tab` + `TabHandle`). Only these declare it:
  - `shell.focusLayer {layer}`: that layer, focused now (idempotent); Layer 2
    takes it once it shows (its first overlay rect).
  - `tabs.focus {tabId, focus?}`: activates; unless `focus: false`, the tab.
  - `tabs.create {focusTarget?: "base" | "overlay" | "tab" | "none"}`. Without
    it, an active tab is `"tab"`, or `"base"` with `focus: false` (the older
    form); a background tab leaves the focus alone. `"tab"` needs
    `active: true`. The previous `RestoreFocus(focused_before)`, the posted
    second restore and `PinFocus` are gone: `focus: false` focuses Layer 0,
    never whichever pane happened to have the focus.
  - `shell.setLayout` with `focusTarget?`: `{kind: "base"}`,
    `{kind: "overlay"}` or `{kind: "tab", tabId}`, applied after the panes
    (a tab target is activated first); a bad target rejects the whole
    layout.
  - The person's pointer press in a pane's page (mouse down or touch start
    through `WebContentsObserver::DidGetUserInteraction`, any frame of the
    page, macOS and Aura alike; CDP input carries
    `WebInputEvent::kFromDebugger` and never counts): that tab, and a posted
    `ActivateTabAt`.
  - An activation the shell did not make (a link opening a foreground tab, a
    closing tab's successor, Chromium's tab commands) moves a `tab` target to
    the new active tab, as stock Chromium moves the focus. A `base` target
    moves only to a tab just inserted active with a page to show (not
    `about:blank` or the New Tab page): a link another app opens (Linux: a
    second `chrome <url>` handed over by the ProcessSingleton; macOS:
    `kAEGetURL`) while the person left the focus in the shell's omnibox. Before,
    that tab became active with Layer 0 still focused. An `overlay` target
    stays. Layer 2 hiding with an `overlay` target makes the active tab the
    target (Cmd+K closed).
- The `OnDidChangeFocus` -> `ActivateTabAt` loop is gone: a programmatic
  focus change never activates a tab. `EnsureFocus()` (after a layout, a pane
  removal, a window activation) gives the declared target the focus while it
  has not had it since it was declared, or when no visible view has it; a tab
  whose pane is not laid out yet waits for it, otherwise Layer 0 holds the
  focus.
- A link another app opens goes into the last active normal window, the
  shell's, as a new foreground tab (`StartupBrowserCreator`), and the window
  is activated. Verified on Linux, headful Ozone (`e2e-shell-linux.mjs` §8):
  the second `chrome <url>` exits 0, one `TabsChanged` with a grown revision
  reports the new tab active, the `base` target becomes that tab, and once the
  shell lays it out its page has the focus in the active window.
- `bookmarks.update {id, title?, url?, parentId?, index?}` (notes/07 §3):
  `BookmarkModel::SetTitle`, `SetURL` and `Move`, after every parameter is
  checked, so a refused call changes nothing. It refuses what
  `chrome.bookmarks.update`/`move` refuse (permanent and managed nodes, a
  folder into itself or below itself, an index past the end) and, as
  `tabs.create` does, `javascript:` URLs; `bookmarks.create` now refuses
  those too.
- `TabsChanged {tabs, revision}` and `TabUpdated {tab, revision}`: `revision`
  is the window's tab strip revision, which grows with every change of the
  strip (insert, remove, move, replace, activation, selection, pinning).
  `tabs.create`, `tabs.close`, `tabs.focus`, `tabs.move`, `tabs.duplicate`,
  `tabs.setPinned`, `tabs.moveToContext`, `tabs.attach`, `tabs.detach` and a
  `shell.setLayout` that activates a tab send the changed strips'
  `TabsChanged` before they answer (the answer and the events share one
  DevTools session, in order): the caller's Promise resolves after the shell
  saw the result.
- `tabs.close {tabId, nextTabId?}`: `nextTabId` (another tab of the same
  window) is activated before `tabId` closes, in the same task: one
  `TabsChanged`, no Chromium pick in between. A page with beforeunload or
  unload handlers may stay open (the person can cancel), so its successor is
  not activated ahead of it.
- A pane that lets go of its tab (`DetachTab()`, a `windowId` pane whose tab
  closed or moved) hides its `ContentsWebView`, whose solid
  `kColorWebContentsBackground` layer (#343434 in dark mode) showed until the
  shell's next `shell.setLayout` (the `Cmd+W` flash). Focus inside it is
  cleared first (hiding a focused view advances the focus to whatever comes
  next) and goes to the declared target.
- Native bubbles: Chromium anchors permission, page info, chooser and file
  system bubbles through `bubble_anchor_util::GetPageInfoAnchorConfiguration()`
  (the location bar, else the app menu button, else the window's corner +
  40 DIP: over the traffic lights and the sidebar), and password and
  autofill bubbles through `ToolbarView::GetBubbleAnchor()` (else the hidden
  top container). Both now ask `squishy_shell::GetBubbleAnchorView()` first:
  a 1x1 view of the shell (no input, never focused) at the active tab's page
  top-left + (12, 0) (below a pane's titlebar), or at (220, 40) while the
  active tab has no shown pane. It moves with layouts and activations, and
  bubbles anchored to a view follow it.
- `debug.state` (read-only, ungated): `revision`, `activeTabId`, `tabIds`,
  `visiblePanes` (every laid-out pane: `tabId?`, `windowId?`, `bounds`,
  `visible`, `contentsVisible`), `focusedView` (`base`, `overlay`, `tab`,
  `other` (a titlebar, docked DevTools), `none`), `focusedTabId`,
  `declaredFocusTarget`, `declaredFocusTabId`, `focusApplyPending`,
  `windowActive`, `overlayVisible`, `overlayRectCount`, `shellUiActive`,
  `tabFullscreen`, `bubbleAnchorRect` (DIPs in `shell.setLayout`'s
  coordinates: the shell's root view, which fills the window's client area)
  and `bubbleAnchorScreenRect` (screen DIPs).
- Verified on Linux (`out/Default`): `e2e-shell-linux.mjs` (headless) adds 25
  checks of the above through `debug.state` and Layer 0's own event log;
  `e2e-shell-x11.mjs` (Xvfb, real XTEST presses) adds pointer activation both
  ways, the anchor's screen rect, and a stock permission bubble
  (`getScreenDetails()`) whose pixels show at the active pane's page and not
  at the window's corner. Not yet verified on a Mac: the same checks with
  AppKit first-responder changes and `acceptsFirstMouse` clicks into an
  inactive window.

## A profile whose last session crashed (2026-12-14)

- A profile with `"exit_type": "Crashed"` in `Default/Preferences` made
  every start abort. When the window's first tab is added,
  `StartupInfoBarObserver` shows the "Restore pages?" bubble
  (`SessionCrashedBubble::ShowIfNotOffTheRecordProfile()`), which anchors to
  `AppMenuButton::GetAnchor()`. The shell hides the toolbar, so the button
  is not drawn, and Chromium's fallback popup anchor is not registered either:
  `CHECK(element)` failed (`app_menu_button.cc`) and the browser aborted. The
  exit type stayed `Crashed`, so the next start aborted the same way.
- A shell window shows no "Restore pages?" bubble: the shell restores its
  workspaces itself. The hook acknowledges the crash as closing the bubble
  would, with an `ExitTypeService` crashed lock released at once. Session
  saving resumes, and the next exit is recorded as clean (or `SessionEnded`),
  so the profile is not reported crashed on later starts. Skipping the bubble
  without the acknowledgement would have kept the profile `Crashed` and
  session saving off until a second browser window opened.
- `AppMenuButton::GetAnchor()`: while the button is not drawn, a window with
  an active shell returns `squishy_shell::GetBubbleAnchorView()`, as
  `bubble_anchor_util` and `ToolbarView::GetBubbleAnchor()` do. Any other
  bubble anchored to the app menu (update, extensions, downloads) points at
  the active tab's page instead of aborting.
- Verified on Linux (`out/Default`): both modes reproduced the abort before
  the fix (`Check failed: element`, exit 134). With only the `GetAnchor()`
  change, the stock bubble shows on the shell's anchor without aborting.
  `e2e-shell-linux.mjs` section 7 starts headless and headful Ozone browsers
  on a profile whose last session crashed. It checks that Layer 0 boots,
  `debug.state` reports `shellUiActive`, the browser stays alive with no CHECK
  in its log, and after `SIGTERM` the exit type is no longer `Crashed`.

## Docked active pane, full-window Layer 2, shell zoom lock (2026-12-15)

- `shell.setLayout {activePane}` adds one more Layer 1 `PaneContainer`, below
  the shell's own panes, that shows `TabStripModel::GetActiveTab()` inset
  from the window's edges (notes/07 §3.1). `ShellHostView::SyncActivePane()`
  swaps the page, sizes the pane and shows or hides it. It runs in the same
  task as:
  - `SquishyShellHost::OnActiveTabChanged()`, followed there by a pending
    `tab` focus target;
  - `TabsBridge` primary-frame `DidStartNavigation`, `DidRedirectNavigation`
    and `DidFinishNavigation` of the active tab, so `hideOnBlank` follows
    `GetVisibleURL()`;
  - a replaced `WebContents`;
  - every `ShellHostView::Layout()`, which runs on every native resize frame.
    The docked browser needs no `shell.setLayout` after the first. A tab the
    shell lists in `panes` is never in the active pane (one view per
    `WebContents`): `ApplyLayout` detaches it from the active pane before an
    explicit pane takes it. `activePane: null` (or absent) removes the pane, so
    floating, split and multi-pane layouts behave exactly as before.
    `FindPane`, `FindPaneForContents`, `panes()`, `RemovePane`,
    `RemoveAllPanes`, tab fullscreen, DevTools docking and the bubble anchor
    include it.
- `overlayFullWindow`: one host-level boolean, changed only when a call from
  either layer includes the key. Layer 0 can open the single-layer omnibox
  in one call, and Layer 2 can close itself in one call, without the other
  layer's stale value. `OverlayHitTest` then takes every point (views
  targeter `true`, the native view's hit test reset to normal). Layer 2's
  visibility uses the same `SetVisible` path as `overlayRects`, and
  `IncrementCapturerCount(stay_hidden)` keeps it painting while hidden. No
  new layer is created or destroyed, so the flip adds no compositor work on
  Aura or AppKit.
- Shell zoom lock (`ShellWebContents`, every role): `PreHandleGestureEvent`
  consumes pinch begin, update and end and double-tap (trackpad pinch on
  macOS and Linux, its synthetic `Ctrl`+wheel to the page, touchscreen pinch,
  smart-magnify). `SetIgnoreZoomGestures(true)`, `ContentsZoomChange` and
  `CanOverscrollContent` complete it: `Ctrl`+wheel never reaches the stock
  zoom, and no overscroll occurs. `RenderFrameCreated` and
  `PrimaryPageChanged` set a `HostZoomMap` temporary zoom level of 0 on the
  primary main frame. Before this, a tab on the shell's own host (for
  example, `http://127.0.0.1:<port>/...`) zoomed to 200% also zoomed Layer 0
  and Layer 2, and the profile's default zoom applied to them as well.
  `IDC_ZOOM_*` was already correct: it acts on the active tab's
  `WebContents`.
- Verified on Linux (`out/Default`, Xvfb, real XTEST input):
  `chromium/tools/e2e-active-pane-x11.mjs` passes all 38 checks. Checks
  cover a synchronous tab switch with focus, the closing tab's successor,
  native resize, `hideOnBlank` both ways, `activePane` combined with `panes`,
  Layer 2 isolation, `activePane: null`, `overlayFullWindow` presses and
  focus return, and zoom lock against a same-host 200% tab, a reload, a
  trackpad pinch, `Ctrl`+wheel and `Ctrl`+=. Disabling the temporary zoom
  level fails the same-host check (the shell went to level 3.8, or 200%).
  Disabling the gesture handling fails the pinch check (Layer 0 at page
  scale 2.5). `e2e-shell-linux.mjs` (130/130) and `e2e-shell-x11.mjs`
  (14/14) still pass. Not yet verified on a Mac: AppKit magnify and
  smart-magnify reach `PreHandleGestureEvent` through
  `RenderWidgetHostViewMac::SendTouchpadZoomEvent` and `SmartMagnifyEvent`
  (read, not run).

## Daily-driver bridges: site info, page indicators, tab and window commands (2026-12-15)

- `siteInfo.*` (`site_info_bridge.cc`, notes/07 §3.3): stock Page Info's
  reads and writes for the shell's site panel. Permissions go through the
  `PermissionSetting` API of `HostContentSettingsMap`, never
  `GetContentSetting`: with `kApproximateGeolocationPermission` the
  geolocation type is `GEOLOCATION_WITH_OPTIONS`, whose value is a
  `GeolocationSetting`, and the `ContentSetting` calls `CHECK` on it.
  `setPermission` writes with `SetNarrowestContentSetting`, as Page Info
  does, so `"default"` removes the rule that decides the setting even when
  it is broader than the origin; a rule from policy or an extension is
  refused rather than silently kept. Leaving `block` also lifts the
  permission's embargo (`PermissionDecisionAutoBlocker`), as Page Info does.
- `siteInfo.clearData` filters by the origin's registrable domain
  (`AddRegisterableDomain`), not `AddOrigin`: the cookie filter of an origin
  filter `DCHECK`s ("Origin-based deletion is not suitable for cookies").
  It answers once `BrowsingDataRemover` reports the removal done.
- The hovered link (`TabTargetUrlChanged`) comes from
  `BrowserWebContentsDelegate::UpdateTargetURL`, a new `WindowShell` hook in
  `squishy-shell.patch`; while the shell is active the stock status bubble
  is skipped. `PageStatusBridge` sends one event per change of a tab's URL.
- `capturingCamera` / `capturingMicrophone` / `capturingScreen` read
  `MediaStreamCaptureIndicator`, whose observer sends `TabUpdated` when
  capture starts or stops. `blockedPopups` is read when a snapshot is made:
  `PopupBlockerTabHelper` notifies nothing per popup, and the per-page
  `PageSpecificContentSettings` observer would have to follow every primary
  page change and back/forward cache entry.
- `window.runCommand` runs an allowlisted `IDC_*` command through
  `chrome::ExecuteCommand`, with `WindowInputBridge::HandleBrowserCommand`
  bypassed so a shell shortcut on the same keys (`Cmd+Shift+R`) does not turn
  the shell's own command back into an `Accelerator`.
- `downloads.action` `retry` resumes when Chromium can, else downloads the
  URL again with its own traffic annotation (`squishy_shell_download_retry`)
  as the stock bubble's Retry does. `DownloadItem.state` keeps its names
  (`inProgress`, `paused`, ...) for `packages/shell`'s decoder.
- Checked against the Chromium 156 tree read-only: each changed or new
  `.cc` (and the patched `browser_web_contents_delegate.cc`) passes
  `clang++ -fsyntax-only` with the `out/Default` flags (`-Werror`, the
  Chromium clang plugin); the patch applies at `-F0` with no offset. Not yet
  verified by machine: a full `ninja chrome`, `gn check`, and the shell e2e
  with these calls.

## Native browser window defaults (2026-12-15)

- Closing the last tab closes a normal shell window, as stock Chromium does
  (`Cmd+W`, `tabs.close`, a page closing itself, a tab moved out with
  `tabs.attach`). `Browser::TabStripEmpty()` (`squishy-shell.patch`) asks
  the new `WindowShell::KeepAliveWhenTabStripEmpty()`, which is true only
  while the shell UI is on and the window is in OS Mode
  (`window.setOsMode`, `--malleable-os-mode`): the desktop stays open empty.
  Before, every window with the shell UI on stayed open empty.
- `Browser::TabStripEmpty()` closes the window through `BrowserView::Close`,
  whose widget teardown is posted, so `TabsBridge::Close` still flushes
  `TabsChanged` and answers on a live host and bridge; the host, its
  bridges and Layer 0 go on a later task, and their posted work holds weak
  pointers.
- The warm titlebar pool is lazy (above): a startup, `Cmd+N`,
  `window.create` or `tabs.detach` window makes 2 fewer hidden
  `WebContents`. A shell loaded from scratch (the fallback, or
  `window.reloadShell` after one) starts lazy again.
- Verified on Linux (`out/Default`): `gn check` of `squishy_shell`,
  `ninja chrome` (no warnings), `syntax-check-mac-only.sh` 40/40, the patch
  at `-F0` with no offset against pristine `browser.cc`, and
  `chromium/tools/e2e-native-browser-defaults.mjs` 11/11 (0 titlebars at
  boot and after `window.create`, 2 after the first `chromeUrl` pane; a
  normal window closes with its last tab from its own Layer 0, from another
  window and through `Target.closeTarget`, with no crash in the log; an OS
  Mode window stays open empty and opens a tab again). `e2e-shell-linux.mjs`
  (130/130, its boot check now expects an empty pool), `e2e-shell-x11.mjs`
  14/14, `e2e-active-pane-x11.mjs` 38/38 and
  `e2e-shell-review-fixes-x11.mjs` 16/16.
