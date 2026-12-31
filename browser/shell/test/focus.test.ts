import { TestClock } from "effect/testing";
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option, PubSub, Schema, Stream, String as Str } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ActivePaneSlot, Shell } from "@squishy/shell";
import { Bus } from "../src/bus.ts";
import { Overlay } from "../src/overlay.ts";
import { ShellApp } from "../src/app.ts";
import { SpaceChange } from "../src/panel-message.ts";
import { Msg } from "../src/model.ts";
import { defaults, type WorkspaceSnapshot } from "../src/workspace.ts";
import {
  askToLeave,
  type Call,
  contexts,
  memoryBus,
  memoryWorkspace,
  type NativeStubs,
  recordingBridge,
  starterSpaces,
} from "./support.ts";

const props = {
  viewport: { width: 1280, height: 900 },
  origin: "http://shell.test",
  native: true,
  bus: "test-bus",
};

const native: NativeStubs = {
  "shell.focusLayer": () => undefined,
  "window.setTrafficLights": () => undefined,
  "window.setVibrancy": () => undefined,
};

const label = (name: string) => Locator.attr("aria-label", name);

const open = (url: string, contextId: string, active = true) =>
  Effect.promise(() => Shell.invoke("tabs.create", { url, contextId, active }));

const services = <A>(bus: Layer.Layer<A>, workspace = memoryWorkspace()) =>
  Layer.mergeAll(Shell.layer, workspace.layer, bus, TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

const methods = (calls: ReadonlyArray<Call>) => Array.map(calls, (call) => call.method);

const paramsOf = (calls: ReadonlyArray<Call>, method: string) =>
  Array.map(
    Array.filter(calls, (call) => call.method === method),
    (call) => call.params,
  );

const key = (name: string) => ({ key: name, alt: false, ctrl: false, meta: false, shift: false });

it.live("⌘T targets the overlay during creation and keeps its editor after activation", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const editor = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const before = calls.length;
      emit(Shell.Event.cases.Accelerator.make({ id: "newTab", accelerator: "CmdOrCtrl+T" }));
      yield* TestHost.settle;
      expect(paramsOf(calls.slice(before), "tabs.create")).toEqual([
        { url: "about:blank", contextId: contexts.work, active: true, focus: false, focusTarget: "overlay" },
      ]);
      expect(paramsOf(calls.slice(before), "shell.focusLayer")).toEqual([]);
      expect(root.model()?.omnibox).toMatchObject({ kind: "editing", initialText: "" });
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-focus"]).toBe("");
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-full-window"]).toBeUndefined();
      expect(
        editor.get(Locator.and(Locator.tag("malleable-overlay"), Locator.className("omnibox-card"))).attrs
          ?.open,
      ).toBe("");
      expect(editor.model()?.omnibox).toMatchObject({ open: true, draft: "" });
      const closing = calls.length;
      emit(Shell.Event.cases.Accelerator.make({ id: "closeTab", accelerator: "CmdOrCtrl+W" }));
      yield* TestHost.settle;
      expect(editor.model()?.omnibox.open).toBe(false);
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-focus"]).toBeUndefined();
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-full-window"]).toBeUndefined();
      expect(paramsOf(calls.slice(closing), "autocomplete.stop")).toEqual([{}]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("leaving the omnibox with Escape or Enter hands keyboard focus back to the active page", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const editor = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const address = root.get(label("Address and search bar"));

      Locator.fire(address, "click");
      yield* TestHost.settle;
      const escaped = calls.length;
      Locator.fire(editor.get(label("Address and search bar")), "keydown", key("Escape"));
      yield* TestHost.settle;
      expect(root.model()?.omnibox.kind).toBe("idle");
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-focus"]).toBeUndefined();
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["overlay-full-window"]).toBeUndefined();
      expect(paramsOf(calls.slice(escaped), "autocomplete.stop")).toEqual([{}]);
      expect(paramsOf(calls.slice(escaped), "tabs.focus")).toEqual([{ tabId: work.id }]);

      Locator.fire(address, "click");
      yield* TestHost.settle;
      Locator.fire(editor.get(label("Address and search bar")), "input", {
        value: "example.org",
        inputType: "insertText",
        selectionStart: 11,
        selectionEnd: 11,
      });
      yield* TestHost.settle;
      const submitted = calls.length;
      Locator.fire(editor.get(label("Address and search bar")), "keydown", key("Enter"));
      yield* TestHost.settle;
      expect(paramsOf(calls.slice(submitted), "tabs.navigate")).toEqual([
        { tabId: work.id, url: "https://example.org" },
      ]);
      expect(paramsOf(calls.slice(submitted), "tabs.focus")).toEqual([{ tabId: work.id }]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("a tab snapshot from the host replaces the tab list without asking the host again", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge(native);
    yield* install;
    const { layer, sent } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    const news = yield* open("https://news.example/", contexts.personal, false);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const before = calls.length;

      // The host switches tabs on its own, as a click in a page or a native shortcut would.
      for (const tabId of [news.id, work.id, news.id]) {
        yield* Effect.promise(() => Shell.getShellBridge().invoke("tabs.focus", { tabId }));
        yield* TestHost.settle;
      }

      const active = root.get(Locator.and(Locator.className("tab-row"), Locator.className("active")));
      expect(Locator.textOf(active)).toContain("https://news.example/");
      // Only the three focus calls reach the host: no tab list, extensions, downloads or media refetch.
      expect(methods(calls.slice(before))).toEqual(["tabs.focus", "tabs.focus", "tabs.focus"]);
      expect(sent.at(-1)?._tag).toBe("Stage");
      expect(sent.at(-1)).toMatchObject({ contextId: contexts.personal });
      expect(sent.at(-2)?._tag).toBe("Tabs");
      expect(sent.at(-2)).toMatchObject({
        tabs: [
          { id: work.id, active: false },
          { id: news.id, active: true },
        ],
      });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("dragging a tab onto another reorders the strip, across spaces too", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const first = yield* open("https://first.example/", contexts.work);
    const second = yield* open("https://second.example/", contexts.work, false);
    const third = yield* open("https://third.example/", contexts.work, false);
    const other = yield* open("https://other.example/", contexts.personal, false);
    const drag = "application/x-malleable-tab";

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;

      const row = (title: string) =>
        Option.getOrThrow(
          Array.findFirst(root.all(Locator.className("tab-row")), (node) =>
            Str.includes(title)(Locator.textOf(node)),
          ),
        );

      const dropOn = (title: string, tabId: string, y: number) =>
        Locator.fire(row(title), "drop", {
          data: { [drag]: tabId },
          files: [],
          x: 10,
          y,
          width: 200,
          height: 30,
        });

      const order = Effect.map(
        Effect.promise(() => Shell.invoke("tabs.list", {})),
        (tabs) => Array.map(tabs, (tab) => tab.id),
      );

      // The third tab dropped on the top half of the first lands before it.
      Locator.fire(row(first.url), "dragover", { x: 10, y: 5, width: 200, height: 30 });
      yield* TestHost.settle;
      expect(row(first.url).attrs?.["data-insert"]).toBe("before");
      dropOn("https://first.example/", third.id, 5);
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.move")).toEqual([{ tabId: third.id, index: 0 }]);
      const beforeFirst = yield* order;
      expect(beforeFirst).toEqual([third.id, first.id, second.id, other.id]);
      expect(row(first.url).attrs?.["data-insert"]).toBeUndefined();

      // The third tab dropped on the bottom half of the second lands after it.
      dropOn("https://second.example/", third.id, 25);
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.move").at(-1)).toEqual({ tabId: third.id, index: 2 });
      const afterSecond = yield* order;
      expect(afterSecond).toEqual([first.id, second.id, third.id, other.id]);

      // A tab from another space joins the target's space, then takes its place.
      dropOn("https://first.example/", other.id, 5);
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.moveToContext")).toEqual([{ tabId: other.id, contextId: contexts.work }]);
      expect(paramsOf(calls, "tabs.move").at(-1)).toEqual({ tabId: other.id, index: 0 });
      const acrossSpaces = yield* order;
      expect(acrossSpaces).toEqual([other.id, first.id, second.id, third.id]);

      yield* Effect.promise(() => Shell.invoke("tabs.setPinned", { tabId: other.id, pinned: true }));
      yield* TestHost.settle;
      dropOn(first.url, other.id, 25);
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.move")).toHaveLength(3);
      const afterPinnedDrop = yield* order;
      expect(afterPinnedDrop).toEqual(acrossSpaces);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("native fullscreen drops the room kept for the traffic lights", () =>
  Effect.gen(function* () {
    const { emit, install, calls } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);

    const state = (fullscreen: boolean) =>
      Shell.Event.cases.WindowStateChanged.make({
        state: {
          bounds: { x: 0, y: 0, width: 1280, height: 900 },
          fullscreen,
          focused: true,
          maximized: false,
          displays: [],
          theme: "dark",
          accentColor: "#0a6cff",
        },
      });

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      const shell = () => root.get(Locator.tag("main"));
      yield* TestHost.settle;
      expect(shell().attrs?.class).not.toContain("fullscreen");
      expect(paramsOf(calls, "window.setTrafficLights").at(-1)).toEqual({ x: 14, y: 13, visible: true });
      emit(state(true));
      yield* TestHost.settle;
      expect(shell().attrs?.class).toContain("fullscreen");
      expect(paramsOf(calls, "window.setTrafficLights").at(-1)).toEqual({ x: 14, y: 13, visible: false });
      emit(state(false));
      yield* TestHost.settle;
      expect(shell().attrs?.class).not.toContain("fullscreen");
      expect(paramsOf(calls, "window.setTrafficLights").at(-1)).toEqual({ x: 14, y: 13, visible: true });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("the sidebar alone selects immediately and rolls back after 300 ms or conflicting activation", () =>
  Effect.gen(function* () {
    const { emit, install, calls } = recordingBridge({ ...native, "tabs.focus": () => undefined });
    yield* install;
    const { layer } = yield* memoryBus;
    const first = yield* open("https://one.example/", contexts.work);
    const second = yield* open("https://two.example/", contexts.work, false);
    const other = yield* open("https://other.example/", contexts.work, false);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const click = () => Locator.fire(root.get(Locator.attr("title", second.url)), "click");

      const selected = () =>
        Locator.textOf(root.get(Locator.and(Locator.className("tab-row"), Locator.className("active"))));

      const request = Option.some({ id: second.id, from: Option.some(first.id) });
      const { host } = yield* TestHost.TestHost;
      const frames: string[] = [];
      const stop = host.onCommit(() => frames.push(selected()));
      click();
      expect(root.model()?.selecting).toEqual(request);
      yield* TestHost.settle;
      stop();
      expect(frames[0]).toContain(second.url);
      expect(selected()).toContain(second.url);
      expect(Option.getOrUndefined(Array.findFirst(root.model()?.tabs ?? [], (tab) => tab.active))?.id).toBe(
        first.id,
      );
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.focus")).toEqual([{ tabId: second.id }]);
      yield* TestClock.adjust("299 millis");
      expect(root.model()?.selecting).toEqual(request);
      yield* TestClock.adjust("1 millis");
      yield* TestHost.settle;
      expect(root.model()?.selecting).toEqual(Option.none());
      expect(selected()).toContain(first.url);
      click();
      yield* TestHost.settle;
      emit(
        Shell.Event.cases.TabsChanged.make({
          tabs: [{ ...first, active: false }, second, { ...other, active: true }],
        }),
      );
      yield* TestHost.settle;
      expect(root.model()?.selecting).toEqual(Option.none());
      expect(selected()).toContain(other.url);
      click();
      yield* TestHost.settle;
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [{ ...other, active: true }] }));
      yield* TestHost.settle;
      expect(root.model()?.selecting).toEqual(Option.none());
      expect(selected()).toContain(other.url);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("closing either side of Split Right restores the native active pane", () =>
  Effect.gen(function* () {
    const { install, emit } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const overlay = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const slot = () => root.get(Locator.tag("malleable-layout")).attrs?.["active-pane"];
      const initial = slot();
      const slotValue = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ActivePaneSlot))(initial);
      expect(slotValue).toEqual({
        insets: { left: 220, top: 40, right: 0, bottom: 0 },
        hideOnBlank: true,
        cornerRadius: 0,
        shadow: false,
        visible: true,
      });

      const split = Effect.gen(function* () {
        Locator.fire(root.get(Locator.className("tab-row")), "contextmenu", { x: 52, y: 88 });
        yield* TestHost.settle;
        Locator.fire(overlay.get(Locator.text("Split Right", { exact: true })), "click");
        yield* TestHost.settle;
        expect(slot()).toBeUndefined();
        expect(root.all(Locator.tag("malleable-pane"))).toHaveLength(2);
      });

      yield* split;
      const divider = () => root.get(label("Resize split"));
      Locator.fire(divider(), "pointerdown", { button: 0, pointerId: 3, x: 750 });
      yield* TestHost.settle;
      Locator.fire(divider(), "pointermove", { pointerId: 3, x: 487 });
      yield* TestHost.settle;
      expect(root.model()?.split?.ratio).toBe(0.25);
      expect(root.all(Locator.tag("malleable-pane"))[0].attrs?.style).toContain("width:263px");
      Locator.fire(divider(), "pointerup", { pointerId: 3 });
      yield* TestHost.settle;
      emit(Shell.Event.cases.Accelerator.make({ id: "closeTab", accelerator: "CmdOrCtrl+W" }));
      yield* TestHost.settle;
      expect(slot()).toEqual(initial);
      expect(root.all(Locator.tag("malleable-pane"))).toHaveLength(0);
      yield* split;
      Locator.fire(root.all(Locator.className("close"))[0], "click");
      yield* TestHost.settle;
      expect(slot()).toEqual(initial);
      expect(root.all(Locator.tag("malleable-pane"))).toHaveLength(0);
    }).pipe(Effect.provide(services(layer)));
  }),
);

const saved: WorkspaceSnapshot = {
  ...defaults,
  spaces: starterSpaces,
  activeSpaceId: contexts.personal,
  theme: "dark",
  updatedAt: 1,
};

it.live("a window without tabs ignores a deleted Space and accepts a peer resize during a click", () =>
  Effect.gen(function* () {
    yield* recordingBridge(native).install;
    const { layer } = yield* memoryBus;
    const initial = { ...saved, spaces: [], sidebarWidth: 300 };
    const workspace = memoryWorkspace(initial);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(root.model()?.activeSpaceId).toBe("default");
      root.send(Msg.StartSidebar({ pointerId: 7, offset: 3 }));
      yield* TestHost.settle;
      root.send(Msg.PreferencesChanged({ preferences: { ...initial, sidebarWidth: 220 } }));
      yield* TestHost.settle;
      expect(root.model()?.sidebarWidth).toBe(300);
      root.send(Msg.EndSidebar({ pointerId: 7 }));
      yield* TestHost.settle;
      expect(root.model()?.sidebarWidth).toBe(220);
      expect(workspace.saves).toEqual([initial]);
    }).pipe(Effect.provide(services(layer, workspace)));
  }),
);

it.live("a peer's preferences sync without changing this window's restored tab or Space", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const changes = yield* PubSub.unbounded<WorkspaceSnapshot>();
    const workspace = memoryWorkspace(saved, Stream.fromPubSub(changes));
    const work = yield* open("https://work.example/", contexts.work);
    const start = calls.length;

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(root.model()).toMatchObject({ theme: "dark", activeSpaceId: contexts.work, tabs: [work] });
      expect(root.get(Locator.tag("main")).attrs?.class).not.toContain("dark");
      const peer: WorkspaceSnapshot = { ...saved, sidebarWidth: 295, theme: "light", updatedAt: 2 };
      workspace.saves.push(peer);
      yield* PubSub.publish(changes, peer);
      yield* TestHost.settle;
      expect(root.model()).toMatchObject({
        theme: "light",
        sidebarWidth: 295,
        activeSpaceId: contexts.work,
        tabs: [work],
      });
      expect(root.get(Locator.tag("main")).attrs?.class).not.toContain("light");
      expect(workspace.saves).toEqual([saved, peer]);
      root.send(Msg.ToggleSidebar());
      yield* TestHost.settle;
      expect(workspace.latest()).toEqual({ ...peer, sidebarCollapsed: true, updatedAt: expect.any(Number) });
      expect(Array.filter(methods(calls.slice(start)), (method) => Str.startsWith("tabs.")(method))).toEqual([
        "tabs.list",
      ]);
    }).pipe(Effect.provide(services(layer, workspace)));
  }),
);

it.live("Incognito stays on the default Space and never reads or writes shared preferences", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge({
      ...native,
      "window.getState": () => ({
        bounds: { x: 0, y: 0, width: 1280, height: 900 },
        fullscreen: false,
        incognito: true,
        focused: true,
        maximized: false,
        displays: [],
        theme: "dark",
        accentColor: "#0a6cff",
      }),
    });

    yield* install;
    yield* open("chrome://newtab/", "default");
    const { layer } = yield* memoryBus;
    const workspace = memoryWorkspace(saved);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      root.send(Msg.SelectSpace({ contextId: contexts.work }));
      root.send(Msg.ToggleSidebar());
      yield* TestHost.settle;
      expect(root.model()).toMatchObject({
        preferences: "private",
        theme: "system",
        activeSpaceId: "default",
        spaces: [],
        sidebarCollapsed: true,
      });
      expect(methods(calls)).not.toContain("browserImport.list");
      expect(workspace.loads()).toBe(0);
      expect(workspace.saves).toEqual([saved]);
    }).pipe(Effect.provide(services(layer, workspace)));
  }),
);

it.live("Split Right waits for both live tabs when the duplicate reply arrives first", () =>
  Effect.gen(function* () {
    const { install, calls, emit } = recordingBridge({
      ...native,
      "tabs.duplicate": () => ({ tabId: "copy" }),
      "tabs.focus": () => undefined,
    });

    yield* install;
    const { bus, layer } = yield* memoryBus;
    const source = yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      yield* bus.post(Bus.cases.SplitRight.make({ tabId: source.id }));
      yield* TestHost.settle;
      const panes = () => root.all(Locator.tag("malleable-pane"));
      expect(panes()).toHaveLength(0);
      expect(root.model()?.pendingSplit).toEqual({ source: source.id, tabId: "copy" });
      const copy = { ...source, id: "copy", active: false };
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [source, copy] }));
      yield* TestHost.settle;
      expect(Array.map(panes(), (pane) => pane.attrs?.tab)).toEqual([source.id, "copy"]);
      expect(paramsOf(calls, "tabs.focus")).toEqual([{ tabId: "copy" }]);
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [source] }));
      yield* TestHost.settle;
      expect(panes()).toHaveLength(0);
      expect(root.get(Locator.tag("malleable-layout")).attrs?.["active-pane"]).toBeDefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("two windows with stale models merge Space and extension edits in storage", () =>
  Effect.gen(function* () {
    const { install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    // Delay peer broadcasts so neither window can rely on seeing the other edit first.
    const workspace = memoryWorkspace(saved);
    yield* Effect.gen(function* () {
      const left = yield* TestHost.mount(ShellApp, props);
      const right = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;

      const change = (change: typeof Bus.cases.ChangeSpace.Type.change) =>
        Msg.Received({ message: Bus.cases.ChangeSpace.make({ change }) });

      const pin = (extensionId: string, pinned: boolean) =>
        Msg.Received({ message: Bus.cases.SetExtensionPin.make({ extensionId, pinned }) });

      left.send(change(SpaceChange.cases.CreateSpace.make({ id: "lab", label: "Lab" })));
      right.send(change(SpaceChange.cases.CreateSpace.make({ id: "studio", label: "Studio" })));
      yield* TestHost.settle;
      expect(workspace.latest()?.spaces).toHaveLength(4);

      left.send(change(SpaceChange.cases.RenameSpace.make({ id: contexts.work, label: "Office" })));
      right.send(change(SpaceChange.cases.RecolorSpace.make({ id: contexts.work, color: "#123456" })));
      yield* TestHost.settle;
      left.send(pin("reader", true));
      right.send(pin("notes", false));
      yield* TestHost.settle;
      const latest = workspace.latest();
      expect(latest?.pinnedExtensions).toEqual({ reader: true, notes: false });
      expect(latest?.spaces).toContainEqual({ id: contexts.work, label: "Office", color: "#123456" });
      expect(latest?.localSpaceIds).toEqual(expect.arrayContaining(["lab", "studio", contexts.work]));

      left.send(change(SpaceChange.cases.DeleteSpace.make({ id: "lab" })));
      yield* TestHost.settle;
      right.send(change(SpaceChange.cases.RenameSpace.make({ id: "lab", label: "Obsolete" })));
      yield* TestHost.settle;
      expect(right.model()?.spaces).toEqual(workspace.latest()?.spaces);
      expect(right.model()?.spaces).not.toContainEqual(expect.objectContaining({ id: "lab" }));
      expect(right.model()?.spaces).toContainEqual({ id: "studio", label: "Studio" });
      expect(right.model()?.pinnedExtensions).toEqual({ reader: true, notes: false });
    }).pipe(Effect.provide(services(layer, workspace)));
  }),
);

it.live("beforeunload restores a split on Stay and a later Leave removes the tab", () =>
  Effect.gen(function* () {
    const { install, emit } = recordingBridge({ ...native, "tabs.close": () => undefined });
    yield* install;
    const { layer } = yield* memoryBus;
    const first = yield* open("https://left.test/", contexts.work);
    const second = yield* open("https://right.test/", contexts.work, false);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      root.send(Msg.Received({ message: Bus.cases.SplitRight.make({ tabId: second.id }) }));
      yield* TestHost.settle;
      root.send(Msg.ResizeSplit({ ratio: 0.35 }));
      root.send(Msg.Shortcut({ id: "closeTab" }));
      yield* TestHost.settle;
      emit(askToLeave(second.id));
      yield* TestHost.settle;
      expect(root.model()?.closing).toEqual([]);
      expect(root.model()?.split).toEqual({ primaryTabId: first.id, secondaryTabId: second.id, ratio: 0.35 });
      expect(root.all(Locator.tag("malleable-pane"))).toHaveLength(2);
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [first] }));
      yield* TestHost.settle;
      expect(root.model()?.split).toBeNull();
      expect(root.model()?.tabs).toEqual([first]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("rapid closing sends one request per tab and never brings a leaving tab back", () =>
  Effect.gen(function* () {
    // As Chromium does for pages with unload handlers: it answers, and the tab goes later.
    const { calls, emit, install } = recordingBridge({ ...native, "tabs.close": () => undefined });
    yield* install;
    const { layer } = yield* memoryBus;
    const tabs = yield* Effect.forEach([0, 1, 2, 3], (n) => open("https://" + n + ".test/", "default", n === 0));
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const rows = () => Array.map(root.all(Locator.className("tab-main")), (row) => row.attrs?.title);

      for (const _ of [0, 1]) {
        root.send(Msg.Shortcut({ id: "closeTab" }));
        yield* TestHost.settle;
      }

      root.send(Msg.CloseTab({ tabId: tabs[0].id }));
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.close")).toEqual([
        { tabId: tabs[0].id, nextTabId: tabs[1].id },
        { tabId: tabs[1].id, nextTabId: tabs[2].id },
      ]);
      expect(rows()).toEqual([tabs[2].url, tabs[3].url]);

      emit(Shell.Event.cases.TabsChanged.make({ tabs: [{ ...tabs[2], active: true }, tabs[3]] }));
      yield* TestHost.settle;
      expect(root.model()?.closing).toEqual([]);
      expect(root.model()?.unloading).toEqual([]);
      expect(rows()).toEqual([tabs[2].url, tabs[3].url]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("a tab that never leaves comes back and can be closed again", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge({ ...native, "tabs.close": () => undefined });
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://stays.test/", "default");
    const tab = yield* open("https://slow.test/", "default");
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      root.send(Msg.CloseTab({ tabId: tab.id }));
      yield* TestHost.settle;
      expect(root.all(Locator.className("tab-row"))).toHaveLength(1);
      yield* TestClock.adjust("2 seconds");
      yield* TestHost.settle;
      expect(root.all(Locator.className("tab-row"))).toHaveLength(2);
      root.send(Msg.CloseTab({ tabId: tab.id }));
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.close")).toHaveLength(2);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("a tab that has already gone counts as closed, and a close that really fails is reported", () =>
  Effect.gen(function* () {
    const live = new Map<string, Shell.Tab>();

    const act = ({ tabId, nextTabId }: { readonly tabId: string; readonly nextTabId?: string | undefined }) => {
      const missing = Array.findFirst([tabId, nextTabId], (id) => id !== undefined && !live.has(id));

      return Option.isSome(missing)
        ? Promise.reject(new Error("No tab " + missing.value))
        : Promise.reject(new Error("The tab is busy"));
    };

    const { calls, emit, install } = recordingBridge({
      ...native,
      "tabs.list": () => Array.fromIterable(live.values()),
      "tabs.focus": act,
      "tabs.close": (params) =>
        params.tabId === "busy" || !live.has(params.tabId) || (params.nextTabId && !live.has(params.nextTabId))
          ? act(params)
          : void live.delete(params.tabId),
    });

    yield* install;
    const { layer } = yield* memoryBus;

    const page = yield* open("https://page.test/", "default");

    for (const [index, id] of ["first", "next", "gone", "busy"].entries()) {
      live.set(id, { ...page, id, index, title: id, active: index === 0 });
    }

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const errors = () => root.all(Locator.text(" failed: "));

      // The strip hasn't told the shell yet that these two have gone.
      live.delete("gone");
      live.delete("next");
      root.send(Msg.CloseTab({ tabId: "gone" }));
      root.send(Msg.Focus({ tabId: "gone" }));
      yield* TestHost.settle;
      expect(errors()).toHaveLength(0);

      root.send(Msg.CloseTab({ tabId: "first" }));
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.close").slice(1)).toEqual([
        { tabId: "first", nextTabId: "next" },
        { tabId: "first" },
      ]);
      expect(live.has("first")).toBe(false);
      expect(errors()).toHaveLength(0);

      emit(Shell.Event.cases.TabsChanged.make({ tabs: Array.fromIterable(live.values()) }));
      yield* TestHost.settle;
      root.send(Msg.CloseTab({ tabId: "busy" }));
      yield* TestHost.settle;
      expect(errors().length).toBeGreaterThan(0);
      expect(root.all(Locator.className("tab-row"))).toHaveLength(1);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("moving a tab that is closing or has gone does nothing, and a move that really fails is reported", () =>
  Effect.gen(function* () {
    const live = new Set<string>();

    const refuse = ({ tabId }: { readonly tabId: string }) =>
      Promise.reject(new Error(live.has(tabId) ? "The tab could not be moved" : "No tab " + tabId));

    const { calls, install } = recordingBridge({
      ...native,
      "tabs.close": () => undefined,
      "tabs.move": refuse,
      "tabs.moveToContext": refuse,
      "tabs.list": (): readonly Shell.Tab[] => Array.filter(tabs, (tab) => live.has(tab.id)),
    });

    yield* install;
    const { layer } = yield* memoryBus;

    const tabs: readonly Shell.Tab[] = [
      yield* open("https://a.test/", "default"),
      yield* open("https://b.test/", "default", false),
      yield* open("https://c.test/", "default", false),
      yield* open("https://work.test/", contexts.work, false),
    ];

    const [a, b, c, work] = Array.map(tabs, (tab) => {
      live.add(tab.id);

      return tab.id;
    });

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;

      const move = (tabId: string) =>
        Effect.gen(function* () {
          root.send(Msg.Reorder({ tabId, target: a, after: false }));
          root.send(Msg.Reorder({ tabId, target: work, after: false }));
          root.send(Msg.MoveTab({ tabId, contextId: contexts.work }));
          yield* TestHost.settle;
        });

      const sent = () => [...paramsOf(calls, "tabs.move"), ...paramsOf(calls, "tabs.moveToContext")].length;
      const errors = () => root.all(Locator.text(" failed: "));

      // Moving a tab to another Space reopens its page there, which would undo the close.
      root.send(Msg.CloseTab({ tabId: b }));
      yield* move(b);
      expect(sent()).toBe(0);

      live.delete(c);
      yield* move(c);
      expect(sent()).toBe(3);
      expect(errors()).toHaveLength(0);

      live.add(c);
      yield* move(c);
      expect(errors().length).toBeGreaterThan(0);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("Stay cancels an optimistic switch to another Space", () =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<void>();
    const { install, emit } = recordingBridge({ ...native, "tabs.close": () => pending.promise });
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://home.test/", "default");
    const work = yield* open("https://work.test/", contexts.work);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      root.send(Msg.Shortcut({ id: "closeTab" }));
      yield* TestHost.settle;
      expect(root.model()?.activeSpaceId).toBe("default");
      expect(root.model()?.closing).toEqual([work.id]);
      pending.resolve();
      yield* TestHost.settle;
      emit(askToLeave(work.id));
      yield* TestHost.settle;
      expect(root.model()?.activeSpaceId).toBe(contexts.work);
      expect(root.model()?.closing).toEqual([]);
      expect(root.model()?.closingTarget).toBeUndefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);
