import { keyHints } from "./shortcuts.ts";
import { SpaceChange } from "./panel-message.ts";
import {
  bookmarkLayer,
  BookmarkPage,
  canBookmark,
  CopyURL,
  bookmarkUrls,
  validNewBookmark,
} from "./bookmarks.ts";
import {
  OverlayMsg,
  AccessReview,
  Popup,
  Editor,
  type Message,
  type TabAction,
  type MenuAction,
} from "./overlay-message.ts";
import { statusPill, Target } from "./status-pill.ts";
import { watchShellVersion } from "./reload.ts";
import { tabSearch, tabSearchCursor } from "./tab-search.ts";
import { popupView } from "./popup.ts";

import { uniqueMatches, acceptsUpdate, fallbackRow, formatOmniboxMatch, highlightParts } from "./omnibox.ts";
import {
  Array,
  Duration,
  Effect,
  Match,
  Option,
  Predicate,
  Queue,
  Schema as S,
  Stream,
  String as Str,
} from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlCommand, HtmlKeyboard, HtmlSubscription } from "effect/ui/html";
import { Dialog, ListNavigation, VirtualList, VirtualListScrollTarget } from "effect/ui/kit";
import { noticeLayer, notices, notify, notifySuccess } from "./components/notices.ts";
import { type Response, Shell } from "@squishy/shell";
import { Bus, onBus, post } from "./bus.ts";
import {
  type Entry,
  type Results,
  type ShellCommand,
  paletteResults,
  spotlightEntries,
} from "./spotlight.ts";
import {
  toUrl,
  activeTab,
  patchMetadata,
  pendingTab,
  contextColor,
  defaultContextId,
  spaceList,
  settingsUrl,
  stepZoom,
  tabTitle,
  zoomPercent,
} from "./tabs.ts";
import { icon, type IconName } from "./view.ts";
import { Size } from "./model.ts";
import { WorkspaceSpace } from "./workspace.ts";

export { OverlayMsg, TabAction, MenuAction } from "./overlay-message.ts";

const Events = Shell.Event.cases;

const inSpace = (tab: Shell.Tab, spaceId?: string) => spaceId === undefined || tab.contextId === spaceId;

export const OverlayProps = S.Struct({
  viewport: Size,
  origin: S.String,
  /** True when `?layer=overlay` is the whole page, as in the native Layer 2 WebView. */
  standalone: S.Boolean,
  autoReload: S.optional(S.Boolean),
});

const Model = S.Struct({
  ...OverlayProps.fields,
  target: S.NullOr(Target),
  spotlight: S.Struct({
    tabsOnly: S.optional(S.Boolean),
    queryId: S.optional(S.Finite),
    open: S.Boolean,
    text: S.String,
    cursor: S.Int,
    cursorKey: S.optional(S.String),
  }),
  omnibox: S.Struct({
    version: S.Int,
    open: S.Boolean,
    anchor: Shell.Rect,
    draft: S.String,
    matches: S.Array(Shell.AutocompleteMatch),
    pending: S.Boolean,
    preventInline: S.Boolean,
    suffix: S.String,
    cursor: S.Int,
    queryId: S.optional(S.Finite),
  }),
  tabs: Shell.Tab.pipe(S.Array, S.NullOr),
  tabsRevision: S.Finite,
  menu: S.NullOr(Events.ContextMenuRequested),
  reloadPending: S.Boolean,
  permissions: S.Array(Events.PermissionRequested),
  notifications: S.Array(Events.NotificationCreated),
  /** The ones under the pointer and with the keyboard focus. They do not close by themselves. */
  hoveredNotification: S.NullOr(S.String),
  focusedNotification: S.NullOr(S.String),
  dialog: S.NullOr(Events.DialogRequested),
  prompt: S.String,
  serial: S.Int,
  pendingBlur: S.NullOr(S.Int),
  windowFocused: S.Boolean,
  /** Where the active page is, from Layer 0. */
  stage: Shell.Rect,
  activeSpaceId: S.optional(S.String),
  pendingTabId: S.optional(S.String),
  find: S.Struct({
    open: S.Boolean,
    focusRequested: S.Boolean,
    tabId: S.String,
    text: S.String,
    active: S.Int,
    total: S.Int,
  }),
  /** The zoom level just set, shown briefly over the page. */
  zoom: S.NullOr(S.Struct({ id: S.Int, factor: S.Finite })),
  tabMenu: S.NullOr(Bus.cases.TabMenu),
  popup: S.NullOr(Popup),
  star: Shell.Rect,
  pendingBookmark: S.NullOr(S.String),
  /** The workspace's spaces, from Layer 0. */
  spaces: S.Array(WorkspaceSpace),
});

type Model = typeof Model.Type;

const omniboxInput = Html.ref("omnibox", "input");

function editOmnibox(box: Model["omnibox"], draft: string, preventInline: boolean): Model["omnibox"] {
  const sameQuery = box.draft === draft && box.preventInline === preventInline;

  return {
    ...box,
    draft,
    queryId: sameQuery ? box.queryId : undefined,
    matches: draft === "" ? [] : box.matches,
    pending: draft !== "" && (!sameQuery || box.pending),
    preventInline,
    suffix: "",
    cursor: -1,
  };
}

function idleOmnibox(version: number, anchor: Shell.Rect): Model["omnibox"] {
  return {
    open: false,
    version,
    anchor,
    draft: "",
    matches: [],
    pending: false,
    preventInline: false,
    suffix: "",
    cursor: -1,
  };
}

const zeroRect = { x: 0, y: 0, width: 0, height: 0 };

const omniboxKeys = HtmlKeyboard.shortcuts([
  { key: "ArrowDown", repeat: true, whileTyping: true, message: OverlayMsg.OmniboxMove({ delta: 1 }) },
  { key: "ArrowUp", repeat: true, whileTyping: true, message: OverlayMsg.OmniboxMove({ delta: -1 }) },
  { key: "Enter", whileTyping: true, message: OverlayMsg.OmniboxSubmit() },
  { key: "Escape", whileTyping: true, message: OverlayMsg.OmniboxCancel() },
]);

interface BookmarkPatch {
  title?: string;
  url?: string;
  parentId?: string;
}

type Of<Tag extends Message["_tag"]> = Parameters<(typeof OverlayMsg)[Tag]>[0];

const searchInput = Html.ref("tab-search", "input");

const promptInput = Html.ref("prompt", "input");

const findInput = Html.ref("find", "input");

function findVisible(m: Model, tabs: readonly Shell.Tab[]) {
  if (!m.find.open) {
    return false;
  }

  const current = pendingTab(tabs, m.activeSpaceId, m.pendingTabId) ?? Option.getOrUndefined(activeTab(tabs));

  return current?.id === m.find.tabId && inSpace(current, m.activeSpaceId);
}

/** How long the zoom pill shows after the latest zoom. */
export const zoomLifetime = Duration.millis(1400);
export const notificationLifetime = Duration.seconds(6);

/** A removed card gets no pointer or focus event, so whatever held it ends here. */
const withNotifications = (m: Model, notifications: Model["notifications"]): Model => {
  const still = (id: string | null) => (Array.some(notifications, (item) => item.id === id) ? id : null);
  return {
    ...m,
    notifications,
    hoveredNotification: still(m.hoveredNotification),
    focusedNotification: still(m.focusedNotification),
  };
};

/** Which extension sent a notification, by its origin. */
const extensionId = (origin: string) => /^chrome-extension:\/\/([a-p]{32})\b/.exec(origin)?.[1];

const report = <A, R>(command: Command.Unmatched<A, string, R, "Effect">) =>
  command.pipe(
    Command.match({
      onSuccess: () => Component.noop,
      onFailure: (reason) => OverlayMsg.Toast({ text: reason }),
    }),
  );

const busCommands: Record<Exclude<ShellCommand, "reload" | "squishySettings">, Bus> = {
  settings: Bus.cases.BrowserPage.make({ page: "settings" }),
  manageExtensions: Bus.cases.ManageExtensions.make({}),
  toggleBookmarksBar: Bus.cases.ToggleBookmarksBar.make({}),
  moveToNewWindow: Bus.cases.MoveToNewWindow.make({}),
  devtools: Bus.cases.OpenDevTools.make({}),
  newTab: Bus.cases.NewTab.make({}),
};

const permissionLabels = new Map([
  ["notifications", "show notifications"],
  ["geolocation", "know your location"],
  ["camera", "use your camera"],
  ["microphone", "use your microphone"],
  ["clipboard-read", "see your clipboard"],
  ["midi", "control MIDI devices"],
]);

const kindIcons: Record<Entry["kind"], IconName> = {
  tab: "tab",
  space: "dot",
  extension: "puzzle",
  web: "globe",
  history: "history",
  bookmark: "bookmark",
  closed: "restore",
  command: "command",
};

/** A result's favicon when it has one, else the glyph for its kind. */
const kindIcon = <Msg>(h: Html.H<Msg>, entry: Entry) =>
  entry.favicon === undefined
    ? icon(h, entry.query === true ? "search" : kindIcons[entry.kind])
    : h.img.attr("src", entry.favicon).attr("alt", "");

/** An empty list means the window is private or still checking its profile. */
const paletteSpaces = (tabs: readonly Shell.Tab[], saved: Model["spaces"]) =>
  saved.length === 0 ? saved : spaceList(tabs, saved);

function spotlightResults(
  h: Html.H<Message>,
  palette: Component.Headless.Parts<typeof Dialog>,
  spotlight: Model["spotlight"],
  items: Results,
  viewport: Size,
) {
  const tabsOnly = spotlight.tabsOnly === true;
  const hint =
    viewport.width < 600
      ? "Search tabs or commands"
      : "Search tabs, bookmarks, history, Spaces or commands";
  const count = items.keys.length;
  const fallback = Math.min(spotlight.cursor, count - 1);

  // Recently closed sessions refresh independently of the tab strip.
  const index =
    spotlight.cursorKey === undefined || items.keys[fallback] === spotlight.cursorKey
      ? fallback
      : Option.getOrElse(
          Array.findLastIndex(items.keys, (key) => key === spotlight.cursorKey),
          () => fallback,
        );

  const selected = index < 0 ? undefined : items.at(index);

  const move = (direction: 1 | -1) => {
    const next = ListNavigation.step(index, count - 1, direction);

    return OverlayMsg.Cursor({ index: next, key: items.keys[next] });
  };

  const shortcuts =
    selected === undefined
      ? HtmlKeyboard.shortcuts([])
      : HtmlKeyboard.shortcuts([
          {
            key: "ArrowDown",
            repeat: true,
            whileTyping: true,
            message: move(1),
          },
          {
            key: "ArrowUp",
            repeat: true,
            whileTyping: true,
            message: move(-1),
          },
          {
            key: "Enter",
            mod: true,
            whileTyping: true,
            message: OverlayMsg.Run({ action: selected.action, newWindow: true }),
          },
          { key: "Enter", whileTyping: true, message: OverlayMsg.Run({ action: selected.action }) },
        ]);

  const render = (i: number) => {
    const entry = i === index && selected !== undefined ? selected : items.at(i);

    const close =
      tabsOnly && Predicate.isTagged(entry.action, "FocusTab")
        ? OverlayMsg.CloseResult({ tabId: entry.action.tabId })
        : undefined;

    const row = h.button
      .key(entry.key)
      .class(i === index && "selected")
      .id("spotlight-option-" + i)
      .attr("role", "option")
      .attr("aria-posinset", String(i + 1))
      .attr("aria-setsize", String(count))
      .attr("aria-selected", i === index ? "true" : "false")
      .on("mouseup", ({ button }) => (button === 1 ? close : undefined), {
        preventDefault: true,
      })
      .on("click", OverlayMsg.Run({ action: entry.action }))
      .children(
        h.span.class("kind", entry.kind).attr("aria-hidden", "true").children(kindIcon(h, entry)),
        h.b(entry.label),
        h.small(entry.detail),
        entry.audio !== undefined && icon(h, entry.audio),
      );

    const result =
      close === undefined
        ? row
        : h.div
            .key(entry.key)
            .class("search-tab")
            .children(
              row,
              h.button
                .class("icon")
                .attr("aria-label", "Close " + entry.label)
                .on("click", close)
                .children(icon(h, "close")),
            );

    return items.startsGroup(i) ? [h.h4.key("g:" + entry.group).children(entry.group), result] : [result];
  };

  const body = (list: Component.Headless.Parts<typeof VirtualList>) => {
    const active = Array.contains(list.items, index);

    const field = h.label.class("spotlight-input").children(
      icon(h, "search"),
      palette
        .initialFocus(h.input.ref(searchInput))
        .attr("role", "combobox")
        .attr("aria-expanded", "true")
        .attr("aria-controls", "spotlight-results")
        .attr("aria-activedescendant", active ? "spotlight-option-" + index : undefined)
        .value(spotlight.text)
        .attr("placeholder", tabsOnly ? "Search tabs" : hint)
        .attr("aria-label", tabsOnly ? "Search tabs" : "Spotlight search")
        .attr("autocomplete", "off")
        .attr("spellcheck", "false")
        .on("input", ({ value }) => OverlayMsg.Search({ text: value }))
        .on("keydown", shortcuts, { preventDefault: true }),
    );

    const results = h.div.class("results").id("spotlight-results").attr("role", "listbox");
    const empty = count === 0 && h.p("No matches.");

    const options = list.viewport(results).children(
      empty,
      list.list(h.div.attr("role", "presentation")).children(
        Array.map(list.items, (i) =>
          list
            .item({
              index: i,
              element: h.div.key(items.keys[i]).attr("role", "presentation").style({ display: "flow-root" }),
            })
            .children(render(i)),
        ),
      ),
    );

    return h.div.style({ display: "contents" }).children(field, options);
  };

  return VirtualList(h, {
    props: {
      keys: items.keys,
      itemSize: 38,
      // Spotlight already limits each group. Tab Search can span thousands of pages.
      overscan: tabsOnly ? 12 : count,
      dataset: tabsOnly ? "tabs" : "spotlight",
      scrollTo:
        index < 0
          ? undefined
          : {
              target: VirtualListScrollTarget.Key({ key: items.keys[index] }),
              align: "nearest",
              id: spotlight.text,
            },
    },
    view: body,
  });
}

const success = <A>(result: AsyncResult.AsyncResult<A, string>, empty: A) =>
  AsyncResult.isSuccess(result) ? result.value : empty;

type MenuItem = readonly [MenuAction, string, string, boolean];

type TabItem = readonly [TabAction, string, string, Option.Option<string>];

type MenuEvent = typeof Events.ContextMenuRequested.Type;

/** The page's context menu in groups, each item with its shortcut and whether it can run now. */
function pageMenu(menu: MenuEvent, tab: Option.Option<Shell.Tab>): ReadonlyArray<ReadonlyArray<MenuItem>> {
  const can = (f: (item: Shell.Tab) => boolean) => Option.getOrElse(Option.map(tab, f), () => true);

  return Array.filter(
    [
      [
        ["back", "Back", keyHints.back, can((item) => item.canGoBack)],
        ["forward", "Forward", keyHints.forward, can((item) => item.canGoForward)],
        ["reload", "Reload", keyHints.reload, true],
      ],
      menu.linkUrl === undefined
        ? []
        : [
            ["openLinkInNewTab", "Open Link in New Tab", "", true],
            ["copyLinkAddress", "Copy Link Address", "", true],
          ],
      menu.srcUrl === undefined ? [] : [["saveImageAs", "Save Image As…", "", true]],
      Array.filter(
        [
          ["cut", "Cut", keyHints.cut, menu.isEditable],
          ["copy", "Copy", keyHints.copy, menu.selectionText !== undefined || menu.isEditable],
          ["paste", "Paste", keyHints.paste, menu.isEditable],
        ] satisfies ReadonlyArray<MenuItem>,
        ([, , , shown]) => shown,
      ),
      [["inspect", "Inspect", keyHints.devtools, true]],
    ] satisfies ReadonlyArray<ReadonlyArray<MenuItem>>,
    (group) => group.length > 0,
  );
}

/** A right-clicked tab's menu in groups, with a move item for every other space. */
function tabActions(
  menu: typeof Bus.cases.TabMenu.Type,
  tab: Shell.Tab,
): ReadonlyArray<ReadonlyArray<TabItem>> {
  return Array.filter(
    [
      [
        ["newTab", "New Tab", keyHints.newTab, Option.none()],
        ["reload", "Reload", keyHints.reload, Option.none()],
        ["duplicate", "Duplicate Tab", "", Option.none()],
        tab.pinned ? ["unpin", "Unpin Tab", "", Option.none()] : ["pin", "Pin Tab", "", Option.none()],
        ["mute", tab.muted ? "Unmute Tab" : "Mute Tab", "", Option.none()],
      ],
      [
        ["newWindow", "Move to New Window", "", Option.none()],
        ["splitRight", "Split Right", "", Option.none()],
      ],
      Array.map(
        Array.filter(menu.spaces, (space) => space.id !== tab.contextId),
        (space): TabItem => ["move", "Move to " + space.label, "", Option.some(space.id)],
      ),
      tab.url === settingsUrl ? [] : [["copyUrl", "Copy URL", "", Option.none()]],
      [
        ["close", "Close Tab", keyHints.closeTab, Option.none()],
        ["closeOthers", "Close Other Tabs", "", Option.none()],
        ["closeBelow", "Close Tabs Below", "", Option.none()],
        ["reopen", "Reopen Closed Tab", keyHints.reopenTab, Option.none()],
      ],
    ] satisfies ReadonlyArray<ReadonlyArray<TabItem>>,
    (group) => group.length > 0,
  );
}

/** Where a menu opened at `at` goes so all of it stays on screen. */
function placeMenu(
  at: { readonly x: number; readonly y: number },
  groups: ReadonlyArray<ReadonlyArray<unknown>>,
  viewport: { readonly width: number; readonly height: number },
) {
  const height = Array.reduce(groups, 10, (sum, group) => sum + group.length * 28 + 9);

  return {
    x: Math.max(6, Math.min(at.x, viewport.width - 250)),
    y: Math.max(6, Math.min(at.y, viewport.height - height - 6)),
  };
}

/** The find bar and the zoom level, floating over the top of the active page. */
function pageBar(h: Html.H<Message>, m: Model, findOpen: boolean) {
  const findKeys = HtmlKeyboard.shortcuts([
    { key: "Enter", shift: false, whileTyping: true, message: OverlayMsg.FindStep({ forward: true }) },
    { key: "Enter", shift: true, whileTyping: true, message: OverlayMsg.FindStep({ forward: false }) },
    {
      key: "g",
      mod: true,
      shift: false,
      whileTyping: true,
      message: OverlayMsg.FindStep({ forward: true }),
    },
    {
      key: "g",
      mod: true,
      shift: true,
      whileTyping: true,
      message: OverlayMsg.FindStep({ forward: false }),
    },
    { key: "Escape", whileTyping: true, message: OverlayMsg.FindClose() },
  ]);

  return [
    Shell.overlay(h, { open: findOpen })
      .class("find-bar", "glass")
      .attr("role", "search")
      .attr("aria-label", "Find in page")
      .style({
        top: m.stage.y + 10 + "px",
        left: Math.max(8, m.stage.x + m.stage.width - 382) + "px",
      })
      .children(
        findOpen && [
          icon(h, "search"),
          h.input
            .ref(findInput)
            .value(m.find.text)
            .attr("placeholder", "Find in page")
            .attr("aria-label", "Find in page")
            .attr("autocomplete", "off")
            .attr("spellcheck", "false")
            .on("input", ({ value }) => OverlayMsg.FindEdit({ text: value }))
            .on("keydown", findKeys, { preventDefault: true }),
          h.span
            .class("find-count", m.find.text !== "" && m.find.total === 0 && "none")
            .attr("aria-live", "polite")
            .children(m.find.text === "" ? "" : m.find.active + "/" + m.find.total),
          h.i.class("find-divider"),
          h.button
            .class("icon")
            .attr("aria-label", "Previous match")
            .attr("title", "Previous (" + keyHints.previousMatch + ")")
            .disabled(m.find.total === 0)
            .on("click", OverlayMsg.FindStep({ forward: false }))
            .children(icon(h, "up")),
          h.button
            .class("icon")
            .attr("aria-label", "Next match")
            .attr("title", "Next (" + keyHints.nextMatch + ")")
            .disabled(m.find.total === 0)
            .on("click", OverlayMsg.FindStep({ forward: true }))
            .children(icon(h, "down")),
          h.button
            .class("icon")
            .attr("aria-label", "Close find bar")
            .attr("title", "Close (esc)")
            .on("click", OverlayMsg.FindClose())
            .children(icon(h, "close")),
        ],
      ),
    Shell.overlay(h, { open: m.zoom !== null })
      .class("zoom-pill", "glass")
      .attr("role", m.zoom === null ? undefined : "status")
      .style({ top: m.stage.y + 12 + "px", left: m.stage.x + m.stage.width / 2 + "px" })
      .children(m.zoom !== null && [icon(h, "zoom"), zoomPercent(m.zoom.factor)]),
  ];
}

const versionChanges = Subscription.make(
  "overlay/version",
  Stream.callback<Message>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => watchShellVersion(() => Queue.offerUnsafe(queue, OverlayMsg.ReloadRequested()))),
      (stop) => Effect.sync(stop),
    ),
  ),
);

const OverlayRoot = Html.component({
  name: "Overlay",
  props: OverlayProps,
  model: Model,
  message: OverlayMsg,
  queries: {
    tabs: { query: Shell.Tabs, args: ({ model }) => (model.tabs === null ? {} : undefined) },
    suggestions: {
      query: Shell.Autocomplete,
      dropPrevious: true,
      args: ({ model }) => {
        const box = model.omnibox;

        if (box.open && box.draft !== "") {
          return { input: box.draft, preventInlineAutocomplete: box.preventInline };
        }

        const input = model.spotlight.open && model.spotlight.tabsOnly !== true ? model.spotlight.text : "";

        return input === "" ? undefined : { input };
      },
    },
    history: {
      query: Shell.History,
      args: ({ model }) =>
        model.spotlight.open && model.spotlight.tabsOnly !== true
          ? { query: model.spotlight.text, limit: 8 }
          : undefined,
    },
    bookmarks: {
      query: Shell.Bookmarks,
      args: ({ model }) =>
        (model.spotlight.open && model.spotlight.tabsOnly !== true) ||
        Predicate.isTagged(model.popup, "Editor")
          ? {}
          : undefined,
    },
    extensions: {
      query: Shell.Extensions,
      args: ({ model }) =>
        Predicate.isTagged(model.popup, "Extensions") ||
        Array.some(model.notifications, (item) => extensionId(item.origin) !== undefined) ||
        (model.spotlight.open && model.spotlight.tabsOnly !== true)
          ? {}
          : undefined,
    },
    entries: {
      query: Shell.HistoryEntries,
      dropPrevious: true,
      args: ({ model }) =>
        Predicate.isTagged(model.popup, "HistoryMenu") ? { tabId: model.popup.tabId } : undefined,
    },
    closed: {
      query: Shell.RecentlyClosed,
      args: ({ model }) =>
        model.spotlight.open ? { limit: model.spotlight.tabsOnly === true ? 24 : 8 } : undefined,
    },
  },
}).make({
  init: ($) =>
    $.set({
      ...$.props,
      spotlight: { open: false, text: "", cursor: 0 },
      target: null,
      tabs: null,
      tabsRevision: 0,
      omnibox: idleOmnibox(0, zeroRect),
      menu: null,
      reloadPending: false,
      permissions: [],
      notifications: [],
      hoveredNotification: null,
      focusedNotification: null,
      dialog: null,
      prompt: "",
      serial: 0,
      pendingBlur: null,
      windowFocused: true,
      stage: { x: 0, y: 0, width: 0, height: 0 },
      find: { open: false, focusRequested: false, tabId: "", text: "", active: 0, total: 0 },
      zoom: null,
      tabMenu: null,
      popup: null,
      pendingBookmark: null,
      star: { x: 0, y: 0, width: 0, height: 0 },
      spaces: [],
    }).run(post(Bus.cases.Hello.make({}))),
  subscriptions: ({ model, queries }) => {
    const results =
      model.omnibox.open && !queries.suggestions.waiting && AsyncResult.isSuccess(queries.suggestions)
        ? [
            Subscription.make(
              "shell/omnibox-results",
              String(model.omnibox.preventInline) + model.omnibox.draft,
              (): Stream.Stream<Message> =>
                Stream.succeed(
                  OverlayMsg.OmniboxResults({
                    text: model.omnibox.draft,
                    preventInline: model.omnibox.preventInline,
                  }),
                ),
            ),
          ]
        : [];

    // A shortcut can reach this layer before the selected tab and its input render.
    const focusFind =
      model.find.focusRequested && findVisible(model, model.tabs ?? success(queries.tabs, []))
        ? [
            Subscription.make("overlay/focus-find", model.find.tabId, (tabId) =>
              Stream.succeed(OverlayMsg.FocusFind({ tabId })),
            ),
          ]
        : [];

    const reloads = model.autoReload === true ? [versionChanges] : [];

    return [
      ...results,
      ...focusFind,
      ...reloads,
      onBus((message) => OverlayMsg.Received({ message })),
      // The host tells every layer when tabs change; without this, ⌘F, Escape and zoom would act on
      // whichever tab was active when this layer last asked.
      Shell.onTabs((tabs, revision) => OverlayMsg.TabsChanged({ tabs, revision })),
      Shell.onAutocompleteUpdated((event) => OverlayMsg.AutocompleteUpdated({ event })),
      Shell.onTabUpdated(({ tab, revision }) => OverlayMsg.TabUpdated({ tab, revision })),
      Shell.onTabTargetUrl(({ tabId, url }) => OverlayMsg.TargetUrl({ tabId, url })),
      Shell.onExtensions(({ extensions }) => OverlayMsg.ExtensionsChanged({ extensions })),
      Shell.onAgentAccessChanged(({ reviewRequestId }) =>
        OverlayMsg.AccessChanged({ requestId: reviewRequestId }),
      ),
      Shell.onContextMenu((event) => OverlayMsg.ContextMenu({ event })),
      Shell.onPermission((event) => OverlayMsg.Permission({ event })),
      Shell.onNotification((event) => OverlayMsg.Notification({ event })),
      Shell.onDialog((event) => OverlayMsg.Dialog({ event })),
      Shell.onFindResult(({ tabId, activeMatchOrdinal, numberOfMatches }) =>
        OverlayMsg.FindResult({ tabId, active: activeMatchOrdinal, total: numberOfMatches }),
      ),
      ...Option.toArray(
        Option.map(Option.fromNullishOr(model.zoom), (zoom) =>
          Subscription.make("overlay/zoom", zoom.id, (id) =>
            zoomLifetime.pipe(Effect.sleep, Effect.as(OverlayMsg.ZoomExpire({ id })), Stream.fromEffect),
          ),
        ),
      ),
      // Keyed by what it says, so that an updated one gets its full time again.
      ...Array.map(
        Array.filter(
          model.notifications,
          (item) =>
            item.requireInteraction === false &&
            item.id !== model.hoveredNotification &&
            item.id !== model.focusedNotification,
        ),
        ({ id, title, body }) =>
          Subscription.make("overlay/notification", JSON.stringify([id, title, body]), () =>
            notificationLifetime.pipe(
              Effect.sleep,
              Effect.as(OverlayMsg.NotificationExpire({ id })),
              Stream.fromEffect,
            ),
          ),
      ),
      HtmlSubscription.onWindow("focus", OverlayMsg.LayerFocused()),
      HtmlSubscription.onWindow("blur", OverlayMsg.LayerBlurred()),
      Shell.onWindowState(({ state }) => OverlayMsg.WindowFocus({ focused: state.focused })),
      HtmlSubscription.onWindow("resize", ({ width, height }) => OverlayMsg.Resize({ width, height })),
      // In the Layer 2 page itself ⌘K must work too, since focus can sit there.
      HtmlSubscription.shortcuts(
        model.standalone
          ? [{ key: "k", mod: true, whileTyping: true, message: OverlayMsg.OpenSpotlight() }]
          : [],
      ),
    ];
  },
  update: ($, msg) => {
    const m = $.model;
    const tabs = m.tabs ?? success($.queries.tabs, []);

    const snapshot = ({
      tabs: changed,
      revision,
    }: Pick<typeof OverlayMsg.cases.TabsChanged.Type, "tabs" | "revision">) =>
      revision !== undefined && revision < m.tabsRevision
        ? m
        : {
            ...m,
            tabs: changed,
            tabsRevision: revision ?? m.tabsRevision,
            spotlight:
              m.spotlight.tabsOnly === true
                ? {
                    ...m.spotlight,
                    cursor: tabSearchCursor(
                      m.spotlight.text,
                      m.spotlight.cursor,
                      tabs,
                      changed,
                      success($.queries.closed, []),
                    ),
                  }
                : m.spotlight,
            target:
              m.target !== null &&
              Array.some(
                changed,
                (tab) => tab.active && tab.id === m.target?.tabId && tab.url === current?.url && !tab.loading,
              )
                ? m.target
                : null,
            popup:
              (Predicate.isTagged(m.popup, "HistoryMenu") ||
                (Predicate.isTagged(m.popup, "BrowserPanel") && m.popup.kind === "site")) &&
              !Array.some(changed, (tab) => tab.active && tab.id === current?.id && tab.url === current.url)
                ? null
                : m.popup,
          };

    const active = activeTab(tabs);
    const nativeActive = Option.getOrUndefined(active);
    const current = Option.getOrUndefined(Option.filter(active, (tab) => inSpace(tab, m.activeSpaceId)));
    const selected = pendingTab(tabs, m.activeSpaceId, m.pendingTabId) ?? current;

    const absolute = (url: string) => (Str.startsWith("/")(url) ? m.origin + url : url);

    const closed = (next: Model): Model => ({ ...next, spotlight: { open: false, text: "", cursor: 0 } });

    const box = m.omnibox;

    const closeEditor = (next: Model, restoreFocus: boolean, url?: string) =>
      box.open
        ? $.set({ ...next, omnibox: idleOmnibox(box.version, zeroRect) }).run(
            report(Shell.StopAutocomplete.make({})),
            post(Bus.cases.OmniboxDone.make({ version: box.version, url, restoreFocus })),
          )
        : $.set(next);

    const claimFocus = (next: Model) => {
      const opened = closeEditor(next, false);

      return m.standalone ? opened.run(report(Shell.FocusLayer.make({ layer: "overlay" }))) : opened;
    };

    const selectAll = HtmlCommand.select(omniboxInput, () => Component.noop);
    const focusInput = HtmlCommand.focus(omniboxInput, () => Component.noop);

    const suggestions =
      AsyncResult.isSuccess($.queries.suggestions) && !$.queries.suggestions.waiting
        ? $.queries.suggestions.value
        : undefined;

    const applySuggestions = (result: Response<"autocomplete.query">) => {
      const fresh = uniqueMatches(result.matches);
      const pending = result.done === false && fresh.length < 2 && box.matches.length > fresh.length;
      const matches = pending ? box.matches : fresh;
      const top = matches[0];

      const suffix =
        !pending && !box.preventInline && box.cursor < 0 && top?.allowedToBeDefaultMatch === true
          ? (top.inlineAutocompletion ?? "")
          : "";

      const next = $.set({ ...m, omnibox: { ...box, matches, pending, queryId: result.queryId, suffix } });

      return suffix === "" || suffix === box.suffix
        ? next
        : next.run(
            HtmlCommand.select(omniboxInput, () => Component.noop, {
              start: box.draft.length,
              end: box.draft.length + suffix.length,
            }),
          );
    };

    const returnToPage = (next: Model) =>
      selected !== undefined && m.standalone
        ? $.set(next).run(report(Shell.FocusTab.make({ tabId: selected.id })))
        : $.set(next);

    const copy = (url: string, tabId?: string) =>
      CopyURL.make({
        url,
        tabId: m.standalone ? tabId : undefined,
      }).pipe(
        Command.match({
          onFailure: (text) => OverlayMsg.Toast({ text }),
          onSuccess: () => OverlayMsg.Copied(),
        }),
      );

    const changed = () => OverlayMsg.BookmarksChanged();
    const failed = (text: string) => OverlayMsg.Toast({ text });

    const clear = {
      ...closed(m),
      find: m.find.focusRequested ? { ...m.find, focusRequested: false } : m.find,
      pendingBlur: null,
      popup: null,
      menu: null,
      tabMenu: null,
      pendingBookmark: null,
    };

    const settings = () => $.set(clear).run(post(Bus.cases.SquishySettings.make({})));

    const edit = (node: Shell.Bookmark, page: boolean) =>
      claimFocus({
        ...clear,
        popup: Editor.make({
          original: node,
          draft: node,
          page,
          x: m.popup !== null && "x" in m.popup ? m.popup.x : 0,
          y: m.popup !== null && "y" in m.popup ? m.popup.y : 0,
        }),
      });

    const find = {
      Open: (tab: typeof current) => {
        if (tab === undefined) {
          return m;
        }

        const text = m.find.tabId === tab.id ? m.find.text : "";

        const opened = claimFocus({
          ...clear,
          find: { open: true, focusRequested: true, tabId: tab.id, text, active: 0, total: 0 },
        });

        return text === ""
          ? opened
          : opened.run(report(Shell.FindInPage.make({ tabId: tab.id, query: text })));
      },
      Zoom: (tab: Shell.Tab, direction: 1 | -1 | 0) => {
        const factor = direction === 0 ? 1 : stepZoom(tab.zoomFactor, direction);

        return $.set({ ...m, zoom: { id: m.serial + 1, factor }, serial: m.serial + 1 }).run(
          report(Shell.SetZoom.make({ tabId: tab.id, zoomFactor: factor })),
        );
      },
      Bookmark: (tab: typeof current) => {
        if (tab === undefined || !canBookmark(tab.url) || m.pendingBookmark !== null) {
          return m;
        }

        return closeEditor({ ...clear, pendingBookmark: tab.url }, false).run(
          BookmarkPage.make({ title: tabTitle(tab), url: tab.url }).pipe(
            Command.match({
              onSuccess: (node) => OverlayMsg.BookmarkReady({ node }),
              onFailure: (reason) => OverlayMsg.BookmarkFailed({ reason }),
            }),
          ),
        );
      },
    };

    const reload = (next: Model) =>
      next.dialog !== null || next.permissions.length > 0
        ? { ...next, reloadPending: true }
        : $.set({ ...next, reloadPending: false }).run(report(Shell.ReloadShell.make({})));

    const answered = (next: Model) => (next.reloadPending ? reload(next) : next);

    const open = {
      OpenSpotlight: () => {
        if (m.spotlight.open) {
          return nativeActive !== undefined
            ? $.set(closed(m)).run(report(Shell.FocusTab.make({ tabId: nativeActive.id })))
            : closed(m);
        }

        return claimFocus({ ...clear, spotlight: { open: true, text: "", cursor: 0 } });
      },
      Run: ({ action, newWindow }: Of<"Run">) => {
        const next = closed(m);

        if (newWindow === true) {
          const own = Match.value(action).pipe(
            Match.tags({
              OpenUrl: ({ url }) => Option.some(Bus.cases.OpenInNewWindow.make({ url: absolute(url) })),
              FocusTab: ({ tabId }) => Option.some(Bus.cases.MoveToNewWindow.make({ tabId })),
            }),
            Match.orElse(() => Option.none()),
          );

          if (Option.isSome(own)) {
            return $.set(next).run(post(own.value));
          }
        }

        return Match.value(action).pipe(
          Match.tagsExhaustive({
            // Picking the page behind an empty Space may produce no browser activation event.
            FocusTab: ({ tabId }) =>
              $.set(next).run(
                nativeActive?.id === tabId
                  ? post(Bus.cases.FocusTab.make({ tabId }))
                  : report(Shell.FocusTab.make({ tabId })),
              ),
            OpenUrl: ({ url }) =>
              $.set(next).run(
                report(
                  Shell.CreateTab.make({
                    url: absolute(url),
                    contextId: m.activeSpaceId ?? current?.contextId ?? defaultContextId,
                    active: true,
                  }),
                ),
              ),
            ManageExtension: ({ extensionId }) =>
              $.set(next).run(post(Bus.cases.ManageExtensions.make({ extensionId }))),
            SelectSpace: ({ contextId }) =>
              $.set(next).run(
                post(
                  Bus.cases.ChangeSpace.make({ change: SpaceChange.cases.SelectSpace.make({ contextId }) }),
                ),
              ),
            Restore: ({ sessionId }) => $.set(next).run(report(Shell.RestoreClosedTab.make({ sessionId }))),
            Command: ({ command }) =>
              Match.value(command).pipe(
                Match.when("squishySettings", settings),
                Match.when("reload", () => reload(next)),
                Match.orElse((key) => $.set(next).run(post(busCommands[key]))),
              ),
          }),
        );
      },
    };

    return Match.value(msg).pipe(
      Match.tagsExhaustive({
        ...open,
        TabsChanged: snapshot,
        TargetUrl: ({ tabId, url }) =>
          box.open || current?.id !== tabId
            ? m
            : { ...m, target: url === "" ? null : { tabId, url, right: m.target?.right ?? false } },
        FlipStatus: () => (m.target === null ? m : { ...m, target: { ...m.target, right: !m.target.right } }),
        CloseResult: ({ tabId }) =>
          $.run(
            Shell.CloseTab.make({ tabId }).pipe(
              Command.match({ onSuccess: () => OverlayMsg.ResultClosed(), onFailure: failed }),
            ),
          ),
        ResultClosed: () => {
          if (!m.spotlight.open || m.spotlight.tabsOnly !== true) {
            return m;
          }

          const focused = $.run(HtmlCommand.focus(searchInput, () => Component.noop));

          return m.standalone ? focused.run(report(Shell.FocusLayer.make({ layer: "overlay" }))) : focused;
        },
        PanelAction: ({ event }) =>
          Match.value(event).pipe(
            Match.tagsExhaustive({
              Close: () => returnToPage(clear),
              SquishySettings: settings,
              NewTab: () => $.set(clear).run(post(Bus.cases.NewTab.make({}))),
              DevTools: () => $.set(clear).run(post(Bus.cases.OpenDevTools.make({}))),
              Page: ({ page }) => $.set(clear).run(post(Bus.cases.BrowserPage.make({ page }))),
              Space: ({ change }) =>
                $.set(Predicate.isTagged(change, "RecolorSpace") ? m : clear).run(
                  post(Bus.cases.ChangeSpace.make({ change })),
                ),
              Find: () => find.Open(selected),
              Reload: ({ tabId, bypassCache }) =>
                returnToPage(clear).run(report(Shell.ReloadTab.make({ tabId, bypassCache }))),
              Window: ({ command }) => $.set(clear).run(report(Shell.RunCommand.make({ command }))),
              Error: ({ text }) => $.run(notify(text, true)),
              Success: ({ text }) => returnToPage(clear).run(notifySuccess(text)),
            }),
          ),
        AutocompleteUpdated: ({ event }) => {
          if (m.spotlight.open) {
            const initial = $.queries.suggestions;
            const id = AsyncResult.isSuccess(initial) && !initial.waiting ? initial.value.queryId : undefined;

            return acceptsUpdate(event, m.spotlight.text, m.spotlight.queryId, id)
              ? $.set({ ...m, spotlight: { ...m.spotlight, queryId: event.queryId } }).run(
                  Shell.SyncAutocomplete.make({ event }).pipe(Command.asNoop),
                )
              : m;
          }

          if (!box.open || !acceptsUpdate(event, box.draft, box.queryId, suggestions?.queryId)) {
            return m;
          }

          return applySuggestions(event);
        },
        TabUpdated: ({ tab, revision }) => {
          if (revision !== undefined && revision < m.tabsRevision) {
            return m;
          }

          const updated = patchMetadata(tabs, tab);

          // Only a full strip can advance the revision that orders structural snapshots.
          return updated === tabs ? m : snapshot({ tabs: updated });
        },
        Received: ({ message }) =>
          Match.value(message).pipe(
            Match.tags({
              Spotlight: () => open.OpenSpotlight(),
              TabSearch: () =>
                m.spotlight.tabsOnly === true
                  ? returnToPage(clear)
                  : claimFocus({ ...clear, spotlight: { open: true, tabsOnly: true, text: "", cursor: 0 } }),
              RefocusOmnibox: () => (box.open ? $.run(focusInput, selectAll) : m),
              PageShortcut: ({ id, tabId }) => {
                const tab = Option.getOrUndefined(Array.findFirst(tabs, (entry) => entry.id === tabId));

                if (tab === undefined) {
                  return m;
                }

                return Match.value(id).pipe(
                  Match.when("copyUrl", () => $.run(copy(tab.url, tab.id))),
                  Match.when("find", () => find.Open(tab)),
                  Match.when("zoomIn", () => find.Zoom(tab, 1)),
                  Match.when("zoomOut", () => find.Zoom(tab, -1)),
                  Match.when("zoomReset", () => find.Zoom(tab, 0)),
                  Match.when("bookmark", () => find.Bookmark(tab)),
                  Match.exhaustive,
                );
              },
              Bookmark: ({ tabId }) =>
                find.Bookmark(
                  tabId === undefined
                    ? current
                    : Option.getOrUndefined(Array.findFirst(tabs, (t) => t.id === tabId)),
                ),
              BookmarkAnchor: ({ anchor }) => ({ ...m, star: anchor }),
              Extensions: (popup) => claimFocus({ ...clear, popup }),
              ExtensionMenu: (popup) => claimFocus({ ...clear, popup }),
              BookmarkMenu: (popup) => claimFocus({ ...clear, popup }),
              BookmarkFolder: (popup) => claimFocus({ ...clear, popup }),
              Stage: ({ rect, contextId, pendingTabId }) =>
                $.evolve({ stage: rect, activeSpaceId: contextId, pendingTabId }),
              BrowserPanel: (popup) => claimFocus({ ...clear, popup }),
              HistoryMenu: (popup) => claimFocus({ ...clear, popup }),
              // A delayed Layer 0 copy can predate direct metadata events on the same strip.
              Tabs: (event) => (m.tabs !== null && event.revision === m.tabsRevision ? m : snapshot(event)),
              // Layer 0 says when it starts; ask it where the page is if this layer started first.
              Ready: () => (m.stage.width === 0 ? $.run(post(Bus.cases.Hello.make({}))) : m),
              Spaces: ({ spaces }) => ({ ...m, spaces }),
              TabMenu: (menu) => claimFocus({ ...clear, tabMenu: menu }),
              Omnibox: ({ version, anchorRect, initialText, selectAll: select }) => {
                if (version <= box.version) {
                  return m;
                }

                const omnibox = {
                  ...idleOmnibox(version, anchorRect),
                  open: true,
                  draft: initialText,
                  preventInline: true,
                };

                const opened = $.set({ ...clear, target: null, omnibox }).run(focusInput);
                const editing = box.open ? opened.run(report(Shell.StopAutocomplete.make({}))) : opened;

                return select ? editing.run(selectAll) : editing;
              },
              OmniboxClose: ({ version }) => {
                if (version < box.version) {
                  return m;
                }

                const reset = $.set({ ...m, omnibox: idleOmnibox(version, zeroRect) });

                return box.open ? reset.run(report(Shell.StopAutocomplete.make({}))) : reset;
              },
            }),
            Match.orElse(() => m),
          ),
        FocusFind: ({ tabId }) =>
          m.find.focusRequested && tabId === m.find.tabId && findVisible(m, tabs)
            ? $.evolve({ find: { ...m.find, focusRequested: false } }).run(
                HtmlCommand.focus(findInput, () => Component.noop),
                HtmlCommand.select(findInput, () => Component.noop),
              )
            : m,
        FindEdit: ({ text }) => {
          const next = { ...m, find: { ...m.find, text, active: 0, total: 0 } };

          return $.set(next).run(
            text === ""
              ? report(Shell.StopFindInPage.make({ tabId: m.find.tabId, action: "clear" }))
              : report(Shell.FindInPage.make({ tabId: m.find.tabId, query: text })),
          );
        },
        FindStep: ({ forward }) =>
          m.find.text === ""
            ? m
            : $.run(
                report(
                  Shell.FindInPage.make({
                    tabId: m.find.tabId,
                    query: m.find.text,
                    forward,
                    findNext: true,
                  }),
                ),
              ),
        FindClose: () =>
          m.find.open
            ? returnToPage({
                ...m,
                find: { ...m.find, open: false, focusRequested: false, active: 0, total: 0 },
              }).run(report(Shell.StopFindInPage.make({ tabId: m.find.tabId, action: "clear" })))
            : m,
        FindResult: ({ tabId, active, total }) =>
          tabId === m.find.tabId ? { ...m, find: { ...m.find, active, total } } : m,
        ZoomExpire: ({ id }) => (m.zoom?.id === id ? { ...m, zoom: null } : m),
        AccessChanged: ({ requestId }) =>
          requestId === undefined ||
          m.dialog !== null ||
          m.popup !== null ||
          m.pendingBookmark !== null ||
          m.spotlight.open ||
          box.open
            ? m
            : claimFocus({ ...clear, popup: AccessReview.make({ requestId }) }),
        LayerFocused: () => ({ ...m, pendingBlur: null }),
        WindowFocus: ({ focused }) => (focused === m.windowFocused ? m : { ...m, windowFocused: focused }),
        LayerBlurred: () => {
          if (m.popup === null && !(m.standalone && box.open)) {
            return { ...m, tabMenu: null };
          }

          // A native layer handoff can deliver the previous blur while this popup claims focus.
          const id = m.serial + 1;

          return $.evolve({ serial: id, pendingBlur: id }).run(
            HtmlCommand.waitForPaint(() => OverlayMsg.ConfirmBlur({ id })),
          );
        },
        ConfirmBlur: ({ id }) => {
          if (m.pendingBlur !== id) {
            return m;
          }

          const next = { ...m, pendingBlur: null, popup: null };

          return m.windowFocused && box.open ? closeEditor(next, false) : next;
        },
        ExtensionsChanged: ({ extensions }) =>
          $.run(Shell.SyncExtensions.make({ extensions }).pipe(Command.asNoop)),
        TriggerExtension: ({ extensionId }) => {
          if (!Predicate.isTagged(m.popup, "Extensions")) {
            return m;
          }

          const { x, y, width, height, tabId } = m.popup;

          return $.set(clear).run(
            report(Shell.TriggerExtension.make({ extensionId, tabId, anchor: { x, y, width, height } })),
          );
        },
        ManageExtensions: (message) => $.set(clear).run(post(message)),
        SetExtensionPin: ({ extensionId, pinned }) => {
          const popup = m.popup;

          const next = Predicate.isTagged(popup, "Extensions")
            ? $.set({ ...m, popup: { ...popup, pins: { ...popup.pins, [extensionId]: pinned } } })
            : returnToPage(clear);

          return next.run(post(Bus.cases.SetExtensionPin.make({ extensionId, pinned })));
        },
        PopupClose: () => (m.popup === null ? m : returnToPage({ ...m, popup: null })),
        HistoryPick: ({ tabId, index }) =>
          $.set(clear).run(report(Shell.GoToHistoryIndex.make({ tabId, index }))),
        BookmarkReady: ({ node }) =>
          (m.pendingBookmark === node.url ? edit(node, true) : $.set({ ...m, pendingBookmark: null })).run(
            post(Bus.cases.BookmarksChanged.make({})),
          ),
        BookmarkFailed: ({ reason }) => $.set({ ...m, pendingBookmark: null }).run(notify(reason, true)),
        BookmarksChanged: () => $.run(post(Bus.cases.BookmarksChanged.make({}))),
        BookmarkCommand: ({ message }) =>
          (Bus.guards.SetBookmarksBar(message) ? returnToPage(clear) : $.set(clear)).run(post(message)),
        AddBookmark: ({ folder }) => {
          const popup = m.popup;

          if (!Predicate.isTagged(popup, "BookmarkMenu")) {
            return m;
          }

          const { node, tabId, x, y } = popup;
          const parentId = node?.url === undefined ? node?.id : node.parentId;

          const tab = Option.getOrUndefined(
            Array.findFirst(tabs, (item) => item.id === tabId && canBookmark(item.url)),
          );

          const item = folder
            ? { title: "" }
            : { title: tab === undefined ? "" : tabTitle(tab), url: tab?.url ?? "" };

          return claimFocus({
            ...clear,
            popup: Editor.make({
              original: null,
              page: false,
              x,
              y,
              draft: parentId === undefined ? item : { ...item, parentId },
            }),
          });
        },
        BookmarkAction: ({ action, node }) => {
          const popup = m.popup;

          if (
            popup === null ||
            Predicate.isTagged(popup, "AccessReview") ||
            Predicate.isTagged(popup, "HistoryMenu") ||
            Predicate.isTagged(popup, "ExtensionMenu") ||
            Predicate.isTagged(popup, "Extensions")
          ) {
            return m;
          }

          const target = Predicate.isTagged(popup, "Editor")
            ? current
            : Option.getOrUndefined(
                Array.findFirst(tabs, (tab) => tab.id === popup.tabId && inSpace(tab, m.activeSpaceId)),
              );

          const openTab = (url: string, active: boolean) =>
            report(
              Shell.CreateTab.make({
                url,
                active,
                contextId: m.activeSpaceId ?? target?.contextId ?? defaultContextId,
              }),
            );

          return Match.value(action).pipe(
            Match.when("edit", () => edit(node, false)),
            Match.when("delete", () =>
              returnToPage(clear).run(
                Shell.RemoveBookmark.make({ id: node.id }).pipe(
                  Command.match({ onSuccess: changed, onFailure: failed }),
                ),
              ),
            ),
            Match.when("copy", () => $.set(clear).run(copy(node.url ?? ""))),
            Match.when("all", () =>
              $.set(clear).run(...Array.map(bookmarkUrls(node), (url, i) => openTab(url, i === 0))),
            ),
            Match.when("background", () => returnToPage(clear).run(openTab(node.url ?? "", false))),
            Match.when("open", () => {
              if (node.url === undefined && Predicate.isTagged(popup, "BookmarkFolder")) {
                return {
                  ...clear,
                  popup: Bus.cases.BookmarkFolder.make({ ...popup, node }),
                };
              }

              if (node.url === undefined) {
                return m;
              }

              return Predicate.isTagged(popup, "BookmarkFolder") && target !== undefined
                ? $.set(clear).run(
                    report(Shell.Navigate.make({ tabId: target.id, url: node.url })),
                    report(Shell.FocusTab.make({ tabId: target.id })),
                  )
                : $.set(clear).run(openTab(node.url, true));
            }),
            Match.exhaustive,
          );
        },
        BookmarkDraft: ({ field, value }) =>
          Predicate.isTagged(m.popup, "Editor")
            ? { ...m, popup: { ...m.popup, draft: { ...m.popup.draft, [field]: value } } }
            : m,
        BookmarkSave: () => {
          if (!Predicate.isTagged(m.popup, "Editor")) {
            return m;
          }

          const { draft, original } = m.popup;

          if (original === null) {
            if (!validNewBookmark(draft)) {
              return m;
            }

            return returnToPage(clear).run(
              Shell.CreateBookmark.make(draft).pipe(Command.match({ onSuccess: changed, onFailure: failed })),
            );
          }

          const patch: BookmarkPatch = {};

          if (draft.title !== original.title) {
            patch.title = draft.title;
          }

          if (draft.url !== original.url && draft.url !== undefined) {
            patch.url = draft.url;
          }

          if (draft.parentId !== original.parentId && draft.parentId !== undefined) {
            patch.parentId = draft.parentId;
          }

          if (patch.title === undefined && patch.url === undefined && patch.parentId === undefined) {
            return returnToPage(clear);
          }

          return returnToPage(clear).run(
            Shell.UpdateBookmark.make({ id: original.id, ...patch }).pipe(
              Command.match({ onSuccess: changed, onFailure: failed }),
            ),
          );
        },
        DismissTabMenu: () => returnToPage({ ...m, tabMenu: null }),
        TabMenuRun: ({ action, contextId }) => {
          const menu = m.tabMenu;

          if (menu === null) {
            return m;
          }

          const next = { ...m, tabMenu: null };
          const tabId = menu.tabId;
          const tab = Array.findFirst(tabs, (item) => item.id === tabId);

          if (Option.isNone(tab) || (action === "newWindow" && tabs.length <= 1)) {
            return next;
          }

          const muted = tab.value.muted;

          return $.set(next).run(
            Match.value(action).pipe(
              Match.when("newTab", () => post(Bus.cases.NewTab.make({}))),
              Match.when("closeOthers", () => post(Bus.cases.CloseGroup.make({ tabId, below: false }))),
              Match.when("closeBelow", () => post(Bus.cases.CloseGroup.make({ tabId, below: true }))),
              Match.when("copyUrl", () => copy(tab.value.url, tabId)),
              Match.when("reopen", () => report(Shell.RestoreClosedTab.make({}))),
              Match.when("splitRight", () => post(Bus.cases.SplitRight.make({ tabId }))),
              Match.when("duplicate", () => report(Shell.DuplicateTab.make({ tabId }))),
              Match.when("pin", () => report(Shell.SetPinned.make({ tabId, pinned: true }))),
              Match.when("unpin", () => report(Shell.SetPinned.make({ tabId, pinned: false }))),
              Match.when("mute", () => report(Shell.SetMuted.make({ tabId, muted: !muted }))),
              Match.when("unmute", () => report(Shell.SetMuted.make({ tabId, muted: false }))),
              Match.when("reload", () => report(Shell.ReloadTab.make({ tabId }))),
              Match.when("close", () => post(Bus.cases.CloseTab.make({ tabId }))),
              Match.when("newWindow", () => post(Bus.cases.MoveToNewWindow.make({ tabId }))),
              Match.when("move", () =>
                report(Shell.MoveToContext.make({ tabId, contextId: contextId ?? defaultContextId })),
              ),
              Match.exhaustive,
            ),
          );
        },
        CloseSpotlight: () =>
          m.standalone && nativeActive !== undefined
            ? $.set(closed(m)).run(report(Shell.FocusTab.make({ tabId: nativeActive.id })))
            : closed(m),
        Search: ({ text }) => ({
          ...m,
          spotlight: {
            ...m.spotlight,
            text,
            cursor: 0,
            cursorKey: undefined,
            queryId: text === m.spotlight.text ? m.spotlight.queryId : undefined,
          },
        }),
        Cursor: ({ index, key }) => ({
          ...m,
          spotlight: { ...m.spotlight, cursor: index, cursorKey: key },
        }),
        ContextMenu: ({ event }) => closeEditor({ ...clear, menu: event }, false),
        DismissMenu: () =>
          m.menu === null
            ? m
            : $.set({ ...m, menu: null }).run(
                report(Shell.ContextMenuAction.make({ menuId: m.menu.menuId, action: "dismiss" })),
              ),
        Menu: ({ action }) => {
          const menu = m.menu;

          if (menu === null) {
            return m;
          }

          return $.set({ ...m, menu: null }).run(
            report(Shell.ContextMenuAction.make({ menuId: menu.menuId, action })),
          );
        },
        ReloadRequested: () => reload(m),
        Permission: ({ event }) => ({ ...m, permissions: [...m.permissions, event] }),
        Respond: ({ requestId, decision }) =>
          $.run(
            Shell.RespondPermission.make({ requestId, decision }).pipe(
              Command.match({
                onSuccess: () => OverlayMsg.PermissionAnswered({ requestId }),
                onFailure: failed,
              }),
            ),
          ),
        PermissionAnswered: ({ requestId }) =>
          answered({
            ...m,
            permissions: Array.filter(m.permissions, (item) => item.requestId !== requestId),
          }),
        Notification: ({ event }) =>
          // One with the same id replaces the earlier one.
          withNotifications(
            m,
            Array.takeRight([...Array.filter(m.notifications, (item) => item.id !== event.id), event], 4),
          ),
        NotificationHover: ({ id }) => ({ ...m, hoveredNotification: id }),
        NotificationFocus: ({ id }) => ({ ...m, focusedNotification: id }),
        // Only the card goes. The system's own notification stays, and the sender is not told it was closed.
        NotificationExpire: ({ id }) =>
          withNotifications(
            m,
            Array.filter(m.notifications, (item) => item.id !== id),
          ),
        Notify: ({ id, action }) =>
          $.set(
            withNotifications(
              m,
              Array.filter(m.notifications, (item) => item.id !== id),
            ),
          ).run(report(Shell.NotificationAction.make({ id, action }))),
        Dialog: ({ event }) =>
          $.set({ ...m, dialog: event, prompt: event.defaultPrompt ?? "" }).run(
            HtmlCommand.focus(promptInput, () => Component.noop),
          ),
        Prompt: ({ text }) => ({ ...m, prompt: text }),
        Answer: ({ accept }) => {
          const dialog = m.dialog;

          return dialog === null
            ? m
            : $.run(
                Shell.RespondDialog.make({
                  dialogId: dialog.dialogId,
                  accept,
                  promptText: dialog.kind === "prompt" && accept ? m.prompt : undefined,
                }).pipe(
                  Command.match({
                    onSuccess: () => OverlayMsg.DialogAnswered({ dialogId: dialog.dialogId }),
                    onFailure: failed,
                  }),
                ),
              );
        },
        DialogAnswered: ({ dialogId }) =>
          m.dialog?.dialogId === dialogId ? answered({ ...m, dialog: null, prompt: "" }) : m,
        OmniboxEdit: ({ text, preventInline }) =>
          !box.open
            ? m
            : $.set({
                ...m,
                omnibox: editOmnibox(m.omnibox, text, preventInline),
              }),
        OmniboxPreventInline: () =>
          m.omnibox.open && !m.omnibox.preventInline && m.omnibox.cursor < 0
            ? $.set({ ...m, omnibox: { ...m.omnibox, preventInline: true, suffix: "" } })
            : m,
        OmniboxResults: ({ text, preventInline }) =>
          box.open &&
          box.draft === text &&
          box.preventInline === preventInline &&
          suggestions !== undefined &&
          (suggestions.input === undefined || suggestions.input === text) &&
          (box.queryId === undefined ||
            (suggestions.queryId !== undefined && suggestions.queryId > box.queryId))
            ? applySuggestions(suggestions)
            : m,
        OmniboxMove: ({ delta }) => {
          const last = m.omnibox.matches.length - 1;

          if (last < 0 || m.omnibox.pending) {
            return m;
          }

          const cursor = ListNavigation.step(Math.max(m.omnibox.cursor, 0), last, delta, "none");

          return $.set({ ...m, omnibox: { ...m.omnibox, cursor, suffix: "" } });
        },
        OmniboxSubmit: () => {
          const picked = m.omnibox.pending
            ? undefined
            : m.omnibox.matches[Math.max(0, m.omnibox.cursor)]?.destinationUrl;

          return m.omnibox.draft === "" && picked === undefined
            ? closeEditor(m, true)
            : closeEditor(m, true, picked ?? toUrl(m.omnibox.draft));
        },
        OmniboxCancel: () => closeEditor(m, true),
        OmniboxDismiss: () => closeEditor(m, false),
        Pick: ({ url }) => (box.pending ? m : closeEditor(m, true, url)),
        Copied: () => $.run(notifySuccess("Copied URL")),
        Toast: ({ text }) => $.run(notify(text)),
        Resize: ({ width, height }) => ({ ...m, viewport: { width, height } }),
      }),
    );
  },
  view: (h, m) => {
    const { suggestions, history, bookmarks, closed } = h.queries;
    const listed = m.tabs ?? success(h.queries.tabs, []);

    const tabsOnly = m.spotlight.tabsOnly === true;

    const items = tabsOnly
      ? tabSearch(m.spotlight.text, listed, success(closed, []), m.spaces)
      : paletteResults(
          m.spotlight.open
            ? spotlightEntries(m.spotlight.text, {
                tabs: listed,
                extensions: success(h.queries.extensions, []),
                suggestions:
                  AsyncResult.isSuccess(suggestions) && !suggestions.waiting ? suggestions.value.matches : [],
                history: success(history, []),
                bookmarks: success(bookmarks, []),
                closed: success(closed, []),
                spaces: paletteSpaces(listed, m.spaces),
              })
            : [],
        );

    const preview = m.omnibox.matches[m.omnibox.cursor];

    const editValue =
      preview === undefined
        ? m.omnibox.draft + m.omnibox.suffix
        : preview.fillIntoEdit === undefined || preview.fillIntoEdit === ""
          ? preview.contents
          : preview.fillIntoEdit;

    const dropdown = m.omnibox.open && m.omnibox.draft !== "";

    const rows =
      m.omnibox.matches.length === 0
        ? [fallbackRow(m.omnibox.draft)]
        : Array.map(m.omnibox.matches, (match) => formatOmniboxMatch(match, listed));

    const selected = Math.max(0, m.omnibox.cursor);

    const menu = m.menu;

    const find = (tabId: string) => Array.findFirst(listed, (tab) => tab.id === tabId);
    const menuGroups = menu === null ? [] : pageMenu(menu, find(menu.tabId));
    const menuAt = menu === null ? { x: 0, y: 0 } : placeMenu(menu, menuGroups, m.viewport);
    const tabMenu = m.tabMenu;
    const menuTarget = Option.flatMap(Option.fromNullishOr(tabMenu), (event) => find(event.tabId));

    const tabGroups = Option.match(Option.all([Option.fromNullishOr(tabMenu), menuTarget]), {
      onNone: () => [],
      onSome: ([event, tab]) => tabActions(event, tab),
    });

    const tabMenuAt = tabMenu === null ? { x: 0, y: 0 } : placeMenu(tabMenu, tabGroups, m.viewport);

    const findOpen = findVisible(m, listed);

    const separated = <A, B>(
      groups: ReadonlyArray<ReadonlyArray<A>>,
      item: (a: A) => B,
      section?: (a: A) => boolean,
    ) =>
      Array.flatMap(groups, (group, index) => [
        index > 0 && h.hr.key("sep" + index).attr("role", "separator"),
        section?.(group[0]) === true && h.small.key("section" + index).children("Move to Space"),
        ...Array.map(group, item),
      ]);

    const dialog = m.dialog;

    return h.div.class("overlay-layer", m.standalone && "standalone").children(
      notices(h, [
        ...Array.map(m.permissions, (permission) =>
          h.section
            .key("p" + permission.requestId)
            .class("toast", "permission", "glass")
            .attr("role", "alertdialog")
            .attr("aria-label", "Permission request")
            .children(
              h.p(
                h.b(permission.origin),
                " wants to ",
                permissionLabels.get(permission.permission) ?? "use " + permission.permission,
              ),
              h.div.class("actions").children(
                h.button
                  .on("click", OverlayMsg.Respond({ requestId: permission.requestId, decision: "allowOnce" }))
                  .children("Allow Once"),
                h.button
                  .on(
                    "click",
                    OverlayMsg.Respond({ requestId: permission.requestId, decision: "allowAlways" }),
                  )
                  .children("Allow Always"),
                h.button
                  .class("danger")
                  .on("click", OverlayMsg.Respond({ requestId: permission.requestId, decision: "deny" }))
                  .children("Deny"),
              ),
            ),
        ),
        ...Array.map(m.notifications, (notification) => {
          const extension = extensionId(notification.origin);
          const sender =
            extension === undefined
              ? undefined
              : success(h.queries.extensions, []).find((item) => item.id === extension);
          const image = notification.iconDataUrl ?? sender?.iconDataUrl;
          // An extension's address says nothing to a person. A site's says who sent it.
          const from = extension === undefined ? notification.origin : sender?.name;

          return h.section
            .key("n" + notification.id)
            .class("toast", "notification", "glass")
            .on("pointerenter", OverlayMsg.NotificationHover({ id: notification.id }))
            .on("pointerleave", OverlayMsg.NotificationHover({ id: null }))
            .on("focusin", OverlayMsg.NotificationFocus({ id: notification.id }))
            .on("focusout", OverlayMsg.NotificationFocus({ id: null }))
            .children(
              h.button
                .class("notification-body")
                .attr("aria-label", "Open notification " + notification.title)
                .on("click", OverlayMsg.Notify({ id: notification.id, action: "click" }))
                .children(
                  image !== undefined && image !== "" && h.img.attr("src", image).attr("alt", ""),
                  h.div(
                    h.b(notification.title),
                    h.small(notification.body),
                    from !== undefined && h.small.class("origin").children(from),
                  ),
                ),
              h.button
                .class("icon", "close")
                .attr("aria-label", "Dismiss notification " + notification.title)
                .on("click", OverlayMsg.Notify({ id: notification.id, action: "close" }))
                .children("×"),
            );
        }),
      ]),
      m.omnibox.open &&
        Shell.overlay(h, { open: true })
          .class("omnibox-card")
          .on("overlay-dismiss", () => OverlayMsg.OmniboxDismiss())
          .style({
            left: m.omnibox.anchor.x + "px",
            top: m.omnibox.anchor.y + "px",
            width: m.omnibox.anchor.width + "px",
          })
          .children(
            h.label
              .class("omnibox", "editing")
              .style({ height: m.omnibox.anchor.height + "px" })
              .on("keydown", ({ key }) =>
                key === "Backspace" || key === "Delete" ? OverlayMsg.OmniboxPreventInline() : undefined,
              )
              .children(
                icon(h, "search"),
                h.input
                  .ref(omniboxInput)
                  .value(editValue)
                  .attr("placeholder", "Search or enter address")
                  .attr("aria-label", "Address and search bar")
                  .attr("autocomplete", "off")
                  .attr("spellcheck", "false")
                  .attr("aria-autocomplete", "both")
                  .attr("aria-controls", dropdown ? "suggestions" : undefined)
                  .attr("aria-activedescendant", dropdown ? "suggestion-" + selected : undefined)
                  .on("input", ({ value, inputType, composing, selectionStart, selectionEnd }) =>
                    OverlayMsg.OmniboxEdit({
                      text: value,
                      preventInline:
                        composing === true ||
                        Str.startsWith("delete")(inputType) ||
                        selectionStart !== value.length ||
                        selectionEnd !== value.length ||
                        (value.length < m.omnibox.draft.length && !Str.startsWith("insert")(inputType)),
                    }),
                  )
                  .on("selectionchange", ({ selectionStart, selectionEnd }) => {
                    const inlineEnd = m.omnibox.draft.length + m.omnibox.suffix.length;

                    return selectionStart === m.omnibox.draft.length && selectionEnd === inlineEnd
                      ? undefined
                      : OverlayMsg.OmniboxPreventInline();
                  })
                  .on("keydown", omniboxKeys, { preventDefault: true }),
              ),
            dropdown &&
              h.ul
                .class("omnibox-dropdown")
                .id("suggestions")
                .attr("aria-busy", m.omnibox.pending ? "true" : "false")
                .attr("role", "listbox")
                .attr("aria-label", "Suggestions")
                .children(
                  Array.map(rows, (row, i) =>
                    h.li
                      .key(row.destinationUrl)
                      .id("suggestion-" + i)
                      .class(i === selected && "selected")
                      .attr("role", "option")
                      .attr("aria-disabled", m.omnibox.pending ? "true" : undefined)
                      .attr("aria-selected", i === selected ? "true" : "false")
                      .on("pointerdown", () => OverlayMsg.Pick({ url: row.destinationUrl }), {
                        preventDefault: "always",
                      })
                      .children(
                        row.favicon === undefined
                          ? icon(h, row.search ? "search" : "globe")
                          : h.img.attr("src", row.favicon).attr("alt", ""),
                        h.span.children(
                          Array.map(highlightParts(row.primary, m.omnibox.draft), (part, index) =>
                            index % 2 === 1 ? h.b(part) : part,
                          ),
                        ),
                        row.secondary !== "" &&
                          h.small.class(!row.search && "url").children("— ", row.secondary),
                      ),
                  ),
                ),
          ),
      Shell.overlay(h, { open: menu !== null })
        .class("context-menu", "menu-panel", "glass")
        .attr("role", "menu")
        .style({ left: menuAt.x + "px", top: menuAt.y + "px" })
        .on("overlay-dismiss", () => OverlayMsg.DismissMenu())
        .children(
          separated(menuGroups, ([action, label, shortcut, enabled]) =>
            h.button
              .key(action)
              .attr("role", "menuitem")
              .attr("data-shortcut", shortcut === "" ? undefined : shortcut)
              .disabled(!enabled)
              .on("click", OverlayMsg.Menu({ action }))
              .children(label),
          ),
        ),
      Shell.overlay(h, { open: Option.isSome(menuTarget) })
        .class("tab-menu", "menu-panel", "glass")
        .attr("role", "menu")
        .attr("aria-label", "Tab")
        .style({ left: tabMenuAt.x + "px", top: tabMenuAt.y + "px" })
        .on("overlay-dismiss", () => OverlayMsg.DismissTabMenu())
        .children(
          separated(
            tabGroups,
            ([action, label, shortcut, contextId]) =>
              h.button
                .key(action + Option.getOrElse(contextId, () => ""))
                .disabled(action === "newWindow" && listed.length <= 1)
                .attr("role", "menuitem")
                .attr("data-shortcut", shortcut === "" ? undefined : shortcut)
                .on(
                  "click",
                  Option.match(contextId, {
                    onNone: () => OverlayMsg.TabMenuRun({ action }),
                    onSome: (id) => OverlayMsg.TabMenuRun({ action, contextId: id }),
                  }),
                )
                .children(label),
            ([action]) => action === "move",
          ),
        ),
      m.target !== null && statusPill(h, m.stage, m.target),
      ...pageBar(h, m, findOpen),
      m.popup !== null &&
        popupView(
          h,
          m.popup,
          m.viewport,
          m.star,
          listed,
          success(bookmarks, []),
          h.queries.extensions,
          success(h.queries.entries, { currentIndex: 0, entries: [] }),
          m.spaces,
        ),
      Dialog(h, {
        props: { open: m.spotlight.open, topLayer: false, finalFocus: !m.standalone },
        onEmit: {
          RequestedOpen: () => OverlayMsg.OpenSpotlight(),
          RequestedClose: () => OverlayMsg.CloseSpotlight(),
          Settled: () => undefined,
        },
        view: (palette) =>
          Shell.overlay(h, { open: m.spotlight.open })
            .class("spotlight-layer")
            .children(
              palette.portal(h.div)?.children(
                palette.backdrop(h.div.class("scrim")),
                palette
                  .popup(h.div.class("spotlight", "glass", tabsOnly && "tab-search"))
                  .attr("aria-label", tabsOnly ? "Tab Search" : "Spotlight")
                  .children(
                    spotlightResults(h, palette, m.spotlight, items, m.viewport),
                    h.footer
                      .class("spotlight-footer")
                      .children(
                        h.span(
                          h.i
                            .class("context-dot")
                            .style({ "--context": contextColor(defaultContextId, m.spaces) }),
                          tabsOnly ? "Tab Search" : "Spotlight",
                        ),
                        h.span
                          .class("key-hints")
                          .children(
                            h.span(h.kbd("↑"), h.kbd("↓"), " move"),
                            h.span(h.kbd("↵"), " open"),
                            h.span(h.kbd(keyHints.openInNewWindow), " new window"),
                            h.span(h.kbd("esc"), " close"),
                          ),
                      ),
                  ),
              ),
            ),
      }),
      Shell.overlay(h, { open: dialog !== null })
        .class("dialog-layer")
        .children(
          dialog !== null &&
            h.section
              .class("dialog", "glass")
              .attr("role", "alertdialog")
              .attr("aria-label", "Page dialog")
              .children(
                h.p(dialog.message),
                dialog.kind === "prompt" &&
                  h.input
                    .ref(promptInput)
                    .value(m.prompt)
                    .attr("aria-label", "Prompt answer")
                    .on("input", ({ value }) => OverlayMsg.Prompt({ text: value }))
                    .on(
                      "keydown",
                      HtmlKeyboard.shortcuts([
                        { key: "Enter", whileTyping: true, message: OverlayMsg.Answer({ accept: true }) },
                      ]),
                      { preventDefault: true },
                    ),
                h.div.class("actions").children(
                  dialog.kind !== "alert" &&
                    h.button
                      .on("click", OverlayMsg.Answer({ accept: false }))
                      .children(dialog.kind === "beforeunload" ? "Stay" : "Cancel"),
                  h.button
                    .class("primary")
                    .on("click", OverlayMsg.Answer({ accept: true }))
                    .children(dialog.kind === "beforeunload" ? "Leave" : "OK"),
                ),
              ),
        ),
    );
  },
});

export const Overlay = OverlayRoot.pipe(Component.provide(noticeLayer), Component.provide(bookmarkLayer));
