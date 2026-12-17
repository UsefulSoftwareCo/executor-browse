import { previewSettings, type PreviewSettings } from "./preview-settings.ts";
import { Array, Clock, Match, Option, Result, String as Str } from "effect";
import type { ShellBridge } from "./bridge.ts";
import {
  ShellEvent,
  permissionTypes,
  type DownloadItem,
  type SiteInfo,
  type WindowSummary,
  type BookmarkNode,
  type ClosedTab,
  type HistoryItem,
  type Method,
  type Params,
  type Response,
  type TabSnapshot,
  type WindowState,
} from "./protocol.ts";

const modifierNames = new Set([
  "cmdorctrl",
  "commandorcontrol",
  "mod",
  "cmd",
  "command",
  "meta",
  "ctrl",
  "control",
  "alt",
  "option",
  "shift",
]);

const modifierKeys = new Set(["meta", "control", "alt", "shift", "os"]);

/**
 * Whether a key press is `accelerator`. The pressed key has to be the accelerator's own key, so
 * pressing ⇧ while ⌘ is held never counts as ⌘⇧S before S is pressed.
 */
function matches(event: KeyboardEvent, accelerator: string) {
  const tokens = Str.split(Str.toLowerCase(accelerator), "+");
  const keys = new Set(tokens);
  const has = (...names: string[]) => Array.some(names, (name) => keys.has(name));
  const mod = has("cmdorctrl", "commandorcontrol", "mod");
  const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
  const pressed = Str.toLowerCase(event.key);
  const key = Array.findLast(tokens, (token) => !modifierNames.has(token));

  return (
    Option.isSome(key) &&
    !modifierKeys.has(pressed) &&
    pressed === key.value &&
    event.metaKey === (has("cmd", "command", "meta") || (mod && mac)) &&
    event.ctrlKey === (has("ctrl", "control") || (mod && !mac)) &&
    event.altKey === has("alt", "option") &&
    event.shiftKey === keys.has("shift")
  );
}

function windowState(osMode: boolean): WindowState {
  const w = globalThis.window;

  const bounds =
    w === undefined
      ? { x: 0, y: 0, width: 0, height: 0 }
      : {
          x: w.screenX,
          y: w.screenY,
          width: w.innerWidth,
          height: w.innerHeight,
        };

  return {
    bounds,
    incognito: new URLSearchParams(w?.location.search).get("incognito") === "preview",
    fullscreen: Boolean(w?.document.fullscreenElement),
    focused: w?.document.hasFocus() ?? false,
    maximized: false,
    displays: [
      { id: "browser", bounds, workArea: bounds, primary: true, scaleFactor: w?.devicePixelRatio ?? 1 },
    ],
    theme: w?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    accentColor: "#007aff",
    osMode,
  };
}

type Handlers = { [K in Method]?: (params: Params<K>) => Response<K> | Promise<Response<K>> };

function security(url: string) {
  const protocol = URL.parse(url)?.protocol;

  return Match.value(protocol).pipe(
    Match.when("https:", () => "secure" as const),
    Match.when("http:", () => "insecure" as const),
    Match.orElse(() => "neutral" as const),
  );
}

export function createBrowserBridge(
  initialDownloads: readonly DownloadItem[] = [],
  seed: PreviewSettings = {},
): ShellBridge {
  const permissions = new Map<string, Params<"siteInfo.setPermission">["setting"]>();
  const downloads = new Map(Array.map(initialDownloads, (item) => [item.id, item] as const));
  const windows = new Map<string, WindowSummary>();
  const detached = new Map<string, TabSnapshot>();
  const clock = Clock.Clock.defaultValue();
  const listeners = new Set<(event: ShellEvent) => void>();
  const shortcuts = new Map<string, string>();
  const tabs = new Map<string, TabSnapshot>();
  const navigation = new Map<string, { urls: string[]; index: number }>();
  const history = new Map<string, HistoryItem>();

  const bookmarks = new Map<string, BookmarkNode>([
    ["bar", { id: "bar", title: "Bookmarks Bar" }],
    ["other", { id: "other", title: "Other Bookmarks" }],
  ]);

  const closed: ClosedTab[] = [];
  // A browser tab can't become the desktop, but it remembers the request so the shell can draw it.
  let osMode = false;
  let serial = 0;
  let revision = 0;
  let focused: NonNullable<Params<"shell.setLayout">["focusTarget"]> = { kind: "base" };
  let layout: Params<"shell.setLayout"> = { panes: [], overlayRects: [] };
  const nextId = () => String(++serial);

  const emit = (event: ShellEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  // Tabs keep their strip order in the map; snapshots carry it as `index`, as the native host's do.
  const listed = () => Array.map([...tabs.values()], (item, index): TabSnapshot => ({ ...item, index }));

  const indexed = (item: TabSnapshot): TabSnapshot => ({ ...item, index: [...tabs.keys()].indexOf(item.id) });

  const changed = (updated?: TabSnapshot) => {
    revision++;
    emit(ShellEvent.cases.TabsChanged.make({ tabs: listed(), revision }));

    if (updated !== undefined) {
      emit(ShellEvent.cases.TabUpdated.make({ tab: updated, revision }));
    }
  };

  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) {
      return;
    }

    for (const [id, accelerator] of shortcuts) {
      if (matches(event, accelerator)) {
        event.preventDefault();
        emit(ShellEvent.cases.Accelerator.make({ id, accelerator }));

        return;
      }
    }
  };

  const tab = (id: string) => {
    const current = tabs.get(id);

    if (current === undefined) {
      throw new Error("Unknown tab " + id);
    }

    return current;
  };

  const entries = (id: string) => {
    const current = navigation.get(id);

    if (current === undefined) {
      throw new Error("Missing history for tab " + id);
    }

    return current;
  };

  const update = (id: string, patch: Partial<TabSnapshot>) => {
    const next = indexed({ ...tab(id), ...patch });
    tabs.set(id, next);
    changed(next);

    return next;
  };

  const focus = (id: string, target: Params<"tabs.create">["focusTarget"] = "tab") => {
    tab(id);

    if (target !== "none") {
      focused = target === "tab" ? { kind: target, tabId: id } : { kind: target };
    }

    for (const current of tabs.values()) {
      if (current.active) {
        tabs.set(current.id, { ...current, active: false });
      }
    }

    return update(id, { active: true, discarded: false, lastActiveAt: clock.currentTimeMillisUnsafe() });
  };

  const visit = (url: string) => {
    history.set(url, {
      url,
      title: url,
      lastVisitTime: clock.currentTimeMillisUnsafe(),
      visitCount: (history.get(url)?.visitCount ?? 0) + 1,
    });
  };

  const create = ({
    url,
    contextId = "default",
    pinned = false,
    active = true,
    focus: claim,
    focusTarget,
  }: Params<"tabs.create">) => {
    const id = nextId();

    const current: TabSnapshot = {
      id,
      url,
      contextId,
      title: url,
      windowId: "browser",
      active: false,
      pinned,
      loading: false,
      loadProgress: 1,
      audible: false,
      muted: false,
      discarded: false,
      crashed: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      sslState: security(url),
      lastActiveAt: clock.currentTimeMillisUnsafe(),
    };

    tabs.set(id, current);
    navigation.set(id, { urls: [url], index: 0 });
    visit(url);

    if (active || tabs.size === 1) {
      return focus(id, focusTarget ?? (claim === false ? "none" : "tab"));
    }

    changed();

    return indexed(current);
  };

  /** Moves a tab within the strip, keeping pinned tabs ahead of the others as Chrome does. */
  const move = ({ tabId, index }: Params<"tabs.move">) => {
    const moving = tab(tabId);

    if (index < 0 || index >= tabs.size) {
      throw new Error("index is out of range");
    }

    const rest = Array.filter([...tabs.values()], (item) => item.id !== tabId);
    const pinnedCount = Array.filter(rest, (item) => item.pinned).length;
    const at = moving.pinned ? Math.min(index, pinnedCount) : Math.max(index, pinnedCount);
    const order = [...Array.take(rest, at), moving, ...Array.drop(rest, at)];
    tabs.clear();

    for (const item of order) {
      tabs.set(item.id, item);
    }

    changed();

    return { index: at };
  };

  const go = (id: string, index: number) => {
    const entry = entries(id);
    const url = entry.urls[index];

    if (url === undefined) {
      return;
    }

    entry.index = index;
    visit(url);
    update(id, {
      url,
      title: url,
      sslState: security(url),
      canGoBack: index > 0,
      canGoForward: index + 1 < entry.urls.length,
      discarded: false,
    });
  };

  const search = (query: string, limit = 100) =>
    Array.take(
      Array.filter(Array.reverse([...history.values()]), (item) =>
        Str.includes(Str.toLowerCase(item.url), Str.toLowerCase(query)),
      ),
      limit,
    );

  const tree = (parentId?: string): BookmarkNode[] =>
    Array.filterMap([...bookmarks.values()], (node) =>
      node.parentId === parentId
        ? Result.succeed(node.url === undefined ? { ...node, children: tree(node.id) } : node)
        : Result.fail(false),
    );

  function checkFolder(parentId: string, moving?: string) {
    const folder = bookmarks.get(parentId);

    if (folder === undefined || folder.url !== undefined) {
      throw new Error("No bookmark folder " + parentId);
    }

    for (
      let ancestor = bookmarks.get(parentId);
      ancestor !== undefined;
      ancestor = bookmarks.get(ancestor.parentId ?? "")
    ) {
      if (ancestor.id === moving) {
        throw new Error("Cannot move a folder into itself");
      }
    }
  }

  function removeBookmark(id: string) {
    for (const node of bookmarks.values()) {
      if (node.parentId === id) {
        removeBookmark(node.id);
      }
    }

    bookmarks.delete(id);
  }

  const selected = (tabId?: string) =>
    tab(tabId ?? Option.getOrUndefined(Array.findFirst(listed(), (item) => item.active))?.id ?? "");

  const site = (tabId?: string, expected?: string) => {
    const { url, contextId } = selected(tabId);
    const origin = URL.parse(url)?.origin ?? "null";

    if (expected !== undefined && expected !== origin) {
      throw new Error("Site changed");
    }

    return { url, origin, key: contextId + "|" + origin + "|" };
  };

  const reload = (tabId?: string) => {
    const { id } = selected(tabId);
    update(id, { loading: true });
    update(id, { loading: false });
  };

  const stop = (tabId?: string) => void update(selected(tabId).id, { loading: false });

  const publish = (item: DownloadItem) => {
    if (item.state === "removed") {
      downloads.delete(item.id);
    } else {
      downloads.set(item.id, item);
    }

    emit(ShellEvent.cases.DownloadUpdated.make({ download: item }));
  };

  const handlers: Handlers = {
    ...previewSettings(seed, emit),
    "siteInfo.get": ({ tabId }): SiteInfo => {
      const { url, origin, key } = site(tabId);

      return {
        url,
        origin,
        securityState: security(url),
        permissions: Array.map(permissionTypes, (type) => {
          const setting = permissions.get(key + type) ?? "default";

          return { type, setting, isSet: setting !== "default" };
        }),
      };
    },
    "siteInfo.setPermission": ({ tabId, origin, type, setting }) => {
      const target = site(tabId, origin);

      if (target.origin === "null" || !Array.some(permissionTypes, (name) => name === type)) {
        return { ok: false };
      }

      permissions.set(target.key + type, setting);

      return { ok: true };
    },
    "siteInfo.clearData": ({ tabId, origin }) => ({ ok: site(tabId, origin).origin !== "null" }),
    "siteInfo.openSettings": ({ tabId, origin }) => {
      const target = site(tabId, origin);
      create({
        url: "chrome://settings/content/siteDetails?site=" + encodeURIComponent(target.origin),
        contextId: selected(tabId).contextId,
      });

      return { ok: true };
    },
    "tabs.reload": ({ tabId }) => reload(tabId),
    "tabs.stop": ({ tabId }) => stop(tabId),
    "tabs.detach": ({ tabId, bounds }) => {
      const item = tab(tabId);
      const { active, url } = item;

      if (tabs.size === 1) {
        throw new Error("Cannot detach the only tab");
      }

      const windowId = nextId();

      if (/^https?:\/\//i.test(url)) {
        globalThis.window?.open(url, windowId, "noopener");
      }

      detached.set(tabId, { ...item, windowId, active: true, index: 0 });
      windows.set(windowId, {
        windowId,
        bounds: bounds ?? windowState(osMode).bounds,
        focused: false,
        tabIds: [tabId],
        activeTabId: tabId,
      });
      tabs.delete(tabId);
      navigation.delete(tabId);
      const last = [...tabs.keys()].at(-1);

      if (active && last !== undefined) {
        focus(last);
      } else {
        changed();
      }

      return { windowId, tabId };
    },
    "window.runCommand": ({ command, tabId }) =>
      Match.value(command).pipe(
        Match.whenOr("newWindow", "newIncognitoWindow", (command) => {
          const windowId = nextId();
          windows.set(windowId, { windowId, bounds: windowState(osMode).bounds, focused: false, tabIds: [] });
          globalThis.window?.open(
            command === "newWindow" ? "/" : "/?incognito=preview",
            windowId,
            "noopener",
          );
        }),
        Match.when("closeWindow", () => globalThis.window?.close()),
        Match.when("copyUrl", () => navigator.clipboard.writeText(selected(tabId).url)),
        Match.when("stop", () => stop()),
        Match.when("hardReload", () => reload()),
        Match.when("viewSource", () => {
          const { url, contextId } = selected();
          create({ url: "view-source:" + url, contextId });
        }),
        Match.when("print", () => globalThis.window?.print()),
        Match.when("savePage", () => {
          const { url, title } = selected();
          publish({
            id: nextId(),
            filename: title + ".html",
            url,
            state: "complete",
            receivedBytes: 0,
            totalBytes: 0,
            paused: false,
            startTime: clock.currentTimeMillisUnsafe(),
          });
        }),
        Match.when("taskManager", () => void create({ url: "chrome://tasks" })),
        Match.exhaustive,
      ),
    "shell.focusLayer": ({ layer }) => {
      focused = { kind: layer };
    },
    "shell.setLayout": (next) => {
      layout = next;

      if (next.focusTarget !== undefined) {
        focused = next.focusTarget;
      }
    },
    "debug.state": () => {
      const active = Option.getOrUndefined(Array.findFirst(listed(), (item) => item.active));
      const activeTabId = active?.id;
      const slot = layout.activePane;
      const viewport = windowState(osMode).bounds;

      const visiblePanes =
        slot === null || slot === undefined
          ? Array.filter(layout.panes, (pane) => pane.visible && tabs.has(pane.tabId))
          : active === undefined ||
              slot.visible === false ||
              (slot.hideOnBlank === true &&
                (active.url === "" ||
                  active.url === "about:blank" ||
                  Str.startsWith("chrome://newtab")(active.url)))
            ? []
            : [
                {
                  tabId: active.id,
                  visible: true,
                  bounds: {
                    x: slot.insets.left,
                    y: slot.insets.top,
                    width: Math.max(0, viewport.width - slot.insets.left - slot.insets.right),
                    height: Math.max(0, viewport.height - slot.insets.top - slot.insets.bottom),
                  },
                },
              ];

      const target = layout.focusTarget;
      const declaredFocusTabId = target?.kind === "tab" ? target.tabId : undefined;

      return {
        revision,
        activeTabId,
        tabIds: [...tabs.keys()],
        visiblePanes,
        activePaneMode: slot !== null && slot !== undefined,
        overlayFullWindow: layout.overlayFullWindow ?? false,
        focusedView: focused.kind,
        focusedTabId: focused.kind === "tab" ? focused.tabId : undefined,
        declaredFocusTarget: target?.kind,
        declaredFocusTabId,
        overlayVisible: layout.overlayFullWindow === true || layout.overlayRects.length > 0,
        overlayRectCount: layout.overlayRects.length,
        shellUiActive: focused.kind !== "tab",
        tabFullscreen: false,
      };
    },
    "window.getState": () => windowState(osMode),
    "window.setOsMode": ({ enabled }) => {
      osMode = enabled;
      emit(ShellEvent.cases.WindowStateChanged.make({ state: windowState(osMode) }));
    },
    "window.list": () => {
      const { bounds, focused } = windowState(osMode);

      return [{ windowId: "browser", bounds, focused, tabIds: [...tabs.keys()] }, ...windows.values()];
    },
    "window.reloadShell": () => globalThis.window?.location.reload(),
    "window.create": ({ shellUrl }) => {
      const windowId = nextId();
      globalThis.window?.open(shellUrl ?? "/", windowId, "noopener");

      return { windowId };
    },
    "tabs.list": ({ allWindows }) => (allWindows === true ? [...listed(), ...detached.values()] : listed()),
    "tabs.create": create,
    "tabs.focus": ({ tabId, focus: claim }) => {
      focus(tabId, claim === false ? "none" : "tab");
    },
    "tabs.move": move,
    "tabs.duplicate": ({ tabId }) => ({ tabId: create({ ...tab(tabId), active: true }).id }),
    "tabs.close": ({ tabId, nextTabId }) => {
      const { url, title, active, contextId } = tab(tabId);
      closed.unshift({
        sessionId: nextId(),
        url,
        title,
        contextId,
        closedAt: clock.currentTimeMillisUnsafe(),
      });
      tabs.delete(tabId);
      navigation.delete(tabId);
      emit(ShellEvent.cases.TabClosed.make({ tabId }));

      if (tabs.size === 0 || (focused.kind === "tab" && focused.tabId === tabId)) {
        focused = { kind: "base" };
      }

      const last = nextTabId !== undefined && tabs.has(nextTabId) ? nextTabId : [...tabs.keys()].at(-1);

      if (active && last !== undefined) {
        focus(last);
      } else {
        changed();
      }
    },
    "tabs.navigate": ({ tabId, url }) => {
      const entry = entries(tabId);
      entry.urls.splice(entry.index + 1, entry.urls.length, url);
      go(tabId, entry.index + 1);
    },
    "tabs.getHistoryEntries": ({ tabId }) => {
      const entry = entries(tabId);

      return {
        currentIndex: entry.index,
        entries: Array.map(entry.urls, (url, index) => ({ url, index, title: url })),
      };
    },
    "tabs.goToHistoryIndex": ({ tabId, index }) => go(tabId, index),
    "tabs.navAction": ({ tabId, action }) => {
      const { index } = entries(tabId);

      if (action === "back" || action === "forward") {
        go(tabId, index + (action === "back" ? -1 : 1));

        return;
      }

      if (action === "stop") {
        update(tabId, { loading: false });

        return;
      }

      update(tabId, { loading: true });
      update(tabId, { loading: false });
    },
    "tabs.setMuted": ({ tabId, muted }) => void update(tabId, { muted }),
    "tabs.setPinned": ({ tabId, pinned }) => void update(tabId, { pinned }),
    "tabs.setZoom": ({ tabId, zoomFactor }) => void update(tabId, { zoomFactor }),
    "tabs.moveToContext": ({ tabId, contextId }) => update(tabId, { contextId }),
    "tabs.discard": ({ tabId }) => void update(tabId, { discarded: true }),
    "tabs.wake": ({ tabId }) => void update(tabId, { discarded: false }),
    "sessions.recentlyClosed": ({ limit }) => Array.take(closed, limit ?? closed.length),
    "sessions.restore": ({ sessionId }) => {
      const index =
        sessionId === undefined
          ? 0
          : Option.getOrElse(
              Array.findFirstIndex(closed, (item) => item.sessionId === sessionId),
              () => -1,
            );

      if (closed[index] === undefined) {
        throw new Error("No matching closed tab");
      }

      const entry = closed.splice(index, 1)[0];

      return create({ ...entry, url: entry.url ?? "about:blank" });
    },
    "history.search": ({ query, limit }) => search(query, limit),
    "history.deleteUrl": ({ url }) => {
      history.delete(url);
    },
    "autocomplete.stop": () => undefined,
    "autocomplete.query": ({ input }) => ({
      matches: Array.map(search(input, 10), (item) => ({
        contents: item.url,
        description: item.title,
        fillIntoEdit: item.url,
        isSearch: false,
        destinationUrl: item.url,
        type: "history",
        relevance: item.visitCount,
      })),
    }),
    "bookmarks.tree": () => tree(),
    "bookmarks.favicon": () => null,
    "bookmarks.create": (node) => {
      const parentId = node.parentId ?? "bar";
      checkFolder(parentId);
      const created = { ...node, id: nextId(), parentId };
      bookmarks.set(created.id, created);

      return created;
    },
    "bookmarks.update": ({ id, index, ...changes }) => {
      const before = bookmarks.get(id);

      if (before?.parentId === undefined || (before.url === undefined && changes.url !== undefined)) {
        throw new Error("Invalid bookmark update");
      }

      const parentId = changes.parentId ?? before.parentId;
      checkFolder(parentId, id);
      const updated = { ...before, ...changes, parentId };

      if (index === undefined && changes.parentId === undefined) {
        bookmarks.set(id, updated);

        return updated;
      }

      const siblings = Array.filter([...bookmarks.values()], (node) => node.parentId === parentId);
      const from = Array.findFirstIndex(siblings, (node) => node.id === id);
      const at = Math.max(0, Math.min(index ?? siblings.length, siblings.length));

      // Chromium counts insertion positions before removing a same-folder source.
      if (Option.isSome(from)) {
        siblings.splice(from.value, 1);
      }

      siblings.splice(Option.isSome(from) && from.value < at ? at - 1 : at, 0, updated);

      for (const sibling of siblings) {
        bookmarks.delete(sibling.id);
        bookmarks.set(sibling.id, sibling);
      }

      return updated;
    },
    "bookmarks.move": (params) => ({ ok: handlers["bookmarks.update"]?.(params) !== undefined }),
    "bookmarks.remove": ({ id }) => {
      if (bookmarks.get(id)?.parentId === undefined) {
        throw new Error("Invalid bookmark");
      }

      removeBookmark(id);
    },
    "extensions.list": () => [],
    "downloads.list": () => [...downloads.values()],
    "downloads.action": ({ id, action }) => {
      if (action === "clearCompleted") {
        for (const item of downloads.values()) {
          if (item.state === "complete") {
            publish({ ...item, state: "removed" });
          }
        }

        return;
      }

      const item = downloads.get(id);

      if (item === undefined) {
        throw new Error("Download not found");
      }

      if (action === "open" || action === "showInFolder") {
        return;
      }

      const state = {
        pause: "paused",
        resume: "inProgress",
        cancel: "cancelled",
        remove: "removed",
        retry: "inProgress",
      } as const;

      publish({
        ...item,
        state: state[action],
        paused: action === "pause",
        receivedBytes: action === "retry" ? 0 : item.receivedBytes,
      });
    },
    "media.list": () => [],
    "shortcuts.register": ({ id, accelerator }) => {
      shortcuts.set(id, accelerator);
      globalThis.window?.addEventListener("keydown", keydown);
    },
    "shortcuts.unregister": ({ id }) => {
      shortcuts.delete(id);

      if (shortcuts.size === 0) {
        globalThis.window?.removeEventListener("keydown", keydown);
      }
    },
  };

  return {
    native: false,
    targetUrl(tabId, url) {
      emit(ShellEvent.cases.TabTargetUrlChanged.make({ tabId, url }));
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    invoke<K extends Method>(method: K, params: Params<K>) {
      const handle = handlers[method];

      if (handle === undefined) {
        return Promise.reject(new Error(method + " requires a native shell"));
      }

      return Promise.resolve().then(() => handle(params));
    },
  };
}
