import { afterEach, describe, expect, it } from "vitest";
import {
  createPreviewBridge,
  createShell,
  shellEventTags,
  type ShellBridge,
  type ShellEvent,
} from "../src/index.ts";

/**
 * A bridge over the preview host that records every call and counts live `subscribe`s, as the
 * native host would see them. Tabs "1" to "6" exist.
 */
function recordingBridge() {
  const preview = createPreviewBridge({
    urls: ["1", "2", "3", "4", "5", "6"].map((n) => `https://${n}.test/`),
  });

  const listeners = new Set<(event: ShellEvent) => void>();
  const counts = { subscribes: 0, unsubscribes: 0 };

  const bridge: ShellBridge = {
    invoke: (method, params) => preview.invoke(method, params),
    subscribe(listener) {
      counts.subscribes += 1;
      listeners.add(listener);

      return () => {
        counts.unsubscribes += 1;
        listeners.delete(listener);
      };
    },
  };

  const emit = (event: ShellEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  return { bridge, calls: preview.calls, counts, emit, listeners };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__malleableShell");
});

describe("bridge selection", () => {
  it("falls back to the in-memory preview bridge without a native host", async () => {
    const shell = createShell({ search: "", preview: { urls: ["https://a.test/", "https://b.test/"] } });

    expect(shell.native).toBe(false);
    expect(shell.layer).toBe("base");
    const tabs = await shell.tabs.list();
    expect(tabs.map((tab) => [tab.url, tab.active, tab.index])).toEqual([
      ["https://a.test/", true, 0],
      ["https://b.test/", false, 1],
    ]);
  });

  it("uses window.__malleableShell when the host installed it", async () => {
    const { bridge, calls } = recordingBridge();
    Object.defineProperty(globalThis, "__malleableShell", { value: bridge, configurable: true });

    const shell = createShell({ search: "?win=42" });
    await shell.window.getState();

    expect(shell.native).toBe(true);
    expect(shell.windowId).toBe("42");
    expect(calls.map((call) => call.method)).toEqual(["window.getState"]);
  });

  it("ignores a global that is not a bridge", () => {
    Object.defineProperty(globalThis, "__malleableShell", { value: { invoke: 1 }, configurable: true });

    expect(createShell({ search: "" }).native).toBe(false);
  });

  it("detects the overlay layer and pane titlebars from the URL the host loads", () => {
    const { bridge } = recordingBridge();

    expect(createShell({ bridge, search: "?layer=overlay&win=7" }).layer).toBe("overlay");
    expect(createShell({ bridge, search: "?tabId=12" }).layer).toBe("titlebar");
    expect(createShell({ bridge, search: "?win=7" }).layer).toBe("base");
  });
});

describe("wire payloads", () => {
  it("sends the exact native method names and params", async () => {
    const { bridge, calls } = recordingBridge();
    const shell = createShell({ bridge, search: "" });

    await shell.tabs.close("6");
    await shell.tabs.close("4");
    const moved = await shell.tabs.move("5", 2);
    await shell.tabs.create({ url: "https://x.test/", active: true, focus: false });
    await shell.window.setOsMode(true);
    await shell.tabs.goBack("5");
    await shell.tabs.reload("5", true);
    await shell.tabs.stop("5");
    await shell.tabs.reopenClosed();
    await shell.tabs.reopenClosed("s6");
    await shell.tabs.setContext("5", "default");
    await shell.window.setLayout({
      panes: [
        {
          tabId: "5",
          windowId: "42",
          bounds: { x: 0, y: 40, width: 800, height: 600 },
          zIndex: 1,
          cornerRadius: 10,
          shadow: true,
          visible: true,
          chromeUrl: "/chrome",
          contentInsets: { top: 36, left: 0, right: 0, bottom: 0 },
        },
      ],
      overlayRects: [],
    });
    await shell.shortcuts.register("new-tab", "CmdOrCtrl+T");
    await shell.window.setTrafficLights({ x: 14, y: 16, visible: true });

    expect(moved).toEqual({ index: 2 });
    expect(calls).toEqual([
      { method: "tabs.close", params: { tabId: "6" } },
      { method: "tabs.close", params: { tabId: "4" } },
      { method: "tabs.move", params: { tabId: "5", index: 2 } },
      { method: "tabs.create", params: { url: "https://x.test/", active: true, focus: false } },
      { method: "window.setOsMode", params: { enabled: true } },
      { method: "tabs.navAction", params: { tabId: "5", action: "back" } },
      { method: "tabs.navAction", params: { tabId: "5", action: "reloadBypassCache" } },
      { method: "tabs.navAction", params: { tabId: "5", action: "stop" } },
      { method: "sessions.restore", params: {} },
      { method: "sessions.restore", params: { sessionId: "s6" } },
      { method: "tabs.moveToContext", params: { tabId: "5", contextId: "default" } },
      {
        method: "shell.setLayout",
        params: {
          panes: [
            {
              tabId: "5",
              windowId: "42",
              bounds: { x: 0, y: 40, width: 800, height: 600 },
              zIndex: 1,
              cornerRadius: 10,
              shadow: true,
              visible: true,
              chromeUrl: "/chrome",
              contentInsets: { top: 36, left: 0, right: 0, bottom: 0 },
            },
          ],
          overlayRects: [],
        },
      },
      { method: "shortcuts.register", params: { id: "new-tab", accelerator: "CmdOrCtrl+T" } },
      { method: "window.setTrafficLights", params: { x: 14, y: 16, visible: true } },
    ]);
  });
});

describe("event fan-out", () => {
  it("shares one bridge subscription between every listener and closes it with the last", () => {
    const { bridge, counts, emit, listeners } = recordingBridge();
    const shell = createShell({ bridge, search: "" });
    const seen: Array<string> = [];

    const offTabs = shell.on("TabsChanged", (event) => seen.push(`tabs:${event.tabs.length}`));
    const offTabs2 = shell.on("TabsChanged", () => seen.push("tabs-again"));
    const offAccel = shell.on("Accelerator", (event) => seen.push(`accel:${event.id}`));
    const offAny = shell.onAny((event) => seen.push(`any:${event._tag}`));

    expect(counts.subscribes).toBe(1);
    expect(listeners.size).toBe(1);

    emit({ _tag: "TabsChanged", tabs: [] });
    emit({ _tag: "Accelerator", id: "new-tab", accelerator: "Meta+T" });
    emit({ _tag: "TabClosed", tabId: "1" });

    expect(seen).toEqual([
      "tabs:0",
      "tabs-again",
      "any:TabsChanged",
      "accel:new-tab",
      "any:Accelerator",
      "any:TabClosed",
    ]);

    offTabs();
    offTabs2();
    offAccel();
    expect(counts.unsubscribes).toBe(0);
    offAny();
    expect(counts.unsubscribes).toBe(1);
    expect(listeners.size).toBe(0);

    shell.on("WindowStateChanged", () => undefined);
    expect(counts.subscribes).toBe(2);
  });

  it("delivers the preview bridge's events through the same fan-out", async () => {
    const preview = createPreviewBridge({ urls: [] });
    const shell = createShell({ bridge: preview, search: "" });
    const tags: Array<string> = [];
    shell.onAny((event) => tags.push(event._tag));

    const tab = await shell.tabs.create({ url: "https://a.test/" });
    await shell.tabs.close(tab.id);
    await shell.window.setOsMode(true);

    expect(tags).toEqual(["TabsChanged", "TabClosed", "TabsChanged", "WindowStateChanged"]);
  });
});

describe("contexts", () => {
  it("validates and creates context ids the native host accepts", () => {
    const shell = createShell({ search: "" });
    const id = shell.contexts.create();

    expect(shell.contexts.isValid(id)).toBe(true);
    expect(shell.contexts.isValid("default")).toBe(true);
    expect(shell.contexts.isValid("Work")).toBe(false);
    expect(shell.contexts.isValid(id.toUpperCase())).toBe(false);
  });
});

it("delivers autocomplete snapshots with native favicons", () => {
  const { bridge, emit } = recordingBridge();
  const shell = createShell({ bridge, search: "" });
  const seen: ShellEvent[] = [];
  const off = shell.on("AutocompleteUpdated", (event) => seen.push(event));

  const update: ShellEvent = {
    _tag: "AutocompleteUpdated",
    input: "go",
    queryId: 3,
    done: true,
    matches: [
      {
        contents: "google.com",
        description: "Google",
        destinationUrl: "https://google.com/",
        type: "history",
        relevance: 100,
        faviconDataUrl: "data:image/png;base64,Zw==",
      },
    ],
  };

  expect(shellEventTags).toContain(update._tag);
  emit(update);
  off();
  emit(update);
  expect(seen).toEqual([update]);
});
