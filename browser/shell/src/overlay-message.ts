import { Schema as S } from "effect";
import { UiSchema } from "effect/ui";
import { BookmarkNode, Shell } from "@squishy/shell";
import { Bus } from "./bus-message.ts";
import { PanelEvent } from "./panel-message.ts";
import { Action } from "./spotlight.ts";
import { Size } from "./model.ts";

const Events = Shell.Event.cases;

export const Editor = S.TaggedStruct("Editor", {
  original: S.NullOr(BookmarkNode),
  draft: S.Struct({ title: S.String, url: S.optionalKey(S.String), parentId: S.optionalKey(S.String) }),
  page: S.Boolean,
  x: S.Finite,
  y: S.Finite,
});

export const AccessReview = S.TaggedStruct("AccessReview", { requestId: S.String });

export const Popup = S.Union([
  AccessReview,
  Bus.cases.BrowserPanel,
  Bus.cases.Extensions,
  Bus.cases.ExtensionMenu,
  Bus.cases.BookmarkMenu,
  Bus.cases.BookmarkFolder,
  Bus.cases.HistoryMenu,
  Editor,
]);

export type Popup = typeof Popup.Type;

export const MenuAction = S.Literals([
  "back",
  "forward",
  "reload",
  "copy",
  "cut",
  "paste",
  "openLinkInNewTab",
  "copyLinkAddress",
  "saveImageAs",
  "inspect",
]);

export type MenuAction = typeof MenuAction.Type;

export const TabAction = S.Literals([
  "newTab",
  "copyUrl",
  "closeOthers",
  "closeBelow",
  "duplicate",
  "pin",
  "unpin",
  "mute",
  "unmute",
  "reload",
  "close",
  "move",
  "newWindow",
  "splitRight",
  "reopen",
]);

export type TabAction = typeof TabAction.Type;

export const OverlayMsg = UiSchema.TaggedEnum({
  Received: { message: Bus },
  AccessChanged: { requestId: S.optional(S.String) },

  TabsChanged: { tabs: S.Array(Shell.Tab), revision: S.optional(S.Finite) },
  AutocompleteUpdated: { event: Events.AutocompleteUpdated },
  TabUpdated: { tab: Shell.Tab, revision: S.optional(S.Finite) },
  PanelAction: { event: PanelEvent },
  TargetUrl: { tabId: S.String, url: S.String },
  FlipStatus: {},
  CloseResult: { tabId: S.String },
  ResultClosed: {},
  OpenSpotlight: {},
  CloseSpotlight: {},
  Search: { text: S.String },
  Cursor: { index: S.Int, key: S.String },
  /** Runs a palette entry; `newWindow`, from ⌘↵, opens a page or tab in a window of its own. */
  Run: { action: Action, newWindow: S.optionalKey(S.Boolean) },
  ContextMenu: { event: Events.ContextMenuRequested },
  Menu: { action: MenuAction },
  DismissMenu: {},
  ReloadRequested: {},
  PermissionAnswered: { requestId: S.String },
  DialogAnswered: { dialogId: S.String },
  Permission: { event: Events.PermissionRequested },
  Respond: { requestId: S.String, decision: S.Literals(["allowOnce", "allowAlways", "deny"]) },
  Notification: { event: Events.NotificationCreated },
  Notify: { id: S.String, action: S.Literals(["click", "close"]) },
  NotificationHover: { id: S.NullOr(S.String) },
  NotificationFocus: { id: S.NullOr(S.String) },
  NotificationExpire: { id: S.String },
  Dialog: { event: Events.DialogRequested },
  Prompt: { text: S.String },
  Answer: { accept: S.Boolean },
  OmniboxEdit: { text: S.String, preventInline: S.Boolean },
  OmniboxResults: { text: S.String, preventInline: S.Boolean },
  OmniboxPreventInline: {},
  OmniboxMove: { delta: S.Literals([-1, 1]) },
  OmniboxSubmit: {},
  OmniboxCancel: {},
  OmniboxDismiss: {},
  Pick: { url: S.String },
  Toast: { text: S.String },
  Copied: {},
  Resize: Size.fields,
  FocusFind: { tabId: S.String },
  FindEdit: { text: S.String },
  FindStep: { forward: S.Boolean },
  FindClose: {},
  FindResult: { tabId: S.String, active: S.Int, total: S.Int },
  ZoomExpire: { id: S.Int },
  TabMenuRun: { action: TabAction, contextId: S.optionalKey(S.String) },
  DismissTabMenu: {},
  PopupClose: {},
  TriggerExtension: { extensionId: S.String },
  ExtensionsChanged: { extensions: S.Array(Shell.Extension) },
  SetExtensionPin: { extensionId: S.String, pinned: S.Boolean },
  ManageExtensions: { extensionId: S.optionalKey(S.String) },
  LayerBlurred: {},
  WindowFocus: { focused: S.Boolean },
  LayerFocused: {},
  ConfirmBlur: { id: S.Int },
  BookmarkReady: { node: BookmarkNode },
  BookmarkFailed: { reason: S.String },
  BookmarkAction: {
    action: S.Literals(["open", "background", "copy", "edit", "delete", "all"]),
    node: BookmarkNode,
  },
  BookmarkDraft: { field: S.Literals(["url", "title", "parentId"]), value: S.String },
  BookmarkSave: {},
  AddBookmark: { folder: S.Boolean },
  BookmarkCommand: { message: S.Union([Bus.cases.SetBookmarksBar, Bus.cases.OpenBookmarksManager]) },
  BookmarksChanged: {},
  HistoryPick: { tabId: S.String, index: S.Int },
});

export type Message = typeof OverlayMsg.Type;
