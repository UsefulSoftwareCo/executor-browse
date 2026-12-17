import { expect, it } from "@effect/vitest";
import { Array, Effect, Fiber, Option, Schema as S, Stream, String as Str, Struct } from "effect";
import { Methods, Shell, ShellEvent, type Method, type Params, type ShellBridge } from "../src/index.ts";

it("validates the method table, recursive bookmarks, geometry and event discriminants without a DOM", () => {
  Shell.registerShellElements();
  expect(Shell.isNativeShell()).toBe(false);
  expect(Struct.keys(Methods)).toHaveLength(114);
  expect(Struct.keys(Methods)).toContain("browserImport.list");
  expect(Struct.keys(Methods)).toContain("browserImport.inspect");
  expect(Struct.keys(Methods)).toContain("browserImport.run");
  const review = Methods["browserImport.reviewExtensions"];
  expect(S.is(review.args)({ extensionIds: ["a", "b"] })).toBe(true);
  expect(S.is(review.success)("approved")).toBe(false);
  const installed = S.is(Methods["browserImport.installExtension"].success);
  expect(installed("installed")).toBe(true);
  expect(installed("skipped")).toBe(true);
  expect(installed("failed")).toBe(true);
  expect(installed("started")).toBe(false);
  expect(Struct.keys(Methods)).toContain("bookmarks.favicon");
  expect(Struct.keys(Methods)).toContain("hosting.connect");
  expect(Struct.keys(Methods)).toContain("hosting.disconnect");
  expect(Struct.keys(Methods)).toContain("hosting.restore");
  expect(Struct.keys(Methods)).toContain("hosting.revoke");
  expect(Struct.keys(Methods)).toContain("hosting.pair");
  expect(Struct.keys(Methods)).toContain("vaults.list");
  expect(Struct.keys(Methods)).toContain("vaults.create");
  expect(Struct.keys(Methods)).toContain("vaults.bindContext");
  expect(Struct.keys(Methods)).toContain("conflicts.list");
  expect(Struct.keys(Methods)).toContain("conflicts.restore");
  expect(Struct.keys(Methods)).toContain("conflicts.dismiss");
  expect(Struct.keys(Methods)).toContain("bookmarks.update");
  expect(Struct.keys(Methods)).toContain("debug.state");
  expect(Struct.keys(Methods)).toContain("window.setOsMode");
  expect(Struct.keys(ShellEvent.cases)).toHaveLength(25);
  expect(S.is(Methods["hosting.connect"].args)({ code: "sq-pair:abc123" })).toBe(true);
  expect(S.is(Methods["hosting.pair"].args)({ vaultIds: ["personal", "work"] })).toBe(true);
  expect(
    S.is(Methods["hosting.getStatus"].success)({
      enabled: true,
      running: true,
      transportReady: true,
      crashes: 0,
      connectedDevices: [],
      nodeId: "node-1",
      irohOnline: true,
      vaults: [{ vaultId: "personal", name: "Personal", color: "#4f46e5", contextIds: ["default"] }],
    }),
  ).toBe(true);
  expect(
    S.is(Methods["vaults.create"].success)({
      vaultId: "work",
      name: "Work",
      color: "#0ea5e9",
      contextIds: [],
    }),
  ).toBe(true);
  expect(
    S.is(Methods["conflicts.list"].success)({
      conflicts: [
        {
          conflictId: "c1",
          vaultId: "work",
          siteKey: "github.com",
          winnerEpoch: 2,
          loserEpoch: 1,
        },
      ],
    }),
  ).toBe(true);
  const result = S.is(Methods["autocomplete.query"].success);
  expect(result({ matches: [] })).toBe(true);

  const update = ShellEvent.cases.AutocompleteUpdated.make({
    queryId: 1,
    input: "go",
    done: false,
    matches: [],
  });

  expect(result(update)).toBe(true);
  expect(S.is(ShellEvent)({ ...update, queryId: Infinity })).toBe(false);
  expect(S.is(ShellEvent)({ ...update, done: undefined })).toBe(false);
  const valid = S.is(Shell.Bookmark);
  expect(
    valid({ id: "a", title: "root", children: [{ id: "b", title: "link", url: "https://example.org/" }] }),
  ).toBe(true);
  expect(valid({ id: "a", title: "root", children: [{ id: 1 }] })).toBe(false);
  expect(S.is(Shell.Rect)({ x: 0, y: 0, width: Infinity, height: 10 })).toBe(false);
  expect(S.is(Shell.WindowState)({ theme: "dark" })).toBe(false);
  const validSource = S.is(Shell.WindowState.fields.shellSource);

  for (const mode of ["primary", "fallback", "stock", "dev", "bundled", "override"]) {
    expect(validSource(mode)).toBe(true);
  }

  expect(validSource("unknown")).toBe(false);
  expect(S.is(Methods["permissions.respond"].args)({ requestId: "x", decision: "allow" })).toBe(false);
  expect(S.is(Methods["tabs.navAction"].args)({ tabId: "t", action: "reloadBypassCache" })).toBe(true);
  expect(S.is(Methods["window.setVibrancy"].args)({ material: "glass" })).toBe(false);
  const event = S.decodeOption(S.fromJsonString(Shell.Event));
  expect(Option.isNone(event('{"_tag":"SwipeGesture","direction":"left","phase":"start","delta":5}'))).toBe(
    true,
  );
  expect(Option.isNone(event('{"_tag":"TabUpdated","tab":{"id":"1"}}'))).toBe(true);
  expect(
    Option.isSome(event('{"_tag":"CdpEvent","method":"Runtime.consoleAPICalled","params":{"type":"log"}}')),
  ).toBe(true);
});

it("preserves measured traffic lights and window identity through native updates", () => {
  const decode = S.decodeUnknownOption(Shell.Event);
  const bounds = { x: 14, y: 14, width: 52, height: 12 };
  const trafficLights = { visible: true, bounds };

  const state: Shell.WindowState = {
    bounds,
    fullscreen: false,
    focused: true,
    maximized: false,
    displays: [],
    theme: "dark",
    accentColor: "#007aff",
    trafficLights,
  };

  for (const event of [
    ShellEvent.cases.WindowStateChanged.make({ state }),
    ShellEvent.cases.PaneTabChanged.make({ windowId: "w1", tabId: "1" }),
    ShellEvent.cases.PaneTabChanged.make({ windowId: "w1" }),
    ShellEvent.cases.PaneDragDelta.make({ windowId: "w1", tabId: "1", dx: 2, dy: 4, phase: "move" }),
  ]) {
    expect(decode(event)).toEqual(Option.some(event));
  }

  expect(S.decodeOption(S.fromJsonString(Shell.Event))('{"_tag":"PaneTabChanged","tabId":"1"}')).toEqual(
    Option.none(),
  );
});

it.live("injects a native bridge, validates both sides and releases subscriptions", () =>
  Effect.gen(function* () {
    const calls: Array<{ method: Method; params: Params<Method> }> = [];
    const listeners = new Set<(event: Shell.Event) => void>();

    const bridge: ShellBridge = {
      invoke(method, params) {
        calls.push({ method, params });

        return Promise.resolve(method === "window.create" ? { windowId: "new" } : { bad: true });
      },
      subscribe(listener) {
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
    };

    const restore = Shell.setShellBridge(bridge);
    yield* Effect.addFinalizer(() => Effect.sync(restore));
    expect(Shell.isNativeShell()).toBe(true);
    const bounds = { x: 4, y: 5, width: 1200, height: 800 };
    const result = yield* Effect.promise(() => Shell.invoke("window.create", { bounds, tabId: "7" }));
    expect(result).toEqual({ windowId: "new" });

    const badResult = yield* Effect.isFailure(
      Effect.tryPromise({ try: () => Shell.invoke("tabs.list", {}), catch: String }),
    );

    const badInput = yield* Effect.isFailure(
      Effect.tryPromise({
        try: () => Shell.invoke("tabs.setZoom", { tabId: "7", zoomFactor: NaN }),
        catch: String,
      }),
    );

    expect(badResult).toBe(true);
    expect(badInput).toBe(true);
    expect(calls).toEqual([
      { method: "window.create", params: { bounds, tabId: "7" } },
      { method: "tabs.list", params: {} },
    ]);
    const events: ShellEvent[] = [];
    const stop = Shell.subscribe((event) => events.push(event));

    const event = ShellEvent.cases.PermissionRequested.make({
      tabId: "7",
      requestId: "r",
      origin: "https://test.invalid",
      permission: "camera",
    });

    for (const send of listeners) {
      send(event);
    }

    expect(events).toEqual([event]);
    stop();
    expect(listeners.size).toBe(0);
  }),
);

it.live("maintains independent tab stacks, truncates forward history and restores closed tabs", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.tryPromise({ try: () => Shell.invoke(method, params, browser), catch: String });

    const source = yield* call("tabs.create", { url: "https://one.test", contextId: "work", pinned: true });
    const tabId = source.id;
    const background = yield* call("tabs.create", { url: "https://background.test", active: false });
    expect(background.active).toBe(false);
    yield* call("tabs.navigate", { tabId, url: "https://two.test" });
    yield* call("tabs.navAction", { tabId, action: "back" });
    yield* call("tabs.navigate", { tabId, url: "https://three.test" });
    const stack = yield* call("tabs.getHistoryEntries", { tabId });
    expect(Array.map(stack.entries, (item) => item.url)).toEqual(["https://one.test", "https://three.test"]);
    expect(stack.currentIndex).toBe(1);
    yield* call("tabs.setMuted", { tabId, muted: true });
    yield* call("tabs.setZoom", { tabId, zoomFactor: 1.25 });
    const tabs = yield* call("tabs.list", {});
    expect(tabs[0]).toMatchObject({
      canGoBack: true,
      canGoForward: false,
      pinned: true,
      muted: true,
      zoomFactor: 1.25,
    });
    yield* call("tabs.close", { tabId });
    const remaining = yield* call("tabs.list", {});
    expect(remaining).toEqual([{ ...background, index: 0, active: true, lastActiveAt: expect.any(Number) }]);
    const [closed] = yield* call("sessions.recentlyClosed", {});
    const restored = yield* call("sessions.restore", { sessionId: closed.sessionId });
    expect(restored).toMatchObject({ active: true, contextId: "work", url: "https://three.test" });
    const matches = yield* call("autocomplete.query", { input: "three" });
    expect(matches.matches[0].destinationUrl).toBe("https://three.test");
    const unsupported = yield* Effect.isFailure(call("cdp.send", { method: "Page.enable" }));
    expect(unsupported).toBe(true);
  }),
);

it.live("moves a tab within the strip, keeps pinned tabs first and reports every tab's index", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.tryPromise({ try: () => Shell.invoke(method, params, browser), catch: String });

    const pinned = yield* call("tabs.create", { url: "https://pinned.test", pinned: true });
    const a = yield* call("tabs.create", { url: "https://a.test", active: false });
    const b = yield* call("tabs.create", { url: "https://b.test", active: false });
    const c = yield* call("tabs.create", { url: "https://c.test", active: false });
    const order = Effect.map(call("tabs.list", {}), (tabs) => Array.map(tabs, (tab) => [tab.id, tab.index]));
    const initial = yield* order;
    expect(initial).toEqual([
      [pinned.id, 0],
      [a.id, 1],
      [b.id, 2],
      [c.id, 3],
    ]);

    const moved = yield* call("tabs.move", { tabId: c.id, index: 1 });
    expect(moved).toEqual({ index: 1 });
    const afterMove = yield* order;
    expect(afterMove).toEqual([
      [pinned.id, 0],
      [c.id, 1],
      [a.id, 2],
      [b.id, 3],
    ]);

    // An unpinned tab can't go ahead of a pinned one, as in Chrome: it lands just after them.
    const clamped = yield* call("tabs.move", { tabId: b.id, index: 0 });
    expect(clamped).toEqual({ index: 1 });
    const afterClamp = yield* order;
    expect(afterClamp).toEqual([
      [pinned.id, 0],
      [b.id, 1],
      [c.id, 2],
      [a.id, 3],
    ]);

    const outside = yield* Effect.isFailure(call("tabs.move", { tabId: a.id, index: 4 }));
    expect(outside).toBe(true);

    // The optimistic order a page shows while the host moves the tab.
    const tabs = yield* call("tabs.list", {});
    expect(Array.map(Shell.reorder(tabs, a.id, 0), (tab) => [tab.id, tab.index])).toEqual([
      [a.id, 0],
      [pinned.id, 1],
      [b.id, 2],
      [c.id, 3],
    ]);
  }),
);

it.live("every Shell.on* subscription of a page shares one bridge subscription", () =>
  Effect.gen(function* () {
    const listeners = new Set<(event: Shell.Event) => void>();
    const subscribed: number[] = [];

    const bridge: ShellBridge = {
      invoke: () => Promise.resolve(),
      subscribe(listener) {
        subscribed.push(1);
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
    };

    const restore = Shell.setShellBridge(bridge);
    yield* Effect.addFinalizer(() => Effect.sync(restore));
    const seen: string[] = [];

    const watch = (name: string) =>
      Stream.runForEach(Shell.events, (event) =>
        Effect.sync(() => void seen.push(name + ":" + event._tag)),
      ).pipe(Effect.forkScoped);

    const first = yield* watch("tabs");
    const second = yield* watch("shortcuts");
    yield* Effect.yieldNow;
    expect(subscribed).toHaveLength(1);

    for (const send of listeners) {
      send(ShellEvent.cases.TabClosed.make({ tabId: "1" }));
    }

    yield* Effect.yieldNow;
    expect(seen).toEqual(["tabs:TabClosed", "shortcuts:TabClosed"]);
    yield* Fiber.interrupt(first);
    expect(listeners.size).toBe(1);
    yield* Fiber.interrupt(second);
    expect(listeners.size).toBe(0);
  }),
);

const contextOf = S.decodeUnknownOption(S.Struct({ contextId: S.String }));

it.live("passes context ids to and from a native bridge unchanged", () =>
  Effect.gen(function* () {
    const work = "0f8e5a52-3a1b-4c1e-9d0a-5b6c7d8e9f01";
    const calls: Array<{ method: Method; params: Params<Method> }> = [];
    const listeners = new Set<(event: Shell.Event) => void>();

    const tab = (id: string, contextId: string) => ({
      id,
      windowId: "w",
      contextId,
      url: "https://" + id + ".test/",
      title: id,
      loading: false,
      loadProgress: 1,
      audible: false,
      muted: false,
      pinned: false,
      discarded: false,
      crashed: false,
      active: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      sslState: "secure" as const,
      lastActiveAt: 0,
    });

    const bridge: ShellBridge = {
      native: true,
      invoke(method, params) {
        calls.push({ method, params });
        const created = method === "tabs.create" || method === "tabs.moveToContext";

        const contextId = Option.match(contextOf(params), {
          onNone: () => "default",
          onSome: (found) => found.contextId,
        });

        return Promise.resolve(created ? tab("new", contextId) : [tab("a", "default"), tab("b", work)]);
      },
      subscribe(listener) {
        listeners.add(listener);

        return () => listeners.delete(listener);
      },
    };

    const restore = Shell.setShellBridge(bridge);
    yield* Effect.addFinalizer(() => Effect.sync(restore));

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.promise(() => Shell.invoke(method, params));

    const created = yield* call("tabs.create", { url: "https://a.test/", contextId: work });
    const unnamed = yield* call("tabs.create", { url: "https://a.test/", contextId: "work" });
    const moved = yield* call("tabs.moveToContext", { tabId: "a", contextId: "default" });
    const listed = yield* call("tabs.list", {});

    // Neither a UUID nor a name the SDK doesn't know is rewritten or collapsed to "default".
    expect(Array.map(calls, (item) => item.params)).toEqual([
      { url: "https://a.test/", contextId: work },
      { url: "https://a.test/", contextId: "work" },
      { tabId: "a", contextId: "default" },
      {},
    ]);
    expect([created.contextId, unnamed.contextId, moved.contextId]).toEqual([work, "work", "default"]);
    expect(Array.map(listed, (item) => item.contextId)).toEqual(["default", work]);

    const events: ShellEvent[] = [];
    const stop = Shell.subscribe((event) => events.push(event));

    const sent = [
      ShellEvent.cases.TabsChanged.make({ tabs: [tab("b", work)] }),
      ShellEvent.cases.NewWindowRequested.make({
        url: "https://popup.test/",
        contextId: work,
        disposition: "foreground",
      }),
    ];

    for (const send of listeners) {
      Array.forEach(sent, send);
    }

    expect(events).toEqual(sent);
    stop();
  }),
);

it.live("the browser bridge remembers OS mode and reports it in the window state", () =>
  Effect.gen(function* () {
    const bridge = Shell.createBrowserBridge();
    const events: ShellEvent[] = [];
    const stop = bridge.subscribe((event) => events.push(event));
    const state = S.decodeUnknownEffect(Shell.WindowState);

    const read = Effect.flatMap(
      Effect.promise(() => bridge.invoke("window.getState", {})),
      state,
    );

    const before = yield* read;
    expect(before.osMode).toBe(false);
    yield* Effect.promise(() => bridge.invoke("window.setOsMode", { enabled: true }));
    const after = yield* read;
    expect(after.osMode).toBe(true);
    expect(events).toEqual([Shell.Event.cases.WindowStateChanged.make({ state: after })]);
    stop();
    // The notch fields are optional, so a host from before them still decodes.
    expect(S.is(Shell.WindowState)({ ...before, osMode: undefined })).toBe(true);
    expect(
      S.is(Shell.WindowState)({
        ...before,
        safeAreaTop: 38,
        notchLeft: { x: 0, y: 0, width: 600, height: 38 },
      }),
    ).toBe(true);
  }),
);

it.live(
  "the browser bridge publishes each strip revision before replying and closes onto the requested neighbour",
  () =>
    Effect.gen(function* () {
      const bridge = Shell.createBrowserBridge();
      const snapshots: Array<typeof ShellEvent.cases.TabsChanged.Type> = [];
      const updates: Array<typeof ShellEvent.cases.TabUpdated.Type> = [];
      bridge.subscribe((event) => {
        if (ShellEvent.guards.TabsChanged(event)) {
          snapshots.push(event);
        }

        if (ShellEvent.guards.TabUpdated(event)) {
          updates.push(event);
        }
      });

      const first = yield* Effect.promise(() =>
        Shell.invoke("tabs.create", { url: "https://a.example/" }, bridge),
      );

      expect(snapshots).toHaveLength(1);

      const second = yield* Effect.promise(() =>
        Shell.invoke("tabs.create", { url: "https://b.example/" }, bridge),
      );

      const blank = yield* Effect.promise(() =>
        Shell.invoke("tabs.create", { url: "about:blank", focus: false, focusTarget: "base" }, bridge),
      );

      expect(snapshots).toHaveLength(3);
      expect(updates.at(-1)?.revision).toEqual(snapshots.at(-1)?.revision);
      const opened = yield* Effect.promise(() => Shell.invoke("debug.state", {}, bridge));
      expect(opened).toMatchObject({
        activeTabId: blank.id,
        focusedView: "base",
        revision: 3,
      });
      yield* Effect.promise(() =>
        Shell.invoke("tabs.close", { tabId: blank.id, nextTabId: first.id }, bridge),
      );
      expect(Array.map(snapshots, (s) => s.revision)).toEqual([1, 2, 3, 4]);
      expect(Array.filter(snapshots.at(-1)?.tabs ?? [], (item) => item.active)).toMatchObject([
        { id: first.id },
      ]);
      const bounds = { x: 0, y: 0, width: 600, height: 400 };
      yield* Effect.promise(() =>
        Shell.invoke(
          "shell.setLayout",
          {
            panes: [{ bounds, tabId: first.id, zIndex: 1, shadow: false, cornerRadius: 0, visible: true }],
            overlayRects: [bounds],
            focusTarget: { kind: "tab", tabId: first.id },
          },
          bridge,
        ),
      );
      const closed = yield* Effect.promise(() => Shell.invoke("debug.state", {}, bridge));
      expect(closed).toMatchObject({
        revision: 4,
        tabIds: [first.id, second.id],
        activeTabId: first.id,
        visiblePanes: [{ tabId: first.id, bounds, visible: true }],
        declaredFocusTarget: "tab",
        declaredFocusTabId: first.id,
        focusedTabId: first.id,
        overlayVisible: true,
        overlayRectCount: 1,
      });
    }),
);

it.live("bookmark edits keep IDs and subtrees, move by index and reject cycles", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.tryPromise({ try: () => Shell.invoke(method, params, browser), catch: String });

    const folder = yield* call("bookmarks.create", { title: "Folder" });
    const parentId = Option.getOrThrow(Option.fromNullishOr(folder)).id;
    const nested = yield* call("bookmarks.create", { title: "Nested", parentId });
    const nestedId = Option.getOrThrow(Option.fromNullishOr(nested)).id;
    const page = yield* call("bookmarks.create", { title: "Old", url: "https://old.example/" });
    const id = Option.getOrThrow(Option.fromNullishOr(page)).id;
    const update = { id, parentId, title: "New", url: "https://new.example/", index: 0 };

    yield* call("bookmarks.update", update);
    yield* call("bookmarks.update", { id: parentId, title: "Renamed" });
    const cycle = yield* Effect.flip(call("bookmarks.update", { id: parentId, parentId: nestedId }));
    expect(cycle).toContain("Cannot move");
    const tree = yield* call("bookmarks.tree", {});
    expect(tree[0].children).toEqual([
      expect.objectContaining({
        title: "Renamed",
        id: parentId,
        children: [
          { id, parentId, title: update.title, url: update.url },
          expect.objectContaining({ id: nestedId }),
        ],
      }),
    ]);
    yield* call("bookmarks.remove", { id: parentId });
    const empty = yield* call("bookmarks.tree", {});
    expect(empty[0].children).toEqual([]);
    const gone = yield* Effect.flip(call("bookmarks.update", { id, title: "Gone" }));
    expect(gone).toContain("Invalid bookmark");
  }),
);

it.live("one declared slot follows focus, hides blank tabs and releases full-window capture", () =>
  Effect.gen(function* () {
    const bridge = Shell.createBrowserBridge();

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.tryPromise({ try: () => Shell.invoke(method, params, bridge), catch: String });

    const first = yield* call("tabs.create", { url: "https://work.example/" });
    yield* call("shell.setLayout", {
      panes: [],
      overlayRects: [],
      overlayFullWindow: true,
      focusTarget: { kind: "overlay" },
      activePane: { insets: { left: 220, top: 40, right: 0, bottom: 0 }, hideOnBlank: true },
    });
    const opened = yield* call("debug.state", {});
    expect(opened).toMatchObject({
      activePaneMode: true,
      overlayVisible: true,
      overlayFullWindow: true,
      focusedView: "overlay",
      visiblePanes: [{ tabId: first.id, bounds: { x: 220, y: 40 } }],
    });
    const blank = yield* call("tabs.create", { url: "about:blank" });
    const hidden = yield* call("debug.state", {});
    expect(hidden.visiblePanes).toEqual([]);
    yield* call("tabs.navigate", { tabId: blank.id, url: "https://news.example/" });
    const navigated = yield* call("debug.state", {});
    expect(navigated.visiblePanes).toMatchObject([{ tabId: blank.id }]);
    yield* call("tabs.focus", { tabId: first.id });
    const focused = yield* call("debug.state", {});
    expect(focused.visiblePanes).toMatchObject([{ tabId: first.id }]);
    yield* call("shell.setLayout", {
      activePane: null,
      panes: [],
      overlayRects: [],
      overlayFullWindow: false,
    });
    const closed = yield* call("debug.state", {});
    expect(closed).toMatchObject({
      activePaneMode: false,
      overlayVisible: false,
      overlayFullWindow: false,
      visiblePanes: [],
    });
  }),
);

it.live("scopes permissions by Space and origin and rejects changes after navigation", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();

    const call = <K extends Method>(method: K, params: Params<K>) =>
      Effect.tryPromise({ try: () => Shell.invoke(method, params, browser), catch: String });

    const origin = "https://example.org";
    const source = yield* call("tabs.create", { url: origin + "/one", contextId: "work" });
    const target = { tabId: source.id, origin };
    const permission = { ...target, type: "camera", setting: "allow" as const };
    const result = yield* call("siteInfo.setPermission", permission);
    expect(result).toEqual({ ok: true });
    const duplicate = yield* call("tabs.duplicate", { tabId: source.id });
    const info = yield* call("siteInfo.get", duplicate);
    expect(info.permissions).toContainEqual({ type: "camera", setting: "allow", isSet: true });
    const other = yield* call("tabs.create", { url: origin, contextId: "personal" });
    const separate = yield* call("siteInfo.get", { tabId: other.id });
    expect(separate.permissions).toContainEqual({ type: "camera", setting: "default", isSet: false });
    yield* call("tabs.navigate", { tabId: source.id, url: "http://different.example" });
    const staleClear = yield* Effect.isFailure(call("siteInfo.clearData", target));
    const stalePermission = yield* Effect.isFailure(call("siteInfo.setPermission", permission));
    expect(staleClear).toBe(true);
    expect(stalePermission).toBe(true);
    const current = yield* call("siteInfo.get", { tabId: source.id });
    expect(current.securityState).toBe("insecure");
    expect(current.permissions).toContainEqual({ type: "camera", setting: "default", isSet: false });
  }),
);

it.live("refuses to detach the only tab and leaves it active", () =>
  Effect.gen(function* () {
    const bridge = Shell.createBrowserBridge();
    const tab = yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank" }, bridge));

    const error = yield* Effect.flip(
      Effect.tryPromise({
        try: () => Shell.invoke("tabs.detach", { tabId: tab.id }, bridge),
        catch: String,
      }),
    );

    expect(error).toContain("only tab");
    const tabs = yield* Effect.promise(() => Shell.invoke("tabs.list", {}, bridge));
    expect(tabs).toMatchObject([{ id: tab.id, active: true }]);
  }),
);

it.live(
  "the preview shell answers pending requests once and never returns issued secrets from later queries",
  () =>
    Effect.gen(function* () {
      const bridge = Shell.createBrowserBridge([], {
        access: {
          clients: [],
          pending: [
            { requestId: "approve", clientName: "Editor", requestedAt: 1000, vaultIds: ["personal"] },
            { requestId: "deny", clientName: "Reader", requestedAt: 1100 },
          ],
        },
      });

      const events: ShellEvent[] = [];
      const stop = Shell.subscribe((event) => events.push(event), bridge);

      const approval = yield* Effect.promise(() =>
        Shell.invoke("agentAccess.approveRequest", { requestId: "approve" }, bridge),
      );

      expect(approval.ok).toBe(true);

      const repeat = yield* Effect.promise(() =>
        Shell.invoke("agentAccess.approveRequest", { requestId: "approve" }, bridge),
      );

      expect(repeat).toEqual({
        ok: false,
        clientId: "",
      });

      const denial = yield* Effect.promise(() =>
        Shell.invoke("agentAccess.denyRequest", { requestId: "deny" }, bridge),
      );

      expect(denial).toEqual({ ok: true });

      const issued = yield* Effect.promise(() =>
        Shell.invoke("agentAccess.createHeadlessToken", { name: "Job" }, bridge),
      );

      expect(issued.token).toMatch(/^preview-/);

      const revoke = yield* Effect.promise(() =>
        Shell.invoke("agentAccess.revokeClient", { clientId: approval.clientId }, bridge),
      );

      expect(revoke).toEqual({
        ok: true,
      });
      const result = yield* Effect.promise(() => Shell.invoke("agentAccess.listClients", {}, bridge));
      expect(result.pending).toEqual([]);
      expect(result.clients).toEqual([
        { id: issued.clientId, name: "Job", kind: "headless", createdAt: issued.createdAt, scope: "full" },
        {
          id: approval.clientId,
          name: "Editor",
          vaultIds: ["personal"],
          kind: "interactive",
          createdAt: expect.any(Number),
          revokedAt: expect.any(Number),
          scope: "full",
        },
      ]);
      expect(events).toEqual(Array.makeBy(4, () => ShellEvent.cases.AgentAccessChanged.make({})));
      const prefs = yield* Effect.promise(() => Shell.invoke("shellStorage.loadPrefs", {}, bridge));
      expect(prefs).toBeNull();
      stop();
    }),
);

it.live("the preview shell issues sq-pair tickets, scopes tokens and manages identities and conflicts", () =>
  Effect.gen(function* () {
    const bridge = Shell.createBrowserBridge([], {
      vaults: [
        { vaultId: "personal", name: "Personal", color: "#4f46e5", contextIds: ["ctx-personal"] },
        { vaultId: "work", name: "Work", color: "#0ea5e9" },
      ],
      conflicts: [
        {
          conflictId: "conflict-1",
          vaultId: "work",
          siteKey: "github.com",
          winnerEpoch: 4,
          loserEpoch: 3,
          createdAt: 1000,
        },
      ],
    });

    const invoke = <K extends Method>(method: K, params: Params<K>) =>
      Effect.promise(() => Shell.invoke(method, params, bridge));

    const listed = yield* invoke("vaults.list", {});
    expect(Array.map(listed.vaults, (vault) => vault.vaultId)).toEqual(["personal", "work"]);
    expect(listed.bindings).toEqual([{ contextId: "ctx-personal", vaultId: "personal" }]);

    const created = yield* invoke("vaults.create", { name: "Client A" });
    expect(created).toMatchObject({ vaultId: "client-a", name: "Client A", contextIds: [] });
    expect((yield* invoke("vaults.bindContext", { vaultId: "client-a", contextId: "ctx-work" })).ok).toBe(
      true,
    );
    expect((yield* invoke("vaults.bindContext", { vaultId: "missing", contextId: "ctx" })).ok).toBe(false);

    const afterBind = yield* invoke("vaults.list", {});
    expect(
      Option.getOrUndefined(Array.findFirst(afterBind.vaults, (vault) => vault.vaultId === "client-a"))
        ?.contextIds,
    ).toEqual(["ctx-work"]);
    expect(afterBind.bindings).toContainEqual({ contextId: "ctx-work", vaultId: "client-a" });

    const conflicts = yield* invoke("conflicts.list", {});
    expect(conflicts.conflicts).toHaveLength(1);
    expect((yield* invoke("conflicts.restore", { conflictId: "conflict-1" })).ok).toBe(true);
    expect((yield* invoke("conflicts.restore", { conflictId: "conflict-1" })).ok).toBe(false);
    expect((yield* invoke("conflicts.list", {})).conflicts).toEqual([]);

    const pairing = yield* invoke("hosting.pair", { vaultIds: ["work"] });
    expect(Struct.keys(pairing)).toEqual(["code", "pairingCodeId"]);
    expect(Str.startsWith(pairing.code, "sq-pair:")).toBe(true);
    expect((yield* invoke("hosting.connect", { code: pairing.code })).ok).toBe(true);
    expect((yield* invoke("hosting.getStatus", {})).remoteHost).toBe("iroh");

    const token = yield* invoke("agentAccess.createHeadlessToken", { name: "Scoped", vaultIds: ["work"] });
    expect(token.vaultIds).toEqual(["work"]);
    const clients = yield* invoke("agentAccess.listClients", { activeOnly: true });
    expect(
      Option.getOrUndefined(Array.findFirst(clients.clients, (client) => client.id === token.clientId))
        ?.vaultIds,
    ).toEqual(["work"]);
  }),
);

it.live("pages active clients without counting expired approvals or losing pending requests", () =>
  Effect.gen(function* () {
    const base = { name: "Editor", kind: "interactive", scope: "full" } as const;
    const expiresAt = Number.MAX_SAFE_INTEGER;
    const pending = [{ requestId: "pending", requestedAt: 1, clientName: "New editor", expiresAt }];

    const bridge = Shell.createBrowserBridge([], {
      access: {
        clients: [
          { ...base, id: "revoked", createdAt: 103, revokedAt: 104 },
          { ...base, id: "expired", createdAt: 102, expiresAt: 1 },
          { ...base, id: "approved", createdAt: 101, expiresAt },
          ...Array.makeBy(100, (index) => ({ ...base, id: String(index), createdAt: index })),
        ],
        pending,
      },
    });

    const page = (offset: number) =>
      Effect.promise(() => Shell.invoke("agentAccess.listClients", { activeOnly: true, offset }, bridge));

    const first = yield* page(0);
    expect(first).toMatchObject({ total: 101, offset: 0, hasMore: true, pending });
    expect(first.clients).toHaveLength(100);
    expect(first.clients[0]).toMatchObject({ id: "approved", expiresAt });
    const last = yield* page(100);
    expect(last).toMatchObject({ total: 101, offset: 100, hasMore: false, pending, clients: [{ id: "0" }] });

    const revoke = yield* Effect.promise(() =>
      Shell.invoke("agentAccess.revokeClient", { clientId: "0" }, bridge),
    );

    expect(revoke).toEqual({ ok: true });
    const after = yield* page(0);
    expect(after).toMatchObject({ total: 100, hasMore: false, pending });
    const params = S.is(Methods["agentAccess.listClients"].args);
    expect(params({ offset: -1 })).toBe(false);
    expect(params({ offset: 0.5 })).toBe(false);
    expect(params({ offset: 2_147_483_648 })).toBe(false);
    expect(params({ activeOnly: "true" })).toBe(false);
  }),
);

it.live("the bridge validates host status and client scopes and preserves local-only Spaces", () =>
  Effect.gen(function* () {
    const bridge = Shell.createBrowserBridge([], {
      spaces: [{ id: "s", label: "Local", color: "red", localOnly: true }],
    });

    const result = yield* Effect.promise(() => Shell.invoke("spaces.list", {}, bridge));
    const event = ShellEvent.cases.SpacesChanged.make(result);

    expect(S.is(ShellEvent)(event)).toBe(true);
    expect(event.spaces[0]?.localOnly).toBe(true);
    expect(
      S.is(Methods["hosting.getStatus"].success)({
        enabled: true,
        running: true,
        transportReady: true,
        crashes: 0,
        connectedDevices: 1,
      }),
    ).toBe(false);
    expect(
      S.is(Methods["agentAccess.listClients"].success)({
        clients: [{ id: "x", name: "client", kind: "headless", createdAt: 0, scope: "invalid" }],
        pending: [],
      }),
    ).toBe(false);
    const reset = yield* Effect.promise(() => Shell.invoke("shell.setUiOverride", { dir: null }, bridge));
    expect(reset).toEqual({ ok: true });
    const source = yield* Effect.promise(() => Shell.invoke("shell.getUiSource", {}, bridge));
    expect(source.mode).toBe("bundled");
  }),
);
