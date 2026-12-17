import type {
  BookmarkNode,
  ClosedTab,
  HistoryItem,
  Layout,
  Method,
  Params,
  Result,
  ShellBridge,
  ShellEvent,
  TabSnapshot,
  WindowState,
} from "./protocol.ts";

export interface PreviewOptions {
  /** URLs of the tabs the preview starts with. The first is active. */
  readonly urls?: ReadonlyArray<string>;
  readonly windowId?: string;
  readonly window?: Partial<WindowState>;
  readonly extensions?: Result<"extensions.list">;
  /** Milliseconds since the epoch; defaults to `Date.now`. */
  readonly now?: () => number;
}

type Handlers = { [K in Method]: (params: Params<K>) => Result<K> };

/** What the preview tracks, readable from tests and dev tools via `bridge.state`. */
export interface PreviewState {
  tabs: Array<TabSnapshot>;
  closed: Array<ClosedTab & { readonly tab: TabSnapshot }>;
  window: WindowState;
  layouts: Array<Layout>;
  shortcuts: Map<string, string>;
  bookmarks: Array<BookmarkNode>;
  history: Array<HistoryItem>;
  nextId: number;
}

export interface PreviewBridge extends ShellBridge {
  /** Always `false`, so callers can tell the preview from the native host. */
  readonly native: false;
  readonly state: PreviewState;
  /** Pushes an event to subscribers, as the host would. */
  emit(event: ShellEvent): void;
  /** Every `invoke` the preview received, in order. */
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
}

const titleOf = (url: string) => {
  try {
    const parsed = new URL(url);

    return parsed.hostname || url;
  } catch {
    return url;
  }
};

const sslOf = (url: string): TabSnapshot["sslState"] => {
  if (url.startsWith("https:")) {
    return "secure";
  }

  return url.startsWith("http:") ? "insecure" : "neutral";
};

const defaultWindow = (windowId: string): WindowState => ({
  windowId,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  fullscreen: false,
  focused: true,
  maximized: false,
  minimized: false,
  displays: [
    {
      id: "1",
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      workArea: { x: 0, y: 38, width: 1512, height: 944 },
      scaleFactor: 2,
      primary: true,
    },
  ],
  theme: "dark",
  accentColor: "#0a84ff",
  vibrancy: "none",
  shellUiActive: true,
  osMode: false,
  safeAreaTop: 0,
  trafficLights: { visible: true, bounds: { x: 14, y: 14, width: 52, height: 12 } },
});

/**
 * An in-memory stand-in for the native host, so a shell renders and is clickable in any browser.
 * Tab, window, bookmark, history and session methods keep real state and emit the events the host
 * would; platform-only methods (CDP, DevTools, printing, the element picker) resolve as no-ops.
 */
export function createPreviewBridge(options: PreviewOptions = {}): PreviewBridge {
  const now = options.now ?? Date.now;
  const windowId = options.windowId ?? "1";
  const listeners = new Set<(event: ShellEvent) => void>();
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

  const state: PreviewState = {
    tabs: [],
    closed: [],
    window: { ...defaultWindow(windowId), ...options.window },
    layouts: [],
    shortcuts: new Map(),
    bookmarks: [{ id: "1", title: "Bookmarks bar", children: [] }],
    history: [],
    nextId: 1,
  };

  const emit = (event: ShellEvent) => {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const indexed = () => state.tabs.map((tab, index) => ({ ...tab, index }));

  const tabsChanged = () => {
    state.tabs = indexed();
    emit({ _tag: "TabsChanged", tabs: state.tabs });
  };

  const windowChanged = () => emit({ _tag: "WindowStateChanged", state: state.window });

  const find = (tabId: string) => {
    const tab = state.tabs.find((candidate) => candidate.id === tabId);

    if (tab === undefined) {
      throw new Error(`No tab ${tabId} in this window`);
    }

    return tab;
  };

  const update = (tabId: string, patch: Partial<TabSnapshot>) => {
    const tab = { ...find(tabId), ...patch };
    state.tabs = state.tabs.map((candidate) => (candidate.id === tabId ? tab : candidate));
    emit({ _tag: "TabUpdated", tab });
    tabsChanged();

    return tab;
  };

  const visit = (url: string) => {
    const existing = state.history.find((item) => item.url === url);

    const item: HistoryItem = {
      url,
      title: titleOf(url),
      lastVisitTime: now(),
      visitCount: (existing?.visitCount ?? 0) + 1,
    };

    state.history = [item, ...state.history.filter((candidate) => candidate.url !== url)];
  };

  const activate = (tabId: string) => {
    state.tabs = state.tabs.map((tab) =>
      tab.id === tabId ? { ...tab, active: true, lastActiveAt: now() } : { ...tab, active: false },
    );
  };

  const insertAt = (tab: TabSnapshot) => {
    const pinnedCount = state.tabs.filter((candidate) => candidate.pinned).length;
    const at = tab.pinned ? pinnedCount : state.tabs.length;
    state.tabs = [...state.tabs.slice(0, at), tab, ...state.tabs.slice(at)];
  };

  const open = (params: Params<"tabs.create">) => {
    const tab: TabSnapshot = {
      id: String(state.nextId++),
      windowId,
      contextId: params.contextId ?? "default",
      url: params.url,
      title: titleOf(params.url),
      loading: false,
      loadProgress: 1,
      audible: false,
      muted: false,
      pinned: params.pinned ?? false,
      discarded: false,
      crashed: false,
      active: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      sslState: sslOf(params.url),
      lastActiveAt: now(),
    };

    insertAt(tab);
    visit(tab.url);

    if (params.active ?? true) {
      activate(tab.id);
    }

    tabsChanged();

    return find(tab.id);
  };

  const close = (tabId: string) => {
    const tab = find(tabId);
    const at = state.tabs.indexOf(tab);
    state.tabs = state.tabs.filter((candidate) => candidate.id !== tabId);
    state.closed = [
      { sessionId: `s${tab.id}`, kind: "tab", url: tab.url, title: tab.title, closedAt: now(), tab },
      ...state.closed,
    ];
    const next = state.tabs[Math.min(at, state.tabs.length - 1)];

    if (tab.active && next !== undefined) {
      activate(next.id);
    }

    emit({ _tag: "TabClosed", tabId });
    tabsChanged();
  };

  const move = ({ tabId, index }: Params<"tabs.move">) => {
    const tab = find(tabId);
    const rest = state.tabs.filter((candidate) => candidate.id !== tabId);
    const pinnedCount = rest.filter((candidate) => candidate.pinned).length;
    const low = tab.pinned ? 0 : pinnedCount;
    const high = tab.pinned ? pinnedCount : rest.length;
    const at = Math.max(low, Math.min(high, index));
    state.tabs = [...rest.slice(0, at), tab, ...rest.slice(at)];
    tabsChanged();

    return { index: at };
  };

  const restore = ({ sessionId }: Params<"sessions.restore">) => {
    const entry =
      sessionId === undefined ? state.closed[0] : state.closed.find((c) => c.sessionId === sessionId);

    if (entry === undefined) {
      throw new Error("Nothing to restore");
    }

    state.closed = state.closed.filter((candidate) => candidate !== entry);

    return open({ url: entry.tab.url, contextId: entry.tab.contextId, pinned: entry.tab.pinned });
  };

  const setWindow = (patch: Partial<WindowState>) => {
    state.window = { ...state.window, ...patch };
    windowChanged();
  };

  const refuseInOsMode = (method: string) => {
    if (state.window.osMode === true) {
      throw new Error(`${method} is refused in OS Mode`);
    }
  };

  const allBookmarks = (nodes: ReadonlyArray<BookmarkNode>): ReadonlyArray<BookmarkNode> =>
    nodes.flatMap((node) => [node, ...allBookmarks(node.children ?? [])]);

  const handlers: Handlers = {
    "shell.setLayout": (layout) => {
      state.layouts.push(layout);
    },
    "shell.focusLayer": () => undefined,
    "window.getState": () => state.window,
    "window.setTrafficLights": ({ x, y, visible }) => {
      const width = state.window.trafficLights?.bounds.width ?? 52;
      const height = state.window.trafficLights?.bounds.height ?? 12;
      setWindow({ trafficLights: { visible, bounds: { x, y, width, height } } });
    },
    "window.setOsMode": ({ enabled }) => {
      const display = state.window.displays[0];
      setWindow({
        osMode: enabled,
        bounds: enabled && display !== undefined ? display.bounds : defaultWindow(windowId).bounds,
        trafficLights: { visible: !enabled, bounds: { x: 14, y: 14, width: 52, height: 12 } },
      });
    },
    "window.setVibrancy": ({ material }) => setWindow({ vibrancy: material }),
    "window.setBounds": (bounds) => {
      refuseInOsMode("window.setBounds");
      setWindow({ bounds });
    },
    "window.setFullscreen": ({ fullscreen }) => setWindow({ fullscreen }),
    "window.setAlwaysOnTop": () => undefined,
    "window.minimize": () => setWindow({ minimized: true }),
    "window.zoom": () => {
      refuseInOsMode("window.zoom");
      setWindow({ maximized: !state.window.maximized });
    },
    "window.create": () => ({ windowId: `${windowId}-new` }),
    "window.list": () => [
      {
        windowId,
        bounds: state.window.bounds,
        focused: state.window.focused,
        activeTabId: state.tabs.find((tab) => tab.active)?.id,
        tabIds: state.tabs.map((tab) => tab.id),
      },
    ],
    "window.reloadShell": () => globalThis.location?.reload(),
    "window.toggleStockChrome": ({ enabled }) => ({ enabled: enabled ?? false }),
    "tabs.list": () => state.tabs,
    "tabs.create": open,
    "tabs.close": ({ tabId }) => close(tabId),
    "tabs.focus": ({ tabId }) => {
      find(tabId);
      activate(tabId);
      tabsChanged();
    },
    "tabs.move": move,
    "tabs.duplicate": ({ tabId }) => {
      const tab = find(tabId);

      return open({ url: tab.url, contextId: tab.contextId });
    },
    "tabs.navigate": ({ tabId, url }) => {
      visit(url);
      update(tabId, { url, title: titleOf(url), sslState: sslOf(url), canGoBack: true, canGoForward: false });
    },
    "tabs.navAction": ({ tabId, action }) => {
      const tab = find(tabId);
      update(tabId, {
        canGoBack: action === "back" ? false : tab.canGoBack,
        canGoForward: action === "back" || (action !== "forward" && tab.canGoForward),
      });
    },
    "tabs.goToHistoryIndex": () => undefined,
    "tabs.getHistoryEntries": ({ tabId }) => {
      const tab = find(tabId);

      return { currentIndex: 0, entries: [{ index: 0, url: tab.url, title: tab.title }] };
    },
    "tabs.setMuted": ({ tabId, muted }) => {
      update(tabId, { muted });
    },
    "tabs.setPinned": ({ tabId, pinned }) => {
      const tab = find(tabId);
      state.tabs = state.tabs.filter((candidate) => candidate.id !== tabId);
      insertAt({ ...tab, pinned });
      update(tabId, { pinned });
    },
    "tabs.setZoom": ({ tabId, zoomFactor }) => {
      update(tabId, { zoomFactor });
    },
    "tabs.discard": ({ tabId }) => {
      update(tabId, { discarded: true });
    },
    "tabs.wake": ({ tabId }) => {
      update(tabId, { discarded: false });
    },
    "tabs.findInPage": () => undefined,
    "tabs.stopFindInPage": () => undefined,
    "tabs.captureThumbnail": () => ({ dataUrl: "", width: 0, height: 0 }),
    "tabs.moveToContext": ({ tabId, contextId }) => {
      const tab = find(tabId);
      const at = state.tabs.indexOf(tab);
      const moved = open({ url: tab.url, contextId, pinned: tab.pinned, active: tab.active });
      state.tabs = state.tabs.filter((candidate) => candidate.id !== tabId && candidate.id !== moved.id);
      state.tabs.splice(at, 0, moved);
      emit({ _tag: "TabClosed", tabId });
      tabsChanged();

      return find(moved.id);
    },
    "tabs.detach": ({ tabId }) => ({ windowId: `${windowId}-new`, tabId }),
    "tabs.attach": () => undefined,
    "tabs.openDevTools": () => ({}),
    "tabs.print": () => undefined,
    "tabs.savePage": () => undefined,
    "cdp.send": () => ({}),
    "cdp.subscribe": () => undefined,
    "cdp.unsubscribe": () => undefined,
    "autocomplete.query": ({ input }) => {
      const query = input.trim().toLowerCase();

      const matches = state.history
        .filter((item) => query !== "" && item.url.toLowerCase().includes(query))
        .slice(0, 6)
        .map((item, rank) => ({
          contents: item.url,
          description: item.title,
          destinationUrl: item.url,
          type: "history-url",
          relevance: 1000 - rank,
        }));

      return { matches };
    },
    "autocomplete.stop": () => undefined,
    "extensions.list": () => options.extensions ?? [],
    "extensions.triggerAction": () => undefined,
    "extensions.setEnabled": () => undefined,
    "extensions.loadUnpacked": () => undefined,
    "extensions.reload": () => undefined,
    "extensions.remove": () => undefined,
    "downloads.list": () => [],
    "downloads.action": () => undefined,
    "permissions.respond": () => undefined,
    "notifications.click": () => undefined,
    "notifications.close": () => undefined,
    "media.list": () => [],
    "media.action": () => undefined,
    "history.search": ({ query, limit }) =>
      state.history
        .filter((item) => item.url.includes(query) || item.title.includes(query))
        .slice(0, limit ?? 100),
    "history.deleteUrl": ({ url }) => {
      state.history = state.history.filter((item) => item.url !== url);
    },
    "bookmarks.tree": () => state.bookmarks,
    "bookmarks.create": ({ parentId, title, url }) => {
      const id = `b${state.nextId++}`;
      const parent = parentId ?? state.bookmarks[0]?.id ?? "1";

      const created: BookmarkNode =
        url === undefined ? { id, title, parentId: parent } : { id, title, parentId: parent, url };

      const add = (nodes: ReadonlyArray<BookmarkNode>): Array<BookmarkNode> =>
        nodes.map((node) => {
          if (node.id === parent) {
            const children = node.children ?? [];

            return { ...node, children: [...children, created] };
          }

          return node.children === undefined ? node : { ...node, children: add(node.children) };
        });

      state.bookmarks = add(state.bookmarks);
    },
    "bookmarks.remove": ({ id }) => {
      if (!allBookmarks(state.bookmarks).some((node) => node.id === id)) {
        throw new Error(`No bookmark ${id}`);
      }

      const drop = (nodes: ReadonlyArray<BookmarkNode>): Array<BookmarkNode> =>
        nodes.flatMap((node) => {
          if (node.id === id) {
            return [];
          }

          return [node.children === undefined ? node : { ...node, children: drop(node.children) }];
        });

      state.bookmarks = drop(state.bookmarks);
    },
    "sessions.recentlyClosed": ({ limit }) =>
      state.closed.slice(0, limit ?? 25).map(({ tab: _tab, ...closed }) => closed),
    "sessions.restore": restore,
    "contextMenu.runAction": () => undefined,
    "dialog.respond": () => undefined,
    "inspector.startElementPicker": () => ({ cancelled: true }),
    "inspector.cancelElementPicker": () => undefined,
    "replay.getRecent": () => ({ events: [] }),
    "shortcuts.register": ({ id, accelerator }) => {
      state.shortcuts.set(id, accelerator);
    },
    "shortcuts.unregister": ({ id }) => {
      state.shortcuts.delete(id);
    },
  };

  for (const url of options.urls ?? ["https://example.com/"]) {
    open({ url, active: state.tabs.length === 0 });
  }

  return {
    native: false,
    state,
    calls,
    emit,
    async invoke<K extends Method>(method: K, params: Params<K>) {
      calls.push({ method, params });
      const handler: (params: Params<K>) => Result<K> = handlers[method];

      return handler(params);
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}
