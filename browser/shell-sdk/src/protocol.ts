/**
 * The `window.__malleableShell` wire protocol as plain TypeScript types.
 *
 * Mirrors `notes/07-malleable-shell-protocol.md` §3 and §5 and the native host in
 * `chromium/src/chrome/browser/ui/views/malleable_shell/`. Field names are the wire names; optional
 * fields are ones some hosts leave out.
 */

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** How far a pane's page sits inside its bounds on each side, leaving room for its window's chrome. */
export interface Insets {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

export interface PaneLayout {
  readonly tabId: string;
  readonly bounds: Rect;
  readonly zIndex: number;
  readonly cornerRadius: number;
  readonly shadow: boolean;
  readonly visible: boolean;
  /** A page on the shell origin drawn as the pane's titlebar; it loads with `?tabId=<id>`. */
  readonly chromeUrl?: string;
  /** The titlebar's height above the page (native default 32). */
  readonly chromeHeight?: number;
  /** The shell window this pane belongs to. Hosts that do not know it ignore it. */
  readonly windowId?: string;
  /** Where the page sits inside `bounds`. Hosts that do not know it draw `chromeHeight` above the page. */
  readonly contentInsets?: Insets;
}

export interface Layout {
  readonly panes: ReadonlyArray<PaneLayout>;
  /** Regions of Layer 2 that take pointer input. `[]` lets every click through to panes and Layer 0. */
  readonly overlayRects: ReadonlyArray<Rect>;
}

export type SslState = "secure" | "insecure" | "neutral" | "error";

export interface TabSnapshot {
  readonly id: string;
  readonly windowId: string;
  readonly contextId: string;
  readonly url: string;
  readonly title: string;
  readonly favicon?: string;
  readonly loading: boolean;
  readonly loadProgress: number;
  readonly audible: boolean;
  readonly muted: boolean;
  readonly pinned: boolean;
  readonly discarded: boolean;
  readonly crashed: boolean;
  readonly active: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly zoomFactor: number;
  readonly sslState: SslState;
  readonly openerTabId?: string;
  readonly memoryBytes?: number;
  readonly lastActiveAt: number;
  /** The tab's position in its window's strip, when the host reports it. */
  readonly index?: number;
}

export interface DisplayInfo {
  readonly id: string;
  readonly bounds: Rect;
  readonly workArea: Rect;
  readonly scaleFactor: number;
  readonly primary: boolean;
  readonly label?: string;
}

export type Vibrancy = "none" | "sidebar" | "hud" | "under-window";

export interface TrafficLights {
  readonly visible: boolean;
  /** Where AppKit draws the buttons now, in window coordinates. */
  readonly bounds: Rect;
}

export interface WindowState {
  readonly windowId?: string;
  readonly bounds: Rect;
  readonly fullscreen: boolean;
  /** Whether a tab's element (an HTML5 video) is fullscreen: its pane fills the window, the shell's layers hide. Absent means `false`. */
  readonly tabFullscreen?: boolean;
  readonly focused: boolean;
  readonly maximized: boolean;
  readonly minimized?: boolean;
  readonly displays: ReadonlyArray<DisplayInfo>;
  readonly theme: "dark" | "light";
  readonly accentColor: string;
  readonly vibrancy?: Vibrancy;
  /** `false` while stock Chromium chrome is shown instead of the shell. */
  readonly shellUiActive?: boolean;
  /** The shell the window runs now: its own URL, or `--malleable-shell-fallback` after that failed. */
  readonly shellUrl?: string;
  /** `"fallback"` or `"stock"` after the window's own shell failed to load or kept crashing. */
  readonly shellSource?: "primary" | "fallback" | "stock";
  /** Whether the window is the whole desktop (`window.setOsMode`). Absent means `false`. */
  readonly osMode?: boolean;
  /** How much of the top of the window the display keeps for itself, such as the camera housing. */
  readonly safeAreaTop?: number;
  /** The usable menu-bar strip left of a camera notch, in window coordinates. */
  readonly notchLeft?: Rect;
  /** The usable menu-bar strip right of a camera notch, in window coordinates. */
  readonly notchRight?: Rect;
  readonly trafficLights?: TrafficLights;
}

export interface WindowSummary {
  readonly windowId: string;
  readonly bounds: Rect;
  readonly focused: boolean;
  readonly activeTabId?: string;
  readonly tabIds?: ReadonlyArray<string>;
}

export interface AutocompleteMatch {
  readonly contents: string;
  readonly description: string;
  readonly destinationUrl: string;
  readonly type: string;
  readonly relevance: number;
  readonly faviconDataUrl?: string;
  readonly isSearch?: boolean;
  readonly fillIntoEdit?: string;
  readonly inlineAutocompletion?: string;
  readonly allowedToBeDefaultMatch?: boolean;
}

export interface ExtensionInfo {
  readonly id: string;
  readonly name: string;
  readonly iconDataUrl: string;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly badgeText: string;
  /** A CSS `rgba(...)` colour. */
  readonly badgeColor: string;
  readonly hasPopup: boolean;
  readonly version: string;
}

export type DownloadState = "inProgress" | "paused" | "complete" | "cancelled" | "interrupted" | "removed";

export interface DownloadItem {
  readonly id: string;
  readonly url: string;
  readonly filename: string;
  readonly state: DownloadState;
  readonly receivedBytes: number;
  readonly totalBytes: number;
  readonly paused: boolean;
  readonly canResume?: boolean;
  readonly dangerType?: string;
  readonly mimeType?: string;
  readonly path?: string;
  readonly dangerous?: boolean;
  readonly percent?: number;
  readonly startTime?: number;
  readonly endTime?: number;
}

export interface MediaSessionInfo {
  readonly tabId: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly artworkDataUrl: string;
  readonly playing: boolean;
}

export interface HistoryItem {
  readonly url: string;
  readonly title: string;
  readonly lastVisitTime: number;
  readonly visitCount: number;
  readonly typedCount?: number;
}

export interface BookmarkNode {
  readonly id: string;
  readonly title: string;
  readonly parentId?: string;
  readonly url?: string;
  readonly children?: ReadonlyArray<BookmarkNode>;
}

export interface ClosedTab {
  readonly sessionId: string;
  readonly kind?: "tab" | "window" | "group" | "split";
  readonly url?: string;
  readonly title?: string;
  readonly tabCount?: number;
  readonly closedAt: number;
  readonly favicon?: string;
  readonly contextId?: string;
}

export interface ElementPickResult {
  readonly cancelled: boolean;
  readonly selector?: string;
  readonly outerHTML?: string;
  readonly text?: string;
  readonly rect?: Rect;
  readonly screenshotDataUrl?: string;
  readonly consoleErrors?: ReadonlyArray<string>;
}

export interface HistoryEntries {
  readonly currentIndex: number;
  readonly entries: ReadonlyArray<{ readonly index: number; readonly url: string; readonly title: string }>;
}

export interface Thumbnail {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

export type NavAction = "back" | "forward" | "reload" | "reloadBypassCache" | "stop";

export type DownloadAction = "pause" | "resume" | "cancel" | "open" | "reveal" | "remove";

export type MediaAction = "play" | "pause" | "toggle" | "next" | "previous";

export type ContextMenuAction =
  | "copy"
  | "cut"
  | "paste"
  | "selectAll"
  | "inspect"
  | "back"
  | "forward"
  | "reload"
  | "openLinkInNewTab"
  | "copyLinkAddress"
  | "saveImageAs"
  | "dismiss";

type Void = void;

/** A JSON value, as CDP params and results travel over the bridge. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue };

/** Every wire method: `params` is what `invoke` sends, `result` what its promise resolves to. */
export interface Methods {
  "shell.setLayout": { params: Layout; result: Void };
  "shell.focusLayer": { params: { layer: "base" | "overlay" }; result: Void };
  "window.setTrafficLights": { params: { x: number; y: number; visible: boolean }; result: Void };
  "window.setOsMode": { params: { enabled: boolean }; result: Void };
  "window.setVibrancy": { params: { material: Vibrancy }; result: Void };
  "window.setBounds": { params: Rect; result: Void };
  "window.getState": { params: {}; result: WindowState };
  "window.setFullscreen": { params: { fullscreen: boolean }; result: Void };
  "window.setAlwaysOnTop": { params: { alwaysOnTop: boolean }; result: Void };
  "window.minimize": { params: {}; result: Void };
  "window.zoom": { params: {}; result: Void };
  "window.create": {
    params: { shellUrl?: string; bounds?: Rect; tabId?: string };
    result: { windowId: string };
  };
  "window.list": { params: {}; result: ReadonlyArray<WindowSummary> };
  "window.reloadShell": { params: {}; result: Void };
  "window.toggleStockChrome": { params: { enabled?: boolean }; result: { enabled: boolean } };
  "tabs.list": { params: { allWindows?: boolean }; result: ReadonlyArray<TabSnapshot> };
  "tabs.create": {
    params: { url: string; contextId?: string; active?: boolean; pinned?: boolean; focus?: boolean };
    result: TabSnapshot;
  };
  "tabs.close": { params: { tabId: string }; result: Void };
  "tabs.focus": { params: { tabId: string }; result: Void };
  "tabs.move": { params: { tabId: string; index: number }; result: { index: number } };
  "tabs.duplicate": { params: { tabId: string }; result: TabSnapshot };
  "tabs.navigate": { params: { tabId: string; url: string }; result: Void };
  "tabs.navAction": { params: { tabId: string; action: NavAction }; result: Void };
  "tabs.goToHistoryIndex": { params: { tabId: string; index: number }; result: Void };
  "tabs.getHistoryEntries": { params: { tabId: string }; result: HistoryEntries };
  "tabs.setMuted": { params: { tabId: string; muted: boolean }; result: Void };
  "tabs.setPinned": { params: { tabId: string; pinned: boolean }; result: Void };
  "tabs.setZoom": { params: { tabId: string; zoomFactor: number }; result: Void };
  "tabs.discard": { params: { tabId: string }; result: Void };
  "tabs.wake": { params: { tabId: string }; result: Void };
  "tabs.findInPage": {
    params: { tabId: string; query: string; forward?: boolean; matchCase?: boolean; findNext?: boolean };
    result: Void;
  };
  "tabs.stopFindInPage": { params: { tabId: string; action?: "clear" | "keep" | "activate" }; result: Void };
  "tabs.captureThumbnail": { params: { tabId: string; maxWidth?: number }; result: Thumbnail };
  "tabs.moveToContext": { params: { tabId: string; contextId: string }; result: TabSnapshot };
  "tabs.detach": { params: { tabId: string; bounds?: Rect }; result: { windowId: string; tabId: string } };
  "tabs.attach": { params: { tabId: string; targetWindowId: string }; result: Void };
  "tabs.openDevTools": {
    params: { tabId: string; mode?: "pane" | "window" };
    result: { devToolsTabId?: string };
  };
  "tabs.print": { params: { tabId: string }; result: Void };
  "tabs.savePage": { params: { tabId: string }; result: Void };
  "cdp.send": {
    params: { tabId?: string; method: string; params?: { readonly [key: string]: JsonValue } };
    result: JsonValue;
  };
  "cdp.subscribe": { params: { tabId?: string; domain: string }; result: Void };
  "cdp.unsubscribe": { params: { tabId?: string; domain: string }; result: Void };
  "autocomplete.query": {
    params: { input: string; preventInlineAutocomplete?: boolean };
    result: { queryId?: number; input?: string; done?: boolean; matches: ReadonlyArray<AutocompleteMatch> };
  };
  "autocomplete.stop": { params: {}; result: Void };
  "extensions.list": { params: {}; result: ReadonlyArray<ExtensionInfo> };
  "extensions.triggerAction": { params: { extensionId: string; tabId?: string; anchor: Rect }; result: Void };
  "extensions.setEnabled": { params: { extensionId: string; enabled: boolean }; result: Void };
  "extensions.loadUnpacked": { params: { path: string }; result: Void };
  "extensions.reload": { params: { extensionId: string }; result: Void };
  "extensions.remove": { params: { extensionId: string }; result: Void };
  "downloads.list": { params: {}; result: ReadonlyArray<DownloadItem> };
  "downloads.action": { params: { id: string; action: DownloadAction }; result: Void };
  "permissions.respond": {
    params: { requestId: string; decision: "allowOnce" | "allowAlways" | "deny" };
    result: Void;
  };
  "notifications.click": { params: { id: string }; result: Void };
  "notifications.close": { params: { id: string }; result: Void };
  "media.list": { params: {}; result: ReadonlyArray<MediaSessionInfo> };
  "media.action": { params: { tabId: string; action: MediaAction }; result: Void };
  "history.search": { params: { query: string; limit?: number }; result: ReadonlyArray<HistoryItem> };
  "history.deleteUrl": { params: { url: string }; result: Void };
  "bookmarks.tree": { params: {}; result: ReadonlyArray<BookmarkNode> };
  "bookmarks.create": { params: { parentId?: string; title: string; url?: string }; result: Void };
  "bookmarks.remove": { params: { id: string }; result: Void };
  "sessions.recentlyClosed": { params: { limit?: number }; result: ReadonlyArray<ClosedTab> };
  "sessions.restore": { params: { sessionId?: string }; result: TabSnapshot };
  "contextMenu.runAction": { params: { menuId: string; action: ContextMenuAction }; result: Void };
  "dialog.respond": { params: { dialogId: string; accept: boolean; promptText?: string }; result: Void };
  "inspector.startElementPicker": { params: { tabId: string }; result: ElementPickResult };
  "inspector.cancelElementPicker": { params: { tabId: string }; result: Void };
  "replay.getRecent": {
    params: { seconds?: number };
    result: { events: ReadonlyArray<JsonValue>; clipPath?: string };
  };
  "shortcuts.register": { params: { id: string; accelerator: string; global?: boolean }; result: Void };
  "shortcuts.unregister": { params: { id: string }; result: Void };
}

export type Method = keyof Methods;

export type Params<K extends Method> = Methods[K]["params"];

export type Result<K extends Method> = Methods[K]["result"];

/** Every event the host pushes, keyed by its `_tag`. */
export interface ShellEvents {
  TabsChanged: { tabs: ReadonlyArray<TabSnapshot> };
  AutocompleteUpdated: {
    queryId: number;
    input: string;
    done: boolean;
    matches: ReadonlyArray<AutocompleteMatch>;
  };
  TabUpdated: { tab: TabSnapshot };
  TabClosed: { tabId: string };
  FindResult: { tabId: string; activeMatchOrdinal: number; numberOfMatches: number; finalUpdate: boolean };
  NewWindowRequested: {
    openerTabId?: string;
    /** The tab the host already opened for the request. */
    tabId?: string;
    url: string;
    contextId: string;
    disposition: "foreground" | "background" | "popup" | "newWindow";
  };
  Accelerator: { id: string; accelerator: string };
  SwipeGesture: {
    direction: "left" | "right" | "up" | "down";
    phase: "begin" | "update" | "end";
    delta: number;
  };
  ContextMenuRequested: {
    menuId: string;
    tabId: string;
    x: number;
    y: number;
    linkUrl?: string;
    srcUrl?: string;
    selectionText?: string;
    isEditable: boolean;
  };
  PermissionRequested: {
    requestId: string;
    tabId: string;
    origin: string;
    permission: string;
    permissions?: ReadonlyArray<string>;
  };
  NotificationCreated: {
    id: string;
    tabId?: string;
    origin: string;
    title: string;
    body: string;
    iconDataUrl?: string;
  };
  DownloadUpdated: { download: DownloadItem };
  ExtensionUpdated: { extensions: ReadonlyArray<ExtensionInfo> };
  MediaUpdated: { sessions: ReadonlyArray<MediaSessionInfo> };
  DialogRequested: {
    dialogId: string;
    tabId: string;
    kind: "alert" | "confirm" | "prompt" | "beforeunload";
    message: string;
    defaultPrompt?: string;
  };
  DialogClosed: { dialogId: string };
  WindowStateChanged: { state: WindowState };
  CdpEvent: { tabId?: string; method: string; params: JsonValue };
  PaneDragDelta: { tabId: string; dx: number; dy: number; phase: "start" | "move" | "end" };
}

export type ShellEventTag = keyof ShellEvents;

export type ShellEvent = {
  [T in ShellEventTag]: { readonly _tag: T } & Readonly<ShellEvents[T]>;
}[ShellEventTag];

export type ShellEventOf<T extends ShellEventTag> = Extract<ShellEvent, { readonly _tag: T }>;

/** The object the native host installs as `window.__malleableShell` (and the preview imitates). */
export interface ShellBridge {
  invoke<K extends Method>(method: K, params: Params<K>): Promise<Result<K>>;
  subscribe(listener: (event: ShellEvent) => void): () => void;
}

export const shellEventTags: ReadonlyArray<ShellEventTag> = [
  "TabsChanged",
  "AutocompleteUpdated",
  "TabUpdated",
  "TabClosed",
  "FindResult",
  "NewWindowRequested",
  "Accelerator",
  "SwipeGesture",
  "ContextMenuRequested",
  "PermissionRequested",
  "NotificationCreated",
  "DownloadUpdated",
  "ExtensionUpdated",
  "MediaUpdated",
  "DialogRequested",
  "DialogClosed",
  "WindowStateChanged",
  "CdpEvent",
  "PaneDragDelta",
];
