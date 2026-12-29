import { Array as Arr, Effect, Layer, Option, Queue, Schema as S, Stream } from "effect";
import { Command, Query, Subscription } from "effect/ui";
import { Html } from "effect/ui/html";
import { getShellBridge, invoke, subscribe, type ShellBridge } from "./bridge.ts";
import {
  ActivePaneSlot,
  ExtensionInfo,
  type Insets,
  Layout,
  MediaSessionInfo,
  Methods,
  ShellEvent,
  TabSnapshot,
  WindowState as State,
  type Method,
  type Params,
} from "./protocol.ts";

const execute =
  <K extends Method>(method: K) =>
  (params: Params<K>) =>
    Effect.tryPromise({
      try: () => invoke(method, params),
      catch: (cause) =>
        method === "agentAccess.createHeadlessToken"
          ? "Token creation failed"
          : method + " failed: " + String(cause),
    });

const openTabs = Effect.map(
  execute("tabs.list")({ allWindows: true }),
  (tabs) => new Set(Arr.map(tabs, (tab) => tab.id)),
);

/**
 * A page, an agent or another window can close a tab at any moment. Acting on a tab that has
 * already gone leaves nothing to do. Any other failure is still reported.
 */
const orGone = <A, B>(tabId: string | undefined, action: Effect.Effect<A, string>, gone: B) =>
  Effect.catch(action, (reason): Effect.Effect<B, string> =>
    Effect.flatMap(Effect.mapError(openTabs, () => reason), (open) =>
      tabId === undefined || open.has(tabId) ? Effect.fail(reason) : Effect.succeed(gone),
    ),
  );

const unlessGone =
  <K extends "tabs.focus" | "tabs.reload" | "tabs.stop" | "tabs.setMuted" | "tabs.setPinned">(method: K) =>
  (params: Params<K>) =>
    orGone(params.tabId, execute(method)(params), undefined);

/** The host refuses the whole close when only `nextTabId` has gone, so ask again without it. */
const closeTab = ({ tabId, nextTabId }: Params<"tabs.close">): Effect.Effect<void, string> =>
  Effect.catch(execute("tabs.close")(nextTabId === undefined ? { tabId } : { tabId, nextTabId }), (reason) =>
    Effect.flatMap(Effect.mapError(openTabs, () => reason), (open) => {
      if (!open.has(tabId)) {
        return Effect.void;
      }

      return nextTabId === undefined || open.has(nextTabId) ? Effect.fail(reason) : closeTab({ tabId });
    }),
  );

function query<K extends Method>(method: K) {
  const spec = Methods[method];

  class Service extends Query.Service<Service>()<
    K,
    (typeof Methods)[K]["args"],
    (typeof Methods)[K]["success"],
    S.String
  >(method, {
    args: spec.args,
    success: spec.success,
    error: S.String,
    staleTime: 0,
    idleTimeToLive: method === "autocomplete.query" ? 0 : undefined,
  }) {
    static readonly layer = this.toLayer(execute(method));
  }

  return Service;
}

function command<K extends Method>(method: K, ...targets: Query.Target[]) {
  const spec = Methods[method];

  class Service extends Command.Service<Service>()<
    K,
    (typeof Methods)[K]["args"],
    (typeof Methods)[K]["success"],
    S.String
  >(method, {
    args: spec.args,
    success: spec.success,
    error: S.String,
    invalidates: () => targets,
  }) {
    static readonly layer = this.toLayer(execute(method));
  }

  return Service;
}

export const LoadPrefs = query("shellStorage.loadPrefs");

export const ListSpaces = query("spaces.list");

export const GetUiSource = query("shell.getUiSource");

export const GetHostingStatus = query("hosting.getStatus");

export const ListClients = query("agentAccess.listClients");

export const SavePrefs = command("shellStorage.savePrefs", LoadPrefs);

export const PutSpace = command("spaces.put", ListSpaces);

export const DeleteSpace = command("spaces.delete", ListSpaces);

export const SetUiOverride = command("shell.setUiOverride", GetUiSource);

export const ResetToStockUi = command("shell.resetToStockUi", GetUiSource);

export const SetHostingEnabled = command("hosting.setEnabled", GetHostingStatus);

export const StopHosting = command("hosting.stop", GetHostingStatus);

export const DisconnectHost = command("hosting.disconnect", GetHostingStatus);

export const RestoreHosting = command("hosting.restore", GetHostingStatus);

export const RevokeDevice = command("hosting.revoke", GetHostingStatus);

export const ListVaults = query("vaults.list");

export const ListConflicts = query("conflicts.list");

export const CreateVault = command("vaults.create", ListVaults, GetHostingStatus);

export const BindVaultContext = command("vaults.bindContext", ListVaults, GetHostingStatus);

export const RestoreConflict = command("conflicts.restore", ListConflicts);

export const DismissConflict = command("conflicts.dismiss", ListConflicts);

export const ApproveRequest = command("agentAccess.approveRequest", ListClients);

export const DenyRequest = command("agentAccess.denyRequest", ListClients);

export const CreateHeadlessToken = command("agentAccess.createHeadlessToken", ListClients);

export const RevokeClient = command("agentAccess.revokeClient", ListClients);

export const DebugState = query("debug.state");

export const Tabs = query("tabs.list");

export const Windows = query("window.list");

export const GetWindowState = query("window.getState");

export const Extensions = query("extensions.list");

export const Downloads = query("downloads.list");

export const MediaSessions = query("media.list");

export const Bookmarks = query("bookmarks.tree");

export const BookmarkFavicon = query("bookmarks.favicon");

export const RecentlyClosed = query("sessions.recentlyClosed");

export const Autocomplete = query("autocomplete.query");

export const History = query("history.search");

export const HistoryEntries = query("tabs.getHistoryEntries");

export type WindowState = State;

// Both the schema and the query are named WindowState in the public API.
export const WindowState = Object.assign(S.Struct(State.fields), {
  "~effect/ui/Query": GetWindowState["~effect/ui/Query"],
  key: GetWindowState.key,
  args: GetWindowState.args,
  success: GetWindowState.success,
  error: GetWindowState.error,
  layer: GetWindowState.layer,
  toLayer: GetWindowState.toLayer.bind(GetWindowState),
  get: GetWindowState.get.bind(GetWindowState),
  entry: GetWindowState.entry.bind(GetWindowState),
  invalidate: GetWindowState.invalidate.bind(GetWindowState),
  set: GetWindowState.set.bind(GetWindowState),
  peek: GetWindowState.peek.bind(GetWindowState),
  prefetch: GetWindowState.prefetch.bind(GetWindowState),
});

export const SiteInfo = query("siteInfo.get");

export const SetPermission = command("siteInfo.setPermission", SiteInfo);

export const ClearSiteData = command("siteInfo.clearData", SiteInfo);

export const SiteSettings = command("siteInfo.openSettings", Tabs);

export const MoveBookmark = command("bookmarks.move", Bookmarks);

export const RunCommand = command("window.runCommand", Windows);

export const ReloadTab = command("tabs.reload", Tabs);

export const StopTab = command("tabs.stop", Tabs);

export const SetLayout = command("shell.setLayout");

export const FocusLayer = command("shell.focusLayer");

export const CreateTab = command("tabs.create", Tabs, History);

export const CloseTab = command("tabs.close", Tabs, RecentlyClosed);

export const FocusTab = command("tabs.focus", Tabs);

/** Moves a tab within its strip, showing the new order at once until the host confirms it. */
export class MoveTab extends Command.Service<MoveTab>()("tabs.move", {
  args: Methods["tabs.move"].args,
  success: Methods["tabs.move"].success,
  error: S.String,
  invalidates: () => [Tabs],
  optimistic: ({ tabId, index }) => [Tabs.patch({}, (tabs) => reorder(tabs, tabId, index))],
}) {
  static readonly layer = this.toLayer((params) =>
    orGone(params.tabId, execute("tabs.move")(params), { index: params.index }),
  );
}

/** `tabs` with `tabId` moved to `index` in strip order, clamped to the strip. */
export function reorder(tabs: readonly TabSnapshot[], tabId: string, index: number): readonly TabSnapshot[] {
  return Option.match(
    Arr.findFirst(tabs, (tab) => tab.id === tabId),
    {
      onNone: () => tabs,
      onSome: (moving) => {
        const rest = Arr.filter(tabs, (tab) => tab.id !== tabId);
        const at = Math.max(0, Math.min(rest.length, index));

        return Arr.map([...Arr.take(rest, at), moving, ...Arr.drop(rest, at)], (tab, position) => ({
          ...tab,
          index: position,
        }));
      },
    },
  );
}

export const DuplicateTab = command("tabs.duplicate", Tabs);

export const Navigate = command("tabs.navigate", Tabs, History, HistoryEntries);

export const NavAction = command("tabs.navAction", Tabs, HistoryEntries);

export const GoToHistoryIndex = command("tabs.goToHistoryIndex", Tabs, HistoryEntries);

export const SetMuted = command("tabs.setMuted", Tabs);

export const SetPinned = command("tabs.setPinned", Tabs);

export const SetZoom = command("tabs.setZoom", Tabs);

export const DiscardTab = command("tabs.discard", Tabs);

export const WakeTab = command("tabs.wake", Tabs);

export const FindInPage = command("tabs.findInPage");

export const StopFindInPage = command("tabs.stopFindInPage");

export const CaptureThumbnail = command("tabs.captureThumbnail");

/** Answers with the tab's replacement in the other context, or null when the tab had already gone. */
export class MoveToContext extends Command.Service<MoveToContext>()("tabs.moveToContext", {
  args: Methods["tabs.moveToContext"].args,
  success: S.NullOr(Methods["tabs.moveToContext"].success),
  error: S.String,
  invalidates: () => [Tabs],
}) {
  static readonly layer = this.toLayer((params) =>
    orGone(params.tabId, execute("tabs.moveToContext")(params), null),
  );
}

export const DetachTab = command("tabs.detach", Tabs, Windows);

export const AttachTab = command("tabs.attach", Tabs, Windows);

export const OpenDevTools = command("tabs.openDevTools", Tabs);

export const Print = command("tabs.print");

export const SavePage = command("tabs.savePage");

export const SetTrafficLights = command("window.setTrafficLights");

export const SetVibrancy = command("window.setVibrancy");

export const SetBounds = command("window.setBounds", GetWindowState);

export const SetFullscreen = command("window.setFullscreen", GetWindowState);

export const SetOsMode = command("window.setOsMode", GetWindowState);

export const SetAlwaysOnTop = command("window.setAlwaysOnTop", GetWindowState);

export const Minimize = command("window.minimize", GetWindowState);

export const Zoom = command("window.zoom", GetWindowState);

export const CreateWindow = command("window.create", Windows, Tabs);

export const ReloadShell = command("window.reloadShell");

export const ToggleStockChrome = command("window.toggleStockChrome");

export const TriggerExtension = command("extensions.triggerAction", Extensions);

export const SetExtensionEnabled = command("extensions.setEnabled", Extensions);

export const LoadUnpackedExtension = command("extensions.loadUnpacked", Extensions);

export const ReloadExtension = command("extensions.reload", Extensions);

export const RemoveExtension = command("extensions.remove", Extensions);

export const DownloadAction = command("downloads.action", Downloads);

export const RespondPermission = command("permissions.respond");

export const ClickNotification = command("notifications.click");

export const CloseNotification = command("notifications.close");

export const MediaAction = command("media.action", MediaSessions);

export const CreateBookmark = command("bookmarks.create", Bookmarks);

export const UpdateBookmark = command("bookmarks.update", Bookmarks);

export const RemoveBookmark = command("bookmarks.remove", Bookmarks);

export const RestoreClosedTab = command("sessions.restore", RecentlyClosed, Tabs);

export const DeleteHistoryUrl = command("history.deleteUrl", History);

export const ContextMenuAction = command("contextMenu.runAction");

export const RespondDialog = command("dialog.respond");

export const StartElementPicker = command("inspector.startElementPicker");

export const CancelElementPicker = command("inspector.cancelElementPicker");

export const GetReplayRecent = command("replay.getRecent");

export const RegisterShortcut = command("shortcuts.register");

export const UnregisterShortcut = command("shortcuts.unregister");

export const CdpSend = command("cdp.send");

export const CdpSubscribe = command("cdp.subscribe");

export const CdpUnsubscribe = command("cdp.unsubscribe");

export const StopAutocomplete = command("autocomplete.stop");

export class NotificationAction extends Command.Service<NotificationAction>()("shell/NotificationAction", {
  args: { id: S.String, action: S.Literals(["click", "close"]) },
  success: S.Void,
  error: S.String,
}) {
  static readonly layer = this.toLayer(({ id, action }) =>
    execute(action === "click" ? "notifications.click" : "notifications.close")({ id }),
  );
}

/**
 * Stores a snapshot the host pushed, such as the tab list from `TabsChanged`, straight into its
 * query, so a page shows it without asking the host for the list again. The write is stored fresh,
 * so the declared invalidation never refetches it.
 */
export class SyncTabs extends Command.Service<SyncTabs>()("shell/SyncTabs", {
  args: { tabs: S.Array(TabSnapshot) },
  success: S.Array(TabSnapshot),
  error: S.Never,
  invalidates: () => [Tabs],
  writes: (tabs) => [Tabs.set({}, tabs)],
}) {
  static readonly layer = this.toLayer(({ tabs }) => Effect.succeed(tabs));
}

const SyncAutocompleteArgs = S.Struct({
  event: ShellEvent.cases.AutocompleteUpdated,
  preventInlineAutocomplete: S.optional(S.Boolean),
});

const autocompleteArgs = ({ event, preventInlineAutocomplete }: typeof SyncAutocompleteArgs.Type) =>
  preventInlineAutocomplete === undefined
    ? { input: event.input }
    : { input: event.input, preventInlineAutocomplete };

export class SyncAutocomplete extends Command.Service<SyncAutocomplete>()("shell/SyncAutocomplete", {
  args: SyncAutocompleteArgs.fields,
  success: Methods["autocomplete.query"].success,
  error: S.Never,
  invalidates: (args) => [Autocomplete.entry(autocompleteArgs(args))],
  writes: (result, args) => [Autocomplete.set(autocompleteArgs(args), result)],
}) {
  static readonly layer = this.toLayer(({ event: { matches, queryId, input, done } }) =>
    Effect.succeed({ matches, queryId, input, done }),
  );
}

export class SyncExtensions extends Command.Service<SyncExtensions>()("shell/SyncExtensions", {
  args: { extensions: S.Array(ExtensionInfo) },
  success: S.Array(ExtensionInfo),
  error: S.Never,
  invalidates: () => [Extensions],
  writes: (extensions) => [Extensions.set({}, extensions)],
}) {
  static readonly layer = this.toLayer(({ extensions }) => Effect.succeed(extensions));
}

export class SyncMedia extends Command.Service<SyncMedia>()("shell/SyncMedia", {
  args: { sessions: S.Array(MediaSessionInfo) },
  success: S.Array(MediaSessionInfo),
  error: S.Never,
  invalidates: () => [MediaSessions],
  writes: (sessions) => [MediaSessions.set({}, sessions)],
}) {
  static readonly layer = this.toLayer(({ sessions }) => Effect.succeed(sessions));
}

export class SyncWindowState extends Command.Service<SyncWindowState>()("shell/SyncWindowState", {
  args: { state: State },
  success: State,
  error: S.Never,
  invalidates: () => [GetWindowState],
  writes: (state) => [GetWindowState.set({}, state)],
}) {
  static readonly layer = this.toLayer(({ state }) => Effect.succeed(state));
}

export const layer = Layer.mergeAll(
  LoadPrefs.layer,
  ListSpaces.layer,
  GetUiSource.layer,
  GetHostingStatus.layer,
  ListClients.layer,
  SavePrefs.layer,
  PutSpace.layer,
  DeleteSpace.layer,
  SetUiOverride.layer,
  ResetToStockUi.layer,
  SetHostingEnabled.layer,
  StopHosting.layer,
  DisconnectHost.layer,
  RestoreHosting.layer,
  RevokeDevice.layer,
  ListVaults.layer,
  ListConflicts.layer,
  CreateVault.layer,
  BindVaultContext.layer,
  RestoreConflict.layer,
  DismissConflict.layer,
  ApproveRequest.layer,
  DenyRequest.layer,
  CreateHeadlessToken.layer,
  RevokeClient.layer,
  DebugState.layer,
  Tabs.layer,
  Windows.layer,
  GetWindowState.layer,
  Extensions.layer,
  Downloads.layer,
  MediaSessions.layer,
  Bookmarks.layer,
  BookmarkFavicon.layer,
  RecentlyClosed.layer,
  Autocomplete.layer,
  History.layer,
  HistoryEntries.layer,
  SiteInfo.layer,
  SetPermission.layer,
  ClearSiteData.layer,
  SiteSettings.layer,
  MoveBookmark.layer,
  RunCommand.layer,
  ReloadTab.toLayer(unlessGone("tabs.reload")),
  StopTab.toLayer(unlessGone("tabs.stop")),
  SetLayout.layer,
  FocusLayer.layer,
  CreateTab.layer,
  CloseTab.toLayer(closeTab),
  FocusTab.toLayer(unlessGone("tabs.focus")),
  MoveTab.layer,
  DuplicateTab.layer,
  Navigate.layer,
  NavAction.layer,
  GoToHistoryIndex.layer,
  SetMuted.toLayer(unlessGone("tabs.setMuted")),
  SetPinned.toLayer(unlessGone("tabs.setPinned")),
  SetZoom.layer,
  DiscardTab.layer,
  WakeTab.layer,
  FindInPage.layer,
  StopFindInPage.layer,
  CaptureThumbnail.layer,
  MoveToContext.layer,
  DetachTab.layer,
  AttachTab.layer,
  OpenDevTools.layer,
  Print.layer,
  SavePage.layer,
  SetTrafficLights.layer,
  SetVibrancy.layer,
  SetBounds.layer,
  SetFullscreen.layer,
  SetOsMode.layer,
  SetAlwaysOnTop.layer,
  Minimize.layer,
  Zoom.layer,
  CreateWindow.layer,
  ReloadShell.layer,
  ToggleStockChrome.layer,
  TriggerExtension.layer,
  SetExtensionEnabled.layer,
  LoadUnpackedExtension.layer,
  ReloadExtension.layer,
  RemoveExtension.layer,
  DownloadAction.layer,
  RespondPermission.layer,
  ClickNotification.layer,
  CloseNotification.layer,
  MediaAction.layer,
  CreateBookmark.layer,
  UpdateBookmark.layer,
  RemoveBookmark.layer,
  RestoreClosedTab.layer,
  DeleteHistoryUrl.layer,
  ContextMenuAction.layer,
  RespondDialog.layer,
  StartElementPicker.layer,
  CancelElementPicker.layer,
  GetReplayRecent.layer,
  RegisterShortcut.layer,
  UnregisterShortcut.layer,
  CdpSend.layer,
  CdpSubscribe.layer,
  CdpUnsubscribe.layer,
  StopAutocomplete.layer,
  NotificationAction.layer,
  SyncTabs.layer,
  SyncAutocomplete.layer,
  SyncExtensions.layer,
  SyncMedia.layer,
  SyncWindowState.layer,
);

interface Fanout {
  readonly listeners: Set<(event: ShellEvent) => void>;
  readonly stop: () => void;
}

// One bridge subscription per bridge, shared by every `Shell.on*` subscription of the page, so
// each host event is checked against the schema once rather than once per subscription.
const fanouts = new Map<ShellBridge, Fanout>();

function listen(listener: (event: ShellEvent) => void) {
  const bridge = getShellBridge();
  const existing = fanouts.get(bridge);
  const listeners = existing?.listeners ?? new Set<(event: ShellEvent) => void>();

  if (existing === undefined) {
    const stop = subscribe((event) => {
      for (const each of listeners) {
        each(event);
      }
    }, bridge);

    fanouts.set(bridge, { listeners, stop });
  }

  listeners.add(listener);

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) {
      fanouts.get(bridge)?.stop();
      fanouts.delete(bridge);
    }
  };
}

export const events = Stream.callback<ShellEvent>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      listen((event) => {
        Queue.offerUnsafe(queue, event);
      }),
    ),
    (stop) => Effect.sync(stop),
  ),
);

export const onEvents = <Msg>(map: (event: ShellEvent) => Msg) =>
  Subscription.make("shell/events", Stream.map(events, map));

function on<A extends ShellEvent>(name: string, guard: (event: ShellEvent) => event is A) {
  const filtered = Stream.filter(events, guard);

  return <Msg>(map: (event: A) => Msg) => Subscription.make("shell/" + name, Stream.map(filtered, map));
}

const guards = ShellEvent.guards;

export const onShellPrefsChanged = on("shellPrefsChanged", guards.ShellPrefsChanged);

export const onSpacesChanged = on("spacesChanged", guards.SpacesChanged);

export const onHostingStatusChanged = on("hostingStatusChanged", guards.HostingStatusChanged);

export const onAgentAccessChanged = on("agentAccessChanged", guards.AgentAccessChanged);

/** A link in a tab's page. */
export interface PointedLink {
  readonly tabId: string;
  readonly url: string;
}

/**
 * `link` is the one the pointer was on last, which a background click or the page menu opens. It
 * comes with the strip because updating a model for every link the pointer crosses is wasteful.
 */
export const onTabs = <Msg>(
  map: (tabs: readonly TabSnapshot[], revision?: number, link?: PointedLink) => Msg,
) =>
  Subscription.make(
    "shell/tabs",
    Stream.mapAccum(
      events,
      (): PointedLink | undefined => undefined,
      (link, event): readonly [PointedLink | undefined, readonly Msg[]] => {
        if (guards.TabTargetUrlChanged(event) && event.url !== "") {
          return [{ tabId: event.tabId, url: event.url }, []];
        }

        return [link, guards.TabsChanged(event) ? [map(event.tabs, event.revision, link)] : []];
      },
    ),
  );

export const onAutocompleteUpdated = on("autocompleteUpdated", guards.AutocompleteUpdated);

export const onTabUpdated = on("tabUpdated", guards.TabUpdated);

export const onTabTargetUrl = on("tabTargetUrl", guards.TabTargetUrlChanged);

export const onTabClosed = on("tabClosed", guards.TabClosed);

const decodeLayout = S.decodeUnknownOption(Layout);

/** Emits each committed native `shell.setLayout` payload once Chromium has applied it. */
export const onLayoutApplied = <Msg>(map: (layout: Layout) => Msg) =>
  Subscription.make(
    "shell/layout-applied",
    Stream.callback<Msg>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const target = globalThis.document;

          if (target === undefined) {
            return () => undefined;
          }

          const listener = (event: Event) => {
            if ("detail" in event) {
              const parsed = decodeLayout(event.detail);

              if (Option.isSome(parsed)) {
                Queue.offerUnsafe(queue, map(parsed.value));
              }
            }
          };

          target.addEventListener("shell-layout", listener);

          return () => {
            target.removeEventListener("shell-layout", listener);
          };
        }),
        (stop) => Effect.sync(stop),
      ),
    ),
  );

export const onFindResult = on("findResult", guards.FindResult);

export const onShortcut = on("shortcut", guards.Accelerator);

export const onNewWindow = on("newWindow", guards.NewWindowRequested);

export const onContextMenu = on("contextMenu", guards.ContextMenuRequested);

export const onPermission = on("permission", guards.PermissionRequested);

export const onNotification = on("notification", guards.NotificationCreated);

export const onDownload = on("download", guards.DownloadUpdated);

export const onExtensions = on("extensions", guards.ExtensionUpdated);

export const onMedia = on("media", guards.MediaUpdated);

export const onDialog = on("dialog", guards.DialogRequested);

export const onSwipe = on("swipe", guards.SwipeGesture);

export const onWindowState = on("windowState", guards.WindowStateChanged);

export const onCdpEvent = on("cdpEvent", guards.CdpEvent);

export const onPaneTabChanged = on("paneTabChanged", guards.PaneTabChanged);

export const onPaneDrag = on("paneDrag", guards.PaneDragDelta);

const Pane = Html.customElement({
  tag: "malleable-pane",
  events: { "pane-focus": Methods["tabs.focus"].args, "pane-drag": ShellEvent.cases.PaneDragDelta },
});

const LayoutHost = Html.customElement({ tag: "malleable-layout", events: {} });

const encodeSlot = S.encodeOption(S.fromJsonString(ActivePaneSlot));

export function layoutHost<Msg>(
  h: Html.H<Msg>,
  activePane: Option.Option<ActivePaneSlot>,
  overlay: boolean | "focus",
) {
  return LayoutHost(h)
    .attr("hidden", "")
    .attr("active-pane", Option.getOrUndefined(Option.flatMap(activePane, encodeSlot)))
    .attr("overlay-full-window", overlay === true ? "" : undefined)
    .attr("overlay-focus", overlay === "focus" ? "" : undefined);
}

const Overlay = Html.customElement({ tag: "malleable-overlay", events: { "overlay-dismiss": S.Struct({}) } });

export interface PaneOptions {
  readonly tab: string;
  readonly z?: number;
  readonly radius?: number;
  readonly shadow?: boolean;
  readonly chrome?: string;
  readonly chromeHeight?: number;
  /** The shell window the pane belongs to. */
  readonly windowId?: string;
  /** Where the page sits inside the pane, leaving the rest to `chrome`. */
  readonly insets?: Insets;
}

export function pane<Msg>(h: Html.H<Msg>, opts: PaneOptions) {
  return Pane(h)
    .attr("tab", opts.tab)
    .attr("z", String(opts.z ?? 0))
    .attr("radius", String(opts.radius ?? 0))
    .attr("shadow", opts.shadow === true ? "" : undefined)
    .attr("chrome", opts.chrome)
    .attr("chrome-height", opts.chromeHeight === undefined ? undefined : String(opts.chromeHeight))
    .attr("window", opts.windowId)
    .attr(
      "insets",
      opts.insets === undefined
        ? undefined
        : Arr.join(
            Arr.map([opts.insets.top, opts.insets.right, opts.insets.bottom, opts.insets.left], String),
            " ",
          ),
    );
}

export function overlay<Msg>(h: Html.H<Msg>, opts: { readonly open: boolean }) {
  return Overlay(h).attr("open", opts.open ? "" : undefined);
}

export {
  AgentAccess,
  HostingStatus,
  Vault,
  ContextBinding,
  SyncConflict,
  UiSource,
  Space,
  TabSnapshot as Tab,
  ActivePaneSlot,
  PaneLayout,
  Insets,
  Layout,
  Thumbnail,
  HistoryEntry,
  Rect,
  DisplayInfo,
  WindowSummary,
  AutocompleteMatch,
  ExtensionInfo as Extension,
  DownloadItem as Download,
  MediaSessionInfo as MediaSession,
  HistoryItem,
  BookmarkNode as Bookmark,
  ClosedTab,
  ElementPickResult,
  ReplayResult,
  ShellEvent as Event,
} from "./protocol.ts";

export {
  getShellBridge,
  invoke,
  isNativeShell,
  setShellBridge,
  subscribe,
  createBrowserBridge,
} from "./bridge.ts";

export { registerShellElements } from "./elements.ts";
