import { readFileSync } from "node:fs";
import vm from "node:vm";
import { setImmediate } from "node:timers/promises";

export const load = (name) => readFileSync(new URL("../extension/" + name, import.meta.url), "utf8");
export const enabled = () => ({
  consented: true,
  paused: false,
  deviceId: "test",
  daemonToken: "t+/=",
  vaultId: "personal",
});
export const MARK_HOST = "marker.executor-browse.invalid";
export async function settle() {
  for (let n = 0; n < 5; n++) await setImmediate();
}

// Pass the previous worker's `session` to model a worker restart within one browser session.
// `mark` is the extension's own cookie. Pass an older one to model cookies Chrome lost.
export async function worker(stored = {}, routes = {}, session = {}, onWake, mark = {}) {
  const events = {},
    calls = [],
    sockets = [],
    timers = new Map(),
    requests = [];
  let nextTimer = 1;
  let nextSocket = Promise.withResolvers();
  let elapsed = 0;
  let offers;
  const event = (name) => {
    const listeners = (events[name] = new Set());
    return {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
      hasListener: (fn) => listeners.has(fn),
    };
  };
  const emit = (name, ...args) => {
    for (const fn of events[name] || []) fn(...args);
  };
  const nodes = [{ id: "0", title: "", children: [{ id: "1", title: "Bookmarks bar", children: [] }] }],
    visits = [],
    tabs = [],
    cookies = [];
  const folder = nodes[0].children[0];
  const api = (name, methods, names) => {
    const result = {};
    for (const key of names) result[key] = event(name + "." + key);
    for (const [key, fn] of Object.entries(methods))
      result[key] = async (...args) => {
        if (!args[0]?.url?.includes(MARK_HOST)) calls.push([name + "." + key, ...args]);
        return structuredClone(await fn(...args));
      };
    return result;
  };
  let badge, popup;
  // Record each header filter so tests can check what the worker observes.
  const headerEvent = event("webRequest.onHeadersReceived");
  const headerFilters = [];
  const chrome = {
    webRequest: {
      onHeadersReceived: {
        ...headerEvent,
        addListener(fn, filter, extra) {
          headerFilters.push(structuredClone({ filter, extra }));
          headerEvent.addListener(fn);
        },
      },
    },
    runtime: {
      getURL: (path) => "chrome-extension://fixture/" + path,
      sendNativeMessage: async (host, request) => {
        calls.push(["runtime.sendNativeMessage", host, request]);
        throw Error("Native host not found");
      },
      onMessage: event("message"),
      onInstalled: event("install"),
      onStartup: event("startup"),
    },
    storage: {
      local: {
        get: async (keys) =>
          structuredClone(typeof keys === "string" ? { [keys]: stored[keys] } :
            typeof keys === "object" && !Array.isArray(keys) ? { ...keys, ...stored } : stored),
        set: async (values) => Object.assign(stored, structuredClone(values)),
        getKeys: async () => Object.keys(stored),
        remove: async (keys) => {
          for (const key of [keys].flat()) delete stored[key];
        },
      },
      session: {
        get: async (key) => structuredClone(key in session ? { [key]: session[key] } : {}),
        set: async (values) => Object.assign(session, structuredClone(values)),
      },
    },
    permissions: {
      contains: async () => true,
      onAdded: event("permissions.onAdded"),
      onRemoved: event("permissions.onRemoved"),
    },
    windows: api("windows", { update: () => {} }, []),
    action: {
      onClicked: event("click"),
      openPopup: () => calls.push(["action.openPopup"]),
      setPopup(options) {
        popup = options.popup;
      },
      setTitle() {},
      setBadgeBackgroundColor() {},
      setBadgeText({ text }) {
        badge = text;
      },
    },
    alarms: { onAlarm: event("alarm"), create() {}, clear() {} },
    scripting: api(
      "scripting",
      { getRegisteredContentScripts: () => [], unregisterContentScripts: () => {}, registerContentScripts: () => {}, executeScript: () => [] },
      [],
    ),
    cookies: api(
      "cookies",
      {
        getAll: () => cookies,
        // The extension's own mark, kept apart so tests see only site cookies.
        get: ({ url }) => (new URL(url).hostname === MARK_HOST ? mark.cookie : undefined),
        set: (c) => {
          if (new URL(c.url).hostname === MARK_HOST) return mark.refuse ? null : (mark.cookie = c);
          cookies.push(c);
          return c;
        },
        remove: () => {},
      },
      ["onChanged"],
    ),
    tabs: api(
      "tabs",
      {
        query: ({ url } = {}) => url ? tabs.filter((tab) => tab.url === url) : tabs,
        update: (id, patch) => Object.assign(tabs.find((t) => t.id === id), patch),
        get: (id) => tabs.find((t) => t.id === id),
        reload: () => {},
        sendMessage: () => {},
        create: (t) => {
          const tab = { ...t, id: 77 };
          tabs.push(tab);
          return tab;
        },
        remove: (id) =>
          tabs.splice(
            tabs.findIndex((t) => t.id === id),
            1,
          ),
      },
      ["onCreated", "onRemoved", "onUpdated", "onMoved", "onActivated"],
    ),
    bookmarks: api(
      "bookmarks",
      {
        getTree: () => nodes,
        create: (params) => {
          const node = { ...params, id: String(11 + folder.children.length) };
          folder.children.push(node);
          emit("bookmarks.onCreated", node.id, node);
          return node;
        },
        update: (id, patch) => {
          const node = folder.children.find((n) => n.id === id);
          Object.assign(node, patch);
          emit("bookmarks.onChanged", id, patch);
          return node;
        },
        remove: (id) => {
          const [node] = folder.children.splice(
            folder.children.findIndex((n) => n.id === id),
            1,
          );
          emit("bookmarks.onRemoved", id, { node });
        },
      },
      ["onCreated", "onRemoved", "onChanged", "onMoved", "onChildrenReordered"],
    ),
    history: api(
      "history",
      {
        search: () => visits,
        addUrl: ({ url }) => {
          const item = { url, lastVisitTime: Date.now() };
          visits.push(item);
          emit("history.onVisited", item);
        },
        deleteUrl: ({ url }) => {
          visits.splice(
            visits.findIndex((v) => v.url === url),
            1,
          );
          emit("history.onVisitRemoved", { urls: [url], allHistory: false });
        },
      },
      ["onVisited", "onVisitRemoved"],
    ),
  };
  class WebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      nextSocket.resolve(this);
      nextSocket = Promise.withResolvers();
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    send(text) {
      const msg = JSON.parse(text);
      if (!offers || msg.tag !== "SiteBundlePush" || (msg.baseEpoch !== 0 && msg.baseNodeId !== "offer")) return this.sent.push(msg);
      offers.push(msg);
      // sq keeps this device's own version as a conflict and prefers the update.
      const { vaultId, siteKey, requestId } = msg;
      Promise.resolve().then(() => this.receive({
        tag: "SiteBundleApplied", vaultId, siteKey, requestId, epoch: 1, nodeId: "offer", applied: false, conflictId: "offered",
      }));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    async receive(frame) {
      await this.onmessage?.({ data: JSON.stringify(frame) });
      await settle();
    }
  }
  const setTimer = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms });
    return id;
  };
  const clearTimer = (id) => timers.delete(id);
  async function tick(limit = 2500) {
    await settle();
    for (const [id, { fn, ms }] of [...timers]) if (ms <= limit && timers.delete(id)) await fn();
    await settle();
  }
  const context = vm.createContext({
    URL,
    URLSearchParams,
    Date: class extends Date { static now() { return Date.now() + elapsed; } },
    TypeError,
    chrome,
    crypto,
    WebSocket,
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    Blob,
    Response,
    CompressionStream,
    DecompressionStream,
    structuredClone,
    atob,
    btoa,
    console,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    setInterval: setTimer,
    clearInterval: clearTimer,
    fetch: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (typeof routes[path] === "function") return routes[path](url, init);
      requests.push({ url, ...init });
      if (routes[path] instanceof Error) throw routes[path];
      const data =
        (await routes[path]) ??
        {
          "/v1/vaults": [{ vaultId: "personal", name: "Personal" }],
          "/v1/health": { ok: true, protocolVersion: 1, authRequired: true },
          "/v1/status": { p2p: { peers: [] }, sync: [] },
          "/v1/peers": { peers: [] },
          "/v1/conflicts": [],
        }[path];
      return Response.json(data ?? { error: "unexpected url" }, { status: data ? 200 : 404 });
    },
    importScripts: (...names) =>
      names.forEach((name) => vm.runInContext(load(name), context, { filename: name })),
  });
  vm.runInContext(load("background.js"), context, { filename: "background.js" });
  // The event that woke a suspended worker arrives before its asynchronous setup completes.
  onWake?.(emit);
  const message = (msg, sender = { url: chrome.runtime.getURL("popup.html") }) =>
    new Promise((resolve) => emit("message", msg, sender, (result) => resolve(structuredClone(result))));
  await vm.runInContext("ready", context);
  await settle();
  return {
    chrome,
    routes,
    stored,
    // Models versions as an earlier release saved them.
    run: (fn) => fn(vm.runInContext("current.versions", context), () => vm.runInContext("saveState(current)", context)),
    inside: (code) => vm.runInContext(code, context),
    // Resolves once the worker has written everything it wants to keep.
    saved: async () => {
      await settle();
      await vm.runInContext(`(async (s) => {
        while (s.saving || s.sites.size) await Promise.allSettled([s.saving, ...s.sites.values()]);
      })(current)`, context);
    },
    session,
    calls,
    requests,
    sockets,
    nextSocket: () => nextSocket.promise,
    // Answer what is offered on a first sync, and list it apart from what else is sent.
    keepOffers: () => (offers ??= []),
    advance: (ms) => { elapsed += ms; },
    timers,
    headerFilters,
    message,
    emit,
    tick,
    tabs,
    visits,
    cookies,
    mark,
    folder,
    get popup() {
      return popup;
    },
    get badge() {
      return badge;
    },
  };
}
export async function connect(f) {
  const socket = f.sockets.at(-1);
  socket.open();
  await socket.receive({
    tag: "Welcome",
    protocolVersion: 1,
    nodeId: "node",
    deviceName: "PC",
    vaults: [{ vaultId: "personal" }],
    acceptedCapabilities: socket.sent[0].capabilities,
  });
  await f.tick();
  return socket;
}

// Match the JSON envelope returned by the isolated document.
export function captured(value, documentId = "doc") {
  return [{
    documentId,
    result: { ok: true, value: Array.isArray(value) ? value : { opfsPending: [], opfs: [], ...value } },
  }];
}

// A site's own cookies are offered before another device's first version is
// applied. sq saves them, and answers that the other version won.
export async function answerOffer(socket) {
  const offer = socket.sent.findLast((m) => m.tag === "SiteBundlePush");
  if (offer?.baseEpoch !== 0) throw Error("No cookies were offered");
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: offer.vaultId, siteKey: offer.siteKey, requestId: offer.requestId,
    epoch: 1, nodeId: "local", applied: false, conflictId: "offered",
  });
  return offer;
}
