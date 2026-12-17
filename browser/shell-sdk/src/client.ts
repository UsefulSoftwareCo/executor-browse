import { layerOf, nativeBridge, windowIdOf, type ShellLayer } from "./bridge.ts";
import { createPreviewBridge, type PreviewOptions } from "./preview.ts";
import type {
  ContextMenuAction,
  DownloadAction,
  Layout,
  MediaAction,
  Method,
  Params,
  Rect,
  ShellBridge,
  ShellEvent,
  ShellEventOf,
  ShellEventTag,
  TabSnapshot,
  Vibrancy,
} from "./protocol.ts";

export interface ShellOptions {
  /** The bridge to use. Defaults to `window.__malleableShell`, or an in-memory preview without one. */
  readonly bridge?: ShellBridge;
  /** Seeds the in-memory preview used when there is no native bridge. */
  readonly preview?: PreviewOptions;
  /** The page's query string, for layer and `win=` detection. Defaults to `location.search`. */
  readonly search?: string;
}

type Listener<T extends ShellEventTag> = (event: ShellEventOf<T>) => void;

type AnyListener = (event: ShellEvent) => void;

/** `"default"` is the profile's own storage partition; any other context is a lowercase UUID v4. */
export const DEFAULT_CONTEXT = "default";

const contextPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isContextId = (id: string) => id === DEFAULT_CONTEXT || contextPattern.test(id);

/**
 * One fan-out over a single `bridge.subscribe`. The bridge subscription opens with the first
 * listener and closes with the last, however many `on()` calls there are.
 */
interface HubState {
  unsubscribe?: () => void;
}

function eventHub(bridge: ShellBridge) {
  const listeners = new Map<string, Set<AnyListener>>();
  const state: HubState = {};

  const dispatch = (event: ShellEvent) => {
    for (const key of [event._tag, "*"]) {
      const set = listeners.get(key);

      if (set === undefined) {
        continue;
      }

      for (const listener of Array.from(set)) {
        listener(event);
      }
    }
  };

  const add = (key: string, listener: AnyListener) => {
    const set = listeners.get(key) ?? new Set<AnyListener>();
    set.add(listener);
    listeners.set(key, set);
    state.unsubscribe ??= bridge.subscribe(dispatch);

    return () => {
      set.delete(listener);

      if (set.size === 0) {
        listeners.delete(key);
      }

      if (listeners.size === 0 && state.unsubscribe !== undefined) {
        state.unsubscribe();
        state.unsubscribe = undefined;
      }
    };
  };

  return { add };
}

const hasTag = <T extends ShellEventTag>(event: ShellEvent, tag: T): event is ShellEventOf<T> =>
  event._tag === tag;

/** Narrows an untagged listener to one tag's events. */
const forTag =
  <T extends ShellEventTag>(tag: T, listener: Listener<T>): AnyListener =>
  (event) => {
    if (hasTag(event, tag)) {
      listener(event);
    }
  };

export function createShell(options: ShellOptions = {}) {
  const found = options.bridge ?? nativeBridge();
  const bridge = found ?? createPreviewBridge(options.preview);
  const search = options.search ?? globalThis.location?.search ?? "";
  const layer: ShellLayer = layerOf(search);
  const windowId = windowIdOf(search);
  const hub = eventHub(bridge);

  /** Sends one wire method, typed by the protocol. */
  const invoke = <K extends Method>(method: K, params: Params<K>) => bridge.invoke(method, params);

  const nav = (tabId: string, action: Params<"tabs.navAction">["action"]) =>
    invoke("tabs.navAction", { tabId, action });

  const tabs = {
    list: (params: Params<"tabs.list"> = {}) => invoke("tabs.list", params),
    /** Opens a tab. `focus: false` activates it without moving keyboard focus out of the shell. */
    create: (params: Params<"tabs.create">) => invoke("tabs.create", params),
    focus: (tabId: string) => invoke("tabs.focus", { tabId }),
    close: (tabId: string) => invoke("tabs.close", { tabId }),
    /** Moves a tab in its window's strip; resolves where it landed, since pinned tabs stay first. */
    move: (tabId: string, index: number) => invoke("tabs.move", { tabId, index }),
    duplicate: (tabId: string) => invoke("tabs.duplicate", { tabId }),
    navigate: (tabId: string, url: string) => invoke("tabs.navigate", { tabId, url }),
    goBack: (tabId: string) => nav(tabId, "back"),
    goForward: (tabId: string) => nav(tabId, "forward"),
    reload: (tabId: string, bypassCache = false) => nav(tabId, bypassCache ? "reloadBypassCache" : "reload"),
    stop: (tabId: string) => nav(tabId, "stop"),
    historyEntries: (tabId: string) => invoke("tabs.getHistoryEntries", { tabId }),
    goToHistoryIndex: (tabId: string, index: number) => invoke("tabs.goToHistoryIndex", { tabId, index }),
    setZoom: (tabId: string, zoomFactor: number) => invoke("tabs.setZoom", { tabId, zoomFactor }),
    setMuted: (tabId: string, muted: boolean) => invoke("tabs.setMuted", { tabId, muted }),
    setPinned: (tabId: string, pinned: boolean) => invoke("tabs.setPinned", { tabId, pinned }),
    discard: (tabId: string) => invoke("tabs.discard", { tabId }),
    wake: (tabId: string) => invoke("tabs.wake", { tabId }),
    /** Reopens the most recently closed tab, or the session `sessionId` (`sessions.restore`). */
    reopenClosed: (sessionId?: string) =>
      invoke("sessions.restore", sessionId === undefined ? {} : { sessionId }),
    recentlyClosed: (limit?: number) =>
      invoke("sessions.recentlyClosed", limit === undefined ? {} : { limit }),
    /** Moves a tab into another storage context; the host reloads it as a new tab and returns that. */
    setContext: (tabId: string, contextId: string) => invoke("tabs.moveToContext", { tabId, contextId }),
    find: (params: Params<"tabs.findInPage">) => invoke("tabs.findInPage", params),
    stopFind: (tabId: string, action?: "clear" | "keep" | "activate") =>
      invoke("tabs.stopFindInPage", action === undefined ? { tabId } : { tabId, action }),
    captureThumbnail: (tabId: string, maxWidth?: number) =>
      invoke("tabs.captureThumbnail", maxWidth === undefined ? { tabId } : { tabId, maxWidth }),
    detach: (tabId: string, bounds?: Rect) =>
      invoke("tabs.detach", bounds === undefined ? { tabId } : { tabId, bounds }),
    attach: (tabId: string, targetWindowId: string) => invoke("tabs.attach", { tabId, targetWindowId }),
    openDevTools: (tabId: string, mode?: "pane" | "window") =>
      invoke("tabs.openDevTools", mode === undefined ? { tabId } : { tabId, mode }),
    print: (tabId: string) => invoke("tabs.print", { tabId }),
    savePage: (tabId: string) => invoke("tabs.savePage", { tabId }),
  };

  const window = {
    getState: () => invoke("window.getState", {}),
    /**
     * Sends `shell.setLayout` as is. From Layer 2 the host only takes `overlayRects`; prefer a
     * `LayoutController`, which diffs and only sends from Layer 0.
     */
    setLayout: (layout: Layout) => invoke("shell.setLayout", layout),
    focusLayer: (target: "base" | "overlay") => invoke("shell.focusLayer", { layer: target }),
    setTrafficLights: (params: Params<"window.setTrafficLights">) =>
      invoke("window.setTrafficLights", params),
    setVibrancy: (material: Vibrancy) => invoke("window.setVibrancy", { material }),
    setFullscreen: (fullscreen: boolean) => invoke("window.setFullscreen", { fullscreen }),
    /** Makes the window the whole desktop (menu bar strip included), or a regular window again. */
    setOsMode: (enabled: boolean) => invoke("window.setOsMode", { enabled }),
    /** Refused in OS Mode. */
    setBounds: (bounds: Rect) => invoke("window.setBounds", bounds),
    /** The titlebar double-click zoom. Refused in OS Mode. */
    zoom: () => invoke("window.zoom", {}),
    minimize: () => invoke("window.minimize", {}),
    setAlwaysOnTop: (alwaysOnTop: boolean) => invoke("window.setAlwaysOnTop", { alwaysOnTop }),
    create: (params: Params<"window.create"> = {}) => invoke("window.create", params),
    list: () => invoke("window.list", {}),
    reloadShell: () => invoke("window.reloadShell", {}),
    toggleStockChrome: (enabled?: boolean) =>
      invoke("window.toggleStockChrome", enabled === undefined ? {} : { enabled }),
  };

  const contexts = {
    DEFAULT: DEFAULT_CONTEXT,
    isValid: isContextId,
    /** A fresh storage context id. Contexts exist once a tab is opened in them. */
    create: () => globalThis.crypto.randomUUID(),
    /** Groups tabs by `contextId`, keeping strip order. */
    group: (list: ReadonlyArray<TabSnapshot>) => {
      const groups = new Map<string, Array<TabSnapshot>>();

      for (const tab of list) {
        const group = groups.get(tab.contextId) ?? [];
        group.push(tab);
        groups.set(tab.contextId, group);
      }

      return groups;
    },
  };

  return {
    /** `true` when talking to the native Chromium host, `false` on the in-memory preview. */
    native: found !== undefined,
    bridge,
    layer,
    windowId,
    invoke,
    tabs,
    window,
    contexts,
    bookmarks: {
      tree: () => invoke("bookmarks.tree", {}),
      create: (params: Params<"bookmarks.create">) => invoke("bookmarks.create", params),
      remove: (id: string) => invoke("bookmarks.remove", { id }),
    },
    history: {
      search: (query: string, limit?: number) =>
        invoke("history.search", limit === undefined ? { query } : { query, limit }),
      deleteUrl: (url: string) => invoke("history.deleteUrl", { url }),
    },
    autocomplete: {
      query: (input: string, preventInlineAutocomplete?: boolean) =>
        invoke(
          "autocomplete.query",
          preventInlineAutocomplete === undefined ? { input } : { input, preventInlineAutocomplete },
        ),
      stop: () => invoke("autocomplete.stop", {}),
    },
    extensions: {
      list: () => invoke("extensions.list", {}),
      /** Runs the toolbar action; `anchor` is the button's rect in window coordinates. */
      triggerAction: (params: Params<"extensions.triggerAction">) =>
        invoke("extensions.triggerAction", params),
      setEnabled: (extensionId: string, enabled: boolean) =>
        invoke("extensions.setEnabled", { extensionId, enabled }),
      loadUnpacked: (path: string) => invoke("extensions.loadUnpacked", { path }),
      reload: (extensionId: string) => invoke("extensions.reload", { extensionId }),
      remove: (extensionId: string) => invoke("extensions.remove", { extensionId }),
    },
    downloads: {
      list: () => invoke("downloads.list", {}),
      action: (id: string, action: DownloadAction) => invoke("downloads.action", { id, action }),
    },
    media: {
      list: () => invoke("media.list", {}),
      action: (tabId: string, action: MediaAction) => invoke("media.action", { tabId, action }),
    },
    shortcuts: {
      /** Playwright key syntax (`Meta+T`, `CmdOrCtrl+Shift+K`); fires `Accelerator` with this `id`. */
      register: (id: string, accelerator: string, global?: boolean) =>
        invoke(
          "shortcuts.register",
          global === undefined ? { id, accelerator } : { id, accelerator, global },
        ),
      unregister: (id: string) => invoke("shortcuts.unregister", { id }),
    },
    permissions: {
      respond: (requestId: string, decision: Params<"permissions.respond">["decision"]) =>
        invoke("permissions.respond", { requestId, decision }),
    },
    notifications: {
      click: (id: string) => invoke("notifications.click", { id }),
      close: (id: string) => invoke("notifications.close", { id }),
    },
    dialogs: {
      respond: (params: Params<"dialog.respond">) => invoke("dialog.respond", params),
    },
    contextMenu: {
      runAction: (menuId: string, action: ContextMenuAction) =>
        invoke("contextMenu.runAction", { menuId, action }),
    },
    cdp: {
      send: (params: Params<"cdp.send">) => invoke("cdp.send", params),
      subscribe: (params: Params<"cdp.subscribe">) => invoke("cdp.subscribe", params),
      unsubscribe: (params: Params<"cdp.unsubscribe">) => invoke("cdp.unsubscribe", params),
    },
    inspector: {
      pickElement: (tabId: string) => invoke("inspector.startElementPicker", { tabId }),
      cancelPick: (tabId: string) => invoke("inspector.cancelElementPicker", { tabId }),
    },
    replay: {
      recent: (seconds?: number) => invoke("replay.getRecent", seconds === undefined ? {} : { seconds }),
    },
    /** Listens for one event tag. Returns the unsubscribe function. */
    on: <T extends ShellEventTag>(tag: T, listener: Listener<T>) => hub.add(tag, forTag(tag, listener)),
    /** Listens for every event. Returns the unsubscribe function. */
    onAny: (listener: AnyListener) => hub.add("*", listener),
    /**
     * A `BroadcastChannel` scoped to this window (`win=`), so Layer 0 and Layer 2 of one window
     * talk without hearing other windows.
     */
    channel: (name: string) => new BroadcastChannel(`${name}:${windowId ?? "window"}`),
  };
}

export type Shell = ReturnType<typeof createShell>;
