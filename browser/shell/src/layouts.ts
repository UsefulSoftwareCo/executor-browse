import { isMac, keyHints, shortcutLabel } from "./shortcuts.ts";
import { BrowserImport } from "./browser-import.ts";
import { SettingsPage } from "./settings-page.ts";
import { HistoryButton } from "./history-button.ts";
import { pageBadges, toolbarActions } from "./toolbar-actions.ts";
import { clearMarker, dragOver, marker } from "./tab-reorder.ts";
import { Bus } from "./bus-message.ts";
import { bookmarked, canBookmark } from "./bookmarks.ts";
import { newTabPage, bookmarksBar } from "./new-tab.ts";
import { Separator, VirtualList, VirtualListScrollTarget } from "effect/ui/kit";
import {
  clampSidebarWidth,
  defaultSidebarWidth,
  minSidebarWidth,
  maxSidebarWidth,
  sidebarKey,
} from "./sidebar.ts";
import { Array, Effect, Option, Schema, Stream } from "effect";
import { Component, Mount } from "effect/ui";
import { SpaceTabs } from "./components/space-tabs.ts";
import { Shell } from "@squishy/shell";
import {
  contextColor,
  activeTab,
  isAgentTab,
  needsYou,
  displayUrl,
  isBlankUrl,
  settingsPageTitle,
  settingsUrl,
  spaceList,
  tabTitle,
  withoutClosingTabs,
  zoomPercent,
} from "./tabs.ts";
import {
  type Model,
  Msg,
  bookmarkStar,
  extensionsButton,
  newSpaceRef,
  spaceRef,
  panelRef,
  pinnedTabRef,
  omniboxBox,
} from "./model.ts";
import { extensionIcon, favicon, type H, icon, iconButton, spaceIcon } from "./view.ts";

export interface Live {
  readonly tabs: readonly Shell.Tab[];
  readonly history: readonly Shell.HistoryItem[];
  readonly bookmarks: readonly Shell.Bookmark[];
  readonly barEmpty: boolean;
  readonly extensions: readonly Shell.Extension[];
  readonly incognito?: boolean;
  readonly windowState?: Shell.WindowState;
  readonly pendingAgents: number;
  readonly agentConnected?: boolean;
  readonly devicePaired?: boolean;
  readonly downloads: readonly Shell.Download[];
}

/** Stand-ins for the native traffic lights when a regular browser draws the shell. */
function lights(h: H, m: Model) {
  return !m.native && h.div.class("lights").attr("aria-hidden", "true").children(h.i(), h.i(), h.i());
}

const isLoading = (tab: Shell.Tab) => tab.loading && !isBlankUrl(tab.url);

function navButtons(h: H, tab: Option.Option<Shell.Tab>) {
  const loading = Option.exists(tab, isLoading);

  return [
    ...Array.map([false, true], (forward) =>
      HistoryButton(h, {
        key: forward ? "forward" : "back",
        props: {
          forward,
          enabled: Option.exists(tab, (item) => (forward ? item.canGoForward : item.canGoBack)),
        },
        onEmit: {
          Navigate: () => Msg.Nav({ action: forward ? "forward" : "back" }),
          History: ({ anchor }) => Msg.HistoryMenu({ forward, anchor }),
        },
      }),
    ),
    h.button
      .ref(panelRef("reload"))
      .class("icon")
      .on("contextmenu", Msg.OpenPanel({ kind: "reload", tabId: Option.getOrUndefined(tab)?.id }), {
        preventDefault: true,
      })
      .attr("aria-label", loading ? "Stop" : "Reload")
      .attr("title", loading ? "Stop loading" : "Reload (" + keyHints.reload + ")")
      .disabled(Option.isNone(tab))
      .on("click", ({ shift }) =>
        Msg.Nav({ action: loading ? "stop" : shift ? "reloadBypassCache" : "reload" }),
      )
      .children(icon(h, loading ? "close" : "reload")),
  ];
}

/** A hairline that fills while the active page loads. */
function progressLine(h: H, tab: Option.Option<Shell.Tab>) {
  return Option.match(Option.filter(tab, isLoading), {
    onNone: () => null,
    onSome: (item) =>
      h.i
        .class("progress-line")
        .attr("role", "progressbar")
        .attr("aria-label", "Loading")
        .style({ "--progress": String(Math.max(0.08, Math.min(1, item.loadProgress))) }),
  });
}

function omnibox(h: H, live: Live, tab: Option.Option<Shell.Tab>) {
  const resting = Option.filter(tab, (item) => !isBlankUrl(item.url) && item.url !== settingsUrl);

  const status = Option.match(resting, {
    onNone: () => null,
    onSome: (item) =>
      h.button
        .ref(panelRef("site"))
        .on("click", Msg.OpenPanel({ kind: "site", tabId: item.id }))
        .attr("aria-haspopup", "dialog")
        .class("site", item.sslState === "secure" ? "secure" : "plain")
        .attr("aria-label", item.sslState === "secure" ? "Secure connection" : "Connection is not secure")
        .attr("title", item.sslState === "secure" ? "Connection is secure" : "Not secure")
        .children(icon(h, item.sslState === "secure" ? "lock" : "info")),
  });

  const zoom = Option.filter(tab, (item) => Math.abs(item.zoomFactor - 1) > 0.01);

  const page = Option.getOrUndefined(Option.filter(resting, (item) => canBookmark(item.url)));
  const saved = page !== undefined && Option.isSome(bookmarked(live.bookmarks, page.url));

  const bookmark =
    page !== undefined &&
    h.button
      .ref(bookmarkStar)
      .class("icon", "omnibox-action", saved && "saved")
      .attr("aria-pressed", saved ? "true" : "false")
      .attr("aria-label", "Bookmark this tab")
      .attr("title", "Bookmark this tab (" + keyHints.bookmark + ")")
      .on("click", Msg.Bookmark({ tabId: page.id }))
      .children(icon(h, "star"));

  return h.div
    .ref(omniboxBox)
    .class("omnibox", "no-drag")
    .children(
      status,
      h.button
        .class("address-display")
        .attr("aria-label", "Address and search bar")
        .on("click", Msg.OmniboxClick())
        .children(
          Option.match(resting, {
            onNone: () =>
              Option.exists(tab, (item) => item.url === settingsUrl)
                ? [icon(h, "appearance"), h.span(settingsPageTitle)]
                : [icon(h, "search"), h.span.class("placeholder").children("Search or enter address")],
            onSome: (item) => h.span.children(displayUrl(item.url)),
          }),
        ),
      Option.match(zoom, {
        onNone: () => null,
        onSome: (item) =>
          h.button
            .class("zoom-badge")
            .attr("aria-label", "Zoom " + zoomPercent(item.zoomFactor) + ", reset to 100%")
            .attr("title", "Reset zoom (" + keyHints.zoomReset + ")")
            .on("click", Msg.ResetZoom({ tabId: item.id }))
            .children(zoomPercent(item.zoomFactor)),
      }),
      Option.match(resting, { onNone: () => null, onSome: (item) => pageBadges(h, item) }),
      bookmark,
    );
}

function extensionsBar(h: H, live: Live) {
  const shown = live.extensions;

  return (
    shown.length > 0 &&
    h.div
      .class("extensions", "no-drag")
      .attr("aria-label", "Pinned extensions")
      .children(
        Array.map(shown, (ext) =>
          h.button
            .key(ext.id)
            .class("extension", "icon")
            .attr("aria-label", ext.name)
            .attr("title", ext.name)
            .on("click", ({ x, y }) => Msg.Extension({ extensionId: ext.id, x, y }))
            .on(
              "contextmenu",
              ({ x, y }) =>
                Msg.ShowOverlay({ message: Bus.cases.ExtensionMenu.make({ extensionId: ext.id, x, y }) }),
              { preventDefault: true },
            )
            .children(
              extensionIcon(h, ext),
              ext.badgeText !== "" &&
                h.span.class("ext-badge").style({ background: ext.badgeColor }).children(ext.badgeText),
            ),
        ),
      )
  );
}

/** The favicon, or a spinner in its place while a real page loads, as Chrome draws it. */
function tabIcon(h: H, tab: Shell.Tab) {
  return isBlankUrl(tab.url) || tab.url === settingsUrl
    ? h.img.class("favicon", "blank-icon").attr("src", "/mark.svg").attr("alt", "")
    : isLoading(tab)
      ? h.i.class("spinner").attr("aria-label", "Loading")
      : favicon(h, tab);
}

/** An agent is using this tab of the person's right now. */
const agentPointer = (h: H, tab: Shell.Tab) =>
  tab.agent === "borrowed" &&
  h.span.class("agent-pointer").attr("title", "An agent is using this tab").children(icon(h, "pointer"));

/** The speaker on an audible or muted tab, which mutes and unmutes it. */
function audioButton(h: H, tab: Shell.Tab) {
  return (
    (tab.audible || tab.muted) &&
    h.button
      .class("icon", "audio", tab.muted && "muted")
      .attr("aria-label", (tab.muted ? "Unmute " : "Mute ") + tabTitle(tab))
      .attr("title", tab.muted ? "Unmute tab" : "Mute tab")
      .on("click", Msg.Mute({ tabId: tab.id, muted: !tab.muted }))
      .children(icon(h, tab.muted ? "muted" : "speaker"))
  );
}

export const tabMime = "application/x-malleable-tab";

export const agentTabMime = "application/x-malleable-agent-tab";

/** A row takes only rows of its own list: the person's tabs and the agents' don't mix. */
const listMime = (tab: Shell.Tab) => (isAgentTab(tab) ? agentTabMime : tabMime);

/**
 * A tab dropped on `target`: before it when dropped on its first half, else after it. Rows stack,
 * so the vertical half counts; strip tabs sit side by side, so the horizontal half does.
 */
const dropOn =
  (target: Shell.Tab, axis: "x" | "y") =>
  ({ data, x, y, width, height }: { data: Readonly<Record<string, string>> } & Shell.Rect) =>
    Option.match(Option.fromNullishOr(data[listMime(target)]), {
      onNone: () => undefined,
      onSome: (tabId) =>
        Msg.Reorder({ tabId, target: target.id, after: axis === "y" ? y >= height / 2 : x >= width / 2 }),
    });

function tabRow(h: H, tab: Shell.Tab, active: boolean, dragMarker: Model["dragMarker"]) {
  return h.li
    .key(tab.id)
    .class("tab-row", active && "active", tab.discarded && "discarded", needsYou(tab) && "needs-you")
    .draggable({ [listMime(tab)]: tab.id }, { effectAllowed: "move" })
    .dropTarget({ accepts: [listMime(tab)], dropEffect: "move" })
    .attr("data-insert", dragMarker?.edge)
    .on("dragover", dragOver({ dragMarker }, marker(tab.id, "y")))
    .on("dragleave", clearMarker)
    .on("dragend", clearMarker)
    .on("drop", dropOn(tab, "y"))
    .on("mouseup", ({ button }) => (button === 1 ? Msg.CloseTab({ tabId: tab.id }) : undefined))
    .on("contextmenu", ({ x, y }) => Msg.TabMenu({ tabId: tab.id, x, y }), { preventDefault: true })
    .children(
      h.button
        .class("tab-main")
        .attr("aria-current", active ? "page" : undefined)
        .attr("title", tab.url === settingsUrl ? settingsPageTitle : tab.url)
        .on("click", Msg.Focus({ tabId: tab.id }))
        .children(tabIcon(h, tab), agentPointer(h, tab), h.span.class("tab-title").children(tabTitle(tab))),
      audioButton(h, tab),
      h.button
        .class("icon", "close")
        .attr("aria-label", "Close " + tabTitle(tab))
        .attr("title", "Close tab (" + keyHints.closeTab + ")")
        .on("click", Msg.CloseTab({ tabId: tab.id }))
        .children(icon(h, "close")),
    );
}

const revealSpace = Mount.make(
  "shell/RevealSpace",
  { args: { width: Schema.Finite, index: Schema.Int } },
  (button: HTMLButtonElement, _, changes) =>
    Stream.runForEach(changes, () =>
      Effect.sync(() => button.scrollIntoView({ block: "nearest", inline: "nearest" })),
    ).pipe(Effect.as(Component.noop)),
);

function spaceSwitcher(h: H, m: Model, active: string, tabs: readonly Shell.Tab[]) {
  const choices = spaceList(tabs, m.spaces);
  // Three buttons fit even at minimum width. Larger lists may scroll on selection or resize.
  const canOverflow = choices.length > 3;
  const width = clampSidebarWidth(m.sidebarWidth, m.viewport.width);

  return SpaceTabs(h, {
    props: { value: active, tabs: Array.map(choices, ({ id }) => ({ value: id })) },
    onEmit: { Selected: ({ value }) => Msg.SelectSpace({ contextId: value }) },
    view: (kit) =>
      kit.root(h.div).children(
        kit.list(h.div).children(
          Array.map(choices, (space, index) => {
            const { id, label } = space;
            const name = index < 9 ? label + " (" + shortcutLabel("Alt+" + (index + 1), isMac) + ")" : label;
            const current = id === active;
            const customize = Msg.OpenPanel({ kind: "spaces", contextId: id });

            return kit
              .tab({
                element:
                  canOverflow && id === active ? h.button.onMount(revealSpace({ width, index })) : h.button,
                value: id,
              })
              .class("space-button")
              .ref(spaceRef(id))
              .attr("title", name + (current ? "\nClick to rename or customize" : "\nRight-click to customize"))
              .on("click", () => (current ? customize : undefined))
              .on("contextmenu", customize, { preventDefault: true })
              .attr("aria-label", label)
              .attr("data-active", id === active ? "true" : undefined)
              .attr("data-dragging", id === m.dropSpaceId ? "true" : undefined)
              .style({ "--context": contextColor(id, m.spaces) })
              .dropTarget({ accepts: [tabMime, agentTabMime], dropEffect: "move" })
              .on("dragenter", Msg.DragSpace({ contextId: id }))
              .on("dragleave", Msg.DragSpace({ contextId: null }))
              .on("drop", ({ data }) => {
                const tabId = data[tabMime] ?? data[agentTabMime];

                return tabId === undefined
                  ? Msg.DragSpace({ contextId: null })
                  : Msg.MoveTab({ tabId, contextId: id });
              })
              .children(spaceIcon(h, space, m.spaceIcons?.[id]));
          }),
        ),
        h.button
          .class("space-action")
          .disabled(m.preferences !== "ready")
          .ref(newSpaceRef)
          .attr("aria-label", "New Space")
          .attr("title", "New Space")
          .on("click", Msg.OpenPanel({ kind: "spaces", newSpace: true }))
          .children(icon(h, "plus")),
      ),
  });
}

function pinned(
  h: H,
  m: Pick<Model, "spaces" | "dragMarker">,
  tabs: readonly Shell.Tab[],
  activeTabId: string,
) {
  const favorites = Array.filter(tabs, (tab) => tab.pinned);

  return (
    favorites.length > 0 &&
    h.nav
      .class("favorites")
      .attr("aria-label", "Pinned")
      .children(
        Array.map(favorites, (tab) =>
          h.div
            .key(tab.id)
            .class("favorite", tab.id === activeTabId && "active")
            .style({ "--context": contextColor(tab.contextId, m.spaces) })
            .draggable({ [listMime(tab)]: tab.id }, { effectAllowed: "move" })
            .dropTarget({ accepts: [listMime(tab)], dropEffect: "move" })
            .attr("data-insert", m.dragMarker?.id === tab.id ? m.dragMarker.edge : undefined)
            .on("dragover", dragOver(m, marker(tab.id, "x")))
            .on("dragleave", clearMarker)
            .on("dragend", clearMarker)
            .on("drop", dropOn(tab, "x"))
            .attr("title", tabTitle(tab))
            .on("contextmenu", ({ x, y }) => Msg.TabMenu({ tabId: tab.id, x, y }), { preventDefault: true })
            .children(
              h.button
                .class("favorite-main")
                .ref(pinnedTabRef(tab.id))
                .attr("aria-current", tab.id === activeTabId ? "page" : undefined)
                .attr("aria-label", tabTitle(tab))
                .on("click", Msg.Focus({ tabId: tab.id }))
                .children(tabIcon(h, tab), agentPointer(h, tab)),
              audioButton(h, tab),
            ),
        ),
      )
  );
}

const px = (r: Shell.Rect) => ({
  left: r.x + "px",
  top: r.y + "px",
  width: r.width + "px",
  height: r.height + "px",
});

function windowControls(h: H, state: Shell.WindowState) {
  return h.div
    .class("window-controls", "no-drag")
    .attr("role", "group")
    .attr("aria-label", "Window controls")
    .children(
      iconButton(h, "minimize", "Minimize window", Msg.WindowControl({ action: "minimize" })),
      iconButton(
        h,
        state.maximized ? "unmaximize" : "maximize",
        state.maximized ? "Restore window" : "Maximize window",
        Msg.WindowControl({ action: "zoom" }),
      ),
      iconButton(h, "close", "Close window", Msg.WindowControl({ action: "close" })),
    );
}

function topToolbar(h: H, m: Model, live: Live, tab: Option.Option<Shell.Tab>) {
  const showExtensions = Msg.ShowExtensions({ tabId: Option.getOrUndefined(tab)?.id });
  const state = live.windowState;
  const controls = m.native && state?.drawWindowControls === true && !state.fullscreen;

  // The sidebar shows it, unless that is hidden or shows another Space.
  const outOfView = Option.getOrUndefined(
    Array.findFirst(
      live.tabs,
      (item) => needsYou(item) && (m.sidebarCollapsed || item.contextId !== m.activeSpaceId),
    ),
  );

  return h.header.class("topbar", "drag", controls && "with-window-controls").children(
    h.div
      .class("toolbar-start")
      .children(
        (!m.native || isMac) && h.div.class("traffic-slot").children(lights(h, m)),
        iconButton(
          h,
          "sidebar",
          !m.sidebarCollapsed ? "Hide sidebar" : "Show sidebar",
          Msg.ToggleSidebar(),
          keyHints.sidebarCtrl + " / " + keyHints.sidebar,
        ),
        h.div.class("toolbar-nav").children(navButtons(h, tab)),
      ),
    h.div.class("omnibox-wrap").children(omnibox(h, live, tab), progressLine(h, tab)),

    live.incognito === true &&
      h.span.class("incognito").children(m.native ? "Incognito" : "Incognito preview"),
    extensionsBar(h, live),
    h.div
      .class("tools", "no-drag")
      .children(
        outOfView !== undefined &&
          h.button
            .class("agent-notice")
            .attr("aria-label", tabTitle(outOfView))
            .attr("title", tabTitle(outOfView))
            .on("click", Msg.Focus({ tabId: outOfView.id }))
            .children("🔑"),
        h.div.class("agent-slot").children(
          live.pendingAgents > 0 &&
            h.button
              .class("agent-notice")
              .attr("aria-label", "Review agent access")
              .attr("title", "Pending agent requests")
              .on("click", Msg.OpenRequests())
              .children(icon(h, "lock"), String(live.pendingAgents)),
        ),
        iconButton(h, "puzzle", "Extensions", showExtensions)
          .ref(extensionsButton)
          .attr("aria-haspopup", "dialog"),
        m.split !== null && iconButton(h, "split", "Exit Split", Msg.ExitSplit()),
        toolbarActions(h, live.downloads, Option.getOrUndefined(tab)?.id),
      ),
    controls && windowControls(h, state),
  );
}

function sidebarHandle(h: H, m: Model) {
  const width = clampSidebarWidth(m.sidebarWidth, m.viewport.width);

  const drag = m.sidebarDrag;
  const resize = (width: number) => Msg.ResizeSidebar({ width });

  return Separator(h, { props: { orientation: "vertical" } })
    .class("sidebar-handle")
    .attr("aria-label", "Resize sidebar")
    .attr("tabindex", "0")
    .attr("aria-valuemin", String(minSidebarWidth))
    .attr("aria-valuemax", String(maxSidebarWidth(m.viewport.width)))
    .attr("aria-valuenow", String(width))
    .on(
      "pointerdown",
      ({ button, pointerId, x }) =>
        button === 0 && drag === null ? Msg.StartSidebar({ pointerId, offset: width - x }) : undefined,
      { capturePointer: true },
    )
    .on("pointermove", ({ pointerId, x }) => {
      if (drag?.pointerId !== pointerId) {
        return undefined;
      }

      const next = clampSidebarWidth(x + drag.offset, m.viewport.width);

      return next === width ? undefined : resize(next);
    })
    .on("pointerup", ({ pointerId }) => Msg.EndSidebar({ pointerId }))
    .on("pointercancel", ({ pointerId }) => Msg.EndSidebar({ pointerId }))
    .on("dblclick", resize(defaultSidebarWidth))
    .on(
      "keydown",
      ({ key }) => {
        const next = sidebarKey(key, width);

        return next === undefined ? undefined : resize(next);
      },
      { preventDefault: true },
    );
}

function tabList(
  h: H,
  tabs: readonly Shell.Tab[],
  space: string,
  selected: string,
  marker: Model["dragMarker"],
  list = "tabs",
) {
  const keys = Array.map(tabs, (tab) => tab.id);

  return VirtualList(h, {
    key: list,
    props: {
      keys,
      dataset: space,
      itemSize: 33,
      measure: false,
      overscan: 24,
      scrollContainer: "nearest",
      scrollTo: Array.contains(keys, selected)
        ? { target: VirtualListScrollTarget.Key({ key: selected }), align: "nearest" }
        : undefined,
    },
    view: (list) =>
      list.list(h.ul.class("tab-list")).children(
        Array.map(list.items, (index) => {
          const tab = tabs[index];
          const dragMarker = marker?.id === tab.id ? marker : null;

          return list.item({ index, element: tabRow(h, tab, tab.id === selected, dragMarker) });
        }),
      ),
  });
}

/** Below the person's own tabs, and only while agents have some open. */
function agentTabs(
  h: H,
  tabs: readonly Shell.Tab[],
  space: string,
  selected: string,
  dragMarker: Model["dragMarker"],
) {
  const waiting = Array.findFirst(tabs, needsYou);

  return h.section
    .key("agents")
    .class("agent-tabs")
    .attr("aria-label", "Agents")
    .children(
      // While a page waits for the person this stays in view however far the list is scrolled.
      h.div.class("list-label", Option.isSome(waiting) && "waiting").children(
        h.h2("Agents"),
        Option.isSome(waiting) &&
          h.button
            .class("agent-notice")
            .attr("title", tabTitle(waiting.value))
            .on("click", Msg.Focus({ tabId: waiting.value.id }))
            .children("🔑 Needs you"),
      ),
      tabList(h, tabs, space, selected, dragMarker, "agents"),
    );
}

function spaceScroll(
  h: H,
  tabs: Model["tabs"],
  closing: Model["closing"],
  space: string,
  spaces: Model["spaces"],
  selected: string,
  dragMarker: Model["dragMarker"],
) {
  const listed = Array.filter(withoutClosingTabs(tabs ?? [], closing), (tab) => tab.contextId === space);
  const agents = Array.filter(listed, isAgentTab);
  const own = Array.filter(listed, (tab) => !tab.pinned && !isAgentTab(tab));

  return h.div.class("space-scroll").children(
    pinned(h, { spaces, dragMarker }, listed, selected),
    agents.length > 0 && h.div.class("list-label").children(h.h2("Tabs")),
    listed.length === 0
      ? h.div.class("space-empty").children("No tabs")
      : tabList(h, own, space, selected, dragMarker),
    h.button
      .class("new-tab-row")
      .attr("title", "New tab (" + keyHints.newTab + ")")
      .on("click", Msg.NewTab({ contextId: space }))
      .children(icon(h, "plus"), h.span("New Tab")),
    agents.length > 0 && agentTabs(h, agents, space, selected, dragMarker),
  );
}

function sidebar(h: H, m: Model, live: Live, shown: Option.Option<Shell.Tab>) {
  const space = m.activeSpaceId;
  const selected = Option.getOrUndefined(m.selecting)?.id ?? Option.getOrUndefined(shown)?.id ?? "";

  return h.aside
    .class("sidebar")
    .children(
      h.lazy(
        spaceScroll,
        m.tabs,
        m.closing,
        space,
        m.spaces,
        selected,
        m.dragMarker,
      ),
      live.incognito === true
        ? h.div.class("space-strip").children(h.small.class("space-empty").children("Private"))
        : spaceSwitcher(h, m, space, live.tabs),
      sidebarHandle(h, m),
    );
}

const bookmarksBarHeight = 30;

const dividerWidth = 8;

export function browserLayout(m: Model, tabs: readonly Shell.Tab[], barEmpty: boolean) {
  const tab = Option.filter(activeTab(tabs), (item) => item.contextId === m.activeSpaceId);
  const blank = Option.exists(tab, (item) => isBlankUrl(item.url));

  const barVisible =
    !barEmpty && (m.bookmarksBarMode === "always" || (m.bookmarksBarMode === "new-tab" && blank));

  const left = m.sidebarCollapsed ? 0 : clampSidebarWidth(m.sidebarWidth, m.viewport.width);
  const top = 40 + (barVisible ? bookmarksBarHeight : 0);

  const stage = {
    x: left,
    y: top,
    width: Math.max(0, m.viewport.width - left),
    height: Math.max(0, m.viewport.height - top),
  };

  const split = m.split;
  const available = Math.max(0, stage.width - dividerWidth);
  const width = Math.round(available * (split?.ratio ?? 0.5));
  const divider = { ...stage, x: left + width, width: dividerWidth };

  const bounds = (id: string) =>
    split === null
      ? stage
      : id === split.primaryTabId
        ? { ...stage, width }
        : { ...stage, x: divider.x + dividerWidth, width: available - width };

  // An empty Space must never expose the active page behind it.
  const slot: Option.Option<Shell.ActivePaneSlot> =
    split !== null || (Option.isNone(tab) && tabs.length > 0)
      ? Option.none()
      : Option.some({
          insets: { left, top, right: 0, bottom: 0 },
          hideOnBlank: true,
          cornerRadius: 0,
          shadow: false,
          visible: true,
        });

  const visible = (item: Shell.Tab) =>
    split === null
      ? item.active && item.contextId === m.activeSpaceId
      : item.id === split.primaryTabId || item.id === split.secondaryTabId;

  const panes = m.native ? (split === null ? [] : Array.filter(tabs, visible)) : tabs;

  return {
    tab,
    barVisible,
    stage,
    slot,
    divider,
    bounds,
    visible,
    panes,
    active: bounds(Option.getOrUndefined(tab)?.id ?? ""),
  };
}

type Layout = ReturnType<typeof browserLayout>;

function splitHandle(h: H, m: Model, layout: Layout, ratio: number) {
  const resize = (ratio: number) => Msg.ResizeSplit({ ratio });

  return Separator(h, { props: { orientation: "vertical" } })
    .class("split-handle")
    .style(px(layout.divider))
    .attr("aria-label", "Resize split")
    .attr("tabindex", "0")
    .attr("aria-valuemin", "15")
    .attr("aria-valuemax", "85")
    .attr("aria-valuenow", String(Math.round(100 * ratio)))
    .on(
      "pointerdown",
      ({ button, pointerId }) => (button === 0 ? Msg.StartSplit({ pointerId }) : undefined),
      { capturePointer: true },
    )
    .on("pointermove", ({ pointerId, x }) =>
      pointerId === m.splitDrag
        ? resize((x - layout.stage.x - dividerWidth / 2) / Math.max(1, layout.stage.width - dividerWidth))
        : undefined,
    )
    .on("pointerup", ({ pointerId }) => Msg.EndSplit({ pointerId }))
    .on("pointercancel", ({ pointerId }) => Msg.EndSplit({ pointerId }))
    .on("dblclick", resize(0.5))
    .on(
      "keydown",
      ({ key }) => {
        if (key === "Home") {
          return resize(0.5);
        }

        if (key === "ArrowLeft") {
          return resize(ratio - 0.05);
        }

        return key === "ArrowRight" ? resize(ratio + 0.05) : undefined;
      },
      { preventDefault: true },
    );
}

export function browserView(h: H, m: Model, live: Live) {
  const layout = browserLayout(m, live.tabs, live.barEmpty);
  const { tab, barVisible, stage, slot, panes, bounds, visible } = layout;
  const shown = Option.getOrUndefined(tab);

  const importAvailable =
    m.preferences === "ready" &&
    live.incognito === false &&
    Array.some(live.tabs, (item) => visible(item) && (isBlankUrl(item.url) || item.url === settingsUrl));

  return [
    h.div
      .class("layout", "browser-window", m.sidebarCollapsed && "collapsed")
      .attr("aria-label", shown === undefined ? "Browser" : tabTitle(shown))
      .style({ "--sidebar-w": stage.x + "px" })
      .children(
        topToolbar(h, m, live, tab),
        barVisible &&
          bookmarksBar(
            h,
            m,
            shown?.id ?? "",
            m.bookmarksBarMode,
            live,
            m.bookmarkCapacity,
            bookmarksBarHeight,
          ),
        !m.sidebarCollapsed && sidebar(h, m, live, tab),
        shown === undefined &&
          h.section
            .class("stage", "blank")
            .style(px(stage))
            .children(
              m.tabs !== null &&
                m.sidebarCollapsed &&
                h.button
                  .class("new-tab-row")
                  .on("click", Msg.NewTab({ contextId: m.activeSpaceId }))
                  .children(icon(h, "plus"), "New Tab"),
            ),
        Array.map(Array.filter(live.tabs, visible), (item) => {
          const blank = isBlankUrl(item.url);

          return h.section
            .key(item.id)
            .class("stage", blank && "new-tab")
            .attr("aria-label", "Page")
            .style(px(bounds(item.id)))
            .on("click", Msg.Focus({ tabId: item.id }))
            .children(
              item.url === settingsUrl
                ? SettingsPage(h, {
                    key: item.id,
                    props: {
                      initialSection: m.settingsOpen?.section === "requests" ? "home" : m.settingsOpen?.section ?? "home",
                      focusRequests: m.settingsOpen?.section === "requests",
                      openRevision: m.settingsOpen?.revision,
                      previewSpaces: m.native ? undefined : spaceList(live.tabs, m.spaces),
                      canImport: m.preferences === "ready" && live.incognito === false,
                      setupShown:
                        m.preferences === "ready" && live.incognito === false
                          ? m.setupDismissed !== true
                          : undefined,
                      cycleInOrder: m.cycleInOrder,
                    },
                    onEmit: {
                      Closed: () => Msg.CloseTab({ tabId: item.id }),
                      Import: () => Msg.OpenImport(),
                      ShowSetup: ({ shown }) => Msg.ShowSetup({ shown }),
                      CycleInOrder: ({ inOrder }) => Msg.CycleInOrder({ inOrder }),
                    },
                  })
                : blank
                  ? newTabPage(h, item.id, live, m)
                  : null,
            );
        }),
        m.split !== null && splitHandle(h, m, layout, m.split.ratio),
      ),
    (m.importOpen === true || importAvailable) &&
      BrowserImport(h, {
        key: "import",
        props: { open: m.importOpen === true },
        onEmit: {
          Closed: () => Msg.CloseImport(),
          Finished: () => Msg.ImportResult({ completed: true }),
          Refreshed: () => Msg.ImportResult({ completed: false }),
          StorePage: ({ extensionId }) => Msg.ImportExtension({ extensionId }),
        },
      }),
    Shell.layoutHost(h, slot, m.omnibox.kind === "idle" ? false : "focus"),
    panes.length > 0 &&
      h.div.class("panes").children(
        Array.map(panes, (item) =>
          Shell.pane(h, { tab: item.id, z: 1, radius: 0, shadow: false })
            .key(item.id)
            .class("pane")
            .attr(
              "hidden",
              visible(item) && !isBlankUrl(item.url) && item.url !== settingsUrl ? undefined : "",
            )
            .attr("aria-label", tabTitle(item))
            .style(px(bounds(item.id)))
            .on("pane-focus", ({ tabId }) => Msg.Focus({ tabId })),
        ),
      ),
  ];
}
