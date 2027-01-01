import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option, Result, Schema } from "effect";
import { HtmlScene, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Bus } from "../src/bus.ts";
import { agentTabMime, tabMime } from "../src/layouts.ts";
import { type Model, Msg } from "../src/model.ts";
import { Overlay, OverlayMsg } from "../src/overlay.ts";
import { spotlightEntries } from "../src/spotlight.ts";
import { tabSearch } from "../src/tab-search.ts";
import { contexts, memoryBus, memoryWorkspace, recordingBridge } from "./support.ts";

const props = { viewport: { width: 1280, height: 800 }, origin: "squishy-shell://app", native: true };

const overlay = { ...props, standalone: true };

const services = <A>(bus: Layer.Layer<A>) =>
  Layer.mergeAll(
    Shell.layer,
    memoryWorkspace().layer,
    bus,
    TestGlobalEvents.layer,
    TestHtmlHost.layer(),
  ).pipe(Layer.provideMerge(TestHost.layer()));

const page = (index: number): Shell.Tab => ({
  id: String(index),
  index,
  windowId: "w",
  contextId: "default",
  url: "https://example.test/" + index,
  title: "Document " + index,
  active: index === 0,
  loading: false,
  loadProgress: 1,
  audible: false,
  muted: false,
  pinned: false,
  discarded: false,
  crashed: false,
  canGoBack: false,
  canGoForward: false,
  zoomFactor: 1,
  sslState: "secure",
  lastActiveAt: 0,
});

const strip = Array.makeBy(64, page);

const activated = (index: number) =>
  Array.map(strip, (tab) => ({ ...tab, active: tab.id === String(index) }));

it("search names internal pages consistently before and after closing them", () => {
  const tabs = Array.map(
    ["about:blank", "about:blank#squishy-settings", "about:blank#notes-1"],
    (url, i) => ({
      ...page(i),
      title: url,
      url,
    }),
  );

  const closed = Array.map(tabs, ({ id, url, title }) => ({ sessionId: id, url, title, closedAt: 0 }));
  const sources = { tabs, closed, spaces: [], extensions: [], bookmarks: [], history: [], suggestions: [] };

  for (const [id, label] of [
    ["0", "New Tab"],
    ["1", "Executor Browse Settings"],
  ]) {
    const results = tabSearch(label, tabs, closed, []);
    expect(results.keys).toEqual(["open:" + id, "closed:" + id]);
    expect(results.at(0)).toMatchObject({ label, detail: "Default" });
    expect(results.at(1)).toMatchObject({ label, detail: "", action: { sessionId: id } });
    const entries = spotlightEntries(label, sources);
    expect(entries).toContainEqual(expect.objectContaining({ key: "tab:" + id, label, detail: "Default" }));
    expect(entries).toContainEqual(expect.objectContaining({ key: "closed:" + id, label, detail: "" }));
  }

  expect(tabSearch("notes", tabs, closed, []).at(1).label).toBe("about:blank#notes-1");
  const url = tabs[1].url;
  const results = spotlightEntries("settings", {
    ...sources,
    history: [{ url, title: url, lastVisitTime: 0, visitCount: 1 }],
    suggestions: [{ destinationUrl: url, contents: url, description: url, type: "history", relevance: 1 }],
  });
  for (const entry of results) {
    expect(entry.label + entry.detail).not.toContain(url);
  }
});

it("unfiltered Tab Search only prepares details and actions for requested rows", () => {
  const visited = new Set<number>();

  const tabs = Array.makeBy(5_000, (index) => ({
    ...page(index),
    get title() {
      visited.add(index);

      return "Document " + index;
    },
  }));

  const results = tabSearch("", tabs, [], []);
  expect(visited.size).toBe(0);
  expect(results.at(4999)).toMatchObject({
    label: "Document 4999",
    detail: "Default · example.test/4999",
    action: { tabId: "4999" },
  });
  expect(visited).toEqual(new Set([4999]));
});

it("a new overlay asks for the strip before the initial query without accepting a fake empty strip", () => {
  const model = ShellApp.init(props).model;
  const hello = Msg.Received({ message: Bus.cases.Hello.make({}) });

  const before = ShellApp.update(model, hello, props);
  const loaded = ShellApp.update(before.model, Msg.InitialTabs({ tabs: strip }), props);

  const post = expect.objectContaining({
    name: "shell/Post",
    args: { message: Bus.cases.Tabs.make({ tabs: strip, revision: 0 }) },
  });

  const stripMessage = Schema.is(Schema.Struct({ message: Bus.cases.Tabs }));
  expect(Array.some(before.commands, (command) => "args" in command && stripMessage(command.args))).toBe(
    false,
  );

  const noSpaces = expect.objectContaining({
    name: "shell/Post",
    args: { message: Bus.cases.Spaces.make({ spaces: [] }) },
  });

  expect(before.commands).toContainEqual(noSpaces);
  const incognito = ShellApp.update(loaded.model, Msg.StartWorkspace({ incognito: true }), props);
  expect(ShellApp.update(incognito.model, hello, props).commands).toContainEqual(noSpaces);
  expect(loaded.commands).toContainEqual(post);
  expect(ShellApp.update(loaded.model, hello, props).commands).toContainEqual(post);
});

it.effect("both layers receive the latest tab metadata without broadcasting the entire strip", () =>
  Effect.gen(function* () {
    const { emit, install } = recordingBridge({ "tabs.list": () => strip });
    yield* install;
    const { sent, layer } = yield* memoryBus;

    yield* Effect.gen(function* () {
      const editor = yield* TestHost.mount(Overlay, overlay);
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      emit(Shell.Event.cases.TabsChanged.make({ tabs: strip, revision: 7 }));
      yield* TestHost.settle;
      const before = sent.length;

      for (const index of [1, 8, 42, 0]) {
        const tab = { ...page(index), title: "Updated " + index, audible: true };
        emit(Shell.Event.cases.TabUpdated.make({ tab, revision: 7 }));
      }

      yield* TestHost.settle;
      expect(shell.model()?.tabs?.[42].title).toBe("Updated 42");
      expect(editor.model()?.tabs?.[42].title).toBe("Updated 42");
      expect(shell.get(Locator.attr("aria-current", "page")).attrs?.title).toBe(page(0).url);
      expect(editor.model()?.tabs?.[0].title).toBe("Updated 0");
      expect(Array.filter(sent.slice(before), Bus.guards.Tabs)).toHaveLength(0);

      const opened = [...activated(64), { ...page(64), active: true }];
      const pinned = opened.with(2, { ...page(2), pinned: true });

      yield* Effect.forEach(
        [opened, pinned, strip],
        (tabs, index) =>
          Effect.gen(function* () {
            const revision = 8 + index;
            emit(Shell.Event.cases.TabsChanged.make({ tabs, revision }));
            yield* TestHost.settle;
            expect(shell.model()?.tabs).toEqual(tabs);
            expect(editor.model()?.tabs).toEqual(tabs);
            expect(editor.model()?.tabsRevision).toBe(revision);
          }),
        { concurrency: 1 },
      );

      expect(Array.filter(sent.slice(before), Bus.guards.Tabs)).toHaveLength(0);
      const inWork = strip.with(0, { ...page(0), contextId: "work" });
      emit(Shell.Event.cases.TabsChanged.make({ tabs: inWork, revision: 11 }));
      yield* TestHost.settle;
      expect(sent.slice(-2)).toEqual([
        Bus.cases.Tabs.make({ tabs: inWork, revision: 11 }),
        expect.objectContaining({ contextId: "work" }),
      ]);
      expect(editor.model()?.activeSpaceId).toBe("work");
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("Spotlight follows temporary Spaces as their tabs open and close before sync", () =>
  Effect.gen(function* () {
    const { emit, install } = recordingBridge({ "tabs.list": () => [page(0)] });
    yield* install;
    const { bus, layer } = yield* memoryBus;

    yield* Effect.gen(function* () {
      const editor = yield* TestHost.mount(Overlay, overlay);
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      emit(Shell.Event.cases.Accelerator.make({ id: "spotlight", accelerator: "CmdOrCtrl+K" }));
      yield* TestHost.settle;
      const temporary = { ...page(1), contextId: "future-space" };
      const option = Locator.and(Locator.tag("b"), Locator.text("Future space", { exact: true }));
      const button = Locator.attr("aria-label", "Future space");
      expect(editor.all(option)).toHaveLength(0);
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [page(0), temporary], revision: 1 }));
      yield* TestHost.settle;
      expect(shell.all(button)).toHaveLength(1);
      expect(editor.all(option)).toHaveLength(1);
      // Incognito has no Space picker, even with open tabs.
      yield* bus.post(Bus.cases.Spaces.make({ spaces: [] }));
      yield* TestHost.settle;
      expect(editor.all(option)).toHaveLength(0);
      yield* bus.post(Bus.cases.Hello.make({}));
      yield* TestHost.settle;
      expect(editor.all(option)).toHaveLength(1);
      emit(Shell.Event.cases.TabsChanged.make({ tabs: [page(0)], revision: 2 }));
      yield* TestHost.settle;
      expect(shell.all(button)).toHaveLength(0);
      expect(editor.all(option)).toHaveLength(0);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it("a delayed copy of the current strip cannot roll back a newer navigation in the overlay", () => {
  const initial = Overlay.init(overlay).model;
  const old = page(0);
  const updated = { ...old, title: "Latest", url: "https://latest.example/" };
  const tabs = [old];
  const snapshot = { tabs, revision: 3 };
  const current = Overlay.update(initial, OverlayMsg.TabsChanged(snapshot), overlay).model;

  const changed = Overlay.update(
    current,
    OverlayMsg.TabUpdated({ tab: updated, revision: 3 }),
    overlay,
  ).model;

  const delayed = OverlayMsg.Received({ message: Bus.cases.Tabs.make(snapshot) });
  const after = Overlay.update(changed, delayed, overlay).model;
  expect(after.tabs).toEqual([updated]);

  const next = { ...page(1), active: true };
  const newer = Bus.cases.Tabs.make({ tabs: [next], revision: 4 });
  expect(Overlay.update(after, OverlayMsg.Received({ message: newer }), overlay).model.tabs).toEqual([next]);
  expect(Overlay.update(initial, delayed, overlay).model.tabs).toEqual(tabs);
});

it("metadata arriving before a newer strip cannot hide its added tabs", () => {
  const initial = Overlay.init(overlay).model;
  const snapshot = OverlayMsg.TabsChanged({ tabs: [page(0)], revision: 3 });
  const before = Overlay.update(initial, snapshot, overlay).model;
  const tab = { ...page(0), title: "Latest" };
  const update = OverlayMsg.TabUpdated({ tab, revision: 4 });
  const changed = Overlay.update(before, update, overlay).model;
  const tabs = [tab, page(1)];
  const next = OverlayMsg.Received({ message: Bus.cases.Tabs.make({ tabs, revision: 4 }) });
  expect(Overlay.update(changed, next, overlay).model.tabs).toEqual(tabs);
});

it("unchanged tab events preserve row identities and a real update refreshes only the affected row", () => {
  const model = { ...ShellApp.init(props).model, tabs: strip, tabsRevision: 4 };
  const same = Msg.TabUpdated({ tab: page(1), revision: 4 });
  const unchanged = ShellApp.update(model, same, props).model;
  expect(unchanged).toBe(model);
  const focus = Array.map(strip, (tab) => ({ ...tab, active: tab.id === "2" }));
  const changed = ShellApp.update(model, Msg.TabsChanged({ tabs: focus, revision: 5 }), props).model;
  expect(changed.tabs).toEqual(focus);
  expect(changed.tabs?.[1]).toBe(strip[1]);

  const update = Msg.TabUpdated({ tab: { ...page(1), audible: true, favicon: "icon" }, revision: 5 });
  const updated = ShellApp.update(changed, update, props).model;
  expect(updated.tabs?.[1]).toMatchObject({ audible: true, favicon: "icon" });
  expect(updated.tabs?.[2]).toBe(changed.tabs?.[2]);
  expect(ShellApp.update(updated, same, props).model).toBe(updated);

  const stale = { ...page(1), index: 50, active: true, pinned: true, contextId: "other", windowId: "old" };
  const cleared = ShellApp.update(updated, Msg.TabUpdated({ tab: stale, revision: 5 }), props).model;
  expect(cleared.tabs?.[1]).toEqual(page(1));
  expect(cleared.tabs?.[2].active).toBe(true);
  const unknown = Msg.TabUpdated({ tab: page(80), revision: 5 });
  expect(ShellApp.update(cleared, unknown, props).model).toBe(cleared);
});

it("rapid clicks keep the latest highlight through earlier native activations and close the intended tab", () => {
  let model: Model = { ...ShellApp.init(props).model, tabs: strip };

  for (const tabId of ["1", "2", "3"]) {
    model = ShellApp.update(model, Msg.Focus({ tabId }), props).model;
  }

  for (const index of [0, 1, 2]) {
    const changed = Msg.TabsChanged({ tabs: activated(index), revision: index + 1 });
    model = ShellApp.update(model, changed, props).model;
    expect(Option.getOrUndefined(model.selecting)?.id).toBe("3");
  }

  const close = ShellApp.update(model, Msg.Shortcut({ id: "closeTab" }), props);
  expect(close.commands).toContainEqual(
    expect.objectContaining({ name: "tabs.close", args: { tabId: "3", nextTabId: "2" } }),
  );
  expect(close.model.selecting).toEqual(Option.none());

  const acknowledged = Msg.TabsChanged({ tabs: activated(3), revision: 4 });
  expect(ShellApp.update(model, acknowledged, props).model.selecting).toEqual(Option.none());
  const unrelated = Msg.TabsChanged({ tabs: activated(15), revision: 4 });
  expect(ShellApp.update(model, unrelated, props).model.selecting).toEqual(Option.none());
});

it("shortcuts supersede a pending click and moving the chosen tab to another Space clears it", () => {
  const initial = { ...ShellApp.init(props).model, tabs: strip };
  const clicked = ShellApp.update(initial, Msg.Focus({ tabId: "8" }), props).model;
  const back = ShellApp.update(clicked, Msg.Shortcut({ id: "tab1" }), props);
  expect(back.commands).toContainEqual(expect.objectContaining({ name: "tabs.focus", args: { tabId: "0" } }));
  expect(Option.getOrUndefined(back.model.selecting)?.id).toBe("0");
  const delayed = Msg.TabsChanged({ tabs: activated(8), revision: 1 });
  const confirmedClick = ShellApp.update(back.model, delayed, props).model;
  expect(Option.getOrUndefined(confirmedClick.selecting)?.id).toBe("0");
  const acknowledged = Msg.TabsChanged({ tabs: strip, revision: 2 });
  expect(ShellApp.update(confirmedClick, acknowledged, props).model.selecting).toEqual(Option.none());
  const next = ShellApp.update(clicked, Msg.Shortcut({ id: "nextTabArrow" }), props);
  expect(next.commands).toContainEqual(expect.objectContaining({ name: "tabs.focus", args: { tabId: "9" } }));
  const moved = strip.with(8, { ...page(8), contextId: "other" });
  const changed = ShellApp.update(clicked, Msg.TabsChanged({ tabs: moved, revision: 2 }), props);
  expect(changed.model.selecting).toEqual(Option.none());
});

it("repeated tab shortcuts advance once per key even before the browser replies", () => {
  let model: Model = { ...ShellApp.init(props).model, tabs: strip };

  for (const [shortcut, index] of [
    ["nextTabPage", "1"],
    ["nextTabArrow", "2"],
    ["nextTabArrow", "3"],
    ["previousTabArrow", "2"],
  ] as const) {
    const step = ShellApp.update(model, Msg.Shortcut({ id: shortcut }), props);
    expect(step.commands).toContainEqual(
      expect.objectContaining({ name: "tabs.focus", args: { tabId: index } }),
    );
    model = step.model;
  }

  const changed = Msg.TabsChanged({ tabs: activated(1), revision: 1 });
  model = ShellApp.update(model, changed, props).model;
  expect(Option.getOrUndefined(model.selecting)?.id).toBe("2");
  const close = ShellApp.update(model, Msg.Shortcut({ id: "closeTab" }), props);
  expect(close.commands).toContainEqual(
    expect.objectContaining({ name: "tabs.close", args: { tabId: "2", nextTabId: "1" } }),
  );
});

it("reversing a tab switch keeps Close on the latest choice through stale activations", () => {
  for (const [next, previous] of [
    ["nextTab", "previousTab"],
    ["nextTabArrow", "previousTabArrow"],
    ["tab2", "tab1"],
    ["nextTab", "tab1"],
  ]) {
    const start = { ...ShellApp.init(props).model, tabs: strip };
    const away = ShellApp.update(start, Msg.Shortcut({ id: next }), props).model;
    const back = ShellApp.update(away, Msg.Shortcut({ id: previous }), props);
    expect(back.commands).toContainEqual(
      expect.objectContaining({ name: "tabs.focus", args: { tabId: "0" } }),
    );

    const stale = Msg.SelectionEnded({ version: away.selectionVersion });
    let model = ShellApp.update(back.model, stale, props).model;

    for (const [revision, tab] of [0, 1, 1].entries()) {
      model = ShellApp.update(model, Msg.TabsChanged({ tabs: activated(tab), revision }), props).model;
      expect(Option.getOrUndefined(model.selecting)?.id).toBe("0");
    }

    const close = ShellApp.update(model, Msg.Shortcut({ id: "closeTab" }), props);
    expect(close.commands).toContainEqual(
      expect.objectContaining({ name: "tabs.close", args: { tabId: "0", nextTabId: "1" } }),
    );
    const ack = Msg.TabsChanged({ tabs: strip, revision: 3 });
    expect(ShellApp.update(model, ack, props).model.selecting).toEqual(Option.none());
  }
});

it("navigation and window shortcuts target the selected tab before its native activation", () => {
  const start = { ...ShellApp.init(props).model, tabs: strip };
  const next = ShellApp.update(start, Msg.Shortcut({ id: "nextTab" }), props).model;

  for (const [id, name, extra] of [
    ["reload", "tabs.reload", { bypassCache: false }],
    ["hardReload", "tabs.reload", { bypassCache: true }],
    ["back", "tabs.navAction", { action: "back" }],
    ["forward", "tabs.navAction", { action: "forward" }],
    ["popOut", "tabs.detach", {}],
    ["devtools", "tabs.openDevTools", { mode: "window" }],
    ["print", "tabs.print", {}],
    ["savePage", "tabs.savePage", {}],
  ] as const) {
    const { commands } = ShellApp.update(next, Msg.Shortcut({ id }), props);
    expect(commands).toContainEqual(expect.objectContaining({ name, args: { tabId: "1", ...extra } }));
  }

  expect(ShellApp.update(next, Msg.Nav({ action: "stop" }), props).commands).toContainEqual(
    expect.objectContaining({ name: "tabs.stop", args: { tabId: "1" } }),
  );
});

function sequence(tabs: readonly Shell.Tab[]) {
  let model: Model = { ...ShellApp.init(props).model, tabs };
  const closed: unknown[] = [];

  const step = (msg: Parameters<typeof ShellApp.update>[1]) => {
    const result = ShellApp.update(model, msg, props);
    model = result.model;

    for (const command of result.commands) {
      if (command.name === "tabs.close" && "args" in command) {
        closed.push(command.args);
      }
    }

    return result.commands;
  };

  return { step, shortcut: (id: string) => step(Msg.Shortcut({ id })), model: () => model, closed };
}

it("a closing tab's successor is the starting point of the next switch", () => {
  const { step, shortcut } = sequence(strip.slice(0, 3));
  expect(shortcut("closeTab")).toContainEqual(
    expect.objectContaining({ name: "tabs.close", args: { tabId: "0", nextTabId: "1" } }),
  );
  expect(shortcut("nextTab")).toContainEqual(
    expect.objectContaining({ name: "tabs.focus", args: { tabId: "2" } }),
  );
  step(
    Msg.TabsChanged({
      tabs: [
        { ...page(1), active: true, index: 0 },
        { ...page(2), index: 1 },
      ],
      revision: 1,
    }),
  );
  step(Msg.CloseFinished({ tabId: "0", previousSplit: null }));
  expect(shortcut("closeTab")).toContainEqual(
    expect.objectContaining({ name: "tabs.close", args: { tabId: "2", nextTabId: "1" } }),
  );
});

it("closing goes to the tab it asked for when the host picks another Space's tab", () => {
  const other = { ...page(1), contextId: "other" };
  const { step, model } = sequence([page(0), other, page(2)]);
  step(Msg.CloseTab({ tabId: "0" }));
  step(Msg.CloseFinished({ tabId: "0", previousSplit: null }));

  const commands = step(
    Msg.TabsChanged({ tabs: [{ ...other, index: 0, active: true }, { ...page(2), index: 1 }], revision: 1 }),
  );

  expect(model().activeSpaceId).toBe("default");
  expect(commands).toContainEqual(expect.objectContaining({ name: "tabs.focus", args: { tabId: "2" } }));
});

it("choosing another tab while one is leaving wins over the tab the close asked for", () => {
  const other = { ...page(3), contextId: "other" };

  for (const chosen of [page(2), other]) {
    const { step, model } = sequence([page(0), page(1), page(2), other]);
    step(Msg.CloseTab({ tabId: "0" }));
    step(Msg.CloseFinished({ tabId: "0", previousSplit: null }));
    step(Msg.Focus({ tabId: chosen.id }));
    step(Msg.SelectionEnded({ version: model().selectionVersion }));

    const tabs = Array.map([page(1), page(2), other], (tab) => ({ ...tab, active: tab.id === chosen.id }));
    const commands = step(Msg.TabsChanged({ tabs, revision: 1 }));
    expect(commands).not.toContainEqual(expect.objectContaining({ name: "tabs.focus" }));
    expect(model().activeSpaceId).toBe(chosen.contextId);
    expect(Array.filter(model().tabs ?? [], (tab) => tab.active)).toMatchObject([{ id: chosen.id }]);
  }
});

it("a background close cannot acknowledge the middle of a series of switches", () => {
  for (const keys of [
    ["tab2", "tab1", "tab3"],
    ["nextTab", "previousTab", "nextTab"],
  ]) {
    const { step, model, shortcut } = sequence(strip);

    step(Msg.CloseTab({ tabId: "63" }));

    for (const id of keys) {
      step(Msg.Shortcut({ id }));
    }

    const target = keys[2] === "tab3" ? "2" : "1";

    const activate = (index: number, revision: number) =>
      step(Msg.TabsChanged({ tabs: activated(index).slice(0, 63), revision }));

    activate(0, 1);
    step(Msg.CloseFinished({ tabId: "63", previousSplit: null }));
    activate(1, 2);
    activate(0, 3);
    expect(Option.getOrUndefined(model().selecting)?.id).toBe(target);
    expect(shortcut("closeTab")).toContainEqual(
      expect.objectContaining({ name: "tabs.close", args: { tabId: target, nextTabId: "0" } }),
    );
  }
});

it("a selection after New Tab owns Close regardless of the create acknowledgement order", () => {
  const created = [...activated(3).slice(0, 3), { ...page(3), active: true, url: "about:blank" }];
  const snapshot = Msg.TabsChanged({ tabs: created, revision: 1 });

  for (const chosen of ["0", "1"]) {
    // Interleave both orders of the reply and strip with Select → Close.
    for (const replyFirst of [true, false]) {
      for (let select = 0; select <= 2; select++) {
        for (let close = select; close <= 2; close++) {
          const { shortcut, step, model, closed } = sequence(strip.slice(0, 3));
          shortcut("newTab");
          const reply = Msg.NewTabOpened({ opId: model().omnibox.version, tabId: "3" });
          const updates = replyFirst ? [reply, snapshot] : [snapshot, reply];
          Array.forEach(updates.slice(0, select), step);
          expect(shortcut(chosen === "0" ? "tab1" : "tab2")).toContainEqual(
            expect.objectContaining({ name: "tabs.focus", args: { tabId: chosen } }),
          );
          Array.forEach(updates.slice(select, close), step);
          shortcut("closeTab");
          Array.forEach(updates.slice(close), step);
          expect(closed).toEqual([expect.objectContaining({ tabId: chosen })]);
        }
      }
    }
  }
});

it("Last Tab selects the pending new tab even when the strip has not arrived", () => {
  const snapshot = Msg.TabsChanged({
    tabs: [
      { ...page(0), active: false },
      { ...page(1), active: true, url: "about:blank" },
    ],
    revision: 1,
  });

  for (const replyFirst of [true, false]) {
    for (let select = 0; select <= 2; select++) {
      for (let close = select; close <= 2; close++) {
        const { shortcut, step, model, closed } = sequence([page(0)]);
        shortcut("newTab");
        const reply = Msg.NewTabOpened({ opId: model().omnibox.version, tabId: "1" });
        const updates = replyFirst ? [reply, snapshot] : [snapshot, reply];
        Array.forEach(updates.slice(0, select), step);
        shortcut("lastTab");
        Array.forEach(updates.slice(select, close), step);
        shortcut("closeTab");
        Array.forEach(updates.slice(close), step);
        expect(closed).toEqual([expect.objectContaining({ tabId: "1" })]);
      }
    }
  }
});

it("page actions stay with the new tab until both the reply and strip arrive", () => {
  const snapshot = Msg.TabsChanged({
    tabs: [
      { ...page(0), active: false },
      { ...page(1), active: true, url: "about:blank" },
    ],
    revision: 1,
  });

  for (const id of ["find", "bookmark", "zoomIn", "zoomOut", "zoomReset", "copyUrl"] as const) {
    for (const replyFirst of [true, false]) {
      for (let press = 0; press <= 2; press++) {
        const { shortcut, step, model } = sequence([page(0)]);
        shortcut("newTab");
        const reply = Msg.NewTabOpened({ opId: model().omnibox.version, tabId: "1" });
        const updates = replyFirst ? [reply, snapshot] : [snapshot, reply];
        Array.forEach(updates.slice(0, press), step);
        const commands = [...shortcut(id), ...Array.flatMap(updates.slice(press), step), ...step(snapshot)];
        const pageAction = Schema.is(Schema.Struct({ message: Bus.cases.PageShortcut }));
        const actions = Array.filter(commands, (command) => "args" in command && pageAction(command.args));
        expect(actions).toEqual([
          expect.objectContaining({
            name: "shell/Post",
            args: { message: Bus.cases.PageShortcut.make({ id, tabId: "1" }) },
          }),
        ]);
      }
    }
  }
});

it("no pending page action can land on another page when creation fails or is cancelled", () => {
  for (const close of [false, true]) {
    const { shortcut, step, model } = sequence([page(0)]);
    shortcut("newTab");
    const opId = model().omnibox.version;
    const commands = [...shortcut("copyUrl"), ...shortcut("reload")];

    if (close) {
      commands.push(...shortcut("closeTab"), ...step(Msg.NewTabOpened({ opId, tabId: "1" })));
    } else {
      commands.push(...step(Msg.NewTabFailed({ opId, reason: "cancelled" })));
    }

    const pageAction = Schema.is(Schema.Struct({ message: Bus.cases.PageShortcut }));
    expect(Array.some(commands, (c) => "args" in c && pageAction(c.args))).toBe(false);
    expect(Array.some(commands, (c) => c.name === "tabs.reload")).toBe(false);
  }
});

it("a fresh address edit after Find belongs to the open operation even before it has an ID", () => {
  for (const replied of [false, true]) {
    const { step, shortcut, model } = sequence([page(0)]);
    shortcut("newTab");
    const opId = model().omnibox.version;
    const reply = Msg.NewTabOpened({ opId, tabId: "1" });
    shortcut("find");

    if (replied) {
      step(reply);
    }

    shortcut("focusOmnibox");
    const version = model().omnibox.version;
    expect(version).toBeGreaterThan(opId);
    expect(model().omnibox).toMatchObject({ initialText: "" });

    if (!replied) {
      step(reply);
    }

    const navigated = step(
      Msg.Received({
        message: Bus.cases.OmniboxDone.make({
          version,
          url: "https://example.test/new",
          restoreFocus: false,
        }),
      }),
    );

    expect(navigated).toContainEqual(
      expect.objectContaining({
        name: "tabs.navigate",
        args: { tabId: "1", url: "https://example.test/new" },
      }),
    );
  }
});

it.effect.each(["reply first", "strip first"])(
  "a pending tab handles queued page shortcuts exactly once, %s",
  (order) =>
    Effect.gen(function* () {
      const created = { ...page(1), url: "about:blank", active: true };
      const reply = Promise.withResolvers<Shell.Tab>();

      const { emit, install, calls } = recordingBridge({
        "tabs.list": () => [page(0)],
        "tabs.create": () => reply.promise,
        "window.runCommand": () => undefined,
        "tabs.setZoom": () => undefined,
        "tabs.reload": () => undefined,
      });

      yield* install;
      const { layer } = yield* memoryBus;

      yield* Effect.gen(function* () {
        const editor = yield* TestHost.mount(Overlay, overlay);
        yield* TestHost.mount(ShellApp, props);
        yield* TestHost.settle;
        const press = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));

        const show = () =>
          emit(
            Shell.Event.cases.TabsChanged.make({
              tabs: [{ ...page(0), active: false }, created],
              revision: 1,
            }),
          );

        const actions = () =>
          Array.filter(
            calls,
            ({ method }) =>
              method === "tabs.setZoom" ||
              method === "bookmarks.create" ||
              method === "window.runCommand" ||
              method === "tabs.reload",
          );

        press("newTab");
        press("copyUrl");
        press("bookmark");
        press("zoomIn");
        press("reload");
        press("find");
        press("tabSearch");
        yield* TestHost.settle;
        expect(actions()).toEqual([]);
        expect(editor.model()?.spotlight).toMatchObject({ open: true, tabsOnly: true });

        const acknowledge = () => reply.resolve(created);
        const [first, last] = order === "reply first" ? [acknowledge, show] : [show, acknowledge];
        first();
        yield* TestHost.settle;
        expect(actions()).toEqual([]);
        last();
        yield* TestHost.settle;
        show();
        yield* TestHost.settle;
        expect(actions()).toHaveLength(3);
        expect(actions()).toContainEqual({
          method: "window.runCommand",
          params: { command: "copyUrl", tabId: "1" },
        });
        expect(actions()).toContainEqual({ method: "tabs.setZoom", params: { tabId: "1", zoomFactor: 1.1 } });
        expect(actions()).toContainEqual({
          method: "tabs.reload",
          params: { tabId: "1", bypassCache: false },
        });
        expect(editor.model()?.spotlight).toMatchObject({ open: true, tabsOnly: true });
        expect(editor.model()?.find.open).toBe(false);
      }).pipe(Effect.provide(services(layer)));
    }),
);

it.effect.each(["base", "overlay"])("the last focus shortcut wins with %s mounted first", (first) =>
  Effect.gen(function* () {
    const { emit, install } = recordingBridge({ "tabs.list": () => [page(0)] });
    yield* install;
    const { layer } = yield* memoryBus;
    yield* Effect.gen(function* () {
      if (first === "base") {
        yield* TestHost.mount(ShellApp, props);
      }

      const editor = yield* TestHost.mount(Overlay, overlay);

      if (first === "overlay") {
        yield* TestHost.mount(ShellApp, props);
      }

      yield* TestHost.settle;
      const press = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));
      press("find");
      press("tabSearch");
      yield* TestHost.settle;
      expect(editor.model()?.spotlight).toMatchObject({ open: true, tabsOnly: true });
      expect(editor.model()?.find.focusRequested).toBe(false);
      press("tabSearch");
      press("find");
      yield* TestHost.settle;
      expect(editor.model()?.spotlight.open).toBe(false);
      expect(editor.model()?.find).toMatchObject({ open: true, tabId: "0" });
    }).pipe(Effect.provide(services(layer)));
  }),
);

for (const baseFirst of [false, true]) {
  for (const [id, expected] of [
    ["zoomIn", [{ method: "tabs.setZoom", params: { tabId: "1", zoomFactor: 1.1 } }]],
    ["find", []],
    ["bookmark", [{ method: "bookmarks.create", params: { title: page(1).title, url: page(1).url } }]],
    ["copyUrl", [{ method: "window.runCommand", params: { command: "copyUrl", tabId: "1" } }]],
  ] as const) {
    it.effect(
      "Next Tab immediately followed by " +
        id +
        " with " +
        (baseFirst ? "base" : "overlay") +
        " mounted first",
      () =>
        Effect.gen(function* () {
          const pending = Promise.withResolvers<void>();

          const { emit, install, calls } = recordingBridge({
            "tabs.list": () => [page(0), page(1)],
            "tabs.focus": () => pending.promise,
            "window.runCommand": () => undefined,
            "tabs.setZoom": () => undefined,
          });

          yield* install;
          const { layer } = yield* memoryBus;

          yield* Effect.gen(function* () {
            if (baseFirst) {
              yield* TestHost.mount(ShellApp, props);
            }

            const editor = yield* TestHost.mount(Overlay, overlay);

            if (!baseFirst) {
              yield* TestHost.mount(ShellApp, props);
            }

            yield* TestHost.settle;
            const start = calls.length;

            for (const key of ["nextTab", id]) {
              emit(Shell.Event.cases.Accelerator.make({ id: key, accelerator: key }));
            }

            yield* TestHost.settle;
            pending.resolve();

            const actions = Array.filter(
              calls.slice(start),
              ({ method }) =>
                method === "tabs.setZoom" || method === "bookmarks.create" || method === "window.runCommand",
            );

            expect(actions).toEqual(expected);
            expect(editor.model()?.find).toMatchObject(
              id === "find" ? { open: true, tabId: "1" } : { open: false },
            );
          }).pipe(Effect.provide(services(layer)));
        }),
    );
  }
}

it.effect("zoom, find and bookmark use the selected page while the switch is in flight", () =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<void>();

    const { emit, install, calls } = recordingBridge({
      "tabs.list": () => [page(0), page(1)],
      "tabs.focus": () => pending.promise,
      "tabs.findInPage": () => undefined,
      "tabs.setZoom": () => undefined,
    });

    yield* install;
    const { layer } = yield* memoryBus;

    yield* Effect.gen(function* () {
      const editor = yield* TestHost.mount(Overlay, overlay);
      yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;

      const shortcut = (id: string) => {
        emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));

        return TestHost.settle;
      };

      yield* shortcut("nextTab");
      yield* shortcut("zoomIn");
      expect(calls).toContainEqual({ method: "tabs.setZoom", params: { tabId: "1", zoomFactor: 1.1 } });
      yield* shortcut("find");
      expect(editor.get(Locator.className("find-bar")).attrs?.open).toBe("");
      const field = Locator.and(Locator.tag("input"), Locator.attr("aria-label", "Find in page"));
      Locator.fire(editor.get(field), "input", { value: "needle" });
      yield* TestHost.settle;
      expect(calls).toContainEqual({ method: "tabs.findInPage", params: { tabId: "1", query: "needle" } });
      yield* shortcut("bookmark");
      expect(calls).toContainEqual({
        method: "bookmarks.create",
        params: { title: page(1).title, url: page(1).url },
      });
      emit(Shell.Event.cases.TabsChanged.make({ tabs: activated(1).slice(0, 2), revision: 1 }));
      pending.resolve();
      yield* TestHost.settle;
      expect(editor.model()?.find.tabId).toBe("1");
    }).pipe(Effect.provide(services(layer)));
  }),
);

it("the address bar edits the chosen page through earlier activations and submits to that same page", () => {
  const start = { ...ShellApp.init(props).model, tabs: strip };
  const first = ShellApp.update(start, Msg.Shortcut({ id: "nextTab" }), props).model;
  const next = ShellApp.update(first, Msg.Shortcut({ id: "nextTab" }), props).model;
  let editing = ShellApp.update(next, Msg.Shortcut({ id: "focusOmnibox" }), props).model;
  const { version } = editing.omnibox;
  expect(editing.omnibox).toMatchObject({ kind: "editing", tabId: "2", initialText: page(2).url });

  for (const index of [0, 1, 2]) {
    const event = Msg.TabsChanged({ tabs: activated(index), revision: index + 1 });
    editing = ShellApp.update(editing, event, props).model;
    expect(editing.omnibox).toMatchObject({ kind: "editing", tabId: "2", version });
  }

  const url = "https://example.test/new";
  const message = Bus.cases.OmniboxDone.make({ version, url, restoreFocus: true });
  const submit = ShellApp.update(editing, Msg.Received({ message }), props);
  expect(submit.commands).toContainEqual(
    expect.objectContaining({ name: "tabs.navigate", args: { tabId: "2", url } }),
  );
  const moved = Msg.TabsChanged({ tabs: activated(8), revision: 4 });
  expect(ShellApp.update(editing, moved, props).model.omnibox.kind).toBe("idle");
});

it("a failed switch cancels edits to the page that never became active", () => {
  const start = { ...ShellApp.init(props).model, tabs: strip };
  const next = ShellApp.update(start, Msg.Shortcut({ id: "nextTab" }), props).model;
  const editing = ShellApp.update(next, Msg.Shortcut({ id: "focusOmnibox" }), props).model;
  expect(editing.omnibox).toMatchObject({ kind: "editing", tabId: "1" });

  for (const reason of ["Tab not available", undefined]) {
    const end = Msg.SelectionEnded({ version: next.selectionVersion, reason });
    const dropped = ShellApp.update(editing, end, props);
    expect(dropped.model.omnibox.kind).toBe("idle");
    expect(dropped.model.selecting).toEqual(Option.none());

    const message = Bus.cases.OmniboxDone.make({
      version: editing.omnibox.version,
      url: "https://unsubmitted.example/",
      restoreFocus: true,
    });

    expect(ShellApp.update(dropped.model, Msg.Received({ message }), props).commands).toEqual([]);
  }
});

it("a focus reply ahead of a tab snapshot keeps an in-progress address edit", () => {
  const { scene, advance } = sidebarScene(strip);
  scene.subscription("shell/shortcut", Msg.Shortcut({ id: "nextTab" }));
  advance();
  scene.subscription("shell/shortcut", Msg.Shortcut({ id: "focusOmnibox" }));
  advance();
  scene.resolve(Shell.FocusTab, undefined);
  advance();
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: strip, revision: 1 }));
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-focus", "");
  scene.expect(Locator.attr("aria-current", "page")).toHaveText(/Document 1/);
  advance();
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: activated(1), revision: 2 }));
  scene.expect(Locator.tag("malleable-layout")).toHaveAttribute("overlay-focus", "");
  scene.expect(Locator.className("browser-window")).toHaveAttribute("aria-label", "Document 1");
});

it("a focus reply before the new strip cannot redirect a close to the old tab", () => {
  const { scene, advance } = sidebarScene(strip);
  scene.subscription("shell/shortcut", Msg.Shortcut({ id: "nextTab" }));
  advance();
  scene.resolve(Shell.FocusTab, undefined);
  advance();
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: strip, revision: 1 }));
  scene.expect(Locator.attr("aria-current", "page")).toHaveText(/Document 1/);
  advance();
  scene.subscription("shell/shortcut", Msg.Shortcut({ id: "closeTab" }));
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({ name: "tabs.close", args: { tabId: "1", nextTabId: "0" } }),
    }),
  );
});

it("returning to a pending tab ignores both its earlier activation and an earlier timeout", () => {
  const initial = { ...ShellApp.init(props).model, tabs: strip };
  const first = ShellApp.update(initial, Msg.Focus({ tabId: "1" }), props).model;
  const second = ShellApp.update(first, Msg.Focus({ tabId: "2" }), props).model;
  const latest = ShellApp.update(second, Msg.Focus({ tabId: "1" }), props).model;
  const old = Msg.SelectionEnded({ version: first.selectionVersion });
  expect(ShellApp.update(latest, old, props).model).toBe(latest);
  const initialAck = Msg.TabsChanged({ tabs: activated(1), revision: 1 });
  const afterFirst = ShellApp.update(latest, initialAck, props).model;
  const delayedAck = Msg.TabsChanged({ tabs: activated(2), revision: 2 });
  const afterSecond = ShellApp.update(afterFirst, delayedAck, props).model;
  expect(Option.getOrUndefined(afterSecond.selecting)?.id).toBe("1");
  const finalAck = Msg.TabsChanged({ tabs: activated(1), revision: 3 });
  expect(ShellApp.update(afterSecond, finalAck, props).model.selecting).toEqual(Option.none());
});

function sidebarScene(tabs: readonly Shell.Tab[]) {
  const scene = HtmlScene.start(ShellApp, props);
  scene
    .loaded("tabs", tabs)
    .loaded("access", { clients: [], pending: [] })
    .keepPending("extensions")
    .keepPending("downloads")
    .keepPending("window");

  const advance = () => {
    for (const { command } of scene.pending) {
      scene.keepPending(command);
    }
  };

  advance();
  scene.subscription("shell/initial-tabs", Msg.InitialTabs({ tabs })).keepPending("bookmarks");
  advance();

  return { scene, advance };
}

it("the sidebar reuses its rows and a close shortcut immediately after a click closes the selected tab", () => {
  const { scene, advance } = sidebarScene(strip);
  scene.click(Locator.attr("title", page(8).url));
  const selected = Locator.attr("aria-current", "page");
  scene.expect(selected).toHaveText(/Document 8/);
  advance();
  scene.subscription("shell/shortcut", Msg.Shortcut({ id: "closeTab" }));

  const close = Option.getOrThrow(
    Array.findFirst(scene.pending, ({ command }) => command.name === "tabs.close"),
  );

  expect(close.command.args).toMatchObject({ tabId: "8" });
  scene.expect(Locator.attr("title", page(8).url)).toBeAbsent();
  scene.expect(selected).toHaveText(/Document 0/);
  scene.expectLazyReused();
});

it("a large sidebar reveals keyboard selections and accepts drops from offscreen tabs", () => {
  const tabs = Array.makeBy(1200, (i) => ({ ...page(i), pinned: i < 2, active: i === 1199 }));
  const { scene, advance } = sidebarScene(tabs);
  const selected = Locator.attr("aria-current", "page");
  const rows = Locator.className("tab-row");

  expect(scene.all(rows).length).toBeLessThan(80);
  scene.expect(Locator.className("favorite-main")).toHaveCount(2);
  scene.expect(Locator.className("new-tab-row")).toHaveCount(1);
  scene.expect(selected).toHaveText(/Document 1199/);
  scene.expect(Locator.attr("aria-posinset", "1198")).toHaveAttribute("aria-setsize", "1198");
  scene.expect(Locator.attr("aria-posinset", "1198")).toHaveStyle({ "block-size": "33px" });

  for (const y of [24, 32]) {
    scene.drop(selected, { data: { [tabMime]: "2" }, x: 15, y, width: 200, height: 33 });
    expect(scene.pending).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ name: "tabs.move", args: { tabId: "2", index: 1199 } }),
      }),
    );
    advance();
  }

  const switchTo = (id: string, index: number, revision: number) => {
    advance();
    scene.subscription("shell/shortcut", Msg.Shortcut({ id }));
    expect(scene.pending).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ name: "tabs.focus", args: { tabId: String(index) } }),
      }),
    );
    advance();
    const next = Array.map(tabs, (tab, i) => ({ ...tab, active: i === index }));
    scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: next, revision }));
    expect(scene.all(rows).length).toBeLessThan(80);
  };

  switchTo("tab1", 0, 1);
  scene.expect(selected).toHaveAttribute("aria-label", "Document 0");
  expect(Array.some(scene.pending, ({ command }) => command.name === "HtmlCommand.scrollIntoView")).toBe(
    true,
  );
  switchTo("tab3", 2, 2);
  scene.expect(selected).toHaveText(/Document 2/);
  switchTo("lastTab", 1199, 3);
  scene.expect(selected).toHaveText(/Document 1199/);
});

const agent = (i: number, extra: Partial<Shell.Tab> = {}): Shell.Tab => ({
  ...page(i),
  active: false,
  agent: "opened",
  lastActiveAt: 0,
  ...extra,
});

/** The person's 0 and 3 around agents' 1 and 2 in the strip, as agents open them in between. */
const mixed = [{ ...page(0), active: true }, agent(1), agent(2), { ...page(3), active: false }];

const titles = (scene: ReturnType<typeof sidebarScene>["scene"], locator = Locator.className("tab-row")) =>
  Array.map(scene.all(locator), (row) => /Document \d+/.exec(Locator.textOf(row))?.[0]);

const asked = (scene: ReturnType<typeof sidebarScene>["scene"], name: string) =>
  Array.filterMap(scene.pending, ({ command }) =>
    command.name === name ? Result.succeed(command.args) : Result.failVoid,
  );

it("agents' tabs have their own section below the person's, only while there are any", () => {
  const { scene, advance } = sidebarScene(mixed);
  const label = Locator.className("list-label");
  expect(titles(scene)).toEqual(["Document 0", "Document 3", "Document 1", "Document 2"]);
  expect(titles(scene, Locator.inside(Locator.className("agent-tabs"), Locator.className("tab-row")))).toEqual([
    "Document 1",
    "Document 2",
  ]);
  scene.expect(label).toHaveCount(2);
  advance();

  // Pinning one makes it the person's, and a tab an agent only borrows stays theirs.
  const taken = [mixed[0], agent(1, { pinned: true }), { ...mixed[3], agent: "borrowed" as const }];
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: taken, revision: 1 }));
  scene.expect(label).toHaveCount(0);
  scene.expect(Locator.className("agent-tabs")).toBeAbsent();
  expect(titles(scene)).toEqual(["Document 0", "Document 3"]);
  scene.expect(Locator.className("favorite-main")).toHaveCount(1);
  scene.expect(Locator.className("agent-pointer")).toHaveCount(1);
});

it("shortcuts, closing and dragging keep to the list they start in", () => {
  const press = (tabs: readonly Shell.Tab[], id: string) => {
    const { scene } = sidebarScene(tabs);
    scene.subscription("shell/shortcut", Msg.Shortcut({ id }));

    return scene;
  };

  // Ctrl+Tab and Cmd+9 skip agents' tabs the person has never opened.
  expect(asked(press(mixed, "nextTab"), "tabs.focus")).toEqual([{ tabId: "3" }]);
  expect(asked(press(mixed, "lastTab"), "tabs.focus")).toEqual([{ tabId: "3" }]);
  expect(asked(press(mixed, "tab3"), "tabs.focus")).toEqual([]);

  // One they opened joins Ctrl+Tab.
  const visited = [mixed[0], agent(1, { lastActiveAt: 5 }), agent(2)];
  expect(asked(press(visited, "nextTab"), "tabs.focus")).toEqual([{ tabId: "1" }]);

  // The tab shown after closing one comes from the same list, though an agent's is next to it.
  expect(asked(press(mixed, "closeTab"), "tabs.close")).toEqual([{ tabId: "0", nextTabId: "3" }]);
  const onAgent = [{ ...page(0), active: false }, agent(1), agent(2, { active: true }), mixed[3]];
  expect(asked(press(onAgent, "closeTab"), "tabs.close")).toEqual([{ tabId: "2", nextTabId: "1" }]);

  for (const [tabId, closed] of [
    ["0", ["3"]],
    ["1", ["2"]],
  ] as const) {
    const { scene } = sidebarScene(mixed);
    scene.subscription("shell/bus", Msg.Received({ message: Bus.cases.CloseGroup.make({ tabId, below: false }) }));
    expect(Array.map(asked(scene, "tabs.close"), (args) => (args as { tabId: string }).tabId)).toEqual(closed);
  }

  const { scene, advance } = sidebarScene(mixed);
  const area = { x: 15, y: 30, width: 200, height: 33 };
  const row = (i: number) => Locator.attr("title", page(i).url);
  expect(() => scene.drop(row(3), { data: { [agentTabMime]: "1" }, ...area })).toThrow(/nothing .* accepts/);
  expect(() => scene.drop(row(2), { data: { [tabMime]: "0" }, ...area })).toThrow(/nothing .* accepts/);
  scene.drop(row(2), { data: { [agentTabMime]: "1" }, ...area });
  expect(asked(scene, "tabs.move")).toEqual([{ tabId: "1", index: 2 }]);
  advance();
});

it("a page that needs the person is marked in the section, and in the toolbar while that is out of sight", () => {
  const waiting = agent(2, { title: "🔑 Needs you: Document 2" });
  const { scene, advance } = sidebarScene([mixed[0], agent(1), waiting]);
  const notice = Locator.className("agent-notice");
  expect(titles(scene, Locator.className("needs-you"))).toEqual(["Document 2"]);
  scene.expect(notice).toHaveCount(1);
  scene.click(notice);
  expect(asked(scene, "tabs.focus")).toEqual([{ tabId: "2" }]);
  advance();

  // The same words on one of the person's own pages are only a title.
  const own = { ...waiting, agent: undefined };
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: [mixed[0], own], revision: 1 }));
  scene.expect(notice).toHaveCount(0);
  scene.expect(Locator.className("needs-you")).toHaveCount(0);

  const elsewhere = { ...waiting, contextId: contexts.work };
  scene.subscription("shell/tabs", Msg.TabsChanged({ tabs: [mixed[0], elsewhere], revision: 2 }));
  scene.expect(Locator.inside(Locator.className("topbar"), notice)).toHaveCount(1);
});

it("Tab Search keeps the selected recent session when open tabs arrive or close", () => {
  const scene = HtmlScene.start(Overlay, overlay);
  const search = Locator.attr("aria-label", "Search tabs");
  const selected = Locator.attr("aria-selected", "true");

  const advance = () => {
    for (const { command } of scene.pending) {
      scene.keepPending(command);
    }
  };

  scene.loaded("tabs", strip);
  advance();
  scene.subscription("shell/bus", OverlayMsg.Received({ message: Bus.cases.TabSearch.make({}) }));
  scene.loaded("closed", [
    { sessionId: "old", title: "Yesterday", closedAt: 0 },
    { sessionId: "older", title: "Last week", closedAt: 0 },
  ]);
  advance();
  scene.keydown(search, "ArrowUp").expectDefaultPrevented();
  scene.expect(selected).toHaveText(/Last week/);

  const update = (tabs: readonly Shell.Tab[], revision: number) => {
    advance();
    scene.subscription("shell/tabs", OverlayMsg.TabsChanged({ tabs, revision }));
    scene.expect(selected).toHaveText(/Last week/);
    scene.expect(selected).toHaveAttribute("aria-posinset", String(tabs.length + 2));
  };

  update([...strip, page(64), page(65)], 1);
  update(strip.slice(0, 12), 2);
  advance();
  scene.keydown(search, "Enter").expectDefaultPrevented();
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({ name: "sessions.restore", args: { sessionId: "older" } }),
    }),
  );
});

it("Tab Search keeps a small rendered window while arrow keys reach every tab and recent session", () => {
  const scene = HtmlScene.start(Overlay, overlay);
  const tabs = Array.makeBy(1000, page);
  const search = Locator.attr("aria-label", "Search tabs");
  const selected = Locator.attr("aria-selected", "true");

  const advance = () => {
    for (const { command } of scene.pending) {
      scene.keepPending(command);
    }
  };

  const verify = (index: number, label: string, total = 1001) => {
    const id = "spotlight-option-" + index;
    expect(scene.all(Locator.attr("role", "option")).length).toBeLessThan(40);
    scene.expect(search).toHaveAttribute("aria-activedescendant", id);
    scene.expect(selected).toHaveAttribute("id", id);
    scene.expect(selected).toHaveAttribute("aria-posinset", String(index + 1));
    scene.expect(selected).toHaveAttribute("aria-setsize", String(total));
    expect(Locator.textOf(scene.get(selected))).toContain(label);
    advance();
  };

  scene.loaded("tabs", tabs);
  advance();
  scene.subscription("shell/bus", OverlayMsg.Received({ message: Bus.cases.TabSearch.make({}) }));
  scene.loaded("closed", [{ sessionId: "old", title: "Yesterday", closedAt: 0 }]);
  verify(0, "Document 0");
  scene.keydown(search, "ArrowUp").expectDefaultPrevented();
  verify(1000, "Yesterday");
  scene.keydown(search, "ArrowUp").expectDefaultPrevented();
  verify(999, "Document 999");
  scene.keydown(search, "ArrowDown").expectDefaultPrevented();
  verify(1000, "Yesterday");
  scene.keydown(search, "ArrowDown").expectDefaultPrevented();
  verify(0, "Document 0");

  scene.type(search, "no such tab");
  scene.expect(Locator.attr("role", "option")).toBeAbsent();
  expect(scene.get(search).attrs?.["aria-activedescendant"]).toBeUndefined();
  advance();
  scene.type(search, "Document 999");
  verify(0, "Document 999", 1);
  scene.keydown(search, "Enter").expectDefaultPrevented();
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.focus",
        args: { tabId: "999" },
      }),
    }),
  );
});
