import { Schema as S } from "effect";
import {
  ImportCount,
  ImportInstallStatus,
  ImportKind,
  ImportSource,
  ImportTransfer,
} from "./browser-import.ts";

export * from "./browser-import.ts";

export const Rect = S.Struct({ x: S.Finite, y: S.Finite, width: S.Finite, height: S.Finite });

export type Rect = typeof Rect.Type;

/** How far a pane's page sits inside its bounds on each side, leaving room for its window's chrome. */
export const Insets = S.Struct({ top: S.Finite, left: S.Finite, right: S.Finite, bottom: S.Finite });

export type Insets = typeof Insets.Type;

export const ActivePaneSlot = S.Struct({
  insets: Insets,
  hideOnBlank: S.optional(S.Boolean),
  cornerRadius: S.optional(S.Finite),
  shadow: S.optional(S.Boolean),
  visible: S.optional(S.Boolean),
});

export type ActivePaneSlot = typeof ActivePaneSlot.Type;

export const PaneLayout = S.Struct({
  tabId: S.String,
  bounds: Rect,
  zIndex: S.Finite,
  cornerRadius: S.Finite,
  shadow: S.Boolean,
  visible: S.Boolean,
  chromeUrl: S.optional(S.String),
  /** The chrome page's strip above the page. Hosts that know `contentInsets` use those instead. */
  chromeHeight: S.optional(S.Finite),
  /** Stable identity of a window's active pane. Must be unique across the entire layout. */
  windowId: S.optional(S.String),
  /**
   * Where the page sits inside `bounds`. A host that supports it draws `chromeUrl` over all of
   * `bounds`, under the window's own z-order, and insets the page; other hosts ignore it and draw
   * `chromeHeight` above the page.
   */
  contentInsets: S.optional(Insets),
});

export type PaneLayout = typeof PaneLayout.Type;

export const FocusTarget = S.Union([
  S.Struct({ kind: S.Literal("base") }),
  S.Struct({ kind: S.Literal("overlay") }),
  S.Struct({ kind: S.Literal("tab"), tabId: S.String }),
]);

export const Layout = S.Struct({
  panes: S.Array(PaneLayout),
  activePane: ActivePaneSlot.pipe(S.NullOr, S.optional),
  overlayFullWindow: S.optional(S.Boolean),
  overlayRects: S.Array(Rect),
  focusTarget: S.optional(FocusTarget),
});

export const DebugState = S.Struct({
  revision: S.Finite,
  activeTabId: S.optional(S.String),
  tabIds: S.Array(S.String),
  visiblePanes: S.Array(
    S.Struct({
      tabId: S.String,
      windowId: S.optional(S.String),
      bounds: Rect,
      visible: S.Boolean,
      contentsVisible: S.optional(S.Boolean),
    }),
  ),
  focusedView: S.String,
  focusedTabId: S.optional(S.String),
  declaredFocusTarget: S.optional(S.String),
  declaredFocusTabId: S.optional(S.String),
  activePaneMode: S.optional(S.Boolean),
  overlayFullWindow: S.optional(S.Boolean),
  overlayVisible: S.Boolean,
  overlayRectCount: S.Int,
  shellUiActive: S.Boolean,
  tabFullscreen: S.Boolean,
  bubbleAnchorRect: S.optional(Rect),
});

export type Layout = typeof Layout.Type;

export const TabSnapshot = S.Struct({
  id: S.String,
  windowId: S.String,
  contextId: S.String,
  url: S.String,
  title: S.String,
  favicon: S.optional(S.String),
  loading: S.Boolean,
  loadProgress: S.Finite,
  audible: S.Boolean,
  capturingCamera: S.optional(S.Boolean),
  capturingMicrophone: S.optional(S.Boolean),
  capturingScreen: S.optional(S.Boolean),
  blockedPopups: S.optional(S.Int),
  muted: S.Boolean,
  pinned: S.Boolean,
  discarded: S.Boolean,
  crashed: S.Boolean,
  active: S.Boolean,
  canGoBack: S.Boolean,
  canGoForward: S.Boolean,
  zoomFactor: S.Finite,
  sslState: S.Literals(["secure", "insecure", "neutral", "error"]),
  openerTabId: S.optional(S.String),
  memoryBytes: S.optional(S.Finite),
  /** `0` for a tab an agent opened that has never been in front. */
  lastActiveAt: S.Finite,
  /** An agent opened the tab, or is using one of the person's right now. */
  agent: S.optional(S.Literals(["opened", "borrowed"])),
  /** The tab's position in its window's strip, when the host reports it. */
  index: S.optional(S.Int),
});

export type TabSnapshot = typeof TabSnapshot.Type;

export const DisplayInfo = S.Struct({
  id: S.String,
  bounds: Rect,
  workArea: Rect,
  scaleFactor: S.Finite,
  primary: S.Boolean,
  label: S.optional(S.String),
});

export type DisplayInfo = typeof DisplayInfo.Type;

export const WindowState = S.Struct({
  windowId: S.optional(S.String),
  bounds: Rect,
  fullscreen: S.Boolean,
  incognito: S.optional(S.Boolean),
  /** Whether a tab's element (an HTML5 video) is fullscreen: its pane fills the window, the shell's layers hide. Absent means `false`. */
  tabFullscreen: S.optional(S.Boolean),
  focused: S.Boolean,
  maximized: S.Boolean,
  displays: S.Array(DisplayInfo),
  theme: S.Literals(["dark", "light"]),
  accentColor: S.String,
  /** Whether the window is the whole desktop, as `window.setOsMode` asks. Absent means `false`. */
  osMode: S.optional(S.Boolean),
  /** How much of the top of the window the display keeps for itself, such as the camera housing. */
  safeAreaTop: S.optional(S.Finite),
  /** The usable top strip left of a camera notch, in window coordinates. */
  notchLeft: S.optional(Rect),
  /** The usable top strip right of a camera notch, in window coordinates. */
  notchRight: S.optional(Rect),
  trafficLights: S.optional(S.Struct({ visible: S.Boolean, bounds: Rect })),
  /** True when neither the OS nor the browser frame draws the window buttons. */
  drawWindowControls: S.optional(S.Boolean),
  /** The native tab strip takes ownership of the panes while this is false. */
  shellUiActive: S.optional(S.Boolean),
  /** The shell the window runs now: its own URL, or `--malleable-shell-fallback` after that failed. */
  shellUrl: S.optional(S.String),
  /** `"fallback"` or `"stock"` after the window's own shell failed to load or kept crashing. */
  shellSource: S.optional(S.Literals(["primary", "fallback", "stock", "dev", "bundled", "override"])),
});

export type WindowState = typeof WindowState.Type;

export const WindowSummary = S.Struct({
  shell: S.optional(S.Boolean),
  windowId: S.String,
  bounds: Rect,
  focused: S.Boolean,
  activeTabId: S.optional(S.String),
  tabIds: S.String.pipe(S.Array, S.optional),
});

export type WindowSummary = typeof WindowSummary.Type;

export const AutocompleteMatch = S.Struct({
  contents: S.String,
  description: S.String,
  destinationUrl: S.String,
  type: S.String,
  relevance: S.Finite,
  fillIntoEdit: S.optional(S.String),
  isSearch: S.optional(S.Boolean),
  faviconDataUrl: S.optional(S.String),
  inlineAutocompletion: S.optional(S.String),
  allowedToBeDefaultMatch: S.optional(S.Boolean),
});

export type AutocompleteMatch = typeof AutocompleteMatch.Type;

export const ExtensionInfo = S.Struct({
  id: S.String,
  name: S.String,
  iconDataUrl: S.String,
  enabled: S.Boolean,
  pinned: S.Boolean,
  badgeText: S.String,
  badgeColor: S.String,
  hasPopup: S.Boolean,
  version: S.String,
});

export type ExtensionInfo = typeof ExtensionInfo.Type;

export const DownloadItem = S.Struct({
  id: S.String,
  url: S.String,
  filename: S.String,
  state: S.Literals(["inProgress", "paused", "complete", "cancelled", "interrupted", "removed"]),
  receivedBytes: S.Finite,
  totalBytes: S.Finite,
  paused: S.Boolean,
  canResume: S.optional(S.Boolean),
  dangerType: S.optional(S.String),
  mimeType: S.optional(S.String),
  startTime: S.optional(S.Finite),
  exists: S.optional(S.Boolean),
});

export type DownloadItem = typeof DownloadItem.Type;

export const MediaSessionInfo = S.Struct({
  tabId: S.String,
  title: S.String,
  artist: S.String,
  album: S.String,
  artworkDataUrl: S.String,
  playing: S.Boolean,
});

export type MediaSessionInfo = typeof MediaSessionInfo.Type;

export const HistoryItem = S.Struct({
  url: S.String,
  title: S.String,
  lastVisitTime: S.Finite,
  visitCount: S.Int,
  typedCount: S.optional(S.Int),
  profileIcons: S.optionalKey(S.Boolean),
});

export type HistoryItem = typeof HistoryItem.Type;

export interface BookmarkNode {
  readonly id: string;
  readonly title: string;
  readonly parentId?: string;
  readonly url?: string;
  readonly profileIcons?: boolean;
  readonly children?: ReadonlyArray<BookmarkNode>;
}

export const BookmarkNode: S.Codec<BookmarkNode> = S.Struct({
  id: S.String,
  title: S.String,
  parentId: S.optionalKey(S.String),
  url: S.optionalKey(S.String),
  profileIcons: S.optionalKey(S.Boolean),
  children: S.suspend(() => BookmarkNode).pipe(S.Array, S.optionalKey),
});

export const ClosedTab = S.Struct({
  sessionId: S.String,
  kind: S.optional(S.Literals(["tab", "window", "group", "split"])),
  url: S.optional(S.String),
  title: S.optional(S.String),
  tabCount: S.optional(S.Int),
  closedAt: S.Finite,
  favicon: S.optional(S.String),
  contextId: S.optional(S.String),
});

export type ClosedTab = typeof ClosedTab.Type;

export const ElementPickResult = S.Struct({
  cancelled: S.Boolean,
  selector: S.optional(S.String),
  outerHTML: S.optional(S.String),
  text: S.optional(S.String),
  rect: S.optional(Rect),
  screenshotDataUrl: S.optional(S.String),
  consoleErrors: S.String.pipe(S.Array, S.optional),
});

export type ElementPickResult = typeof ElementPickResult.Type;

export const ReplayResult = S.Struct({ events: S.Array(S.Unknown), clipPath: S.optional(S.String) });

export type ReplayResult = typeof ReplayResult.Type;

export const HistoryEntry = S.Struct({ index: S.Int, url: S.String, title: S.String });

export type HistoryEntry = typeof HistoryEntry.Type;

export const HistoryEntries = S.Struct({ currentIndex: S.Int, entries: S.Array(HistoryEntry) });

export type HistoryEntries = typeof HistoryEntries.Type;

export const Thumbnail = S.Struct({ dataUrl: S.String, width: S.Finite, height: S.Finite });

export type Thumbnail = typeof Thumbnail.Type;

export const TabTarget = S.Struct({ tabId: S.String });

export const ExtensionTarget = S.Struct({ extensionId: S.String });

export const ItemTarget = S.Struct({ id: S.String });

export const CdpDomain = S.Struct({ tabId: S.optional(S.String), domain: S.String });

const spaceFields = { id: S.String, label: S.String, color: S.String };

export const Space = S.Struct({ ...spaceFields, localOnly: S.optionalKey(S.Boolean) });

export type Space = typeof Space.Type;

const spaces = S.Array(Space);

export const UiSource = S.Struct({
  mode: S.Literals(["bundled", "override", "dev"]),
  url: S.String,
  overrideDir: S.optionalKey(S.String),
  bundledAvailable: S.Boolean,
  canRecoverStock: S.Boolean,
});

export type UiSource = typeof UiSource.Type;

const clientKind = S.Literals(["interactive", "headless"]);

export const ConnectedDevice = S.Struct({
  deviceId: S.String,
  role: clientKind,
  online: S.Boolean,
  lastSeenAt: S.optionalKey(S.Finite),
});

/** An encrypted identity boundary. Spaces bind to a vault by context ID. */
export const Vault = S.Struct({
  vaultId: S.String,
  instanceId: S.optionalKey(S.String),
  name: S.String,
  color: S.String,
  createdAt: S.optionalKey(S.Finite),
  isDefault: S.optionalKey(S.Boolean),
  contextIds: S.Array(S.String).pipe(S.optionalKey),
});

export type Vault = typeof Vault.Type;

/** A Space context bound to the identity (vault) that owns its storage and sync. */
export const ContextBinding = S.Struct({
  contextId: S.String,
  vaultId: S.String,
});

export type ContextBinding = typeof ContextBinding.Type;

/** A losing offline site bundle stashed intact until the user restores or dismisses it. */
export const SyncConflict = S.Struct({
  conflictId: S.String,
  vaultId: S.String,
  siteKey: S.String,
  winnerEpoch: S.Finite,
  loserEpoch: S.Finite,
  winnerNodeId: S.optionalKey(S.String),
  loserNodeId: S.optionalKey(S.String),
  deviceName: S.optionalKey(S.String),
  detectedAt: S.optionalKey(S.Finite),
  createdAt: S.optionalKey(S.Finite),
});

export type SyncConflict = typeof SyncConflict.Type;

export const HostingStatus = S.Struct({
  enabled: S.Boolean,
  running: S.Boolean,
  deviceId: S.optionalKey(S.String),
  localBackendRunning: S.optionalKey(S.Boolean),
  mcpPort: S.optionalKey(S.Int.check(S.isBetween({ minimum: 1, maximum: 65535 }))),
  crashes: S.Int,
  lastStartedAt: S.optionalKey(S.Finite),
  transportReady: S.Boolean,
  cookieEncryptionAvailable: S.optionalKey(S.Boolean),
  hostUrl: S.optionalKey(S.String),
  localAddresses: S.String.pipe(S.Array, S.optionalKey),
  repairRequired: S.optionalKey(S.Boolean),
  remoteHost: S.optionalKey(S.String),
  remoteOnline: S.optionalKey(S.Boolean),
  remoteRejected: S.optionalKey(S.Boolean),
  restoreRequired: S.optionalKey(S.Boolean),
  pairingActive: S.optionalKey(S.Boolean),
  pairingCodeId: S.optionalKey(S.String),
  pairingRevision: S.optionalKey(S.String),
  pairedDevices: S.Struct({ deviceId: S.String, address: S.String }).pipe(S.Array, S.optionalKey),
  connectedDevices: S.Array(ConnectedDevice),
  /** This daemon's iroh node identity, reported when P2P hosting is available. */
  nodeId: S.optionalKey(S.String),
  /** Whether the iroh endpoint is online and accepting peer connections. */
  irohOnline: S.optionalKey(S.Boolean),
  /** Identities visible to this device and the Spaces bound to each. */
  vaults: S.Array(Vault).pipe(S.optionalKey),
  /** Sites the person keeps on this device. Google covers YouTube and every country name. */
  localSites: S.optionalKey(S.Struct({ google: S.Boolean, sites: S.Array(S.String) })),
  /** Sites that tied their sign-in to this device, so it cannot sync. */
  boundSites: S.Array(S.String).pipe(S.optionalKey),
});

export type HostingStatus = typeof HostingStatus.Type;

export const AgentClient = S.Struct({
  id: S.String,
  name: S.String,
  kind: clientKind,
  createdAt: S.Finite,
  lastUsedAt: S.optionalKey(S.Finite),
  revokedAt: S.optionalKey(S.Finite),
  /** Present until an approved client finishes exchanging its authorization code. */
  expiresAt: S.optionalKey(S.Finite),
  /** Vault IDs this client may access. Absent means every vault. */
  vaultIds: S.Array(S.String).pipe(S.optionalKey),
  scope: S.Literal("full"),
});

export const AgentRequest = S.Struct({
  requestId: S.String,
  clientName: S.String,
  requestedAt: S.Finite,
  expiresAt: S.optionalKey(S.Finite),
  redirectUri: S.optionalKey(S.String),
  /** Only ["*"] confirms all Identities. Older hosts may omit the requested scope. */
  vaultIds: S.optionalKey(S.Array(S.String)),
});

const clientOffset = S.Natural.check(S.isLessThanOrEqualTo(2_147_483_647));

export const AgentAccess = S.Struct({
  clients: S.Array(AgentClient),
  pending: S.Array(AgentRequest),
  total: S.optionalKey(S.Natural),
  offset: S.optionalKey(clientOffset),
  hasMore: S.optionalKey(S.Boolean),
});

export type AgentAccess = typeof AgentAccess.Type;

export const ShellEvent = S.TaggedUnion({
  ShellPrefsChanged: { prefs: S.Unknown, updatedAt: S.Finite },
  SpacesChanged: { spaces },
  HostingStatusChanged: { status: HostingStatus },
  AgentAccessChanged: { reviewRequestId: S.optionalKey(S.String) },
  TabsChanged: { tabs: S.Array(TabSnapshot), revision: S.optional(S.Finite) },
  AutocompleteUpdated: {
    queryId: S.Finite,
    input: S.String,
    done: S.Boolean,
    matches: S.Array(AutocompleteMatch),
  },
  TabUpdated: { tab: TabSnapshot, revision: S.optional(S.Finite) },
  TabClosed: TabTarget.fields,
  TabTargetUrlChanged: { ...TabTarget.fields, url: S.String },
  FindResult: {
    ...TabTarget.fields,
    activeMatchOrdinal: S.Int,
    numberOfMatches: S.Int,
    finalUpdate: S.Boolean,
  },
  NewWindowRequested: {
    openerTabId: S.optional(S.String),
    url: S.String,
    contextId: S.String,
    disposition: S.Literals(["foreground", "background", "popup", "newWindow"]),
  },
  Accelerator: { ...ItemTarget.fields, accelerator: S.String },
  SwipeGesture: {
    direction: S.Literals(["left", "right", "up", "down"]),
    phase: S.Literals(["begin", "update", "end"]),
    delta: S.Finite,
  },
  ContextMenuRequested: {
    menuId: S.String,
    ...TabTarget.fields,
    x: S.Finite,
    y: S.Finite,
    linkUrl: S.optional(S.String),
    srcUrl: S.optional(S.String),
    selectionText: S.optional(S.String),
    isEditable: S.Boolean,
  },
  PermissionRequested: { requestId: S.String, ...TabTarget.fields, origin: S.String, permission: S.String },
  NotificationCreated: {
    ...ItemTarget.fields,
    tabId: S.optional(S.String),
    origin: S.String,
    title: S.String,
    body: S.String,
    iconDataUrl: S.optional(S.String),
    /** Whether it stays until the person answers it. Older hosts do not say. */
    requireInteraction: S.optional(S.Boolean),
  },
  DownloadUpdated: { download: DownloadItem },
  ExtensionUpdated: { extensions: S.Array(ExtensionInfo) },
  MediaUpdated: { sessions: S.Array(MediaSessionInfo) },
  DialogRequested: {
    dialogId: S.String,
    ...TabTarget.fields,
    kind: S.Literals(["alert", "confirm", "prompt", "beforeunload"]),
    message: S.String,
    defaultPrompt: S.optional(S.String),
  },
  DialogClosed: { dialogId: S.String },
  WindowStateChanged: { state: WindowState },
  CdpEvent: { tabId: S.optional(S.String), method: S.String, params: S.Unknown },
  PaneTabChanged: { windowId: S.String, tabId: S.optional(S.String) },
  PaneDragDelta: {
    ...TabTarget.fields,
    windowId: S.optional(S.String),
    dx: S.Finite,
    dy: S.Finite,
    phase: S.Literals(["start", "move", "end"]),
  },
});

export type ShellEvent = typeof ShellEvent.Type;

const request = <const F extends S.Struct.Fields, A extends S.Top>(fields: F, success: A) => ({
  args: S.Struct(fields),
  success,
});

const action = <const F extends S.Struct.Fields>(fields: F) => request(fields, S.Void);

export const permissionTypes = [
  "camera",
  "microphone",
  "geolocation",
  "notifications",
  "popups",
  "clipboard",
  "sound",
] as const;

export const PermissionSetting = S.Literals(["allow", "block", "ask", "default"]);

export const WindowCommand = S.Literals([
  "newWindow",
  "closeWindow",
  "copyUrl",
  "newIncognitoWindow",
  "print",
  "savePage",
  "viewSource",
  "hardReload",
  "stop",
  "taskManager",
]);

export const SitePermission = S.Struct({
  type: S.Literals(permissionTypes),
  setting: PermissionSetting,
  effective: S.optional(PermissionSetting),
  managed: S.optional(S.Boolean),
  isSet: S.Boolean,
});

export const SiteInfo = S.Struct({
  url: S.String,
  origin: S.String,
  securityState: TabSnapshot.fields.sslState,
  certSubject: S.optional(S.String),
  certIssuer: S.optional(S.String),
  permissions: S.Array(SitePermission),
});

export type SiteInfo = typeof SiteInfo.Type;

const optionalTab = { tabId: S.optional(S.String) };

const site = { ...optionalTab, origin: S.optional(S.String) };

const ok = S.Struct({ ok: S.Boolean });

export const Methods = {
  "browserImport.reviewExtensions": request({ extensionIds: S.Array(S.String) }, S.Boolean),
  "browserImport.installExtension": request({ extensionId: S.String }, ImportInstallStatus),
  "browserImport.list": request({}, S.Array(ImportSource)),
  "browserImport.inspect": request({ id: S.String }, S.Array(ImportCount)),
  "browserImport.run": request({ id: S.String, kinds: S.Array(ImportKind) }, ImportTransfer),
  "shellStorage.loadPrefs": request({}, S.NullOr(S.Unknown)),
  "shellStorage.savePrefs": request({ prefs: S.Unknown }, S.Struct({ ...ok.fields, updatedAt: S.Finite })),
  "spaces.list": request({}, S.Struct({ spaces })),
  "spaces.put": request({ ...spaceFields, seed: S.optionalKey(S.Boolean) }, ok),
  "spaces.delete": request({ id: S.String }, ok),
  "shell.getUiSource": request({}, UiSource),
  "shell.setUiOverride": request({ dir: S.NullOr(S.String) }, ok),
  "shell.resetToStockUi": request({}, ok),
  "hosting.getStatus": request({}, HostingStatus),
  "hosting.setEnabled": request({ enabled: S.Boolean }, ok),
  "hosting.stop": request({}, ok),
  /** A missing field keeps its value. */
  "hosting.setLocalSites": request(
    { google: S.optionalKey(S.Boolean), sites: S.optionalKey(S.Array(S.String)) },
    ok,
  ),
  "hosting.pair": request(
    { vaultIds: S.Array(S.String).pipe(S.optionalKey) },
    /** `code` is a single-use iroh `sq-pair:...` ticket. */
    S.Struct({ code: S.String, pairingCodeId: S.String }),
  ),
  /** `code` is the host's iroh `sq-pair:...` ticket; it carries the host's addressing. */
  "hosting.connect": request({ code: S.String }, ok),
  "hosting.disconnect": request({ pairingRevision: S.String }, ok),
  "hosting.restore": request({ pairingRevision: S.String }, ok),
  "hosting.revoke": request({ deviceId: S.String, pairingRevision: S.String }, ok),
  "vaults.list": request(
    {},
    S.Struct({
      vaults: S.Array(Vault),
      bindings: S.Array(ContextBinding).pipe(S.optionalKey),
    }),
  ),
  "vaults.create": request(
    {
      name: S.String,
      color: S.optionalKey(S.String),
      vaultId: S.optionalKey(S.String),
      contextIds: S.Array(S.String).pipe(S.optionalKey),
    },
    Vault,
  ),
  "vaults.bindContext": request(
    { vaultId: S.String, contextId: S.String, instanceId: S.optionalKey(S.String) },
    ok,
  ),
  "conflicts.list": request(
    { vaultId: S.optionalKey(S.String) },
    S.Struct({ conflicts: S.Array(SyncConflict) }),
  ),
  "conflicts.restore": request({ conflictId: S.String }, ok),
  "conflicts.dismiss": request({ conflictId: S.String }, ok),
  "agentAccess.listClients": request(
    { offset: S.optionalKey(clientOffset), activeOnly: S.optionalKey(S.Boolean) },
    AgentAccess,
  ),
  "agentAccess.approveRequest": request(
    { requestId: S.String },
    S.Struct({ ...ok.fields, clientId: S.String }),
  ),
  "agentAccess.denyRequest": request({ requestId: S.String }, ok),
  "agentAccess.createHeadlessToken": request(
    { name: S.String, vaultIds: S.Array(S.String).pipe(S.optionalKey) },
    S.Struct({
      clientId: S.String,
      name: S.String,
      token: S.String,
      createdAt: S.Finite,
      vaultIds: S.Array(S.String).pipe(S.optionalKey),
    }),
  ),
  "agentAccess.revokeClient": request({ clientId: S.String }, ok),
  "siteInfo.get": request(optionalTab, SiteInfo),
  "siteInfo.setPermission": request({ ...site, type: S.String, setting: PermissionSetting }, ok),
  "siteInfo.clearData": request(site, ok),
  "siteInfo.openSettings": request(site, ok),
  "window.runCommand": action({
    command: WindowCommand,
    ...optionalTab,
  }),
  "bookmarks.move": request({ id: S.String, parentId: S.String, index: S.optionalKey(S.Int) }, ok),
  "tabs.reload": action({ ...optionalTab, bypassCache: S.optional(S.Boolean) }),
  "tabs.stop": action(optionalTab),
  "debug.state": request({}, DebugState),
  "shell.setLayout": action(Layout.fields),
  "shell.focusLayer": action({ layer: S.Literals(["base", "overlay"]) }),
  "window.setTrafficLights": action({ x: S.Finite, y: S.Finite, visible: S.Boolean }),
  "window.setVibrancy": action({ material: S.Literals(["none", "sidebar", "hud", "under-window"]) }),
  "window.setBounds": action(Rect.fields),
  /** Makes the window the whole desktop (OS mode), or a regular window again. */
  "window.setOsMode": action({ enabled: S.Boolean }),
  "window.getState": request({}, WindowState),
  "window.setFullscreen": action({ fullscreen: S.Boolean }),
  "window.setAlwaysOnTop": action({ alwaysOnTop: S.Boolean }),
  "window.minimize": action({}),
  "window.zoom": action({}),
  "window.create": request(
    { shellUrl: S.optional(S.String), bounds: S.optional(Rect), tabId: S.optional(S.String) },
    S.Struct({ windowId: S.String }),
  ),
  "window.list": request({}, S.Array(WindowSummary)),
  "window.reloadShell": action({}),
  "window.toggleStockChrome": request({ enabled: S.optional(S.Boolean) }, S.Struct({ enabled: S.Boolean })),
  "tabs.list": request({ allWindows: S.optional(S.Boolean) }, S.Array(TabSnapshot)),
  "tabs.create": request(
    {
      url: S.String,
      contextId: S.optional(S.String),
      active: S.optional(S.Boolean),
      pinned: S.optional(S.Boolean),
      /** `false` activates the tab without moving keyboard focus into it. Hosts without it ignore it. */
      focus: S.optional(S.Boolean),
      focusTarget: S.optional(S.Literals(["base", "overlay", "tab", "none"])),
    },
    TabSnapshot,
  ),
  "tabs.close": action({ ...TabTarget.fields, nextTabId: S.optional(S.String) }),
  "tabs.focus": action({ ...TabTarget.fields, focus: S.optionalKey(S.Boolean) }),
  /** Moves a tab to `index` in its window's strip and answers where it landed, since pinned tabs stay first. */
  "tabs.move": request({ ...TabTarget.fields, index: S.Int }, S.Struct({ index: S.Int })),
  "tabs.duplicate": request(TabTarget.fields, TabTarget),
  "tabs.navigate": action({ ...TabTarget.fields, url: S.String }),
  "tabs.navAction": action({
    ...TabTarget.fields,
    action: S.Literals(["back", "forward", "reload", "reloadBypassCache", "stop"]),
  }),
  "tabs.goToHistoryIndex": action({ ...TabTarget.fields, index: S.Int }),
  "tabs.getHistoryEntries": request(TabTarget.fields, HistoryEntries),
  "tabs.setMuted": action({ ...TabTarget.fields, muted: S.Boolean }),
  "tabs.setPinned": action({ ...TabTarget.fields, pinned: S.Boolean }),
  "tabs.setZoom": action({ ...TabTarget.fields, zoomFactor: S.Finite }),
  "tabs.discard": action(TabTarget.fields),
  "tabs.wake": action(TabTarget.fields),
  "tabs.findInPage": action({
    ...TabTarget.fields,
    query: S.String,
    forward: S.optional(S.Boolean),
    matchCase: S.optional(S.Boolean),
    findNext: S.optional(S.Boolean),
  }),
  "tabs.stopFindInPage": action({
    ...TabTarget.fields,
    action: S.optional(S.Literals(["clear", "keep", "activate"])),
  }),
  "tabs.captureThumbnail": request({ ...TabTarget.fields, maxWidth: S.optional(S.Finite) }, Thumbnail),
  "tabs.moveToContext": request({ ...TabTarget.fields, contextId: S.String }, TabSnapshot),
  "tabs.detach": request(
    { ...TabTarget.fields, bounds: S.optional(Rect) },
    S.Struct({ windowId: S.String, ...TabTarget.fields }),
  ),
  "tabs.attach": action({ ...TabTarget.fields, targetWindowId: S.String }),
  "tabs.openDevTools": request(
    { ...TabTarget.fields, mode: S.optional(S.Literals(["pane", "window"])) },
    S.Struct({ devToolsTabId: S.optional(S.String) }),
  ),
  "tabs.print": action(TabTarget.fields),
  "tabs.savePage": action(TabTarget.fields),
  "cdp.send": request(
    { tabId: S.optional(S.String), method: S.String, params: S.optional(S.Record(S.String, S.Unknown)) },
    S.Unknown,
  ),
  "cdp.subscribe": action(CdpDomain.fields),
  "cdp.unsubscribe": action(CdpDomain.fields),
  "autocomplete.query": request(
    { input: S.String, preventInlineAutocomplete: S.optional(S.Boolean) },
    S.Struct({
      queryId: S.optional(S.Finite),
      input: S.optional(S.String),
      done: S.optional(S.Boolean),
      matches: S.Array(AutocompleteMatch),
    }),
  ),
  "autocomplete.stop": action({}),
  "extensions.list": request({}, S.Array(ExtensionInfo)),
  "extensions.triggerAction": action({
    ...ExtensionTarget.fields,
    tabId: S.optional(S.String),
    anchor: Rect,
  }),
  "extensions.setEnabled": action({ ...ExtensionTarget.fields, enabled: S.Boolean }),
  "extensions.loadUnpacked": action({ path: S.String }),
  "extensions.reload": action(ExtensionTarget.fields),
  "extensions.remove": action(ExtensionTarget.fields),
  "downloads.list": request({}, S.Array(DownloadItem)),
  "downloads.action": action({
    ...ItemTarget.fields,
    action: S.Literals([
      "pause",
      "resume",
      "cancel",
      "open",
      "showInFolder",
      "remove",
      "retry",
      "clearCompleted",
    ]),
  }),
  "permissions.respond": action({
    requestId: S.String,
    decision: S.Literals(["allowOnce", "allowAlways", "deny"]),
  }),
  "notifications.click": action(ItemTarget.fields),
  "notifications.close": action(ItemTarget.fields),
  "media.list": request({}, S.Array(MediaSessionInfo)),
  "media.action": action({
    ...TabTarget.fields,
    action: S.Literals(["play", "pause", "toggle", "next", "previous"]),
  }),
  "history.search": request(
    { query: S.String, limit: S.optional(S.Int), topSites: S.optionalKey(S.Boolean) },
    S.Array(HistoryItem),
  ),
  "history.deleteUrl": action({ url: S.String }),
  "bookmarks.tree": request({}, S.Array(BookmarkNode)),
  "bookmarks.favicon": request({ url: S.String }, S.NullOr(S.String)),
  "bookmarks.create": request(
    {
      parentId: S.optionalKey(S.String),
      title: S.String,
      url: S.optionalKey(S.String),
    },
    S.Union([BookmarkNode, S.Undefined, S.Null]),
  ),
  "bookmarks.update": request(
    {
      id: S.String,
      title: S.optionalKey(S.String),
      url: S.optionalKey(S.String),
      parentId: S.optionalKey(S.String),
      index: S.optionalKey(S.Int),
    },
    S.Union([BookmarkNode, S.Undefined, S.Null]),
  ),
  "bookmarks.remove": action(ItemTarget.fields),
  "sessions.recentlyClosed": request({ limit: S.optional(S.Int) }, S.Array(ClosedTab)),
  "sessions.restore": request({ sessionId: S.optional(S.String) }, TabSnapshot),
  "contextMenu.runAction": action({
    menuId: S.String,
    action: S.Literals([
      "copy",
      "cut",
      "paste",
      "selectAll",
      "inspect",
      "back",
      "forward",
      "reload",
      "openLinkInNewTab",
      "copyLinkAddress",
      "saveImageAs",
      "dismiss",
    ]),
  }),
  "dialog.respond": action({ dialogId: S.String, accept: S.Boolean, promptText: S.optional(S.String) }),
  "inspector.startElementPicker": request(TabTarget.fields, ElementPickResult),
  "inspector.cancelElementPicker": action(TabTarget.fields),
  "replay.getRecent": request({ seconds: S.optional(S.Finite) }, ReplayResult),
  "shortcuts.register": action({
    ...ItemTarget.fields,
    accelerator: S.String,
    global: S.optional(S.Boolean),
  }),
  "shortcuts.unregister": action(ItemTarget.fields),
};

export type Method = keyof typeof Methods;

export type Params<K extends Method> = (typeof Methods)[K]["args"]["Type"];

export type Response<K extends Method> = (typeof Methods)[K]["success"]["Type"];
