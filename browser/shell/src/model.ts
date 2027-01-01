import { Schema as S } from "effect";
import { PanelKind } from "./panel-message.ts";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Shell } from "@squishy/shell";
import { Bus } from "./bus.ts";
import { BookmarksBarMode, Preferences, PreferenceUpdate } from "./workspace.ts";

export const Size = S.Struct({ width: S.Finite, height: S.Finite });

export type Size = typeof Size.Type;

export const Props = S.Struct({ viewport: Size, origin: S.String, native: S.Boolean });

const Split = S.Struct({ primaryTabId: S.String, secondaryTabId: S.String, ratio: S.Finite });

const session = {
  version: S.Int,
  anchor: S.optional(Shell.Rect),
  initialText: S.String,
  tabId: S.String,
};

export const Omnibox = S.Union([
  S.Struct({ kind: S.Literal("idle"), version: S.Int }),
  S.Struct({ ...session, kind: S.Literal("opening"), opId: S.Int, mode: S.Literal("new-tab") }),
  S.Struct({ ...session, kind: S.Literal("editing"), mode: Bus.cases.Omnibox.fields.mode }),
]);

export const DragMarker = S.Struct({ id: S.String, edge: S.Literals(["before", "after", "inside"]) });

export const TabShortcut = S.Union([
  Bus.cases.PageShortcut.fields.id,
  S.Literals(["reload", "hardReload", "back", "forward", "devtools", "popOut", "print", "savePage"]),
]);

export type TabShortcut = typeof TabShortcut.Type;

export const Model = S.Struct({
  ...Props.fields,
  ...Preferences.fields,
  preferences: S.Literals(["checking", "loading", "ready", "private"]),
  /** Newer native Space events received while the initial preferences command is still running. */
  loadingSpaces: S.optional(Preferences.fields.spaces),
  settingsOpen: S.optional(S.Struct({
    section: S.Literals(["home", "agents", "sync", "requests"]),
    revision: S.Natural,
  })),
  importOpen: S.optional(S.Boolean),
  sidebarDrag: S.NullOr(
    S.Struct({ pointerId: S.Int, offset: S.Finite, startWidth: S.Finite, savedWidth: S.Finite }),
  ),
  split: S.NullOr(Split),
  splitDrag: S.NullOr(S.Int),
  bookmarkCapacity: S.NullOr(S.Int),
  pendingSplit: S.optional(S.Struct({ source: S.String, tabId: S.String })),
  dragMarker: DragMarker.pipe(S.NullOr, S.optional),
  dropSpaceId: S.NullOr(S.String),
  tabs: Shell.Tab.pipe(S.Array, S.NullOr),
  tabsRevision: S.Finite,
  /** Intent for each outstanding ⌘T, even when the next shortcut beats its reply. */
  creating: S.Array(
    S.Struct({
      opId: S.Int,
      selectionVersion: S.Int,
      close: S.Boolean,
      shortcuts: TabShortcut.pipe(S.Array, S.optionalKey),
      restoreFocus: S.optional(S.Boolean),
      tabId: S.optional(S.String),
      url: S.optional(S.String),
    }),
  ),
  omnibox: Omnibox,
  selectionVersion: S.Int,
  selecting: S.Option(
    S.Struct({
      id: S.String,
      from: S.Option(S.String),
      /** Earlier selections whose activations may still arrive before this one. */
      pending: S.String.pipe(S.Array, S.optionalKey),
    }),
  ),
  tabUses: S.Record(S.String, S.Finite),
  /** The tabs in the order Ctrl+Tab visits them while Ctrl stays down, the one it reached first. */
  cycle: S.optional(S.Struct({ version: S.Int, order: S.Array(S.String) })),
  /** Tabs asked to close that the bridge still lists, so a quick second ⌘W closes the next tab. */
  closing: S.Array(S.String),
  closingTarget: S.optional(S.String),
  /**
   * Closing tabs the host has answered for but still lists, while their pages run their unload
   * handlers. They stay hidden until they go, their page asks to stay or it takes too long.
   */
  unloading: S.Array(S.Struct({ tabId: S.String, previousSplit: S.NullOr(Split), targetSpaceId: S.optional(S.String) })),
});

export type Model = typeof Model.Type;

export const Msg = UiSchema.TaggedEnum({
  Resize: Size.fields,
  Failed: { reason: S.String },
  Received: { message: Bus },
  Shortcut: { id: S.String },
  OpenRequests: {},
  OpenSyncSettings: {},
  OpenAgentSettings: {},
  OpenImport: {},
  CloseImport: {},
  ImportResult: { completed: S.Boolean },
  ShowSetup: { shown: S.Boolean },
  CycleInOrder: { inOrder: S.Boolean },
  CycleEnded: { version: S.Int },
  ImportExtension: { extensionId: S.String },
  HostingChanged: {},
  AgentAccessChanged: {},
  ShowExtensions: { tabId: S.optional(S.String) },
  /** Bookmarks the active tab, from the omnibox star. */
  Bookmark: { tabId: S.String },
  BookmarkCapacity: { count: S.Int },
  ToggleBookmarksBar: {},
  ShowOverlay: { message: Bus },
  ShowFolder: { node: Bus.cases.BookmarkFolder.fields.node, mode: BookmarksBarMode, tabId: S.String },
  OpenPanel: {
    kind: PanelKind,
    newSpace: S.optionalKey(S.Boolean),
    tabId: S.optional(S.String),
    contextId: S.optional(S.String),
  },
  MoveBookmark: { id: S.String, parentId: S.String, index: S.optionalKey(S.Int) },
  DragMarker: { marker: S.NullOr(DragMarker) },
  SplitReady: { source: S.String, tabId: S.String },
  HistoryMenu: { forward: S.Boolean, anchor: Shell.Rect },
  ToggleSidebar: {},
  InitialTabs: { tabs: S.Array(Shell.Tab) },
  SelectSpace: { contextId: S.String },
  DragSpace: { contextId: S.NullOr(S.String) },
  TabsChanged: {
    tabs: S.Array(Shell.Tab),
    revision: S.optional(S.Finite),
    link: S.optional(S.Struct({ tabId: S.String, url: S.String })),
  },
  TabUpdated: { tab: Shell.Tab, revision: S.optional(S.Finite) },
  ExtensionsChanged: { extensions: S.Array(Shell.Extension) },
  DownloadsChanged: {},
  WindowChanged: { state: Shell.WindowState },
  WindowControl: { action: S.Literals(["minimize", "zoom", "close"]) },
  PlaceControls: {
    x: S.Finite,
    y: S.Finite,
    visible: S.Boolean,
  },
  Focus: { tabId: S.String },
  SelectionEnded: { version: S.Int, reason: S.optional(S.String) },
  CloseTab: { tabId: S.String },
  CloseFinished: {
    tabId: S.String,
    reason: S.optional(S.String),
    previousSplit: S.NullOr(Split),
    targetSpaceId: S.optional(S.String),
  },
  CloseHeld: { tabId: S.String },
  NewTab: { contextId: S.String },
  /** The create reply binds the pending editor session to an authoritative tab ID. */
  NewTabOpened: { opId: S.Int, tabId: S.String },
  NewTabFailed: { opId: S.Int, reason: S.String },
  OpenShortcut: { tabId: S.String, url: S.String, background: S.optionalKey(S.Boolean) },
  Nav: { action: S.Literals(["back", "forward", "reload", "reloadBypassCache", "stop"]) },
  Mute: { tabId: S.String, muted: S.Boolean },
  TabMenu: { tabId: S.String, x: S.Finite, y: S.Finite },
  MoveTab: { tabId: S.String, contextId: S.String },
  /** A tab dragged onto `target`, landing before it or, with `after`, after it. */
  Reorder: { tabId: S.String, target: S.String, after: S.Boolean },
  /** Moves a tab next to `target` once it is in the target's space. */
  Place: { tabId: S.String, target: S.String, after: S.Boolean },
  ResetZoom: { tabId: S.String },
  OmniboxClick: {},
  OmniboxAnchor: { version: S.Int, anchor: Shell.Rect },
  OpenDevTools: {},
  Extension: { extensionId: S.String, x: S.Finite, y: S.Finite },
  StartSidebar: { pointerId: S.Int, offset: S.Finite },
  ResizeSidebar: { width: S.Finite },
  EndSidebar: { pointerId: S.Int },
  /** Moves a tab, the current one when absent, into a new window of its own. */
  PopOut: { tabId: S.optionalKey(S.String) },
  /** Opens `url` in a new window of its own. */
  OpenInNewWindow: { url: S.String, contextId: S.String },

  StartSplit: { pointerId: S.Int },
  ResizeSplit: { ratio: S.Finite },
  EndSplit: { pointerId: S.Int },
  ExitSplit: {},
  DetachCreated: { tabId: S.String },
  StartWorkspace: { incognito: S.Boolean },
  PreferencesLoaded: { preferences: Preferences },
  PreferencesChanged: { preferences: PreferenceUpdate },
});

export type Message = typeof Msg.Type;

export const bookmarkOverflow = Html.ref("more-bookmarks", "button");

export const bookmarkRef = (id: string) => Html.ref("bookmark-" + id, "button");

export const pinnedTabRef = (id: string) => Html.ref("pinned-tab-" + id, "button");

export const newSpaceRef = Html.ref("new-space", "button");

export const spaceRef = (id: string) => Html.ref("space-" + id, "button");

export const panelRef = (kind: PanelKind) => Html.ref("panel-" + kind, "button");

export const navRef = (forward: boolean) => Html.ref(forward ? "forward" : "back", "button");

export const extensionsButton = Html.ref("extensions", "button");

export const bookmarkStar = Html.ref("star", "button");

export const omniboxBox = Html.ref("omnibox-box", "div");
