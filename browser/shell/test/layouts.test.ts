import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option } from "effect";

import { HtmlLocator, HtmlPlay, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { Overlay } from "../src/overlay.ts";
import { ShellApp } from "../src/app.ts";
import { Msg } from "../src/model.ts";
import { Bus } from "../src/bus.ts";
import { tabMime } from "../src/layouts.ts";
import {
  askToLeave,
  contexts,
  autocompleteUpdate,
  googleMatch,
  googleSearch,
  memoryBus,
  memoryWorkspace,
  recordingBridge,
} from "./support.ts";

const props = (native = false) => ({
  viewport: { width: 1280, height: 900 },
  origin: "http://shell.test",
  native,
  bus: "test-bus",
});

const label = (name: string) => Locator.attr("aria-label", name);

const open = (url: string, contextId: string, active = true) =>
  Effect.promise(() => Shell.invoke("tabs.create", { url, contextId, active }));

const listTabs = Effect.promise(() => Shell.invoke("tabs.list", {}));

const services = <A>(bus: Layer.Layer<A>, workspace = memoryWorkspace()) =>
  Layer.mergeAll(Shell.layer, workspace.layer, bus, TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

const snapshot = (id: string, contextId: string, extra: Partial<Shell.Tab> = {}): Shell.Tab => ({
  id,
  windowId: "w",
  contextId,
  url: "https://" + id + ".example/",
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
  sslState: "secure",
  lastActiveAt: 0,
  ...extra,
});

it.live("Chrome's shortcuts walk tabs in the order they're shown, reopen, stop and mute", () =>
  Effect.gen(function* () {
    // The inactive Space interleaves with a pinned tab and three regular tabs.
    const tabs = [
      snapshot("inbox", contexts.personal),
      snapshot("docs", "default", { active: true, loading: true, loadProgress: 0.4, audible: true }),
      snapshot("board", "default"),
      snapshot("mail", "default"),
      snapshot("cal", "default", { pinned: true }),
    ];

    const pending = Promise.withResolvers<void>();

    const { calls, emit, install } = recordingBridge({
      "tabs.list": () => tabs,
      "tabs.focus": ({ tabId }) => {
        const activated = Array.map(tabs, (tab) => ({ ...tab, active: tab.id === tabId }));
        emit(Shell.Event.cases.TabsChanged.make({ tabs: activated }));
      },
      "tabs.close": () => pending.promise,
      "tabs.stop": () => undefined,
      "tabs.reload": () => undefined,
      "tabs.setMuted": () => undefined,
      "sessions.restore": () => snapshot("reopened", contexts.work, { active: true }),
    });

    yield* install;
    const { layer } = yield* memoryBus;

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      const shortcut = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));

      const params = (method: string) =>
        Array.map(
          Array.filter(calls, (call) => call.method === method),
          (call) => call.params,
        );

      yield* TestHost.settle;

      const registered = Array.map(
        Array.filter(calls, (call) => call.method === "shortcuts.register"),
        (call) => call.params,
      );

      for (const accelerator of [
        "CmdOrCtrl+Shift+T",
        "CmdOrCtrl+1",
        "CmdOrCtrl+9",
        "Alt+1",
        "Alt+9",
        "Ctrl+Tab",
        "CmdOrCtrl+F",
        "CmdOrCtrl+=",
      ]) {
        expect(registered).toContainEqual(expect.objectContaining({ accelerator }));
      }

      // The sidebar shows them pinned first, then regular tabs: the order the shortcuts walk.
      expect(Array.map(root.all(Locator.className("favorite")), (tab) => tab.attrs?.title)).toEqual(["cal"]);
      expect(Array.map(root.all(Locator.className("tab-title")), Locator.textOf)).toEqual([
        "docs",
        "board",
        "mail",
      ]);

      yield* Effect.forEach(
        ["tab1", "tab3", "lastTab", "nextTabArrow", "previousTabArrow", "nextTabPage", "tab8"],
        (id) =>
          Effect.gen(function* () {
            shortcut(id);
            yield* TestHost.settle;
            expect(root.model()?.selecting).toEqual(Option.none());
            // Each relative shortcut starts on docs, between cal and board.
            emit(Shell.Event.cases.TabsChanged.make({ tabs }));
            yield* TestHost.settle;
          }),
        { concurrency: 1 },
      );

      // tab8 has no tab to go to, so nothing else is focused.
      expect(params("tabs.focus")).toEqual([
        { tabId: "cal" },
        { tabId: "board" },
        { tabId: "mail" },
        { tabId: "board" },
        { tabId: "cal" },
        { tabId: "board" },
      ]);

      // While the page loads, Stop takes Reload's place.
      expect(root.all(label("Reload"))).toHaveLength(0);
      Locator.fire(root.get(label("Stop")), "click");
      yield* TestHost.settle;
      expect(params("tabs.stop")).toEqual([{ tabId: "docs" }]);

      shortcut("hardReload");
      yield* TestHost.settle;
      expect(params("tabs.reload")).toEqual([{ tabId: "docs", bypassCache: true }]);

      Locator.fire(root.get(label("Mute docs")), "click");
      yield* TestHost.settle;
      expect(params("tabs.setMuted")).toEqual([{ tabId: "docs", muted: true }]);

      // A middle click closes a tab; a quick second ⌘W closes the next one, not the same one twice.
      Locator.fire(root.all(Locator.className("tab-row"))[2], "mouseup", { button: 1 });
      yield* TestHost.settle;
      shortcut("closeTab");
      yield* TestHost.settle;
      shortcut("closeTab");
      yield* TestHost.settle;
      expect(params("tabs.close")).toEqual([
        { tabId: "mail" },
        { tabId: "docs", nextTabId: "board" },
        { tabId: "board", nextTabId: "cal" },
      ]);

      pending.resolve();
      yield* TestHost.settle;
      shortcut("reopenTab");
      yield* TestHost.settle;
      expect(params("sessions.restore")).toEqual([{}]);
      expect(params("tabs.focus").at(-1)).toEqual({ tabId: "reopened" });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("omnibox completes only forward edits and submits the default destination", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge({
      "autocomplete.query": () => ({
        matches: [
          {
            contents: "google.com",
            description: "Google",
            destinationUrl: "https://www.google.com/",
            type: "history",
            relevance: 100,
            allowedToBeDefaultMatch: true,
            inlineAutocompletion: "ogle.com",
          },
        ],
      }),
    });

    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props(), standalone: false });
      const shell = yield* TestHost.mount(ShellApp, props());
      const address = () => root.get(label("Address and search bar"));

      const edit = (inputType: string, caret: number) =>
        Locator.fire(address(), "input", {
          value: "go",
          inputType,
          selectionStart: caret,
          selectionEnd: caret,
        });

      yield* TestHost.settle;
      Locator.fire(shell.get(label("Address and search bar")), "click");
      yield* TestHost.settle;
      edit("insertText", 2);
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ draft: "go", suffix: "ogle.com", preventInline: false });
      edit("deleteContentBackward", 2);
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ draft: "go", suffix: "", preventInline: true });
      expect(Array.findLast(calls, (call) => call.method === "autocomplete.query")).toEqual(
        Option.some({
          method: "autocomplete.query",
          params: { input: "go", preventInlineAutocomplete: true },
        }),
      );
      edit("insertText", 1);
      yield* TestHost.settle;
      expect(root.model()?.omnibox.suffix).toBe("");
      edit("insertText", 2);
      yield* TestHost.settle;
      expect(root.model()?.omnibox.suffix).toBe("ogle.com");
      Locator.fire(address(), "keydown", {
        key: "Enter",
        alt: false,
        ctrl: false,
        meta: false,
        shift: false,
      });
      yield* TestHost.settle;
      expect(Array.findLast(calls, (call) => call.method === "tabs.navigate")).toEqual(
        Option.some({ method: "tabs.navigate", params: { tabId: work.id, url: "https://www.google.com/" } }),
      );
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("omnibox arrows stop at the default match and the last suggestion", () =>
  Effect.gen(function* () {
    const { install } = recordingBridge({
      "autocomplete.query": () => ({
        matches: [
          {
            contents: "work.example",
            description: "Work",
            destinationUrl: "https://work.example/",
            type: "history",
            relevance: 100,
          },
          {
            contents: "work docs",
            fillIntoEdit: "work documents",
            description: "",
            destinationUrl: "https://search.example/?q=work",
            type: "search",
            isSearch: true,
            relevance: 90,
          },
        ],
      }),
    });

    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props());
      const play = yield* HtmlPlay.make(Overlay, { ...props(), standalone: false });
      const address = HtmlLocator.role("textbox", { name: "Address and search bar" });
      Locator.fire(shell.get(label("Address and search bar")), "click");
      yield* TestHost.settle;
      yield* play.type(address, "work");
      yield* play.keydown(address, "ArrowUp");
      expect(play.root.model()?.omnibox.cursor).toBe(0);
      yield* play.keydown(address, "ArrowDown");
      expect(play.root.model()?.omnibox.cursor).toBe(1);
      yield* play.expect(address).toHaveValue("work documents");
      yield* play.keydown(address, "ArrowDown");
      expect(play.root.model()?.omnibox.cursor).toBe(1);
      yield* play.keydown(address, "ArrowUp");
      expect(play.root.model()?.omnibox.cursor).toBe(0);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("Space buttons, keyboard shortcuts and drops stay scoped to this window", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge();
    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    const mail = yield* open("https://mail.example/", contexts.personal, false);

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(ShellApp, props());
      const shortcut = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));
      const personal = HtmlLocator.role("tab", { name: "Personal" });
      yield* play.click(personal);
      yield* play.expect(personal).toHaveAttribute("data-active", "true");
      expect(play.root.get(label("Personal")).attrs?.title).toMatch(/^Personal \((Alt\+|⌥)3\)$/);
      expect(play.root.get(Locator.className("space-header")).attrs?.title).toBe("Personal");
      expect(play.root.model()?.activeSpaceId).toBe(contexts.personal);
      const selected = yield* listTabs;
      expect(Option.getOrThrow(Array.findFirst(selected, (tab) => tab.active)).id).toBe(mail.id);

      shortcut("space1");
      yield* TestHost.settle;
      expect(play.root.get(Locator.className("space-header")).attrs?.title).toBe("Default");
      expect(play.root.all(Locator.text("No tabs", { exact: true }))).toHaveLength(1);
      yield* Effect.promise(() => Shell.invoke("tabs.setMuted", { tabId: mail.id, muted: true }));
      shortcut("nextTab");
      yield* TestHost.settle;
      expect(play.root.model()?.activeSpaceId).toBe("default");
      shortcut("newTab");
      yield* TestHost.settle;
      expect(Array.findLast(calls, (call) => call.method === "tabs.create")).toEqual(
        Option.some(expect.objectContaining({ params: expect.objectContaining({ contextId: "default" }) })),
      );

      yield* Effect.promise(() => Shell.invoke("tabs.focus", { tabId: work.id }));
      yield* TestHost.settle;
      expect(play.root.model()?.activeSpaceId).toBe(contexts.work);
      const target = play.root.get(label("Personal"));
      Locator.fire(target, "drop", {
        data: { [tabMime]: work.id },
        files: [],
        x: 1,
        y: 1,
        width: 34,
        height: 26,
      });
      yield* TestHost.settle;
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "tabs.moveToContext",
          params: { tabId: work.id, contextId: contexts.personal },
        }),
      );

      yield* play.click(HtmlLocator.role("tab", { name: "Work" }));
      expect(play.root.model()?.activeSpaceId).toEqual(contexts.work);
      shortcut("newTab");
      yield* TestHost.settle;
      const created = yield* listTabs;
      expect(Option.getOrThrow(Array.findFirst(created, (tab) => tab.active)).contextId).toBe(contexts.work);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("sidebar pointer capture, bounds, keyboard adjustments and reset share the pane width", () =>
  Effect.gen(function* () {
    yield* recordingBridge().install;
    const { layer } = yield* memoryBus;
    const workspace = memoryWorkspace();
    yield* open("https://work.example/", contexts.work);
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(ShellApp, props());
      const handle = HtmlLocator.role("separator", { name: "Resize sidebar" });
      const divider = () => play.root.get(label("Resize sidebar"));

      const check = (width: number) => {
        expect(play.root.model()?.sidebarWidth).toBe(width);
        expect(play.root.get(Locator.className("browser-window")).attrs?.style).toContain(
          "--sidebar-w:" + width + "px",
        );
        expect(play.root.get(Locator.tag("malleable-layout")).attrs?.["active-pane"]).toContain(
          '"left":' + width,
        );
        expect(divider().attrs?.["aria-valuenow"]).toBe(String(width));
      };

      yield* play.focus(handle);
      yield* play.keydown(handle, "ArrowLeft");
      check(208);
      yield* play.keydown(handle, "Home");
      check(220);
      Locator.fire(divider(), "pointerdown", { button: 0, pointerId: 1, x: 217, y: 100 });
      yield* TestHost.settle;

      for (const [x, width] of [
        [600, 380],
        [10, 180],
        [297, 300],
      ] as const) {
        Locator.fire(divider(), "pointermove", { pointerId: 1, x, y: 100 });
        yield* TestHost.settle;
        check(width);
      }

      Locator.fire(divider(), "pointerup", { pointerId: 1, x: 297, y: 100 });
      yield* TestHost.settle;
      expect(workspace.latest()?.sidebarWidth).toBe(300);
      const writes = workspace.saves.length;

      Locator.fire(divider(), "pointerdown", { button: 0, pointerId: 1, x: 297, y: 100 });
      yield* TestHost.settle;
      Locator.fire(divider(), "pointerup", { pointerId: 1, x: 297, y: 100 });
      yield* TestHost.settle;
      expect(workspace.saves).toHaveLength(writes);
      Locator.fire(divider(), "dblclick");
      yield* TestHost.settle;
      check(220);
      expect(workspace.latest()?.sidebarWidth).toBe(220);
    }).pipe(Effect.provide(services(layer, workspace)));
  }),
);

it.effect("TabUpdated clears the loading spinner, updates title and sets secure sslState", () =>
  Effect.gen(function* () {
    const { emit, install } = recordingBridge();
    yield* install;
    const { sent, layer } = yield* memoryBus;
    const created = yield* open("https://x.com/", contexts.work);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      yield* TestHost.settle;

      emit(
        Shell.Event.cases.TabUpdated.make({
          tab: {
            ...created,
            title: "https://x.com/",
            loading: true,
            loadProgress: 0.5,
            sslState: "neutral",
          },
        }),
      );
      yield* TestHost.settle;

      expect(root.all(Locator.className("spinner"))).toHaveLength(1);
      expect(root.all(Locator.className("progress-line"))).toHaveLength(1);
      expect(root.all(label("Connection is not secure"))).toHaveLength(1);

      emit(
        Shell.Event.cases.TabUpdated.make({
          tab: {
            ...created,
            title: "Home / X",
            loading: false,
            loadProgress: 1,
            sslState: "secure",
          },
        }),
      );
      yield* TestHost.settle;

      expect(root.all(Locator.className("spinner"))).toHaveLength(0);
      expect(root.all(Locator.className("progress-line"))).toHaveLength(0);
      expect(root.all(label("Secure connection"))).toHaveLength(1);
      expect(root.text()).toContain("Home / X");
      expect(Array.findLast(sent, Bus.guards.Tabs)).toEqual(
        Option.some(
          expect.objectContaining({
            tabs: [expect.objectContaining({ id: created.id, title: "Home / X", loading: false })],
          }),
        ),
      );

      // Blank new tabs never flash a loading spinner on their icon or toolbar.
      emit(
        Shell.Event.cases.TabUpdated.make({
          tab: {
            ...created,
            url: "about:blank",
            title: "",
            loading: true,
            loadProgress: 0.1,
          },
        }),
      );
      yield* TestHost.settle;

      expect(root.all(Locator.className("spinner"))).toHaveLength(0);
      expect(root.all(Locator.className("progress-line"))).toHaveLength(0);
      expect(root.all(label("Reload"))).toHaveLength(1);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("omnibox streams the default match and ignores older, unrelated and closed updates", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge({
      "autocomplete.query": ({ input }) => ({ input, queryId: 4, done: false, matches: [] }),
    });

    yield* install;
    const { layer, sent } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props(), standalone: false });
      const shell = yield* TestHost.mount(ShellApp, props());
      const address = () => root.get(label("Address and search bar"));
      yield* TestHost.settle;
      Locator.fire(shell.get(label("Address and search bar")), "click");
      yield* TestHost.settle;
      Locator.fire(address(), "input", {
        value: "go",
        inputType: "insertText",
        selectionStart: 2,
        selectionEnd: 2,
      });
      yield* TestHost.settle;
      const queries = () => Array.filter(calls, (call) => call.method === "autocomplete.query");
      const count = queries().length;
      emit(autocompleteUpdate(3, "go", [googleMatch]));
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ queryId: 4, matches: [], suffix: "" });
      emit(autocompleteUpdate(5, "go", [googleMatch, googleSearch], false));
      yield* TestHost.settle;
      expect(root.model()?.omnibox.suffix).toBe("ogle.com");
      const matches = [{ ...googleMatch, faviconDataUrl: "data:image/png;base64,Zw==" }, googleSearch];
      emit(autocompleteUpdate(5, "go", matches));
      emit(autocompleteUpdate(4, "go", []));
      emit(autocompleteUpdate(6, "gone", []));
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ queryId: 5, matches, suffix: "ogle.com" });
      expect(Array.filter(sent, Bus.guards.Omnibox)).toHaveLength(1);
      expect(root.get(Locator.tag("img")).attrs?.src).toBe("data:image/png;base64,Zw==");
      expect(queries()).toHaveLength(count);
      Locator.fire(address(), "keydown", {
        key: "Enter",
        alt: false,
        ctrl: false,
        meta: false,
        shift: false,
      });
      yield* TestHost.settle;
      expect(Array.findLast(calls, (call) => call.method === "tabs.navigate")).toEqual(
        Option.some({ method: "tabs.navigate", params: { tabId: work.id, url: googleMatch.destinationUrl } }),
      );
      emit(autocompleteUpdate(7, "go", matches));
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ open: false, matches: [], suffix: "" });
      expect(root.model()?.omnibox.queryId).toBeUndefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live(
  "closing a new tab immediately drops it from view, switches the pane and leaves omnibox editing",
  () =>
    Effect.gen(function* () {
      const pending = Promise.withResolvers<void>();

      const { emit, install } = recordingBridge({
        "tabs.close": () => pending.promise,
        "tabs.focus": () => undefined,
      });

      yield* install;
      const { layer } = yield* memoryBus;
      const reddit = yield* open("https://www.reddit.com/r/popular/", contexts.work);
      const blank = yield* open("about:blank", contexts.work);

      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(ShellApp, props());
        yield* TestHost.settle;

        emit(Shell.Event.cases.Accelerator.make({ id: "focusOmnibox", accelerator: "CmdOrCtrl+L" }));
        yield* TestHost.settle;
        expect(root.model()?.omnibox.kind).toBe("editing");
        expect(root.all(Locator.className("tab-row"))).toHaveLength(2);

        // Before Chromium's TabsChanged arrives, ⌘W drops the closing tab from the sidebar, hands the
        // visible pane to the surviving tab and exits omnibox editing so the surviving URL shows at once.
        emit(Shell.Event.cases.Accelerator.make({ id: "closeTab", accelerator: "CmdOrCtrl+W" }));
        yield* TestHost.settle;

        expect(root.model()?.closing).toEqual([blank.id]);
        expect(root.model()?.omnibox.kind).toBe("idle");
        expect(root.all(Locator.className("tab-row"))).toHaveLength(1);
        expect(root.all(Locator.attr("tab", blank.id))).toHaveLength(0);
        expect(root.get(Locator.attr("tab", reddit.id)).attrs?.hidden).toBeUndefined();

        // A beforeunload dialog can defer removal indefinitely after the command returns.
        pending.resolve();
        yield* TestHost.settle;
        expect(root.all(Locator.className("tab-row"))).toHaveLength(1);
        emit(askToLeave(blank.id));
        yield* TestHost.settle;
        expect(root.model()?.closing).toEqual([]);
        expect(root.model()?.activeSpaceId).toBe(contexts.work);
        expect(root.get(Locator.attr("tab", blank.id)).attrs?.hidden).toBe("");
        expect(root.all(Locator.className("tab-row"))).toHaveLength(2);
        expect(root.all(Locator.className("new-tab"))).toHaveLength(1);
      }).pipe(Effect.provide(services(layer)));
    }),
);

it.live("omnibox selectionchange ignores the inline suffix and Backspace keeps matches visible", () =>
  Effect.gen(function* () {
    const { install } = recordingBridge({
      "autocomplete.query": ({ input }) => ({ input, queryId: 9, done: true, matches: [googleMatch] }),
    });

    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props(), standalone: false });
      const shell = yield* TestHost.mount(ShellApp, props());
      const address = () => root.get(label("Address and search bar"));
      yield* TestHost.settle;

      Locator.fire(shell.get(label("Address and search bar")), "click");
      yield* TestHost.settle;
      Locator.fire(address(), "input", {
        value: "go",
        inputType: "insertText",
        selectionStart: 2,
        selectionEnd: 2,
      });
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({ draft: "go", suffix: "ogle.com", preventInline: false });

      // Selecting the inline completion range (2..10) must not cancel inline completion.
      Locator.fire(address(), "selectionchange", { selectionStart: 2, selectionEnd: 10 });
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({
        draft: "go",
        suffix: "ogle.com",
        preventInline: false,
        matches: [googleMatch],
      });

      // Moving the caret clears only the suffix and keeps the rendered matches steady.
      Locator.fire(address(), "selectionchange", { selectionStart: 1, selectionEnd: 1 });
      yield* TestHost.settle;
      expect(root.model()?.omnibox).toMatchObject({
        draft: "go",
        suffix: "",
        preventInline: true,
        matches: [googleMatch],
      });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("the bookmarks bar takes no space until a page is saved and leaves with the last one", () =>
  Effect.gen(function* () {
    const { install } = recordingBridge();
    yield* install;
    const { layer, bus } = yield* memoryBus;
    const page = yield* open("https://news.example/", "default");
    yield* open("about:blank", "default");

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      yield* TestHost.settle;

      const expectBar = (shown: boolean) => {
        expect(root.all(label("Bookmarks Bar"))).toHaveLength(shown ? 1 : 0);
        expect(root.get(Locator.className("new-tab")).attrs?.style).toContain(shown ? "top:70px" : "top:40px");
      };

      const refresh = bus.post(Bus.cases.BookmarksChanged.make({})).pipe(Effect.andThen(TestHost.settle));
      expectBar(false);
      const saved = yield* Effect.promise(() =>
        Shell.invoke("bookmarks.create", { title: "News", url: page.url }),
      );
      yield* refresh;
      expectBar(true);
      expect(root.all(label("News"))).toHaveLength(1);
      yield* Effect.promise(() => Shell.invoke("bookmarks.remove", { id: Option.getOrThrow(Option.fromNullishOr(saved)).id }));
      yield* refresh;
      expectBar(false);

      // Nothing is on screen to hide, so the shortcut can only ask for the bar.
      yield* bus.post(Bus.cases.ToggleBookmarksBar.make({}));
      yield* TestHost.settle;
      expect(root.model()?.bookmarksBarMode).toBe("always");
      expectBar(false);
      yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "News", url: page.url }));
      yield* refresh;
      expectBar(true);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("one New Tab bar overflows, sends menus to Layer 2, and opens modified links in the background", () =>
  Effect.gen(function* () {
    const { install, emit, calls } = recordingBridge();
    yield* install;
    const { layer, sent, bus } = yield* memoryBus;
    const page = yield* open("https://news.example/", "default");
    const blank = yield* open("about:blank", "default");
    yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Reading", url: page.url }));
    yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Folder" }));

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      yield* TestHost.settle;

      const menu = () => {
        Locator.fire(root.get(label("Reading")), "contextmenu", { x: 300, y: 52 });
        Locator.fire(root.get(label("Folder")), "click", {});
      };

      expect(root.model()?.bookmarksBarMode).toBe("new-tab");
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(1);
      root.send(Msg.BookmarkCapacity({ count: 1 }));
      yield* TestHost.settle;
      const overflow = root.get(label("More bookmarks"));
      expect(Locator.textOf(overflow)).toBe("»");
      Locator.fire(overflow, "click");
      yield* TestHost.settle;
      expect(Array.filter(sent, Bus.guards.BookmarkFolder)).toMatchObject([
        { mode: "new-tab", node: { overflow: [{ title: "Folder", parentId: "bar" }] } },
      ]);
      root.send(Msg.BookmarkCapacity({ count: 2 }));
      yield* TestHost.settle;
      expect(root.all(label("More bookmarks"))).toHaveLength(0);
      menu();
      Locator.fire(root.get(label("Reading")), "mouseup", { button: 1 });
      Locator.fire(root.get(Locator.inside(Locator.className("top-sites"), Locator.tag("button"))), "click", {
        meta: true,
      });
      yield* TestHost.settle;
      expect(Array.filter(sent, Bus.guards.BookmarkMenu)).toMatchObject([
        { tabId: blank.id, x: 300, y: 52, node: { title: "Reading" } },
      ]);
      expect(Array.filter(sent, Bus.guards.BookmarkFolder).at(-1)).toMatchObject({
        node: { title: "Folder" },
      });
      emit(
        Shell.Event.cases.Accelerator.make({ id: "toggleBookmarksBar", accelerator: "CmdOrCtrl+Shift+Y" }),
      );
      yield* TestHost.settle;
      expect(root.model()?.bookmarksBarMode).toBe("never");
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(0);
      expect(root.all(label("Toggle Bookmarks Bar"))).toHaveLength(0);
      emit(
        Shell.Event.cases.Accelerator.make({ id: "toggleBookmarksBar", accelerator: "CmdOrCtrl+Shift+Y" }),
      );
      yield* TestHost.settle;
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(1);
      expect(root.all(label("Bookmarks"))).toHaveLength(0);
      menu();
      Locator.fire(root.get(label("Reading")), "click", { ctrl: true });
      yield* TestHost.settle;
      expect(Array.filter(sent, Bus.guards.BookmarkMenu)).toHaveLength(2);
      expect(Array.filter(sent, Bus.guards.BookmarkFolder)).toHaveLength(3);
      const created = Array.filter(calls, (c) => c.method === "tabs.create").slice(2);
      expect(Array.map(created, (c) => c.params)).toEqual(
        Array.makeBy(3, () => ({ url: page.url, active: false, contextId: "default" })),
      );
      expect(root.model()?.bookmarksBarMode).toBe("always");
      Locator.fire(root.get(label("Bookmarks Bar")), "contextmenu", { x: 900, y: 55 });
      yield* TestHost.settle;
      expect(Array.filter(sent, Bus.guards.BookmarkMenu).at(-1)).toMatchObject({
        node: null,
        mode: "always",
        tabId: blank.id,
      });

      const toggle = () =>
        bus.post(Bus.cases.ToggleBookmarksBar.make({})).pipe(Effect.andThen(TestHost.settle));

      yield* toggle();
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(0);
      expect(root.model()?.bookmarksBarMode).toBe("never");
      yield* bus.post(Bus.cases.SetBookmarksBar.make({ mode: "new-tab" }));
      yield* TestHost.settle;
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(1);
      yield* Effect.promise(() => Shell.invoke("tabs.focus", { tabId: page.id }));
      yield* TestHost.settle;
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(0);
      yield* toggle();
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(1);
      expect(root.model()?.bookmarksBarMode).toBe("always");
      yield* toggle();
      expect(root.model()?.bookmarksBarMode).toBe("new-tab");
      expect(root.all(label("Bookmarks Bar"))).toHaveLength(0);
      yield* bus.post(Bus.cases.OpenBookmarksManager.make({}));
      yield* TestHost.settle;
      yield* bus.post(Bus.cases.OpenBookmarksManager.make({}));
      yield* TestHost.settle;
      const tabs = yield* listTabs;
      expect(Array.filter(tabs, (tab) => tab.url === "chrome://bookmarks")).toHaveLength(1);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("standard browser shortcuts reuse internal pages in the default context", () =>
  Effect.gen(function* () {
    const { install, emit, calls } = recordingBridge();
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://start.example/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      yield* TestHost.settle;

      const shortcuts = [
        ["history", "CmdOrCtrl+Y"],
        ["bookmarks", "CmdOrCtrl+Alt+B"],
        ["downloads", "CmdOrCtrl+Shift+J"],
        ["settings", "CmdOrCtrl+,"],
      ] as const;

      yield* Effect.forEach(
        shortcuts,
        ([id, accelerator]) =>
          Effect.gen(function* () {
            const shortcut = Shell.Event.cases.Accelerator.make({ id, accelerator });
            expect(calls).toContainEqual({ method: "shortcuts.register", params: { id, accelerator } });
            emit(shortcut);
            yield* TestHost.settle;
            emit(shortcut);
            yield* TestHost.settle;
            const tabs = yield* listTabs;
            const url = "chrome://" + id;
            expect(Array.filter(tabs, (t) => t.url === url)).toMatchObject([
              { active: true, contextId: "default" },
            ]);
            expect(root.all(label("Bookmark this tab"))).toHaveLength(0);
          }),
        { concurrency: 1 },
      );
      expect(Array.filter(calls, (c) => c.method === "tabs.focus")).toHaveLength(4);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("tab menus and speaker clicks target inactive rows, while the zoom badge resets the active tab", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge();
    yield* install;
    const { layer, sent, bus } = yield* memoryBus;
    const first = yield* open("https://one.example/", "default");
    const other = yield* open("https://other.example/", "default", false);
    const below = yield* open("https://below.example/", "default", false);
    const pin = yield* open("https://pin.example/", "default", false);
    yield* open("https://work.example/", contexts.work, false);
    yield* Effect.promise(() => Shell.invoke("tabs.setMuted", { tabId: other.id, muted: true }));
    yield* Effect.promise(() => Shell.invoke("tabs.setPinned", { tabId: pin.id, pinned: true }));
    yield* Effect.promise(() => Shell.invoke("tabs.setZoom", { tabId: first.id, zoomFactor: 1.1 }));
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(ShellApp, props());
      yield* TestHost.settle;
      Locator.fire(root.get(label("Unmute " + other.url)), "click");
      Locator.fire(root.get(Locator.className("zoom-badge")), "click");
      Locator.fire(root.get(Locator.className("favorite")), "contextmenu", { x: 40, y: 60 });
      Locator.fire(root.all(Locator.className("tab-row"))[1], "contextmenu", { x: 40, y: 120 });
      yield* TestHost.settle;
      expect(Array.map(Array.filter(sent, Bus.guards.TabMenu), (msg) => msg.tabId)).toEqual([
        pin.id,
        other.id,
      ]);
      expect(calls).toContainEqual({ method: "tabs.setMuted", params: { tabId: other.id, muted: false } });
      expect(calls).toContainEqual({ method: "tabs.setZoom", params: { tabId: first.id, zoomFactor: 1 } });
      expect(root.all(Locator.className("zoom-badge"))).toHaveLength(0);
      expect(Array.filter(calls, (c) => c.method === "tabs.focus")).toHaveLength(0);
      yield* bus.post(Bus.cases.CloseGroup.make({ tabId: other.id, below: true }));
      yield* TestHost.settle;
      expect(Array.filter(calls, (c) => c.method === "tabs.close")).toMatchObject([
        { params: { tabId: below.id } },
      ]);
      yield* bus.post(Bus.cases.CloseGroup.make({ tabId: other.id, below: false }));
      yield* TestHost.settle;
      const tabs = yield* listTabs;
      expect(Array.map(tabs, (t) => t.url)).toEqual([other.url, pin.url, "https://work.example/"]);
    }).pipe(Effect.provide(services(layer)));
  }),
);
