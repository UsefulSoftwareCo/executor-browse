import { browserPages, ctrlPresses, isMac, shortcuts } from "./shortcuts.ts";
import { markUsed, stepCycle, trackTabs } from "./tab-cycle.ts";
import { refreshAccess, refreshHosting, refreshOnExpiry } from "./settings-page.ts";
import { refreshImport } from "./import-service.ts";
import { barIsEmpty, refreshBookmarks } from "./bookmarks.ts";
import {
  Array,
  Effect,
  Filter,
  Match,
  Option,
  Predicate,
  Schema,
  Stream,
  Struct,
  String as Str,
} from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { noticeLayer, notices, notify } from "./components/notices.ts";
import { Shell } from "@squishy/shell";
import { Bus, onBus, post, ShellBus } from "./bus.ts";
import { clampSidebarWidth } from "./sidebar.ts";
import { browserLayout, browserView, type Live } from "./layouts.ts";
import { defaults, type BookmarksBarMode, type Preferences } from "./workspace.ts";
import { LoadWorkspace, onPreferences, SavePreferences, type Changes } from "./persist.ts";
import {
  type Message,
  Model,
  Msg,
  TabShortcut,
  bookmarkOverflow,
  bookmarkRef,
  bookmarkStar,
  extensionsButton,
  newSpaceRef,
  spaceRef,
  panelRef,
  pinnedTabRef,
  omniboxBox,
  Props,
} from "./model.ts";
import {
  activeTab,
  defaultContextId,
  isBlankUrl,
  settingsUrl,
  isAgentTab,
  orderedTabs,
  visitedTabs,
  patchMetadata,
  pendingTab,
  reconcileTabs,
  spaceList,
  withoutClosingTabs,
} from "./tabs.ts";

type Of<Tag extends Message["_tag"]> = Parameters<(typeof Msg)[Tag]>[0];

const isTabShortcut = Schema.is(TabShortcut);

const preferencesOf = (model: Preferences) => Struct.pick(model, Struct.keys(defaults));

const toolbarExtensions = (extensions: readonly Shell.Extension[], model: Model) =>
  Array.filter(extensions, (ext) => ext.enabled && (model.pinnedExtensions[ext.id] ?? ext.pinned));

/**
 * Re-reads the downloads after `DownloadUpdated`, which carries one download rather than the list.
 * The other host events carry their whole list, which goes straight into its query.
 */
const refreshDownloads = Command.make("shell/RefreshDownloads", {}, () => Shell.Downloads.invalidate());

/** Runs a bridge command, reporting a failure in the notice banner. */
const bridge = <A, R>(command: Command.Unmatched<A, string, R, "Effect">) =>
  command.pipe(
    Command.match({
      onSuccess: () => Component.noop,
      onFailure: (reason) => Msg.Failed({ reason }),
    }),
  );

export { shortcuts };

const overlayStage = (m: Model, tabs: readonly Shell.Tab[], barEmpty: boolean) =>
  Bus.cases.Stage.make({
    rect: browserLayout(m, tabs, barEmpty).active,
    contextId: m.activeSpaceId,
    pendingTabId: Option.getOrUndefined(m.selecting)?.id,
  });

const stageSubscription = (stage: typeof Bus.cases.Stage.Type) => {
  const { rect, contextId, pendingTabId } = stage;

  return Subscription.make(
    "shell/stage",
    [rect.x, rect.y, rect.width, rect.height, contextId, pendingTabId ?? null],
    (): Stream.Stream<Message, never, ShellBus> =>
      Stream.fromEffectDrain(ShellBus.use((bus) => bus.post(stage))),
  );
};

const zeroRect = { x: 0, y: 0, width: 0, height: 0 };

/** Tabs not already marked closing, so `⌘W` leaves the sidebar and pane on frame 0. */
function openTabs(
  tabs: readonly Shell.Tab[],
  { closing, closingTarget }: Pick<Model, "closing" | "closingTarget">,
) {
  const open = withoutClosingTabs(tabs, closing);

  return closing.length === 0 || closingTarget === undefined || Option.isSome(activeTab(open))
    ? open
    : Array.map(open, (tab) => (tab.id === closingTarget ? { ...tab, active: true } : tab));
}

const windowStateOf = (result: AsyncResult.AsyncResult<Shell.WindowState, string>) =>
  AsyncResult.isSuccess(result) ? Option.some(result.value) : Option.none();

function successor(tabs: readonly Shell.Tab[], tabId: string) {
  const index = Array.findFirstIndex(tabs, (tab) => tab.id === tabId);

  return Option.flatMap(index, (at) => Option.orElse(Array.get(tabs, at + 1), () => Array.get(tabs, at - 1)));
}

const inSplit = (split: Model["split"], id: string) =>
  split !== null && (split.primaryTabId === id || split.secondaryTabId === id);

function pendingAfterUpdate(model: Model, incoming: readonly Shell.Tab[]) {
  if (model.creating.length === 0 && model.closing.length === 0) {
    return { creating: model.creating, closing: model.closing, completed: [] };
  }

  const live = new Set(Array.map(incoming, (tab) => tab.id));

  const [completed, creating] = Array.partition(
    model.creating,
    Filter.fromPredicate((op) => op.tabId !== undefined && live.has(op.tabId)),
  );

  if (model.closing.length === 0) {
    return { creating, closing: model.closing, completed };
  }

  // A strip may predate the create reply that gave ⌘W its ID. Only a disappearance or
  // a completed close can retire an ID we haven't seen yet.
  const previous = new Set(Array.map(model.tabs ?? [], (tab) => tab.id));
  const closing = Array.filter(model.closing, (id) => live.has(id) || !previous.has(id));

  return { creating, closing, completed };
}

/**
 * Chromium picks the next tab itself once a page with unload handlers has gone, and may pick one
 * in another Space. Returns the tab the close asked for when that isn't the one now active.
 */
function missedTarget(model: Model, incoming: readonly Shell.Tab[], closing: readonly string[]) {
  const target = model.closingTarget;
  const before = Option.getOrUndefined(activeTab(model.tabs ?? []));
  const now = Option.getOrUndefined(activeTab(incoming));
  const has = (id: string) => Array.some(incoming, (tab) => tab.id === id);

  return before !== undefined &&
    Array.contains(model.closing, before.id) &&
    !has(before.id) &&
    target !== undefined &&
    has(target) &&
    !Array.contains(closing, target) &&
    now?.id !== target &&
    Array.some(model.tabs ?? [], (tab) => tab.id === now?.id) &&
    !Array.contains(closing, now?.id ?? "") &&
    Option.isNone(model.selecting)
    ? target
    : undefined;
}

function activationAfterUpdate(model: Model, incoming: readonly Shell.Tab[], before?: Shell.Tab) {
  const visible = openTabs(incoming, model);
  const now = Option.getOrUndefined(activeTab(visible));
  const activated = now !== undefined && (before?.id !== now.id || before.contextId !== now.contextId);
  const reveal = now?.pinned === true && !model.sidebarCollapsed && (activated || before?.pinned !== true);

  return { visible, now, activated, revealPin: reveal ? now.id : undefined };
}

function leavesOmnibox(
  box: Model["omnibox"],
  previous: readonly Shell.Tab[],
  incoming: readonly Shell.Tab[],
  { now, activated }: ReturnType<typeof activationAfterUpdate>,
  selecting: Model["selecting"],
) {
  if (box.kind === "idle") {
    return false;
  }

  if (box.kind === "opening") {
    return (
      activated &&
      now !== undefined &&
      (!isBlankUrl(now.url) || Array.some(previous, (tab) => tab.id === now.id))
    );
  }

  return (
    now?.id !== box.tabId &&
    !Option.exists(selecting, ({ id }) => id === box.tabId) &&
    (box.mode === "edit" || activated || Array.some(incoming, (tab) => tab.id === box.tabId))
  );
}

function selectionAfterUpdate(model: Model, tabs: readonly Shell.Tab[]) {
  return Option.flatMap(model.selecting, (selection) => {
    const { id, from, pending = [] } = selection;

    if (!Array.some(tabs, (tab) => tab.id === id && tab.contextId === model.activeSpaceId)) {
      return Option.none();
    }

    const active = Option.getOrUndefined(activeTab(tabs))?.id;

    // A strip update that didn't switch tabs (for example a background close)
    // cannot acknowledge any step of A → B → A → C.
    if (active === Option.getOrUndefined(from)) {
      return Option.some(selection);
    }

    const earlier = Array.findFirstIndex(pending, (tabId) => tabId === active);

    if (Option.isSome(earlier)) {
      return Option.some({
        id,
        from: Option.fromNullishOr(active),
        pending: Array.drop(pending, earlier.value + 1),
      });
    }

    // A create can activate before its reply gives us the tab ID. A selection
    // made since the create still owns focus until its own activation arrives.
    if (
      active !== undefined &&
      active !== id &&
      Array.some(
        model.creating,
        (op) =>
          op.selectionVersion !== model.selectionVersion &&
          (op.tabId === active ||
            (op.tabId === undefined && !Array.some(model.tabs ?? [], (tab) => tab.id === active))),
      )
    ) {
      return Option.some({ ...selection, from: Option.some(active) });
    }

    return Option.none();
  });
}

/** A duplicate reply and its tab snapshot can arrive in either order. */
function splitAfterUpdate(m: Model, tabs: readonly Shell.Tab[], active?: Shell.Tab) {
  const pending = m.pendingSplit;

  const present = (id: string) =>
    Array.some(tabs, (tab) => tab.id === id && tab.contextId === active?.contextId);

  const waiting = pending !== undefined && present(pending.source);
  const ready = waiting && present(pending.tabId);

  const pair = ready ? { primaryTabId: pending.source, secondaryTabId: pending.tabId, ratio: 0.5 } : m.split;

  const split =
    pair !== null &&
    active !== undefined &&
    inSplit(pair, active.id) &&
    present(pair.primaryTabId) &&
    present(pair.secondaryTabId)
      ? pair
      : null;

  return {
    split,
    pendingSplit: waiting && !ready ? pending : undefined,
    focus: ready && split !== null && active?.id !== split.secondaryTabId ? split.secondaryTabId : undefined,
  };
}

const hasBlank = (m: Model) =>
  Array.some(m.tabs ?? [], (tab) => (tab.active || inSplit(m.split, tab.id)) && isBlankUrl(tab.url));

const showSetup = (model: Model) => model.preferences === "ready" && hasBlank(model);

const ShellAppRoot = Html.component({
  name: "ShellApp",
  props: Props,
  model: Model,
  message: Msg,
  queries: {
    tabs: { query: Shell.Tabs, args: ({ model }) => (model.tabs === null ? {} : undefined) },
    history: {
      query: Shell.History,
      args: ({ model }) =>
        model.preferences !== "private" && hasBlank(model)
          ? { query: "", limit: 1000, topSites: true }
          : undefined,
    },
    bookmarks: { query: Shell.Bookmarks, args: ({ model }) => (model.tabs === null ? undefined : {}) },
    extensions: { query: Shell.Extensions, args: () => ({}) },
    access: { query: Shell.ListClients, args: () => ({ activeOnly: true }), restore: false },
    hosting: {
      query: Shell.GetHostingStatus,
      args: ({ model }) => (showSetup(model) ? {} : undefined),
    },
    downloads: { query: Shell.Downloads, args: () => ({}) },
    window: { query: Shell.GetWindowState, args: () => ({}) },
  },
}).make({
  init: ($) =>
    $.set({
      ...$.props,
      ...defaults,
      preferences: "checking",
      sidebarDrag: null,
      split: null,
      splitDrag: null,
      bookmarkCapacity: null,
      dropSpaceId: null,
      tabs: null,
      tabsRevision: 0,
      creating: [],
      omnibox: { kind: "idle", version: 0 },
      selectionVersion: 0,
      selecting: Option.none(),
      tabUses: {},
      closing: [],
      unloading: [],
    }).run(
      ...Array.map(shortcuts, (shortcut) => bridge(Shell.RegisterShortcut.make(shortcut))),
      post(Bus.cases.Ready.make({})),
    ),
  subscriptions: ({ model, queries }) => {
    const tabs = openTabs(model.tabs ?? [], model);
    const state = queries.window.pipe(windowStateOf, Option.getOrUndefined);

    const startup =
      model.preferences === "checking" && state !== undefined
        ? [
            Subscription.make(
              "shell/start-workspace",
              Stream.succeed(Msg.StartWorkspace({ incognito: state.incognito === true })),
            ),
          ]
        : [];

    const controls =
      model.native && state !== undefined
        ? [
            Subscription.make("shell/controls", String(state.fullscreen), () =>
              Stream.succeed(Msg.PlaceControls({ x: 14, y: 13, visible: !state.fullscreen })),
            ),
          ]
        : [];

    const initial =
      model.tabs === null && AsyncResult.isSuccess(queries.tabs)
        ? [
            Subscription.make(
              "shell/initial-tabs",
              Stream.succeed(Msg.InitialTabs({ tabs: queries.tabs.value })),
            ),
          ]
        : [];

    const preferences =
      model.preferences === "ready"
        ? [onPreferences((preferences) => Msg.PreferencesChanged({ preferences }))]
        : [];

    // Keep the same subscription across the initial read and write. A Space change
    // may already be queued when the preferences command finishes.
    const spaces =
      model.native && (model.preferences === "loading" || model.preferences === "ready")
        ? [Shell.onSpacesChanged(({ spaces }) => Msg.PreferencesChanged({ preferences: { spaces } }))]
        : [];

    const stage =
      model.sidebarDrag === null && model.splitDrag === null
        ? [stageSubscription(overlayStage(model, tabs, barIsEmpty(queries.bookmarks)))]
        : [];

    return [
      ...initial,
      ...startup,
      ...controls,
      ...preferences,
      ...spaces,
      ...stage,
      ...Option.toArray(
        Option.map(model.selecting, () =>
          Subscription.make("shell/selection", model.selectionVersion, (version) =>
            Effect.sleep("300 millis").pipe(Effect.as(Msg.SelectionEnded({ version })), Stream.fromEffect),
          ),
        ),
      ),
      // The shell can't see Ctrl being let go, only pressed again. While it waits for that press the
      // page misses it, so a walk nobody continues ends by itself. Pages on macOS hardly use Ctrl, and
      // there a walk can also be ⌘⌥→ at reading pace.
      model.cycle !== undefined &&
        Subscription.make("shell/tab-cycle", model.cycle.version, (version) =>
          Effect.sleep(isMac ? "1 minute" : "5 seconds").pipe(Effect.as(Msg.CycleEnded({ version })), Stream.fromEffect),
        ),
      ...Array.map(model.unloading, ({ tabId }) =>
        Subscription.make("shell/unloading", tabId, () =>
          Effect.sleep("2 seconds").pipe(Effect.as(Msg.CloseHeld({ tabId })), Stream.fromEffect),
        ),
      ),
      model.closing.length > 0 && Shell.onDialog(({ tabId }) => Msg.CloseHeld({ tabId })),
      Shell.onTabs((changed, revision, link) => Msg.TabsChanged({ tabs: changed, revision, link })),
      Shell.onTabUpdated(({ tab, revision }) => Msg.TabUpdated({ tab, revision })),
      HtmlSubscription.shortcuts([
        { key: "Tab", ctrl: true, shift: false, whileTyping: true, message: Msg.Shortcut({ id: "nextTab" }) },
        {
          key: "Tab",
          ctrl: true,
          shift: true,
          whileTyping: true,
          message: Msg.Shortcut({ id: "previousTab" }),
        },
        {
          key: "b",
          ctrl: true,
          shift: false,
          meta: false,
          alt: false,
          message: Msg.Shortcut({ id: "sidebarCtrl" }),
        },
      ]),
      Shell.onShortcut(({ id }) => Msg.Shortcut({ id })),
      Shell.onAgentAccessChanged(() => Msg.AgentAccessChanged()),
      showSetup(model) && Shell.onHostingStatusChanged(() => Msg.HostingChanged()),
      refreshOnExpiry(queries.access, Msg.AgentAccessChanged()),
      Shell.onDownload(() => Msg.DownloadsChanged()),
      Shell.onExtensions(({ extensions: changed }) => Msg.ExtensionsChanged({ extensions: changed })),
      Shell.onWindowState(({ state }) => Msg.WindowChanged({ state })),
      onBus((message) => Msg.Received({ message })),
      HtmlSubscription.onWindow("resize", ({ width, height }) => Msg.Resize({ width, height })),
    ];
  },
  update: ($, msg) => {
    const listed = $.model.tabs ?? [];
    const tabs = openTabs(listed, $.model);

    const m = $.model;
    const active = Option.getOrUndefined(activeTab(tabs));
    const current = active?.contextId === m.activeSpaceId ? active : undefined;

    const target = pendingTab(tabs, m.activeSpaceId, Option.getOrUndefined(m.selecting)?.id) ?? current;

    const incognito =
      m.preferences === "private" ||
      Option.exists(windowStateOf($.queries.window), (state) => state.incognito === true);

    // Both layers derive temporary Spaces from live tabs. Sending them here would
    // leave a stale entry in Spotlight after the last tab closes.
    const shareSpaces = (saved: Preferences["spaces"]) =>
      post(
        Bus.cases.Spaces.make({
          spaces: incognito || m.preferences === "checking" ? [] : spaceList([], saved),
        }),
      );

    const save = (changes: Changes) =>
      m.preferences === "ready" && !incognito
        ? [
            SavePreferences.make({ state: preferencesOf(m), changes }).pipe(
              Command.match({
                onSuccess: (preferences) => Msg.PreferencesChanged({ preferences }),
                onFailure: (reason) => Msg.Failed({ reason }),
              }),
            ),
          ]
        : [];

    const customize = (changes: Changes) => $.set({ ...m, ...changes }).run(...save(changes));

    const extensionsPopup = ({ x, y, width, height }: Shell.Rect, tabId?: string) =>
      Bus.cases.Extensions.make({
        x,
        y,
        width,
        height,
        tabId,
        pins: m.pinnedExtensions,
      });

    const contextOf = (id: string) =>
      Option.getOrUndefined(Array.findFirst(tabs, (tab) => tab.id === id))?.contextId ?? m.activeSpaceId;

    const absolute = (url: string) => (Str.startsWith("/")(url) ? m.origin + url : url);

    const omniboxMessage = (box: Model["omnibox"]) =>
      box.kind === "idle" || box.anchor === undefined
        ? Bus.cases.OmniboxClose.make({ version: box.version })
        : Bus.cases.Omnibox.make({
            version: box.version,
            anchorRect: box.anchor,
            initialText: box.initialText,
            selectAll: true,
            mode: box.mode,
            tabId: box.tabId,
            pendingCreateId: box.kind === "opening" ? box.opId : undefined,
          });

    const clearedOmnibox = (box: Model["omnibox"]): Model["omnibox"] => ({
      kind: "idle",
      version: box.version + 1,
    });

    const dismissOmnibox = (next: Model) => {
      const omnibox = clearedOmnibox(next.omnibox);

      return $.set({ ...next, omnibox }).run(post(omniboxMessage(omnibox)));
    };

    const tabMenu = (tabId: string, x: number, y: number) =>
      post(
        Bus.cases.TabMenu.make({
          tabId,
          x,
          y,
          spaces: incognito ? [] : Array.map(spaceList(tabs, m.spaces), ({ id, label }) => ({ id, label })),
        }),
      );

    const measureStar = HtmlCommand.measure(bookmarkStar, (rect) =>
      Msg.ShowOverlay({
        message: Bus.cases.BookmarkAnchor.make({ anchor: Option.getOrElse(rect, () => zeroRect) }),
      }),
    );

    const measureOmnibox = (version: number) =>
      HtmlCommand.measure(omniboxBox, (rect) =>
        Msg.OmniboxAnchor({ version, anchor: Option.getOrElse(rect, () => zeroRect) }),
      );

    const focusOmnibox = (next: Model, newTab = false) => {
      if (!newTab && next.omnibox.kind !== "idle") {
        return $.set(next);
      }

      const pending = Option.getOrUndefined(Array.findLast(next.creating, ownsFocus));
      const version = Math.max(next.omnibox.version + 1, pending?.opId ?? 0);

      const editor = (omnibox: Model["omnibox"]) => $.set({ ...next, omnibox }).run(measureOmnibox(version));

      // Reopening after Find or Tab Search starts a fresh editor session, even
      // when the original create operation is still waiting for its ID.
      if (pending !== undefined) {
        const box = { version, mode: "new-tab" as const, initialText: pending.url ?? "" };

        return pending.tabId === undefined
          ? editor({ ...box, kind: "opening", opId: pending.opId, tabId: "" })
          : editor({ ...box, kind: "editing", tabId: pending.tabId });
      }

      return editor({
        kind: "editing",
        mode: "edit",
        version,
        tabId: target?.id ?? "",
        initialText:
          target === undefined || isBlankUrl(target.url) || target.url === settingsUrl ? "" : target.url,
      });
    };

    const finishOmnibox = ({ version, url, restoreFocus }: typeof Bus.cases.OmniboxDone.Type) => {
      const box = m.omnibox;

      if (box.kind === "idle" || box.version !== version) {
        return m;
      }

      const next = { ...m, omnibox: clearedOmnibox(box) };

      if (box.kind === "opening") {
        return {
          ...next,
          creating: Array.map(m.creating, (op) =>
            op.opId === box.opId
              ? { ...op, url: url === undefined ? undefined : absolute(url), restoreFocus }
              : op,
          ),
        };
      }

      if (box.tabId === "") {
        return url === undefined
          ? next
          : $.set(next).run(
              bridge(Shell.CreateTab.make({ url: absolute(url), contextId: m.activeSpaceId, active: true })),
            );
      }

      const closed = restoreFocus
        ? $.set(next).run(bridge(Shell.FocusTab.make({ tabId: box.tabId })))
        : $.set(next);

      return url === undefined
        ? closed
        : closed.run(bridge(Shell.Navigate.make({ tabId: box.tabId, url: absolute(url) })));
    };

    /** A tab picked while others are still closing is the one to end up on. */
    const afterClosing = (tabId: string) => (m.closing.length === 0 ? undefined : tabId);

    const focus = (tabId: string, claim = false) => {
      const leaving = m.omnibox.kind !== "idle";

      const next = {
        ...m,
        activeSpaceId: incognito ? defaultContextId : contextOf(tabId),
        tabUses: markUsed(m.tabUses, listed, tabId),
        closingTarget: afterClosing(tabId),
        omnibox: leaving ? clearedOmnibox(m.omnibox) : m.omnibox,
        selecting: Option.filter(m.selecting, (selection) => selection.id === tabId),
      };

      const focused =
        current?.id === tabId && !claim && Option.isNone(m.selecting)
          ? $.set(next)
          : $.set(next).run(bridge(Shell.FocusTab.make({ tabId })));

      return leaving ? focused.run(post(omniboxMessage(next.omnibox))) : focused;
    };

    const ownsFocus = (op: Model["creating"][number]) =>
      !op.close && op.selectionVersion === m.selectionVersion;

    const selectTab = (tabId: string) => {
      const from = Option.map(activeTab(tabs), (tab) => tab.id);
      const prior = Option.getOrUndefined(m.selecting);

      if (
        (Option.contains(from, tabId) && prior === undefined && !Array.some(m.creating, ownsFocus)) ||
        contextOf(tabId) !== m.activeSpaceId
      ) {
        return focus(tabId);
      }

      const selecting =
        prior === undefined
          ? { id: tabId, from }
          : { id: tabId, from, pending: Array.append(prior.pending ?? [], prior.id) };

      const version = m.selectionVersion + 1;

      const next = {
        ...m,
        selectionVersion: version,
        selecting: Option.some(selecting),
        tabUses: markUsed(m.tabUses, listed, tabId),
        closingTarget: afterClosing(tabId),
      };

      return (m.omnibox.kind !== "idle" ? dismissOmnibox(next) : $.set(next)).run(
        Shell.FocusTab.make({ tabId }).pipe(
          Command.match({
            // The tab strip can arrive after the focus reply. Only the strip
            // confirms which tab subsequent shortcuts should act on.
            onSuccess: () => Component.noop,
            onFailure: (reason) => Msg.SelectionEnded({ version, reason }),
          }),
        ),
      );
    };

    const endCycle = () =>
      $.set({ ...m, cycle: undefined }).run(
        ...Array.map(m.cycle === undefined ? [] : ctrlPresses, ({ id }) => bridge(Shell.UnregisterShortcut.make({ id }))),
      );

    /** Ctrl+Tab: the tab used before this one, and further back for as long as Ctrl stays down. */
    const cycleRecent = (step: 1 | -1) => {
      const order = stepCycle(orderedTabs(tabs, m.activeSpaceId), m.tabUses, target?.id, step, m.cycle?.order);

      if (order.length < 2) {
        return order.length === 0 ? m : selectTab(order[0]);
      }

      const cycle = { version: (m.cycle?.version ?? m.selectionVersion) + 1, order };
      const next = selectTab(order[0]).evolve({ cycle });

      return m.cycle === undefined
        ? next.run(...Array.map(ctrlPresses, (shortcut) => bridge(Shell.RegisterShortcut.make(shortcut))))
        : next;
    };

    const selectSpace = (contextId: string) => {
      if (incognito) {
        return m;
      }

      const members = Array.filter(tabs, (tab) => tab.contextId === contextId);

      const chosen =
        Option.getOrUndefined(Array.findFirst(members, (tab) => tab.id === active?.id)) ??
        Array.reduce(members, members[0], (latest, tab) =>
          tab.lastActiveAt > latest.lastActiveAt ? tab : latest,
        );

      const change = save({ activeSpaceId: contextId });

      if (chosen !== undefined) {
        return focus(chosen.id).run(...change);
      }

      const next = {
        ...m,
        activeSpaceId: contextId,
        split: null,
        splitDrag: null,
        pendingSplit: undefined,
        selecting: Option.none(),
        closingTarget: undefined,
      };

      return (m.omnibox.kind === "idle" ? $.set(next) : dismissOmnibox(next)).run(...change);
    };

    // Where a tab is in the window's strip: the host's `index`, else its place in the list.
    const stripIndex = (tabId: string) =>
      Option.map(
        Array.findFirstIndex(listed, (tab) => tab.id === tabId),
        (at) => listed[at]?.index ?? at,
      );

    /** Moves `tabId` into the strip just before `target`, or just after it. */
    const place = (next: Model, tabId: string, target: string, after: boolean) => {
      const from = stripIndex(tabId);
      const anchor = stripIndex(target);

      if (Option.isNone(from) || Option.isNone(anchor) || tabId === target) {
        return next;
      }

      const at = anchor.value + (after ? 1 : 0);
      const index = from.value < at ? at - 1 : at;

      return index === from.value ? next : $.set(next).run(bridge(Shell.MoveTab.make({ tabId, index })));
    };

    const closeTabs = (next: Model, ids: readonly string[], nextTabId?: string) => {
      const closing = new Set(next.closing);
      const fresh = Array.filter(ids, (id) => !closing.has(id));

      const previousSplit = next.split;
      const targetSpaceId = next.activeSpaceId === m.activeSpaceId ? undefined : next.activeSpaceId;

      const closes = Array.map(fresh, (tabId) =>
        Shell.CloseTab.make(nextTabId === undefined ? { tabId } : { tabId, nextTabId }).pipe(
          Command.match({
            onSuccess: () => Msg.CloseFinished({ tabId, previousSplit, targetSpaceId }),
            onFailure: (reason) => Msg.CloseFinished({ tabId, reason, previousSplit, targetSpaceId }),
          }),
        ),
      );

      const exitSplit = Array.some(fresh, (id) => inSplit(next.split, id));

      return $.set({
        ...next,
        split: exitSplit ? null : next.split,
        splitDrag: exitSplit ? null : next.splitDrag,
        selecting: Option.filter(next.selecting, ({ id }) => !Array.contains(fresh, id)),
        closing: [...next.closing, ...fresh],
        closingTarget: nextTabId ?? next.closingTarget,
      }).run(...closes);
    };

    /** Stops hiding a tab whose close is over, whether or not it went. */
    const releaseClosing = (
      { tabId, previousSplit, targetSpaceId }: Model["unloading"][number],
      reason?: string,
    ) => {
      const closing = Array.filter(m.closing, (id) => id !== tabId);

      const next = {
        ...m,
        closing,
        closingTarget: closing.length === 0 ? undefined : m.closingTarget,
        unloading: Array.filter(m.unloading, (item) => item.tabId !== tabId),
      };

      const visible = openTabs(listed, next);
      const restored = Option.getOrUndefined(activeTab(visible));

      if (restored !== undefined && Array.contains(m.closing, tabId)) {
        if (restored.id === tabId && m.activeSpaceId === targetSpaceId) {
          next.activeSpaceId = restored.contextId;
        }

        if (m.split === null && inSplit(previousSplit, tabId) && restored.contextId === next.activeSpaceId) {
          next.split = splitAfterUpdate({ ...next, split: previousSplit }, visible, restored).split;
        }
      }

      return reason === undefined ? next : $.set(next).run(notify(reason, true));
    };

    const nextFocus = (tabId: string) => {
      if (inSplit(m.split, tabId)) {
        return Array.findFirst(tabs, (tab) => tab.id !== tabId && inSplit(m.split, tab.id));
      }

      const contextId = contextOf(tabId);
      const members = Array.filter(tabs, (tab) => tab.contextId === contextId);
      const agents = Array.some(members, (tab) => tab.id === tabId && isAgentTab(tab));

      // Closing a tab stays in its list, the person's own or the agents', while that has another.
      return Option.firstSomeOf([
        successor(
          Array.filter(members, (tab) => isAgentTab(tab) === agents),
          tabId,
        ),
        successor(members, tabId),
        successor(tabs, tabId),
      ]);
    };

    const openPage = (url: string, contextId: string) =>
      Option.match(
        Array.findFirst(
          tabs,
          (tab) =>
            tab.contextId === contextId &&
            (tab.url === url || (url !== settingsUrl && tab.url === url + "/")),
        ),
        {
          onSome: (tab) => focus(tab.id, true),
          onNone: () => dismissOmnibox(m).run(bridge(Shell.CreateTab.make({ url, contextId, active: true }))),
        },
      );

    const openBrowserPage = (id: string) => openPage("chrome://" + id, defaultContextId);
    const openSettings = (section: NonNullable<Model["settingsOpen"]>["section"]) =>
      openPage(settingsUrl, m.activeSpaceId).evolve({
        settingsOpen: { section, revision: (m.settingsOpen?.revision ?? 0) + 1 },
      });
    const settings = () => openSettings("home");

    const navigation = (tabId: string, action: Of<"Nav">["action"]) => {
      if (action === "stop") {
        return bridge(Shell.StopTab.make({ tabId }));
      }

      if (action === "reload" || action === "reloadBypassCache") {
        return bridge(Shell.ReloadTab.make({ tabId, bypassCache: action === "reloadBypassCache" }));
      }

      return bridge(Shell.NavAction.make({ tabId, action }));
    };

    const pageCommands = (id: TabShortcut, tabId: string, count: number) =>
      Match.value(id).pipe(
        Match.whenOr("reload", "back", "forward", (action) => [navigation(tabId, action)]),
        Match.when("hardReload", () => [navigation(tabId, "reloadBypassCache")]),
        Match.when("devtools", () => [bridge(Shell.OpenDevTools.make({ tabId, mode: "window" }))]),
        Match.when("popOut", () => (count > 1 ? [bridge(Shell.DetachTab.make({ tabId }))] : [])),
        Match.whenOr("print", "savePage", (command) => {
          if (!m.native) {
            return [bridge(Shell.RunCommand.make({ command }))];
          }

          return command === "print"
            ? [bridge(Shell.Print.make({ tabId }))]
            : [bridge(Shell.SavePage.make({ tabId }))];
        }),
        Match.orElse((id) => {
          const send = post(Bus.cases.PageShortcut.make({ id, tabId }));

          return id === "bookmark" ? [send, measureStar] : [send];
        }),
      );

    // A create reply gives us the ID. Its strip gives the overlay the URL, zoom
    // and title. Whichever arrives last drains this operation exactly once.
    const createdCommands = (op: Model["creating"][number], count: number, tabId = op.tabId) => {
      if (tabId === undefined || op.shortcuts === undefined) {
        return [];
      }

      return Array.flatMap(op.shortcuts, (id): readonly ReturnType<typeof pageCommands>[number][] =>
        id === "find" && !ownsFocus(op) ? [] : pageCommands(id, tabId, count),
      );
    };

    const cancelPendingFind = () =>
      m.creating.length === 0
        ? m
        : {
            ...m,
            creating: Array.map(m.creating, (op) =>
              op.shortcuts === undefined
                ? op
                : { ...op, shortcuts: Array.filter(op.shortcuts, (id) => id !== "find") },
            ),
          };

    const split = ({ source, tabId }: Of<"SplitReady">) => {
      if (source === tabId || !Array.some(tabs, (tab) => tab.id === source)) {
        return m;
      }

      if (!Array.some(tabs, (tab) => tab.id === tabId)) {
        return { ...m, pendingSplit: { source, tabId } };
      }

      if (contextOf(source) !== contextOf(tabId) || (active?.id !== source && active?.id !== tabId)) {
        return m;
      }

      return $.set({
        ...m,
        pendingSplit: undefined,
        splitDrag: null,
        split: { primaryTabId: source, secondaryTabId: tabId, ratio: 0.5 },
      }).run(bridge(Shell.FocusTab.make({ tabId })));
    };

    const setBookmarksBar = (mode?: BookmarksBarMode) => {
      const blank = target !== undefined && isBlankUrl(target.url);

      // An empty bar isn't on screen, so toggling it asks to show it.
      const shown =
        !barIsEmpty($.queries.bookmarks) &&
        (m.bookmarksBarMode === "always" || (blank && m.bookmarksBarMode === "new-tab"));

      return customize({ bookmarksBarMode: mode ?? (shown ? (blank ? "never" : "new-tab") : "always") });
    };

    const base = {
      CloseTab: ({ tabId }: Of<"CloseTab">) => {
        if (Array.contains(m.closing, tabId)) {
          return m;
        }

        const leaving =
          m.omnibox.kind === "editing"
            ? m.omnibox.tabId === tabId
            : m.omnibox.kind === "opening" && current?.id === tabId;

        const baseModel = leaving ? { ...m, omnibox: clearedOmnibox(m.omnibox) } : m;

        const following =
          current?.id === tabId
            ? Option.getOrUndefined(nextFocus(tabId))
            : Option.exists(m.selecting, (selection) => selection.id === tabId)
              ? current
              : undefined;

        const closing = closeTabs(
          following === undefined ? baseModel : { ...baseModel, activeSpaceId: following.contextId },
          [tabId],
          following?.id,
        );

        return leaving ? closing.run(post(omniboxMessage(baseModel.omnibox))) : closing;
      },
      ToggleBookmarksBar: () => setBookmarksBar(),

      ToggleSidebar: () => customize({ sidebarCollapsed: !m.sidebarCollapsed }),
      NewTab: ({ contextId: requested }: Of<"NewTab">) => {
        const contextId = incognito ? defaultContextId : requested;
        const opId = Math.max(m.omnibox.version, m.creating.at(-1)?.opId ?? 0) + 1;

        return focusOmnibox(
          {
            ...m,
            activeSpaceId: contextId,
            creating: [
              ...cancelPendingFind().creating,
              { opId, close: false, selectionVersion: m.selectionVersion },
            ],
          },
          true,
        ).run(
          Shell.CreateTab.make({
            url: "about:blank",
            contextId,
            active: true,
            focus: false,
            focusTarget: "overlay",
          }).pipe(
            Command.match({
              onSuccess: (tab) => Msg.NewTabOpened({ opId, tabId: tab.id }),
              onFailure: (reason) => Msg.NewTabFailed({ opId, reason }),
            }),
          ),
        );
      },

      OpenDevTools: () =>
        target === undefined
          ? $.run(notify("Open a tab to inspect it.", true))
          : $.run(bridge(Shell.OpenDevTools.make({ tabId: target.id, mode: "window" }))),
      PopOut: ({ tabId = target?.id }: Of<"PopOut">) =>
        tabId !== undefined && tabs.length > 1 && Array.some(tabs, (tab) => tab.id === tabId)
          ? $.run(bridge(Shell.DetachTab.make({ tabId })))
          : m,
      OpenInNewWindow: ({ url, contextId }: Of<"OpenInNewWindow">) =>
        $.set(m).run(
          Shell.CreateTab.make({ url: absolute(url), contextId, active: false }).pipe(
            Command.match({
              onSuccess: (tab) => Msg.DetachCreated({ tabId: tab.id }),
              onFailure: (reason) => Msg.Failed({ reason }),
            }),
          ),
        ),
    };

    return Match.value(msg).pipe(
      Match.tagsExhaustive({
        ...base,

        DetachCreated: ({ tabId }) => $.run(bridge(Shell.DetachTab.make({ tabId }))),
        Resize: ({ width, height }) => ({
          ...m,
          viewport: { width, height },
          sidebarDrag: null,
          splitDrag: null,
        }),
        StartSidebar: ({ pointerId, offset }) => ({
          ...m,
          sidebarDrag: { pointerId, offset, startWidth: m.sidebarWidth, savedWidth: m.sidebarWidth },
        }),
        EndSidebar: ({ pointerId }) => {
          if (m.sidebarDrag?.pointerId !== pointerId) {
            return m;
          }

          const next = { ...m, sidebarDrag: null };

          return m.sidebarWidth === m.sidebarDrag.startWidth
            ? { ...next, sidebarWidth: m.sidebarDrag.savedWidth }
            : $.set(next).run(...save({ sidebarWidth: m.sidebarWidth }));
        },
        ResizeSidebar: ({ width }) => {
          const sidebarWidth = clampSidebarWidth(width, m.viewport.width);

          return m.sidebarDrag === null ? customize({ sidebarWidth }) : { ...m, sidebarWidth };
        },
        StartSplit: ({ pointerId }) => ({ ...m, splitDrag: pointerId }),
        ResizeSplit: ({ ratio }) =>
          m.split === null
            ? m
            : { ...m, split: { ...m.split, ratio: Math.min(0.85, Math.max(0.15, ratio)) } },
        EndSplit: ({ pointerId }) => (m.splitDrag === pointerId ? { ...m, splitDrag: null } : m),
        ExitSplit: () => ({ ...m, split: null, splitDrag: null, pendingSplit: undefined }),
        Failed: ({ reason }) => $.run(notify(reason, true)),
        CloseFinished: ({ tabId, reason, previousSplit, targetSpaceId }) => {
          const entry = { tabId, previousSplit, targetSpaceId };

          // The host answers before a page with unload handlers has gone. Showing its row again
          // until then would put it back under the pointer, ready to be closed twice.
          return reason === undefined && Array.contains(m.closing, tabId)
            ? { ...m, unloading: [...m.unloading, entry] }
            : releaseClosing(entry, reason);
        },
        CloseHeld: ({ tabId }) =>
          Option.match(
            Array.findFirst(m.unloading, (item) => item.tabId === tabId),
            { onNone: () => m, onSome: (entry) => releaseClosing(entry) },
          ),
        Received: ({ message }) =>
          Match.value(message).pipe(
            Match.tags({
              SquishySettings: settings,
              BrowserPage: ({ page }) => openBrowserPage(page),
              ChangeSpace: ({ change }) => {
                if (Predicate.isTagged(change, "SelectSpace")) {
                  return selectSpace(change.contextId);
                }

                if (Predicate.isTagged(change, "SetSpaceIcon")) {
                  return $.run(...save({ spaceIcon: change }));
                }

                return $.run(...save({ space: change }));
              },
              SplitRight: ({ tabId }) => {
                if (current === undefined || !Array.some(tabs, (tab) => tab.id === tabId)) {
                  return m;
                }

                const source = current.id;

                return source !== tabId
                  ? split({ source, tabId })
                  : $.run(
                      Shell.DuplicateTab.make({ tabId }).pipe(
                        Command.match({
                          onSuccess: ({ tabId }) => Msg.SplitReady({ source, tabId }),
                          onFailure: (reason) => Msg.Failed({ reason }),
                        }),
                      ),
                    );
              },
              SetBookmarksBar: ({ mode }) => setBookmarksBar(mode),
              ManageExtensions: ({ extensionId }) =>
                openBrowserPage(
                  extensionId === undefined
                    ? "extensions"
                    : "extensions/?id=" + encodeURIComponent(extensionId),
                ),
              SetExtensionPin: ({ extensionId, pinned }) => {
                const pins = { ...m.pinnedExtensions, [extensionId]: pinned };

                return $.evolve({ pinnedExtensions: pins }).run(
                  ...save({ pin: { id: extensionId, pinned } }),
                );
              },
              OpenBookmarksManager: () => openBrowserPage("bookmarks"),
              BookmarksChanged: () => $.run(refreshBookmarks.make({}).pipe(Command.asNoop)),
              CloseGroup: ({ tabId, below }) => {
                if (active === undefined) {
                  return m;
                }

                const all = orderedTabs(tabs, contextOf(tabId));
                const agents = Array.some(all, (tab) => tab.id === tabId && isAgentTab(tab));
                const rows = Array.filter(all, (tab) => isAgentTab(tab) === agents);

                const index = Array.findFirstIndex(rows, (tab) => tab.id === tabId);

                if (Option.isNone(index)) {
                  return m;
                }

                const ids = Array.map(
                  Array.filter(rows, (tab, i) => !tab.pinned && (below ? i > index.value : tab.id !== tabId)),
                  (tab) => tab.id,
                );

                return ids.length === 0
                  ? m
                  : closeTabs(m, ids, Array.contains(ids, active.id) ? tabId : active.id);
              },
              OmniboxDone: finishOmnibox,
              OpenDevTools: () => base.OpenDevTools(),
              NewTab: ({ contextId }) => base.NewTab({ contextId: contextId ?? m.activeSpaceId }),

              CloseTab: base.CloseTab,
              FocusTab: ({ tabId }) => focus(tabId, true),
              ToggleBookmarksBar: base.ToggleBookmarksBar,
              MoveToNewWindow: base.PopOut,
              OpenInNewWindow: ({ url, contextId }) =>
                base.OpenInNewWindow({
                  url,
                  contextId: contextId ?? m.activeSpaceId,
                }),
              Hello: () => {
                const initial =
                  m.tabs === null
                    ? $.set(m)
                    : $.run(post(Bus.cases.Tabs.make({ tabs, revision: m.tabsRevision })));

                const startup = initial.run(shareSpaces(m.spaces), post(overlayStage(m, tabs, barIsEmpty($.queries.bookmarks))));

                return m.omnibox.kind !== "idle" && m.omnibox.anchor !== undefined
                  ? startup.run(post(omniboxMessage(m.omnibox)))
                  : startup;
              },
            }),
            Match.orElse(() => m),
          ),
        Shortcut: ({ id }) => {
          const at = (index: number) => {
            const own = Array.filter(orderedTabs(tabs, m.activeSpaceId), (tab) => !isAgentTab(tab));
            const tab = own.at(index);

            return tab === undefined ? m : selectTab(tab.id);
          };

          const cycle = (step: 1 | -1) => {
            const order = visitedTabs(tabs, m.activeSpaceId);

            const index = Option.getOrElse(
              Array.findFirstIndex(order, (tab) => tab.id === target?.id),
              () => (step === 1 ? -1 : 0),
            );

            return order.length === 0 ? m : selectTab(order[(index + step + order.length) % order.length].id);
          };

          const spaceNumber = /^space([1-9])$/.exec(id);

          if (spaceNumber !== null) {
            const space = spaceList(tabs, m.spaces)[Number(spaceNumber[1]) - 1];

            return space === undefined ? m : selectSpace(space.id);
          }

          if (Array.some(browserPages, (page) => page === id)) {
            return openBrowserPage(id);
          }

          const pending = Option.getOrUndefined(Array.findLast(m.creating, ownsFocus));

          // Resolve page actions in the same queue as selection. The overlay
          // can receive an accelerator before the latest Stage.
          if (isTabShortcut(id)) {
            const next = id === "find" && m.omnibox.kind !== "idle" ? dismissOmnibox(m) : $.set(m);

            if (pending !== undefined) {
              return next.evolve({
                creating: Array.map(m.creating, (op) =>
                  op.opId === pending.opId ? { ...op, shortcuts: Array.append(op.shortcuts ?? [], id) } : op,
                ),
              });
            }

            if (target === undefined) {
              return id === "devtools" ? base.OpenDevTools() : m;
            }

            return next.run(...pageCommands(id, target.id, tabs.length));
          }

          const numbered = Option.fromNullishOr(/^tab([1-8])$/.exec(id));

          return Option.isSome(numbered)
            ? at(Number(numbered.value[1]) - 1)
            : Match.value(id).pipe(
                Match.when("newTab", () => base.NewTab({ contextId: m.activeSpaceId })),
                Match.when("closeTab", () => {
                  if (pending?.tabId !== undefined) {
                    const next = {
                      ...m,
                      omnibox: clearedOmnibox(m.omnibox),
                      creating: Array.filter(m.creating, (op) => op.opId !== pending.opId),
                    };

                    const previous = Option.getOrUndefined(Array.findLast(next.creating, ownsFocus));

                    return closeTabs(next, [pending.tabId], previous?.tabId ?? target?.id).run(
                      post(omniboxMessage(next.omnibox)),
                    );
                  }

                  if (pending !== undefined) {
                    return dismissOmnibox({
                      ...m,
                      creating: Array.map(m.creating, (op) =>
                        op.opId === pending.opId ? { ...op, close: true } : op,
                      ),
                    });
                  }

                  return target === undefined ? m : base.CloseTab({ tabId: target.id });
                }),
                Match.when("toggleBookmarksBar", () => base.ToggleBookmarksBar()),
                Match.when("reopenTab", () =>
                  $.run(
                    Shell.RestoreClosedTab.make({}).pipe(
                      Command.match({
                        onSuccess: (tab) => Msg.Focus({ tabId: tab.id }),
                        onFailure: () => Component.noop,
                      }),
                    ),
                  ),
                ),
                Match.when("focusOmnibox", () =>
                  m.omnibox.kind === "idle"
                    ? focusOmnibox(cancelPendingFind())
                    : $.set(cancelPendingFind()).run(post(Bus.cases.RefocusOmnibox.make({}))),
                ),
                Match.whenOr("spotlight", "tabSearch", (action) => {
                  const next = cancelPendingFind();
                  const cleared = next.omnibox.kind === "idle" ? $.set(next) : dismissOmnibox(next);

                  return cleared.run(
                    post(
                      action === "spotlight" ? Bus.cases.Spotlight.make({}) : Bus.cases.TabSearch.make({}),
                    ),
                  );
                }),
                Match.whenOr("newWindow", "newIncognitoWindow", "viewSource", (command) =>
                  $.run(bridge(Shell.RunCommand.make({ command }))),
                ),
                Match.when("lastTab", () => (pending === undefined ? at(-1) : m)),
                Match.when("nextTab", () => (m.cycleInOrder === true ? cycle(1) : cycleRecent(1))),
                Match.when("previousTab", () => (m.cycleInOrder === true ? cycle(-1) : cycleRecent(-1))),
                Match.whenOr("nextTabArrow", "nextTabPage", "nextTabBracket", () => cycle(1)),
                Match.whenOr("previousTabArrow", "previousTabPage", "previousTabBracket", () => cycle(-1)),
                Match.whenOr("ctrlPress", "ctrlShiftPress", endCycle),
                Match.whenOr("sidebar", "sidebarCtrl", () => base.ToggleSidebar()),
                Match.orElse(() => m),
              );
        },
        InitialTabs: ({ tabs: initial }) =>
          m.tabs === null
            ? $.set({
                ...m,
                tabs: initial,
                activeSpaceId: incognito
                  ? defaultContextId
                  : (Option.getOrUndefined(activeTab(initial))?.contextId ?? m.activeSpaceId),
              }).run(post(Bus.cases.Tabs.make({ tabs: initial, revision: m.tabsRevision })))
            : m,
        SelectSpace: ({ contextId }) => selectSpace(contextId),
        DragSpace: ({ contextId }) => ({ ...m, dropSpaceId: contextId }),
        TabsChanged: (event) => {
          if (event.revision !== undefined && event.revision < m.tabsRevision) {
            return m;
          }

          const { creating, closing, completed } = pendingAfterUpdate(m, event.tabs);
          const missed = missedTarget(m, event.tabs, closing);

          const incoming = reconcileTabs(
            listed,
            missed === undefined
              ? event.tabs
              : Array.map(event.tabs, (tab) => ({ ...tab, active: tab.id === missed })),
          );

          const activation = activationAfterUpdate(m, incoming, active);
          const { visible, now, activated, revealPin } = activation;
          const { split, pendingSplit, focus } = splitAfterUpdate(m, visible, now);

          const deferred = Array.flatMap(completed, (op) => createdCommands(op, visible.length));
          const tracked = m.tabs === null ? m.tabUses : trackTabs(m.tabUses, listed, incoming, event.link);

          const next: Model = {
            ...m,
            activeSpaceId: incognito
              ? defaultContextId
              : activated && now !== undefined
                ? now.contextId
                : m.activeSpaceId,
            split,
            splitDrag: split === null ? null : m.splitDrag,
            pendingSplit,
            tabs: incoming,
            tabUses: activated && now !== undefined ? markUsed(tracked, incoming, now.id) : tracked,
            selecting: selectionAfterUpdate(m, visible),
            tabsRevision: event.revision ?? m.tabsRevision,
            creating,
            closing,
            closingTarget: closing.length === 0 ? undefined : m.closingTarget,
            unloading: Array.filter(m.unloading, ({ tabId }) => Array.contains(closing, tabId)),
          };

          const changed = leavesOmnibox(m.omnibox, tabs, incoming, activation, next.selecting)
            ? dismissOmnibox(next)
            : $.set(next);

          // Versioned hosts deliver the strip directly to both layers. Seed the overlay on
          // startup and pair a Space transition with its strip before publishing Stage.
          const sync =
            event.revision === undefined ||
            m.tabs === null ||
            m.activeSpaceId !== next.activeSpaceId ||
            deferred.length > 0
              ? changed.run(
                  post(Bus.cases.Tabs.make({ tabs: incoming, revision: event.revision })),
                  ...deferred,
                )
              : changed;

          const revealed =
            revealPin !== undefined
              ? sync.run(
                  HtmlCommand.scrollIntoView(pinnedTabRef(revealPin), () => Component.noop, {
                    block: "nearest",
                  }),
                )
              : sync;

          const focusing = focus ?? missed;

          return focusing === undefined
            ? revealed
            : revealed.run(bridge(Shell.FocusTab.make({ tabId: focusing })));
        },
        TabUpdated: ({ tab, revision }) => {
          if (revision !== undefined && revision < m.tabsRevision) {
            return m;
          }

          const updated = patchMetadata(listed, tab);

          if (updated === listed) {
            return m;
          }

          const next = { ...m, tabs: updated };

          // Both layers receive versioned updates directly. Unversioned hosts use bus delivery order.
          return revision === undefined
            ? $.set(next).run(post(Bus.cases.Tabs.make({ tabs: updated })))
            : next;
        },
        ExtensionsChanged: ({ extensions }) =>
          $.run(Shell.SyncExtensions.make({ extensions }).pipe(Command.asNoop)),
        OpenRequests: () => openSettings("requests"),
        OpenImport: () =>
          incognito || m.preferences !== "ready" ? m : dismissOmnibox(m).evolve({ importOpen: true }),
        CloseImport: () => $.evolve({ importOpen: false }),
        ImportResult: ({ completed }) => {
          const steps = m.completedSetup ?? [];
          const refreshed = refreshImport.make().pipe(Command.asNoop);

          return completed && !Array.contains(steps, "import")
            ? customize({ completedSetup: [...steps, "import"] }).run(refreshed)
            : $.run(refreshed);
        },
        ShowSetup: ({ shown }) => customize({ setupDismissed: !shown }),
        CycleInOrder: ({ inOrder }) => customize({ cycleInOrder: inOrder }),
        CycleEnded: ({ version }) => (m.cycle?.version === version ? endCycle() : m),
        ImportExtension: ({ extensionId }) =>
          /^[a-p]{32}$/.test(extensionId)
            ? $.run(
                bridge(
                  Shell.CreateTab.make({
                    url: "https://chromewebstore.google.com/detail/" + extensionId,
                    contextId: m.activeSpaceId,
                    active: false,
                  }),
                ),
              )
            : m,
        HostingChanged: () => $.run(refreshHosting.make().pipe(Command.asNoop)),
        OpenAgentSettings: () => openSettings("agents"),
        OpenSyncSettings: () => openSettings("sync"),
        AgentAccessChanged: () => $.run(refreshAccess.make().pipe(Command.asNoop)),
        DownloadsChanged: () => $.run(refreshDownloads.make().pipe(Command.asNoop)),
        WindowChanged: ({ state }) => {
          const sync = Shell.SyncWindowState.make({ state }).pipe(Command.asNoop);

          // Another window or app sees the next Ctrl press.
          return state.focused ? $.run(sync) : endCycle().run(sync);
        },
        WindowControl: ({ action }) =>
          Match.value(action).pipe(
            Match.when("minimize", () => $.run(bridge(Shell.Minimize.make({})))),
            Match.when("zoom", () => $.run(bridge(Shell.Zoom.make({})))),
            Match.when("close", () => $.run(bridge(Shell.RunCommand.make({ command: "closeWindow" })))),
            Match.exhaustive,
          ),

        PlaceControls: ({ x, y, visible }) => $.run(bridge(Shell.SetTrafficLights.make({ x, y, visible }))),
        NewTabOpened: ({ opId, tabId }) => {
          const op = Option.getOrUndefined(Array.findFirst(m.creating, (item) => item.opId === opId));
          const listedTab = Option.getOrUndefined(Array.findFirst(listed, (item) => item.id === tabId));

          // A reply can precede the strip. Retain its ID for ⌘W until the strip catches up.
          const creating =
            listedTab === undefined && op?.close !== true
              ? Array.map(m.creating, (item) => (item.opId === opId ? { ...item, tabId } : item))
              : Array.filter(m.creating, (item) => item.opId !== opId);

          const next = { ...m, creating };

          if (op?.close === true) {
            return closeTabs(
              next,
              [tabId],
              listedTab === undefined ? current?.id : Option.getOrUndefined(nextFocus(tabId))?.id,
            );
          }

          const commands =
            op === undefined || listedTab === undefined ? [] : createdCommands(op, tabs.length, tabId);

          const deferred =
            commands.length === 0
              ? []
              : [post(Bus.cases.Tabs.make({ tabs: listed, revision: m.tabsRevision })), ...commands];

          const box = m.omnibox;

          const opened = () => {
            if (box.kind === "opening" && box.opId === opId) {
              if (listedTab !== undefined && !listedTab.active) {
                return dismissOmnibox(next);
              }

              const { opId: _, ...session } = box;

              return $.set({ ...next, omnibox: { ...session, kind: "editing", tabId } });
            }

            return op?.restoreFocus === true &&
              ownsFocus(op) &&
              box.kind === "idle" &&
              (listedTab === undefined || listedTab.active)
              ? $.set(next).run(bridge(Shell.FocusTab.make({ tabId })))
              : $.set(next);
          };

          return op?.url === undefined
            ? opened().run(...deferred)
            : opened().run(bridge(Shell.Navigate.make({ tabId, url: op.url })), ...deferred);
        },
        NewTabFailed: ({ opId, reason }) => {
          const next = { ...m, creating: Array.filter(m.creating, (op) => op.opId !== opId) };

          return (
            m.omnibox.kind === "opening" && m.omnibox.opId === opId ? dismissOmnibox(next) : $.set(next)
          ).run(notify(reason, true));
        },
        OpenShortcut: ({ tabId, url, background }) => {
          if (background === true || current === undefined) {
            const create = bridge(
              Shell.CreateTab.make({ url, contextId: m.activeSpaceId, active: background !== true }),
            );

            return background === true ? $.run(create) : dismissOmnibox(m).run(create);
          }

          return Array.some(tabs, (tab) => tab.id === tabId && tab.contextId === m.activeSpaceId)
            ? dismissOmnibox(m).run(
                bridge(Shell.Navigate.make({ tabId, url })),
                bridge(Shell.FocusTab.make({ tabId })),
              )
            : m;
        },
        SplitReady: split,
        DragMarker: ({ marker }) => $.evolve({ dragMarker: marker }),
        MoveBookmark: ({ id, parentId, index }) =>
          $.evolve({ dragMarker: null }).run(
            Shell.MoveBookmark.make(index === undefined ? { id, parentId } : { id, parentId, index }).pipe(
              Command.match({
                onSuccess: ({ ok }) =>
                  ok ? Component.noop : Msg.Failed({ reason: "Could not move bookmark" }),
                onFailure: (reason) => Msg.Failed({ reason }),
              }),
            ),
          ),
        Reorder: ({ tabId, target, after }) => {
          const moving = Array.findFirst(tabs, (tab) => tab.id === tabId);
          const anchor = Array.findFirst(tabs, (tab) => tab.id === target);

          if (
            Option.isNone(moving) ||
            Option.isNone(anchor) ||
            moving.value.pinned !== anchor.value.pinned ||
            isAgentTab(moving.value) !== isAgentTab(anchor.value) ||
            tabId === target
          ) {
            return { ...m, dragMarker: null };
          }

          const joined = { ...m, dragMarker: null };

          return moving.value.contextId === anchor.value.contextId
            ? place(joined, tabId, target, after)
            : $.set(joined).run(
                Shell.MoveToContext.make({ tabId, contextId: anchor.value.contextId }).pipe(
                  Command.match({
                    onSuccess: (moved) =>
                      moved === null ? Component.noop : Msg.Place({ tabId: moved.id, target, after }),
                    onFailure: (reason) => Msg.Failed({ reason }),
                  }),
                ),
              );
        },
        Place: ({ tabId, target, after }) => place(m, tabId, target, after),
        ShowExtensions: ({ tabId }) =>
          $.run(
            HtmlCommand.measure(extensionsButton, (rect) =>
              Msg.ShowOverlay({
                message: extensionsPopup(
                  Option.getOrElse(rect, () => zeroRect),
                  tabId,
                ),
              }),
            ),
          ),
        Bookmark: ({ tabId }) => $.run(measureStar, post(Bus.cases.Bookmark.make({ tabId }))),
        BookmarkCapacity: ({ count }) => ({ ...m, bookmarkCapacity: count }),
        OpenPanel: ({ kind, tabId, newSpace, contextId = m.activeSpaceId }) => {
          if (kind === "spaces" && (incognito || m.preferences !== "ready")) {
            return m;
          }

          const options =
            kind === "spaces" ? { newSpace: newSpace === true, spaceIcons: m.spaceIcons ?? {} } : {};

          const anchor =
            newSpace === true ? newSpaceRef : kind === "spaces" ? spaceRef(contextId) : panelRef(kind);

          return $.run(
            HtmlCommand.measure(anchor, (rect) =>
              Msg.ShowOverlay({
                message: Bus.cases.BrowserPanel.make({
                  kind,
                  tabId,
                  ...options,
                  contextId,
                  ...Option.getOrElse(rect, () => zeroRect),
                }),
              }),
            ),
          );
        },
        ShowOverlay: ({ message }) => $.run(post(message)),
        ShowFolder: ({ node, tabId, mode }) =>
          $.run(
            HtmlCommand.measure("overflow" in node ? bookmarkOverflow : bookmarkRef(node.id), (rect) => {
              const { x, y, height } = Option.getOrElse(rect, () => zeroRect);

              return Msg.ShowOverlay({
                message: Bus.cases.BookmarkFolder.make({ node, tabId, mode, x, y: y + height + 3 }),
              });
            }),
          ),
        HistoryMenu: ({ forward, anchor: { x, y, height } }) =>
          target === undefined
            ? m
            : $.run(post(Bus.cases.HistoryMenu.make({ tabId: target.id, forward, x, y: y + height + 3 }))),

        Focus: ({ tabId }) => selectTab(tabId),
        SelectionEnded: ({ version, reason }) => {
          if (version !== m.selectionVersion || Option.isNone(m.selecting)) {
            return m;
          }

          const editing =
            m.omnibox.kind === "editing" &&
            m.omnibox.tabId === m.selecting.value.id &&
            current?.id !== m.omnibox.tabId;

          const next = { ...m, selecting: Option.none() };
          const ended = editing ? dismissOmnibox(next) : $.set(next);

          return reason === undefined ? ended : ended.run(notify(reason, true));
        },
        Nav: ({ action }) => (target === undefined ? m : $.run(navigation(target.id, action))),
        Mute: ({ tabId, muted }) => $.run(bridge(Shell.SetMuted.make({ tabId, muted }))),

        MoveTab: ({ tabId, contextId }) =>
          incognito || Array.contains(m.closing, tabId)
            ? { ...m, dropSpaceId: null }
            : $.set({ ...m, dropSpaceId: null }).run(bridge(Shell.MoveToContext.make({ tabId, contextId }))),
        ResetZoom: ({ tabId }) => $.run(bridge(Shell.SetZoom.make({ tabId, zoomFactor: 1 }))),
        TabMenu: ({ tabId, x, y }) => $.run(tabMenu(tabId, x, y)),
        OmniboxClick: () => focusOmnibox(m),
        OmniboxAnchor: ({ version, anchor }) => {
          if (m.omnibox.kind === "idle" || m.omnibox.version !== version) {
            return m;
          }

          const omnibox = { ...m.omnibox, anchor };

          return $.set({ ...m, omnibox }).run(post(omniboxMessage(omnibox)));
        },
        Extension: ({ extensionId, x, y }) =>
          $.run(
            bridge(
              Shell.TriggerExtension.make({
                extensionId,
                tabId: target?.id,
                anchor: { x: x - 14, y: y - 14, width: 28, height: 28 },
              }),
            ),
          ),

        StartWorkspace: ({ incognito }) =>
          incognito
            ? $.evolve({ preferences: "private", activeSpaceId: defaultContextId })
            : $.evolve({ preferences: "loading" }).run(
                LoadWorkspace.make().pipe(
                  Command.match({
                    onSuccess: (preferences) => Msg.PreferencesLoaded({ preferences }),
                    onFailure: (reason) => Msg.Failed({ reason }),
                  }),
                ),
              ),
        PreferencesLoaded: ({ preferences: initial }) => {
          const preferences = { ...initial, spaces: m.loadingSpaces ?? initial.spaces };
          const spaces = spaceList(tabs, preferences.spaces);

          const selected = Array.some(spaces, (space) => space.id === preferences.activeSpaceId)
            ? preferences.activeSpaceId
            : defaultContextId;

          return $.set({
            ...m,
            ...preferencesOf(preferences),
            preferences: "ready",
            loadingSpaces: undefined,
            activeSpaceId: active?.contextId ?? selected,
          }).run(shareSpaces(preferences.spaces));
        },
        PreferencesChanged: ({ preferences: update }) => {
          if (m.preferences === "loading" && "spaces" in update) {
            return { ...m, loadingSpaces: update.spaces };
          }

          const preferences = preferencesOf({ ...m, ...update });
          const spaces = "spaces" in update ? spaceList(tabs, update.spaces) : undefined;
          const exists = spaces === undefined || Array.some(spaces, (space) => space.id === m.activeSpaceId);

          const next = $.set({
            ...m,
            ...preferences,
            sidebarWidth: m.sidebarDrag === null ? preferences.sidebarWidth : m.sidebarWidth,
            sidebarDrag:
              m.sidebarDrag === null || !("sidebarWidth" in update)
                ? m.sidebarDrag
                : { ...m.sidebarDrag, savedWidth: preferences.sidebarWidth },
            activeSpaceId: exists ? m.activeSpaceId : defaultContextId,
          });

          const sync = "spaces" in update ? next.run(shareSpaces(update.spaces)) : next;

          if (exists) {
            return sync;
          }

          const fallback = Option.getOrUndefined(
            Array.findFirst(tabs, (tab) => tab.contextId === defaultContextId),
          );

          return fallback === undefined
            ? sync
            : sync.run(bridge(Shell.FocusTab.make({ tabId: fallback.id })));
        },
      }),
    );
  },
  view: (h, m) => {
    const { history, bookmarks, extensions, downloads, window, access, hosting } = h.queries;
    const state = windowStateOf(window);
    const fullscreen = Option.exists(state, (w) => w.fullscreen);

    const windowInfo = Option.match(state, {
      onNone: () => ({}),
      onSome: (windowState) => ({ windowState, incognito: windowState.incognito === true }),
    });

    const live: Live = {
      ...windowInfo,
      history: AsyncResult.isSuccess(history) ? history.value : [],
      bookmarks: AsyncResult.isSuccess(bookmarks) ? bookmarks.value : [],
      barEmpty: barIsEmpty(bookmarks),
      tabs: openTabs(m.tabs ?? [], m),
      extensions: toolbarExtensions(AsyncResult.isSuccess(extensions) ? extensions.value : [], m),
      pendingAgents: AsyncResult.isSuccess(access) ? access.value.pending.length : 0,
      agentConnected:
        AsyncResult.isSuccess(access) &&
        Array.some(
          access.value.clients,
          (client) => client.lastUsedAt !== undefined && client.revokedAt === undefined && client.expiresAt === undefined,
        ),
      devicePaired:
        AsyncResult.isSuccess(hosting) &&
        ((hosting.value.remoteHost !== undefined && hosting.value.remoteRejected !== true && hosting.value.repairRequired !== true) ||
          (hosting.value.pairedDevices?.length ?? 0) > 0),
      downloads: AsyncResult.isSuccess(downloads) ? downloads.value : [],
    };

    return h.main
      .class("shell", m.native ? "native" : "web", fullscreen && "fullscreen")
      .children(...browserView(h, m, live), h.div.class("shell-notices").children(notices(h)));
  },
});

export const ShellApp = ShellAppRoot.pipe(Component.provide(noticeLayer));
