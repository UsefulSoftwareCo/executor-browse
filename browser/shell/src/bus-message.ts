import { Schema as S } from "effect";
import { BookmarkNode, Rect, TabSnapshot } from "@squishy/shell/protocol";
import { BookmarksBarMode, ExtensionPins, WorkspaceSpace } from "./workspace.ts";
import { panelFields, BrowserPage, SpaceChange } from "./panel-message.ts";

export const FolderContents = S.Union([BookmarkNode, S.Struct({ overflow: S.Array(BookmarkNode) })]);

/** The channel the native Layer 0 and Layer 2 WebViews of a window share when it has no `win`. */
export const nativeBus = "malleable-shell";

/** The channel of the native window whose shell URL carries `win`. */
export const windowBus = (win: string) => nativeBus + ":win:" + win;

export function shellBus(params: URLSearchParams, native: boolean, fresh: () => string) {
  const given = params.get("bus") ?? "";
  const win = params.get("win") ?? "";

  if (given !== "") {
    return given;
  }

  if (win !== "") {
    return windowBus(win);
  }

  return native ? nativeBus : nativeBus + ":" + fresh();
}

export const Bus = S.TaggedUnion({
  Omnibox: {
    version: S.Int,
    anchorRect: Rect,
    initialText: S.String,
    selectAll: S.Boolean,
    mode: S.Literals(["edit", "new-tab"]),
    tabId: S.String,
    pendingCreateId: S.optional(S.Int),
  },
  OmniboxClose: { version: S.Int },
  OmniboxDone: { version: S.Int, url: S.optional(S.String), restoreFocus: S.Boolean },
  /** Layer 0 → Layer 2: open the ⌘K palette. */
  Spotlight: {},
  TabSearch: {},
  RefocusOmnibox: {},
  SquishySettings: {},
  Extensions: { ...Rect.fields, tabId: S.optional(S.String), pins: ExtensionPins },
  ExtensionMenu: { extensionId: S.String, x: S.Finite, y: S.Finite },
  SetExtensionPin: { extensionId: S.String, pinned: S.Boolean },
  ManageExtensions: { extensionId: S.optionalKey(S.String) },
  /** Layer 0 → Layer 2: bookmark the active tab, as ⌘D does. */
  Bookmark: { tabId: S.optionalKey(S.String) },
  PageShortcut: {
    id: S.Literals(["bookmark", "zoomIn", "zoomOut", "zoomReset", "find", "copyUrl"]),
    tabId: S.String,
  },
  BookmarkAnchor: { anchor: Rect },
  BookmarksChanged: {},
  SetBookmarksBar: { mode: BookmarksBarMode },
  OpenBookmarksManager: {},
  BookmarkMenu: {
    node: S.NullOr(BookmarkNode),
    mode: BookmarksBarMode,
    tabId: S.String,
    x: S.Finite,
    y: S.Finite,
  },
  BookmarkFolder: { node: FolderContents, mode: BookmarksBarMode, tabId: S.String, x: S.Finite, y: S.Finite },
  HistoryMenu: { tabId: S.String, forward: S.Boolean, x: S.Finite, y: S.Finite },
  BrowserPanel: panelFields,
  BrowserPage: { page: BrowserPage },
  ChangeSpace: { change: SpaceChange },
  SplitRight: { tabId: S.String },
  CloseGroup: { tabId: S.String, below: S.Boolean },
  /** Layer 0 → Layer 2: Layer 0 started, so Layer 2 asks it for the tabs and stage if it started first. */
  Ready: {},
  Stage: { rect: Rect, contextId: S.String, pendingTabId: S.optional(S.String) },
  /** Layer 0 → Layer 2: a right-clicked tab, with the spaces it can move to. */
  TabMenu: {
    tabId: S.String,
    x: S.Finite,
    y: S.Finite,
    spaces: S.Array(S.Struct({ id: S.String, label: S.String })),
  },
  /** Layer 2 → Layer 0: shell commands from the palette. */
  OpenDevTools: {},
  NewTab: { contextId: S.optionalKey(S.String) },
  /** Layer 2 → Layer 0: open `url` in a new window of its own, as ⌘↵ in the palette does. */
  OpenInNewWindow: { url: S.String, contextId: S.optionalKey(S.String) },
  /** Layer 2 → Layer 0: move a tab, the current one when absent, into a new window of its own. */
  MoveToNewWindow: { tabId: S.optionalKey(S.String) },
  ToggleBookmarksBar: {},
  FocusTab: { tabId: S.String },
  CloseTab: { tabId: S.String },
  /** Layer 2 → Layer 0: ask for the tab list and stage. Layer 0 answers with `Tabs` and `Stage`. */
  Hello: {},
  Tabs: { tabs: S.Array(TabSnapshot), revision: S.optional(S.Finite) },
  /** Layer 0 → Layer 2: the workspace's spaces, so the palette names the space a tab is in. */
  Spaces: { spaces: S.Array(WorkspaceSpace) },
});

export type Bus = typeof Bus.Type;
