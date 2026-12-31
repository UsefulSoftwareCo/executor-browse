import { expect, it } from "@effect/vitest";
import { Array, Duration, Effect, Layer, Option, Schema, String as Str } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, TestHtmlHost, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp, shortcuts } from "../src/app.ts";
import { Overlay } from "../src/overlay.ts";
import { BrowserPage } from "../src/panel-message.ts";
import { Bus } from "../src/bus.ts";
import { bookmarkMime } from "../src/tab-reorder.ts";
import { contexts, memoryBus, memoryWorkspace, recordingBridge, finishToastExit } from "./support.ts";
import { vi } from "vitest";

const props = {
  viewport: { width: 1440, height: 900 },
  origin: "https://shell.test",
  native: false,
  bus: "test",
};

const label = (name: string) => Locator.attr("aria-label", name);

const text = (name: string) => Locator.text(name, { exact: true });

const byClass = Locator.className;

const open = (url: string, active = false, contextId = "default") =>
  Effect.promise(() => Shell.invoke("tabs.create", { url, active, contextId }));

const mount = Effect.gen(function* () {
  const overlay = yield* TestHost.mount(Overlay, {
    viewport: props.viewport,
    origin: props.origin,
    standalone: false,
  });

  yield* TestHost.settle;

  const base = yield* TestHost.mount(ShellApp, props);
  yield* TestHost.settle;

  const click = (item: Locator.Locator) =>
    Effect.sync(() => Locator.fire(overlay.get(item), "click", { pointerType: "mouse" })).pipe(
      Effect.andThen(TestHost.settle),
    );

  const toolbar = (name: string) =>
    Effect.sync(() => Locator.fire(base.get(label(name)), "click", {})).pipe(Effect.andThen(TestHost.settle));

  const pageClick = (item: Locator.Locator) =>
    Effect.sync(() => Locator.fire(base.get(item), "click", { pointerType: "mouse" })).pipe(
      Effect.andThen(TestHost.settle),
    );

  /** The button of the Space in front opens its panel. */
  const customizeSpace = Effect.suspend(() => {
    const button = base.get(Locator.and(byClass("space-button"), Locator.attr("data-active", "true")));

    return Effect.sync(() => Locator.fire(button, "click", {})).pipe(Effect.andThen(TestHost.settle));
  });

  return { base, overlay, toolbar, customizeSpace, click, pageClick };
});

const fixture = Effect.gen(function* () {
  const item = { url: "https://example.org/file", receivedBytes: 50, totalBytes: 100, paused: false };

  const bridge = recordingBridge({ "window.runCommand": () => undefined }, [
    { ...item, id: "1", filename: "archive.zip", state: "inProgress" },
    { ...item, id: "2", filename: "index.pdf", state: "complete" },
  ]);

  yield* bridge.install;
  const bus = yield* memoryBus;
  const workspace = memoryWorkspace();
  const tab = yield* open("https://example.org/page", true);

  const params = (method: string) =>
    Array.map(
      Array.filter(bridge.calls, (c) => c.method === method),
      (c) => c.params,
    );

  const shortcut = (id: string) =>
    Effect.sync(() => bridge.emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }))).pipe(
      Effect.andThen(TestHost.settle),
    );

  const layer = Layer.mergeAll(
    Shell.layer,
    workspace.layer,
    bus.layer,
    TestGlobalEvents.layer,
    TestHtmlHost.layer(),
  ).pipe(Layer.provideMerge(TestHost.layer()));

  return { tab, params, shortcut, layer, emit: bridge.emit, bus: bus.bus, sent: bus.sent, workspace };
});

it.effect("the toolbar opens origin-bound site controls, confirms data removal and opens settings", () =>
  Effect.gen(function* () {
    const { tab, params, emit, layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, click } = yield* mount;
      emit(
        Shell.Event.cases.TabUpdated.make({
          tab: {
            ...tab,
            capturingCamera: true,
            capturingMicrophone: true,
            capturingScreen: true,
            blockedPopups: 3,
          },
        }),
      );
      yield* TestHost.settle;
      expect(base.all(label("Recording: Camera, Microphone, Screen"))).toHaveLength(1);
      expect(Locator.textOf(base.get(label("Blocked pop-ups")))).toBe("3");
      yield* toolbar("Recording: Camera, Microphone, Screen");
      expect(overlay.all(byClass("site-panel"))).toHaveLength(1);
      expect(base.model()?.omnibox.kind).toBe("idle");
      yield* toolbar("Secure connection");
      expect(params("siteInfo.get")).toContainEqual({ tabId: tab.id });
      expect(overlay.text()).toContain("Connection is secure");
      expect(overlay.all(Locator.tag("select"))).toHaveLength(7);
      expect(Locator.textOf(overlay.get(label("Pop-ups")))).not.toContain("Ask");
      expect(Locator.textOf(overlay.get(label("Sound")))).not.toContain("Ask");
      expect(Locator.textOf(overlay.get(label("Camera")))).toContain("Ask");
      Locator.fire(overlay.get(label("Camera")), "change", { value: "block" });
      yield* TestHost.settle;
      const target = { tabId: tab.id, origin: "https://example.org" };
      expect(params("siteInfo.setPermission")).toEqual([{ ...target, type: "camera", setting: "block" }]);
      yield* click(text("Clear cookies & site data"));
      expect(params("siteInfo.clearData")).toEqual([]);
      yield* click(text("Clear data"));
      expect(params("siteInfo.clearData")).toEqual([target]);
      expect(overlay.text()).toContain("Site data cleared");
      yield* toolbar("Blocked pop-ups");
      expect(base.model()?.omnibox.kind).toBe("idle");
      yield* click(text("Site settings"));
      expect(params("siteInfo.openSettings")).toEqual([target]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("the downloads ring and panel track actions, retries and removal", () =>
  Effect.gen(function* () {
    const { params, layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, click } = yield* mount;
      expect(base.get(byClass("download-ring")).attrs?.["aria-valuenow"]).toBe("50");
      yield* toolbar("Downloads");
      expect(overlay.text()).toContain("50 B of 100 B");
      yield* click(label("Open file index.pdf"));
      yield* click(label("Reveal in Finder index.pdf"));
      yield* click(label("Pause archive.zip"));
      expect(base.all(byClass("download-ring"))).toHaveLength(0);
      yield* click(label("Resume archive.zip"));
      yield* click(label("Cancel archive.zip"));
      yield* click(label("Retry archive.zip"));
      yield* click(label("Cancel archive.zip"));
      yield* click(label("Remove archive.zip"));
      yield* click(text("Clear completed"));
      expect(overlay.text()).toContain("No recent downloads");
      expect(params("downloads.action")).toEqual([
        { id: "2", action: "open" },
        { id: "2", action: "showInFolder" },
        { id: "1", action: "pause" },
        { id: "1", action: "resume" },
        { id: "1", action: "cancel" },
        { id: "1", action: "retry" },
        { id: "1", action: "cancel" },
        { id: "1", action: "remove" },
        { id: "", action: "clearCompleted" },
      ]);
      yield* click(text("Show all downloads"));
      expect(params("tabs.create").at(-1)).toMatchObject({ url: "chrome://downloads" });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("More zooms in place, dispatches commands and shares the browser shortcuts", () =>
  Effect.gen(function* () {
    const { params, tab, layer, shortcut } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, click } = yield* mount;
      yield* toolbar("More");
      yield* click(label("Zoom in"));
      expect(overlay.text()).toContain("110%");
      yield* click(label("Reset zoom"));
      yield* click(label("Zoom out"));
      expect(params("tabs.setZoom")).toEqual(
        Array.map([1.1, 1, 0.9], (zoomFactor) => ({ tabId: tab.id, zoomFactor })),
      );
      yield* click(text("Print"));
      expect(overlay.all(byClass("more-panel"))).toHaveLength(0);
      yield* toolbar("More");
      yield* click(text("History"));
      expect(params("tabs.create").at(-1)).toMatchObject({ url: "chrome://history" });
      yield* Effect.forEach(["viewSource", "newWindow", "newIncognitoWindow", "savePage"], shortcut, {
        concurrency: 1,
      });
      expect(params("window.runCommand")).toEqual(
        Array.map(["print", "viewSource", "newWindow", "newIncognitoWindow", "savePage"], (command) => ({
          command,
        })),
      );
      expect(new Set(Array.map(shortcuts, (s) => s.accelerator)).size).toBe(shortcuts.length);
      Locator.fire(base.get(label("Reload")), "click", { shift: true });
      yield* TestHost.settle;
      yield* toolbar("Reload");
      Locator.fire(base.get(label("Reload")), "contextmenu", {});
      yield* TestHost.settle;
      yield* click(text("Hard Reload (Bypass Cache)"));
      expect(params("tabs.reload")).toEqual(
        Array.map([true, false, true], (bypassCache) => ({ tabId: "2", bypassCache })),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Settings keeps its internal URL out of the tab tooltip, menu and clipboard", () =>
  Effect.gen(function* () {
    const { layer, shortcut } = yield* fixture;
    const writeText = vi.fn(() => Promise.resolve());
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubGlobal("navigator", { clipboard: { writeText } })),
      () => Effect.sync(() => vi.unstubAllGlobals()),
    );
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, click } = yield* mount;
      yield* toolbar("More");
      yield* click(text("Executor Browse Settings"));
      const activeTab = base.get(Locator.and(byClass("tab-main"), Locator.attr("aria-current", "page")));
      expect(activeTab.attrs?.title).toBe("Executor Browse Settings");
      yield* shortcut("copyUrl");
      expect(writeText).not.toHaveBeenCalled();
      expect(overlay.text()).toContain("Executor Browse Settings has no shareable URL.");
      const row = base.get(Locator.and(byClass("tab-row"), byClass("active")));
      Locator.fire(row, "contextmenu", { x: 52, y: 88 });
      yield* TestHost.settle;
      expect(overlay.all(text("Duplicate Tab"))).toHaveLength(1);
      expect(overlay.all(text("Copy URL"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("copy URL posts a short confirmation and link targets flip and clear only on the active page", () =>
  Effect.gen(function* () {
    const { tab, layer, emit, shortcut } = yield* fixture;
    const writeText = vi.fn(() => Promise.resolve());
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubGlobal("navigator", { clipboard: { writeText } })),
      () => Effect.sync(() => vi.unstubAllGlobals()),
    );
    yield* Effect.gen(function* () {
      const { overlay } = yield* mount;
      yield* shortcut("copyUrl");
      expect(writeText).toHaveBeenCalledWith(tab.url);
      expect(overlay.text()).toContain("Copied URL");
      yield* TestClock.adjust(Duration.millis(1600));
      yield* TestHost.settle;
      yield* finishToastExit;
      expect(overlay.text()).not.toContain("Copied URL");

      const hover = (tabId: string, url: string) =>
        Effect.sync(() => emit(Shell.Event.cases.TabTargetUrlChanged.make({ tabId, url }))).pipe(
          Effect.andThen(TestHost.settle),
        );

      yield* hover("other", "https://other.test");
      expect(overlay.all(byClass("status-pill"))).toHaveLength(0);
      yield* hover(tab.id, "https://target.test");
      expect(Locator.textOf(overlay.get(byClass("status-pill")))).toBe("https://target.test");
      Locator.fire(overlay.get(byClass("status-pill")), "pointerenter", {});
      yield* TestHost.settle;
      expect(overlay.model()?.target?.right).toBe(true);
      yield* hover(tab.id, "");
      expect(overlay.all(byClass("status-pill"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Tab Search filters every Space, closes via middle-click or button, switches and restores", () =>
  Effect.gen(function* () {
    const { layer, params, shortcut } = yield* fixture;
    const work = yield* open("https://work.test/report", false, contexts.work);
    const gone = yield* open("https://closed.test");
    yield* Effect.promise(() => Shell.invoke("tabs.close", { tabId: gone.id }));
    const last = yield* open("https://temp.test");
    const other = yield* open("https://other.test");
    yield* Effect.gen(function* () {
      const { overlay, click } = yield* mount;
      yield* shortcut("tabSearch");
      expect(overlay.text()).toContain("Recently closed");
      expect(overlay.text()).toContain("Work · work.test/report");
      yield* click(label("Close " + last.url));
      const options = overlay.all(Locator.attr("role", "option"));
      Locator.fire(options[2], "mouseup", { button: 1 });
      yield* TestHost.settle;
      expect(params("tabs.close")).toEqual([{ tabId: gone.id }, { tabId: last.id }, { tabId: other.id }]);
      const input = () => overlay.get(label("Search tabs"));
      Locator.fire(input(), "input", { value: "REPORT" });
      yield* TestHost.settle;
      expect(overlay.all(Locator.attr("role", "option"))).toHaveLength(1);
      Locator.fire(input(), "keydown", { key: "Enter", alt: false, ctrl: false, meta: false, shift: false });
      yield* TestHost.settle;
      expect(params("tabs.focus").at(-1)).toEqual({ tabId: work.id });
      yield* shortcut("tabSearch");
      Locator.fire(input(), "input", { value: "closed.test" });
      yield* TestHost.settle;
      Locator.fire(overlay.get(Locator.attr("role", "option")), "click");
      yield* TestHost.settle;
      expect(params("sessions.restore")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("the footer opens a new Space directly and icons can be set and reset on Default", () =>
  Effect.gen(function* () {
    const { layer, workspace } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, customizeSpace, click } = yield* mount;
      yield* toolbar("New Space");
      expect(overlay.all(label("Space name"))).toHaveLength(1);
      expect(overlay.all(label("Search Space icons"))).toHaveLength(0);
      yield* click(label("Change Space icon and color"));
      expect(overlay.all(label("Search Space icons"))).toHaveLength(1);
      yield* click(text("Emoji"));
      yield* click(text("🎧"));
      expect(overlay.all(label("Search Space icons"))).toHaveLength(0);
      yield* click(text("Cancel"));
      expect(overlay.all(label("Space name"))).toHaveLength(0);
      expect(base.all(label("Manage Spaces"))).toHaveLength(0);
      expect(base.all(text("🎧"))).toHaveLength(0);
      yield* customizeSpace;
      expect(overlay.all(label("Delete Default"))).toHaveLength(0);
      yield* click(text("Emoji"));
      yield* click(text("🚀"));
      expect(workspace.latest()?.spaceIcons).toEqual({ default: "🚀" });
      expect(base.all(text("🚀"))).toHaveLength(1);
      yield* customizeSpace;
      expect(overlay.get(Locator.and(Locator.tag("button"), text("🚀"))).attrs?.["aria-pressed"]).toBe(
        "true",
      );
      yield* click(text("Reset icon"));
      expect(workspace.latest()?.spaceIcons).toEqual({});
      expect(base.all(text("🚀"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starter icons can be chosen independently of the Space name and survive renames", () =>
  Effect.gen(function* () {
    const { layer, workspace } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, customizeSpace, click } = yield* mount;
      yield* toolbar("New Space");
      yield* click(label("Change Space icon and color"));
      yield* click(label("Home"));
      Locator.fire(overlay.get(label("Space name")), "input", { value: "Studio" });
      yield* TestHost.settle;
      yield* click(text("Create Space"));

      const created = Option.getOrThrow(
        Array.findFirst(base.model()?.spaces ?? [], (s) => s.label === "Studio"),
      );

      expect(workspace.latest()?.spaceIcons?.[created.id]).toBe("icon:home");
      yield* toolbar("Studio");
      yield* customizeSpace;
      expect(overlay.get(label("Home")).attrs?.["aria-pressed"]).toBe("true");
      yield* click(label("Blue"));
      expect(overlay.get(label("Blue")).attrs?.["aria-pressed"]).toBe("true");
      yield* click(label("Briefcase"));
      expect(overlay.all(label("Search Space icons"))).toHaveLength(0);
      expect(workspace.latest()?.spaces).toContainEqual({ ...created, color: "#3b82f6" });
      yield* customizeSpace;
      yield* click(label("Edit Space name"));
      Locator.fire(overlay.get(label("Space name")), "input", { value: "Design" });
      yield* TestHost.settle;
      Locator.fire(overlay.get(label("Space name")), "blur", {});
      yield* TestHost.settle;
      expect(base.all(label("Design"))).toHaveLength(1);
      expect(workspace.latest()?.spaceIcons?.[created.id]).toBe("icon:briefcase");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Space search filters icons, prioritizes starter aliases and accepts pasted emoji", () =>
  Effect.gen(function* () {
    const { layer, workspace } = yield* fixture;
    yield* Effect.gen(function* () {
      const { overlay, customizeSpace, click } = yield* mount;
      const input = () => overlay.get(label("Search Space icons"));

      const search = (value: string) =>
        Effect.sync(() => Locator.fire(input(), "input", { value })).pipe(Effect.andThen(TestHost.settle));

      yield* customizeSpace;
      yield* search("unmatchedzzzz");
      expect(overlay.all(text("No matches"))).toHaveLength(1);
      yield* search("work");
      Locator.fire(input(), "keydown", { key: "Enter", alt: false, ctrl: false, meta: false, shift: false });
      yield* TestHost.settle;
      expect(workspace.latest()?.spaceIcons?.default).toBe("icon:briefcase");
      yield* customizeSpace;
      yield* search("Telescope");
      expect(overlay.all(label("Home"))).toHaveLength(0);
      yield* click(label("Telescope"));
      expect(workspace.latest()?.spaceIcons?.default).toBe("lucide:telescope");
      yield* customizeSpace;
      yield* search("👩🏽‍💻");
      yield* click(text("👩🏽‍💻"));
      expect(workspace.latest()?.spaceIcons?.default).toBe("👩🏽‍💻");
      yield* customizeSpace;
      yield* search("octopus");
      yield* click(label("Octopus"));
      expect(workspace.latest()?.spaceIcons?.default).toBe("🐙");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("inline Space names save on blur and preserve the previous label on Escape or empty input", () =>
  Effect.gen(function* () {
    const { layer, workspace } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, customizeSpace, click } = yield* mount;
      const input = () => overlay.get(label("Space name"));

      for (const value of ["Discard", "   ", "Home"]) {
        yield* customizeSpace;
        yield* click(label("Edit Space name"));
        Locator.fire(input(), "input", { value });
        yield* TestHost.settle;

        if (value === "Discard") {
          Locator.fire(input(), "keydown", {
            key: "Escape",
            alt: false,
            ctrl: false,
            meta: false,
            shift: false,
          });
        } else {
          Locator.fire(input(), "blur", {});
        }

        yield* TestHost.settle;
        expect(base.all(label(value === "Home" ? "Home" : "Default"))).toHaveLength(1);
      }

      expect(workspace.latest()?.spaces).toContainEqual(
        expect.objectContaining({ id: "default", label: "Home" }),
      );
      expect(base.model()?.activeSpaceId).toBe("default");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Spaces uses a stable UUID for rename, switching, persistence and empty-Space deletion", () =>
  Effect.gen(function* () {
    const { layer, workspace } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar, customizeSpace, click } = yield* mount;
      const manage = customizeSpace;

      const name = (value: string) =>
        Effect.sync(() => Locator.fire(overlay.get(label("Space name")), "input", { value })).pipe(
          Effect.andThen(TestHost.settle),
        );

      yield* toolbar("New Space");
      yield* click(label("Change Space icon and color"));
      yield* click(text("Emoji"));
      yield* click(label("Artist palette"));
      yield* name("Studio");
      expect(overlay.all(label("Orange"))).toHaveLength(0);
      yield* click(label("Change Space icon and color"));
      yield* click(label("Orange"));
      expect(overlay.get(label("Orange")).attrs?.["aria-pressed"]).toBe("true");
      expect(overlay.get(Locator.and(Locator.tag("button"), text("🎨"))).attrs?.["aria-pressed"]).toBe(
        "true",
      );
      yield* click(label("Artist palette"));
      yield* click(text("Create Space"));

      const created = Option.getOrThrow(
        Array.findFirst(base.model()?.spaces ?? [], (s) => s.label === "Studio"),
      );

      expect(created.color).toBe("#e29234");
      expect(created.id).toMatch(/^[a-f0-9-]{36}$/);
      expect(workspace.latest()?.spaceIcons?.[created.id]).toBe("🎨");
      yield* toolbar("Studio");
      yield* manage;
      yield* click(label("Edit Space name"));
      expect(overlay.get(label("Space name")).props?.value).toBe("Studio");
      Locator.fire(overlay.get(label("Space name")), "input", { value: "  Studio B " });
      yield* TestHost.settle;
      Locator.fire(overlay.get(label("Space name")), "keydown", {
        key: "Enter",
        alt: false,
        ctrl: false,
        meta: false,
        shift: false,
      });
      yield* TestHost.settle;
      expect(base.model()?.spaces).toContainEqual({ ...created, label: "Studio B" });
      expect(base.all(text("🎨"))).toHaveLength(1);
      expect(base.model()?.activeSpaceId).toBe(created.id);
      expect(base.all(label("Studio B"))).toHaveLength(1);
      expect(base.all(text("No tabs"))).toHaveLength(1);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(workspace.latest()?.spaces).toContainEqual({ ...created, label: "Studio B" });
      yield* manage;
      expect(overlay.all(label("Delete Default"))).toHaveLength(0);
      yield* click(label("Delete Studio B"));
      yield* click(text("Delete"));
      expect(base.model()?.activeSpaceId).toBe("default");
      expect(base.all(label("Studio B"))).toHaveLength(0);
      expect(workspace.latest()?.spaceIcons?.[created.id]).toBeUndefined();
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "bookmark drops select a bar insertion point or a folder and long press suppresses navigation",
  () =>
    Effect.gen(function* () {
      const { layer, tab, params, bus } = yield* fixture;

      const create = (title: string) =>
        Effect.promise(() =>
          Shell.invoke("bookmarks.create", { title, url: "https://example.org/" + title }),
        );

      const a = yield* create("Alpha");
      yield* create("Beta");
      const folder = yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Folder" }));
      yield* Effect.promise(() => Shell.invoke("tabs.navigate", { tabId: tab.id, url: "https://next.test" }));
      yield* Effect.gen(function* () {
        const { base, overlay } = yield* mount;
        yield* bus.post(Bus.cases.SetBookmarksBar.make({ mode: "always" }));
        yield* TestHost.settle;

        const drop = (target: string, x: number) =>
          Effect.gen(function* () {
            const point = { x, y: 12, width: 100, height: 24 };
            Locator.fire(base.get(label(target)), "dragover", point);
            yield* TestHost.settle;
            expect(base.get(label(target)).attrs?.["data-insert"]).toBe(
              target === "Folder" ? "inside" : x > 50 ? "after" : "before",
            );
            Locator.fire(base.get(label(target)), "drop", {
              ...point,
              data: { [bookmarkMime]: a?.id },
              files: [],
            });
            yield* TestHost.settle;
          });

        const order = Effect.promise(() => Shell.invoke("bookmarks.tree", {})).pipe(
          Effect.map((tree) => Array.map(tree[0].children ?? [], (node) => node.title)),
        );

        yield* drop("Beta", 90);
        const forward = yield* order;
        expect(forward).toEqual(["Beta", "Alpha", "Folder"]);
        yield* drop("Beta", 10);
        const backward = yield* order;
        expect(backward).toEqual(["Alpha", "Beta", "Folder"]);
        yield* drop("Folder", 50);
        expect(params("bookmarks.move")).toEqual([
          { id: a?.id, parentId: "bar", index: 2 },
          { id: a?.id, parentId: "bar", index: 0 },
          { id: a?.id, parentId: folder?.id },
        ]);
        expect(base.all(label("Alpha"))).toHaveLength(0);
        const back = () => base.get(label("Back"));
        Locator.fire(back(), "pointerdown", { button: 0 });
        yield* TestHost.settle;
        yield* TestClock.adjust(Duration.millis(349));
        expect(params("tabs.getHistoryEntries")).toEqual([]);
        yield* TestClock.adjust(Duration.millis(1));
        yield* TestHost.settle;
        Locator.fire(back(), "pointerup", { button: 0 });
        Locator.fire(back(), "click");
        yield* TestHost.settle;
        expect(params("tabs.getHistoryEntries")).toEqual([{ tabId: tab.id }]);
        expect(overlay.text()).toContain(tab.url);
        expect(params("tabs.navAction")).toEqual([]);
        yield* Effect.promise(() => Shell.invoke("tabs.navAction", { tabId: tab.id, action: "back" }));
        yield* TestHost.settle;
        Locator.fire(base.get(label("Forward")), "pointerdown", { button: 0 });
        yield* TestHost.settle;
        yield* TestClock.adjust(Duration.millis(350));
        yield* TestHost.settle;
        expect(overlay.text()).toContain("https://next.test");
        Locator.fire(base.get(label("Forward")), "click");
        yield* TestHost.settle;
        expect(params("tabs.navAction")).toEqual([{ tabId: tab.id, action: "back" }]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("the tab menu duplicates, detaches, closes groups, restores, and splits two tabs", () =>
  Effect.gen(function* () {
    const { layer, tab, params } = yield* fixture;
    const second = yield* open("https://notes.test");
    yield* open("https://below.test");
    yield* Effect.gen(function* () {
      const { base, click } = yield* mount;

      const run = (index: number, title: string) =>
        Effect.gen(function* () {
          Locator.fire(base.all(byClass("tab-row"))[index], "contextmenu", { x: 52, y: 88 });
          yield* TestHost.settle;
          yield* click(text(title));
        });

      yield* run(0, "Duplicate Tab");
      expect(params("tabs.duplicate")).toEqual([{ tabId: tab.id }]);
      yield* run(3, "Move to New Window");
      expect(params("tabs.detach")).toEqual([{ tabId: "4" }]);
      yield* run(1, "Close Tabs Below");
      expect(params("tabs.close")).toEqual([{ tabId: "3", nextTabId: second.id }]);
      yield* run(1, "Close Other Tabs");
      expect(params("tabs.close").at(-1)).toEqual({ tabId: tab.id, nextTabId: second.id });
      yield* run(0, "Reopen Closed Tab");
      expect(params("sessions.restore")).toHaveLength(1);
      const restored = Option.getOrThrow(Array.findFirst(base.model()?.tabs ?? [], (item) => item.active));
      expect(restored.url).toBe(tab.url);
      yield* run(0, "Split Right");
      expect(base.model()?.split).toEqual({
        primaryTabId: restored.id,
        secondaryTabId: second.id,
        ratio: 0.5,
      });
      expect(base.all(Locator.tag("malleable-pane"))).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("navigating the active tab dismisses stale site permissions and hover text", () =>
  Effect.gen(function* () {
    const { tab, layer, emit } = yield* fixture;
    yield* Effect.gen(function* () {
      const { overlay, toolbar } = yield* mount;
      yield* toolbar("Secure connection");
      emit(Shell.Event.cases.TabTargetUrlChanged.make({ tabId: tab.id, url: "https://example.org/link" }));
      yield* TestHost.settle;
      expect(overlay.all(byClass("site-panel"))).toHaveLength(1);
      expect(overlay.all(byClass("status-pill"))).toHaveLength(1);
      emit(Shell.Event.cases.TabUpdated.make({ tab: { ...tab, url: "https://elsewhere.test" } }));
      yield* TestHost.settle;
      expect(overlay.all(byClass("site-panel"))).toHaveLength(0);
      expect(overlay.all(byClass("status-pill"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("splitting the active tab keeps its original pane and shows the duplicate on the right", () =>
  Effect.gen(function* () {
    const { layer, tab, params } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, click } = yield* mount;
      Locator.fire(base.get(byClass("tab-row")), "contextmenu", { x: 52, y: 88 });
      yield* TestHost.settle;
      yield* click(text("Split Right"));
      expect(params("tabs.duplicate")).toEqual([{ tabId: tab.id }]);
      expect(base.model()?.split).toEqual({ primaryTabId: tab.id, secondaryTabId: "2", ratio: 0.5 });
      expect(base.all(Locator.tag("malleable-pane"))).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("panels and Tab Search trade focus with the editor without retaining full-window capture", () =>
  Effect.gen(function* () {
    const { layer, tab, emit, shortcut, bus, params } = yield* fixture;
    yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Folder" }));
    yield* Effect.gen(function* () {
      const { base, overlay, toolbar } = yield* mount;
      yield* bus.post(Bus.cases.SetBookmarksBar.make({ mode: "always" }));
      yield* TestHost.settle;

      const keyboardFocus = () => {
        const layout = base.get(Locator.tag("malleable-layout"));
        expect(layout.attrs?.["overlay-full-window"]).toBeUndefined();

        return layout.attrs?.["overlay-focus"];
      };

      const hover = Shell.Event.cases.TabTargetUrlChanged.make({ tabId: tab.id, url: "https://target.test" });
      emit(hover);
      yield* TestHost.settle;
      expect(overlay.all(byClass("status-pill"))).toHaveLength(1);

      const edit = Effect.gen(function* () {
        yield* shortcut("focusOmnibox");
        expect(overlay.model()?.popup).toBeNull();
        expect(overlay.model()?.spotlight.open).toBe(false);
        expect(overlay.all(byClass("omnibox-card"))).toHaveLength(1);
        expect(keyboardFocus()).toBe("");
      });

      yield* edit;
      emit(hover);
      yield* TestHost.settle;
      expect(overlay.all(byClass("status-pill"))).toHaveLength(0);
      expect(keyboardFocus()).toBe("");
      yield* shortcut("tabSearch");
      expect(overlay.model()?.spotlight.tabsOnly).toBe(true);
      expect(keyboardFocus()).toBeUndefined();
      yield* Effect.forEach(
        ["Secure connection", "Downloads", "More", "Default", "Folder", "Bookmark this tab"],
        (name) =>
          Effect.gen(function* () {
            yield* edit;
            yield* toolbar(name);
            expect(overlay.model()?.popup).toBeTruthy();
            expect(overlay.all(byClass("omnibox-card"))).toHaveLength(0);
            expect(overlay.all(byClass("status-pill"))).toHaveLength(0);
            expect(keyboardFocus()).toBeUndefined();
          }),
        { concurrency: 1 },
      );
      expect(params("tabs.focus")).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("internal pages from a UUID Space open and reuse tabs in the default context", () =>
  Effect.gen(function* () {
    const { layer, bus, params } = yield* fixture;
    const work = yield* open("https://work.test/", true, contexts.work);
    yield* Effect.gen(function* () {
      const { base } = yield* mount;

      const visit = (page: typeof BrowserPage.Type) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => Shell.invoke("tabs.focus", { tabId: work.id }));
          yield* TestHost.settle;
          expect(base.model()?.activeSpaceId).toBe(contexts.work);
          yield* bus.post(Bus.cases.BrowserPage.make({ page }));
          yield* TestHost.settle;
          const tabs = yield* Effect.promise(() => Shell.invoke("tabs.list", {}));
          const matches = Array.filter(tabs, (tab) => tab.url === "chrome://" + page);
          expect(matches).toMatchObject([{ contextId: "default", active: true }]);

          return matches[0].id;
        });

      yield* Effect.forEach(
        BrowserPage.literals,
        (page) =>
          Effect.gen(function* () {
            const created = yield* visit(page);
            const reused = yield* visit(page);
            expect(reused).toBe(created);
            expect(params("tabs.focus").at(-1)).toEqual({ tabId: created });
          }),
        { concurrency: 1 },
      );
      expect(params("tabs.create")).toHaveLength(BrowserPage.literals.length + 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a window with one tab disables detaching it in the tab menu", () =>
  Effect.gen(function* () {
    const { layer, params } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base, overlay } = yield* mount;
      Locator.fire(base.get(byClass("tab-row")), "contextmenu", { x: 52, y: 88 });
      yield* TestHost.settle;
      const detach = overlay.get(text("Move to New Window"));
      expect(detach.attrs?.disabled).toBeDefined();
      Locator.fire(detach, "click");
      yield* TestHost.settle;
      expect(params("tabs.detach")).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Pop Out detaches only a live tab with another tab left in the window", () =>
  Effect.gen(function* () {
    const { layer, tab, params, shortcut } = yield* fixture;
    yield* Effect.gen(function* () {
      const { base } = yield* mount;
      yield* shortcut("popOut");
      expect(params("tabs.detach")).toEqual([]);
      const other = yield* open("https://other.example");
      yield* TestHost.settle;
      yield* shortcut("popOut");
      expect(params("tabs.detach")).toEqual([{ tabId: tab.id }]);
      expect(Array.map(base.model()?.tabs ?? [], (item) => item.id)).toEqual([other.id]);
      yield* shortcut("popOut");
      expect(params("tabs.detach")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a detached tab still prevents deletion of its Space", () =>
  Effect.gen(function* () {
    const { layer, params, workspace } = yield* fixture;
    const work = yield* open("https://work.test", false, contexts.work);
    yield* Effect.promise(() => Shell.invoke("tabs.detach", { tabId: work.id }));
    yield* Effect.gen(function* () {
      const { base, toolbar, customizeSpace, click } = yield* mount;
      yield* toolbar("Work");
      yield* customizeSpace;
      yield* click(label("Delete Work"));
      yield* click(text("Delete"));
      expect(params("tabs.list")).toContainEqual({ allWindows: true });
      expect(base.model()?.spaces).toContainEqual(expect.objectContaining({ id: contexts.work }));
      expect(workspace.latest()?.localSpaceIds).not.toContain(contexts.work);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("bar and folder bookmarks open in the selected empty Space", () =>
  Effect.gen(function* () {
    const { layer, params, shortcut } = yield* fixture;
    const url = "https://saved.test/";
    yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Saved", url }));
    const folder = yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Folder" }));
    yield* Effect.promise(() =>
      Shell.invoke("bookmarks.create", {
        title: "Child",
        url,
        parentId: Option.getOrThrow(Option.fromNullishOr(folder)).id,
      }),
    );
    yield* Effect.gen(function* () {
      const { base, toolbar, click } = yield* mount;
      yield* shortcut("toggleBookmarksBar");
      yield* shortcut("space2");
      expect(base.model()?.activeSpaceId).toBe(contexts.work);
      yield* toolbar("Saved");
      expect(params("tabs.create").at(-1)).toEqual({ url, contextId: contexts.work, active: true });
      yield* shortcut("space3");
      yield* toolbar("Folder");
      yield* click(text("Child"));
      expect(params("tabs.create").at(-1)).toEqual({ url, contextId: contexts.personal, active: true });
      expect(params("tabs.navigate")).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Split Right keeps hidden web preview panes mounted", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    const background = yield* open("https://background.test/");
    yield* open("https://right.test/");
    yield* Effect.gen(function* () {
      const { base, click } = yield* mount;
      Locator.fire(base.all(byClass("tab-row"))[2], "contextmenu", { x: 52, y: 88 });
      yield* TestHost.settle;
      yield* click(text("Split Right"));
      expect(base.model()?.split).not.toBeNull();
      expect(base.all(Locator.tag("malleable-pane"))).toHaveLength(3);
      expect(base.get(Locator.attr("tab", background.id)).attrs?.hidden).toBe("");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "a pending request lights the toolbar, opens Settings and grants or denies only the chosen client",
  () =>
    Effect.gen(function* () {
      let access: Shell.AgentAccess = { clients: [], pending: [] };

      const bridge = recordingBridge({
        "agentAccess.listClients": () => access,
        "agentAccess.approveRequest": ({ requestId }) => {
          expect(requestId).toBe("one");
          access = {
            pending: [],
            clients: [
              {
                id: "a",
                name: "Editor",
                kind: "interactive",
                createdAt: 1000,
                lastUsedAt: 2000,
                scope: "full",
              },
            ],
          };

          return { ok: true, clientId: "a" };
        },
        "agentAccess.denyRequest": ({ requestId }) => {
          expect(requestId).toBe("two");
          access = { ...access, pending: [] };

          return { ok: true };
        },
        "agentAccess.revokeClient": ({ clientId }) => {
          expect(clientId).toBe("a");
          access = {
            ...access,
            clients: Array.map(access.clients, (client) =>
              client.id === clientId ? { ...client, revokedAt: 3000 } : client,
            ),
          };

          return { ok: true };
        },
      });

      yield* bridge.install;
      const bus = yield* memoryBus;
      const workspace = memoryWorkspace();

      const layer = Layer.mergeAll(
        Shell.layer,
        workspace.layer,
        bus.layer,
        TestGlobalEvents.layer,
        TestHtmlHost.layer(),
      ).pipe(Layer.provideMerge(TestHost.layer()));

      yield* Effect.gen(function* () {
        const { base, overlay, toolbar, pageClick, click } = yield* mount;
        const badge = label("Review agent access");
        expect(base.all(badge)).toHaveLength(0);
        yield* toolbar("More");
        yield* click(text("Executor Browse Settings"));
        yield* pageClick(label("Advanced"));
        yield* toolbar("More");
        yield* click(text("Executor Browse Settings"));
        expect(base.all(byClass("settings-index"))).toHaveLength(1);
        yield* pageClick(label("Sync"));
        yield* pageClick(text("Enter pairing code"));
        access = { clients: [], pending: [{ requestId: "one", clientName: "Editor", requestedAt: 1 }] };
        const changed = () => bridge.emit(Shell.Event.cases.AgentAccessChanged.make({}));
        changed();
        yield* TestHost.settle;
        expect(Locator.textOf(base.get(badge))).toBe("1");
        expect(base.all(label("Pairing code"))).toHaveLength(1);
        expect(base.get(badge).attrs?.["aria-haspopup"]).toBeUndefined();
        yield* toolbar("Review agent access");
        expect(base.all(label("Pairing code"))).toHaveLength(0);
        expect(base.model()?.tabs?.filter(tab => tab.url === "about:blank#squishy-settings")).toHaveLength(1);
        expect(overlay.text()).not.toContain("Editor");
        expect(base.all(byClass("settings-page"))).toHaveLength(1);
        expect(base.text()).toContain("Editor");
        expect(base.text()).toContain("Full browser access");
        yield* pageClick(text("Review request"));
        expect(base.get(text("Approve")).attrs?.disabled).toBeUndefined();
        yield* pageClick(text("Approve"));
        yield* pageClick(label("Agents"));
        yield* pageClick(text("Manage"));
        expect(base.text()).toContain("Interactive");
        expect(base.text()).toContain("Last used");
        changed();
        yield* TestHost.settle;
        expect(base.all(badge)).toHaveLength(0);
        access = {
          pending: [{ requestId: "two", clientName: "Another agent", requestedAt: 2 }],
          clients: [
            ...access.clients,
            { id: "b", name: "Runner", kind: "headless", createdAt: 1200, scope: "full" },
          ],
        };
        changed();
        yield* TestHost.settle;
        expect(base.text()).toContain("Another agent");
        yield* pageClick(text("Review request"));
        yield* pageClick(text("Deny"));
        expect(base.text()).not.toContain("Another agent");
        yield* pageClick(label("Revoke Editor"));
        expect(base.text()).not.toContain("Editor");
        expect(base.text()).toContain("Runner");
        expect(base.text()).toContain("Headless");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a review opens only the requested client and a second request cannot replace it", () =>
  Effect.gen(function* () {
    const pending = [
      { requestId: "111111", clientName: "First", requestedAt: 1, expiresAt: 1500 },
      {
        requestId: "222222",
        clientName: "Second",
        requestedAt: 2,
        redirectUri: "http://localhost:9876/callback",
      },
    ];

    const bridge = recordingBridge({
      "agentAccess.listClients": () => ({ clients: [], pending }),
      "agentAccess.approveRequest": ({ requestId }) => ({ ok: true, clientId: requestId }),
    });

    yield* bridge.install;
    const bus = yield* memoryBus;

    const layer = Layer.mergeAll(
      Shell.layer,
      memoryWorkspace().layer,
      bus.layer,
      TestGlobalEvents.layer,
      TestHtmlHost.layer(),
    ).pipe(Layer.provideMerge(TestHost.layer()));

    yield* Effect.gen(function* () {
      const { overlay, click } = yield* mount;

      const show = (reviewRequestId: string) =>
        Effect.sync(() => bridge.emit(Shell.Event.cases.AgentAccessChanged.make({ reviewRequestId }))).pipe(
          Effect.andThen(TestHost.settle),
        );

      yield* show("222222");
      expect(overlay.text()).toContain("Second");
      expect(overlay.text()).toContain("http://localhost:9876/callback");
      expect(overlay.get(text("Approve")).attrs?.disabled).toBeUndefined();
      yield* show("111111");
      expect(overlay.text()).not.toContain("First");
      expect(overlay.text()).toContain("Second");
      yield* click(text("Approve"));
      expect(
        Array.filter(bridge.calls, (call) => call.method === "agentAccess.approveRequest"),
      ).toMatchObject([{ params: { requestId: "222222" } }]);
      expect(overlay.all(byClass("consent"))).toHaveLength(0);
      yield* show("111111");
      expect(overlay.text()).toContain("First");
      pending.shift();
      // Pass the first request's 1500 ms expiry so the overlay re-reads access.
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      expect(overlay.all(text("Approve"))).toHaveLength(0);
      expect(overlay.text()).toContain("no longer available");
      yield* click(label("Close request"));
      yield* show("unknown");
      expect(overlay.all(text("Approve"))).toHaveLength(0);
      expect(overlay.text()).toContain("no longer available");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("Agent Access copies CLI help without issuing a token", () =>
  Effect.gen(function* () {
    const { layer, params } = yield* fixture;
    const writeText = vi.fn(() => Promise.resolve());
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubGlobal("navigator", { clipboard: { writeText } })),
      () => Effect.sync(() => vi.unstubAllGlobals()),
    );
    yield* Effect.gen(function* () {
      const { base, toolbar, click, pageClick } = yield* mount;
      yield* toolbar("More");
      yield* click(text("Executor Browse Settings"));
      yield* pageClick(label("Agents"));

      yield* pageClick(text("Set up sq"));

      for (const word of ["Command line (sq)", '["mcp","--port","7520"]', "secret manager", "SQ_TOKEN", "stdio"]) {
        expect(base.text()).toContain(word);
      }

      expect(base.text()).not.toContain("SQ_MCP_URL");
      yield* pageClick(label("Copy MCP arguments"));
      expect(writeText).toHaveBeenCalledExactlyOnceWith('["mcp","--port","7520"]');
      expect(params("agentAccess.createHeadlessToken")).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "Settings reveals each headless credential once, copies it and keeps it off the bus and out of preferences",
  () =>
    Effect.gen(function* () {
      const { layer, workspace, params, shortcut, sent } = yield* fixture;
      const writeText = vi.fn(() => Promise.resolve());
      const setItem = vi.fn();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubGlobal("navigator", { clipboard: { writeText } });
          vi.stubGlobal("localStorage", { setItem });
        }),
        () => Effect.sync(() => vi.unstubAllGlobals()),
      );
      yield* Effect.gen(function* () {
        const { base, overlay, toolbar, click, pageClick } = yield* mount;
        const initial = [...workspace.saves];
        yield* toolbar("More");
        yield* click(text("Executor Browse Settings"));
        yield* pageClick(label("Agents"));
        expect(base.all(text("View steps"))).toHaveLength(0);
        expect(base.text()).toContain("http://127.0.0.1:7520/mcp");

        const settings = Option.getOrUndefined(
          Array.findFirst(base.model()?.tabs ?? [], (tab) => tab.active),
        );

        expect(settings?.url).toBe("about:blank#squishy-settings");
        const created = [...params("tabs.create")];
        yield* shortcut("tab1");
        expect(base.all(byClass("settings-page"))).toHaveLength(0);
        yield* toolbar("More");
        yield* click(text("Executor Browse Settings"));
        expect(base.all(byClass("settings-page"))).toHaveLength(1);
        expect(params("tabs.create")).toEqual(created);
        expect(
          Option.getOrUndefined(Array.findFirst(base.model()?.tabs ?? [], (tab) => tab.active))?.id,
        ).toBe(settings?.id);
        yield* pageClick(label("Agents"));
        yield* pageClick(text("Manage"));
        Locator.fire(base.get(label("Agent or script name")), "input", { value: "  Backup  " });
        yield* TestHost.settle;
        yield* pageClick(text("Create token"));
        expect(params("agentAccess.createHeadlessToken")).toEqual([{ name: "Backup", vaultIds: ["personal"] }]);
        expect(base.text()).toContain("won’t be shown again");
        const token = Locator.textOf(base.get(Locator.and(Locator.tag("code"), Locator.text("preview-"))));
        expect(token).toMatch(/^preview-/);
        yield* pageClick(label("Copy token"));
        expect(writeText).toHaveBeenCalledExactlyOnceWith(token);
        expect(base.get(label("Token copied")).attrs?.title).toBe("Token copied");
        yield* pageClick(label("Close Settings"));
        expect(base.text()).not.toContain(token);
        yield* shortcut("spotlight");
        Locator.fire(overlay.get(label("Spotlight search")), "input", { value: "executor browse" });
        yield* TestHost.settle;
        yield* click(Locator.attr("id", "spotlight-option-0"));
        yield* pageClick(label("Agents"));
        yield* pageClick(text("Manage"));
        expect(base.text()).toContain("Backup");
        expect(base.text()).not.toContain(token);
        expect(base.all(label("Copy token"))).toHaveLength(0);
        expect(setItem).not.toHaveBeenCalled();
        expect(workspace.saves).toEqual(initial);
        const encoded = yield* Schema.encodeEffect(Bus.pipe(Schema.Array, Schema.fromJsonString))(sent);
        expect(encoded).not.toContain(token);
        expect(params("shellStorage.savePrefs")).toEqual([]);
        yield* pageClick(label("Revoke Backup"));
        expect(base.text()).not.toContain("Backup");
        yield* pageClick(label("Close Settings"));
        yield* toolbar("More");
        yield* click(text("Browser Settings"));
        expect(params("tabs.create").at(-1)).toMatchObject({ url: "chrome://settings" });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "hosting devices update live, explicit stop is independent of boot, and UI override recovers to stock",
  () =>
    Effect.gen(function* () {
      const { layer, params, emit } = yield* fixture;
      yield* Effect.gen(function* () {
        const { base, toolbar, click, pageClick } = yield* mount;
        yield* toolbar("More");
        yield* click(text("Executor Browse Settings"));

        yield* pageClick(label("Sync"));

        const toggle = () =>
          Locator.fire(base.get(label("Sync on this device")), "click", { pointerType: "mouse" });

        toggle();
        yield* TestHost.settle;
        expect(params("hosting.setEnabled")).toEqual([{ enabled: true }]);
        expect(base.text()).toContain("Syncing");
        emit(
          Shell.Event.cases.HostingStatusChanged.make({
            status: {
              enabled: true,
              running: true,
              transportReady: true,
              localBackendRunning: true,
              mcpPort: 8101,
              nodeId: "node-host",
              irohOnline: true,
              crashes: 0,
              connectedDevices: [
                { deviceId: "laptop", role: "interactive", online: true },
                { deviceId: "runner", role: "headless", online: false },
              ],
            },
          }),
        );
        yield* TestHost.settle;

        for (const word of [
          "node-host",
          "laptop",
          "runner",
          "Online",
          "Offline",
          "Interactive",
          "Headless",
          "IndexedDB",
          "Open tabs",
        ]) {
          expect(base.text()).toContain(word);
        }

        yield* pageClick(text("All settings"));
        yield* pageClick(label("Agents"));
        yield* pageClick(text("Set up sq"));
        expect(base.text()).toContain("http://127.0.0.1:8101/mcp");
        expect(base.text()).toContain('["mcp","--port","8101"]');
        yield* pageClick(text("All settings"));
        yield* pageClick(label("Sync"));
        yield* pageClick(text("Create pairing code"));
        expect(params("hosting.pair")).toEqual([{}]);
        expect(base.text()).toContain("Expires in five minutes");
        const issued = yield* Effect.promise(() => Shell.invoke("hosting.getStatus", {}));
        expect(issued.pairingCodeId).toBeDefined();

        const inactive = { ...issued, pairingActive: false };
        delete inactive.pairingCodeId;

        for (const status of [issued, inactive]) {
          emit(Shell.Event.cases.HostingStatusChanged.make({ status }));
          yield* TestHost.settle;
          expect(Str.includes(base.text(), "Expires in five minutes")).toBe(status.pairingActive);
        }

        yield* pageClick(text("Create pairing code"));
        expect(base.text()).toContain("Expires in five minutes");
        yield* TestClock.adjust("5 minutes");
        yield* TestHost.settle;
        expect(base.text()).not.toContain("Expires in five minutes");
        toggle();
        yield* TestHost.settle;
        expect(params("hosting.stop")).toEqual([]);
        yield* pageClick(text("Pause until restart"));
        expect(params("hosting.stop")).toEqual([{}]);
        expect(base.text()).toContain("Paused");
        expect(base.text()).toContain("Sync will resume when you restart Executor Browse.");
        expect(base.all(label("Pairing code"))).toHaveLength(0);
        expect(base.text()).toContain("Local MCP remains available.");
        expect(base.text()).not.toContain("Stop Hosting");
        expect(base.text()).not.toContain("Connected Tailscale devices");
        expect(base.text()).not.toContain("iroh P2P online");
        expect(base.text()).not.toContain("laptop");
        toggle();
        yield* TestHost.settle;
        expect(params("hosting.setEnabled")).toEqual([{ enabled: true }, { enabled: false }]);
        yield* pageClick(text("All settings"));
        yield* pageClick(label("Advanced"));
        expect(base.text()).toContain("Dev Preview");
        Locator.fire(base.get(label("Built UI directory")), "input", { value: "/home/test/dist" });
        yield* TestHost.settle;
        yield* pageClick(text("Apply"));
        expect(params("shell.setUiOverride")).toEqual([{ dir: "/home/test/dist" }]);
        expect(base.text()).toContain("Custom Local Build");
        expect(base.text()).not.toContain("squishy-shell://");
        expect(base.text()).toContain("/home/test/dist");
        yield* pageClick(text("Recover Stock UI"));
        expect(params("shell.resetToStockUi")).toEqual([{}]);
        expect(base.text()).toContain("Stock Signed UI");
        expect(base.text()).not.toContain("squishy-shell://");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("preview settings can assign the sidebar’s Default Space to an identity", () =>
  Effect.gen(function* () {
    const { layer, params } = yield* fixture;

    yield* Effect.gen(function* () {
      const { base, toolbar, click, pageClick } = yield* mount;
      yield* toolbar("More");
      yield* click(text("Executor Browse Settings"));
      yield* pageClick(label("Identities"));
      Locator.fire(base.get(label("Add Space to Personal")), "change", { value: "default" });
      yield* TestHost.settle;
      expect(params("vaults.bindContext")).toEqual([{ vaultId: "personal", contextId: "default" }]);
      expect(Locator.textOf(base.get(byClass("space-pill")))).toBe("Default");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("remote sync distinguishes local, paired and reconnecting and never hosts to connect", () =>
  Effect.gen(function* () {
    const { layer, params, emit } = yield* fixture;

    yield* Effect.gen(function* () {
      const { base, toolbar, click, pageClick } = yield* mount;
      yield* toolbar("More");
      yield* click(text("Executor Browse Settings"));
      yield* pageClick(label("Sync"));
      expect(base.all(text("Off"))).toHaveLength(1);

      expect(base.text()).toContain("How do sign-ins sync?");
      expect(base.text()).toContain("no central copy");
      expect(base.text()).toContain("server administrator");
      expect(base.text()).toContain("Revoke agent access separately");
      expect(params("hosting.setEnabled")).toEqual([]);
      yield* pageClick(text("Enter pairing code"));
      expect(base.text()).toContain("sq serve --no-browser");
      expect(base.text()).toContain("sq pair");
      expect(base.text()).toContain("Only pair with a device you trust");
      const code = "sq-pair:" + Str.repeat("AbC_d-123", 8);
      Locator.fire(base.get(label("Pairing code")), "input", { value: code });
      yield* TestHost.settle;
      yield* pageClick(text("Cancel"));
      yield* pageClick(text("Enter pairing code"));
      expect(HtmlLocator.value(base.get(label("Pairing code")))).toBe("");
      Locator.fire(base.get(label("Pairing code")), "input", { value: code });
      yield* TestHost.settle;
      yield* pageClick(text("Connect and sync"));
      expect(params("hosting.connect")).toEqual([{ code }]);
      expect(params("hosting.setEnabled")).toEqual([]);
      const host = "iroh";
      expect(base.text()).toContain("Connected");
      expect(base.get(label("Disconnect paired device"))).toBeDefined();
      expect(base.text()).not.toContain(host);
      expect(base.all(label("Sync on this device"))).toHaveLength(0);
      emit(
        Shell.Event.cases.HostingStatusChanged.make({
          status: {
            enabled: false,
            running: false,
            transportReady: true,
            localBackendRunning: true,
            crashes: 0,
            connectedDevices: [],
            remoteHost: host,
            remoteOnline: false,
          },
        }),
      );
      yield* TestHost.settle;
      expect(base.text()).toContain("Reconnecting");
      expect(base.text()).toContain("Sync is paused");
      expect(base.all(text("Off"))).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a saved host replaces the pairing error while the remote worker starts", () =>
  Effect.gen(function* () {
    const { layer, emit } = yield* fixture;

    yield* Effect.gen(function* () {
      const { base, toolbar, click, pageClick } = yield* mount;
      yield* toolbar("More");
      yield* click(text("Executor Browse Settings"));
      yield* pageClick(label("Sync"));

      yield* pageClick(text("Enter pairing code"));
      const host = "node-office";
      Locator.fire(base.get(label("Pairing code")), "input", {
        value: "sq-pair:" + Str.repeat("y", 64),
      });
      yield* TestHost.settle;

      const invoke = vi
        .spyOn(Shell.getShellBridge(), "invoke")
        .mockRejectedValueOnce(new Error("paired but waiting for host worker"));

      yield* pageClick(text("Connect and sync"));
      expect(invoke.mock.calls[0]?.[0]).toBe("hosting.connect");
      invoke.mockRestore();
      expect(base.text()).toContain("paired but waiting for host worker");

      for (const remoteOnline of [false, true]) {
        emit(
          Shell.Event.cases.HostingStatusChanged.make({
            status: {
              remoteHost: host,
              remoteOnline,
              running: false,
              enabled: false,
              transportReady: true,
              crashes: 0,
              connectedDevices: [],
            },
          }),
        );
        yield* TestHost.settle;
        expect(base.text()).toContain(remoteOnline ? "Connected" : "Reconnecting");
        expect(base.text()).not.toContain("paired but waiting for host worker");
      }
    }).pipe(Effect.provide(layer));
  }),
);
