import { describe, expect, it } from "vitest";
import { createPreviewBridge, createShell } from "../src/index.ts";

const previewShell = (urls: ReadonlyArray<string>) => {
  const bridge = createPreviewBridge({ urls, now: () => 1000 });

  return { bridge, shell: createShell({ bridge, search: "" }) };
};

describe("preview bridge", () => {
  it("opens, focuses, closes and reopens tabs like the host", async () => {
    const { shell } = previewShell(["https://a.test/", "https://b.test/"]);
    const [a, b] = await shell.tabs.list();

    if (a === undefined || b === undefined) {
      throw new Error("expected two tabs");
    }

    await shell.tabs.focus(b.id);
    await shell.tabs.close(b.id);
    const afterClose = await shell.tabs.list();
    expect(afterClose.map((tab) => [tab.id, tab.active])).toEqual([[a.id, true]]);

    const closed = await shell.tabs.recentlyClosed();
    expect(closed).toEqual([
      { sessionId: `s${b.id}`, kind: "tab", url: "https://b.test/", title: "b.test", closedAt: 1000 },
    ]);
    const restored = await shell.tabs.reopenClosed();
    expect(restored.url).toBe("https://b.test/");
    await expect(shell.tabs.reopenClosed()).rejects.toThrow("Nothing to restore");
  });

  it("keeps pinned tabs first when moving and answers where a tab landed", async () => {
    const { shell } = previewShell(["https://a.test/", "https://b.test/", "https://c.test/"]);
    const [a, , c] = await shell.tabs.list();

    if (a === undefined || c === undefined) {
      throw new Error("expected three tabs");
    }

    await shell.tabs.setPinned(c.id, true);
    expect((await shell.tabs.list()).map((tab) => tab.url)).toEqual([
      "https://c.test/",
      "https://a.test/",
      "https://b.test/",
    ]);
    await expect(shell.tabs.move(a.id, 0)).resolves.toEqual({ index: 1 });
    await expect(shell.tabs.move(a.id, 99)).resolves.toEqual({ index: 2 });
    expect((await shell.tabs.list()).map((tab) => tab.index)).toEqual([0, 1, 2]);
  });

  it("opens a tab without taking focus and moves tabs between contexts", async () => {
    const { shell } = previewShell(["https://a.test/"]);
    const work = shell.contexts.create();
    const tab = await shell.tabs.create({ url: "https://b.test/", active: false, focus: false });
    expect(tab.active).toBe(false);

    const moved = await shell.tabs.setContext(tab.id, work);
    expect(moved.contextId).toBe(work);
    expect(moved.id).not.toBe(tab.id);
    const groups = shell.contexts.group(await shell.tabs.list());
    expect([...groups.keys()]).toEqual(["default", work]);
  });

  it("fills the display in OS Mode and refuses setBounds and zoom there", async () => {
    const { shell } = previewShell([]);

    await shell.window.setOsMode(true);
    const state = await shell.window.getState();
    expect(state.osMode).toBe(true);
    expect(state.bounds).toEqual(state.displays[0]?.bounds);
    expect(state.trafficLights?.visible).toBe(false);
    await expect(shell.window.setBounds({ x: 0, y: 0, width: 10, height: 10 })).rejects.toThrow(
      "window.setBounds is refused in OS Mode",
    );
    await expect(shell.window.zoom()).rejects.toThrow("window.zoom is refused in OS Mode");

    await shell.window.setOsMode(false);
    await expect(shell.window.setBounds({ x: 0, y: 0, width: 10, height: 10 })).resolves.toBeUndefined();
  });

  it("records layouts, shortcuts, bookmarks and history", async () => {
    const { shell, bridge } = previewShell(["https://a.test/"]);

    await shell.window.setLayout({ panes: [], overlayRects: [] });
    await shell.shortcuts.register("focus-url", "CmdOrCtrl+L");
    await shell.bookmarks.create({ title: "A", url: "https://a.test/" });
    const [bar] = await shell.bookmarks.tree();
    const [bookmark] = bar?.children ?? [];

    if (bookmark === undefined) {
      throw new Error("expected a bookmark");
    }

    await shell.bookmarks.remove(bookmark.id);
    const { matches } = await shell.autocomplete.query("a.te");

    expect(bridge.state.layouts).toEqual([{ panes: [], overlayRects: [] }]);
    expect([...bridge.state.shortcuts]).toEqual([["focus-url", "CmdOrCtrl+L"]]);
    expect((await shell.bookmarks.tree())[0]?.children).toEqual([]);
    expect(matches.map((match) => match.destinationUrl)).toEqual(["https://a.test/"]);
    expect(bridge.calls.map((call) => call.method)).toContain("autocomplete.query");
  });
});
