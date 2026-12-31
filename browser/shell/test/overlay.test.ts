import { expect, it } from "@effect/vitest";
import { Array, Duration, Effect, Fiber, Layer, Option, Schema, Stream, String as Str } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, TestAnimationFrames, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Bus, ShellBus } from "../src/bus.ts";
import { Action } from "../src/spotlight.ts";
import { Overlay, OverlayMsg, zoomLifetime } from "../src/overlay.ts";
import {
  contexts,
  autocompleteUpdate,
  googleMatch,
  googleSearch,
  memoryBus,
  memoryWorkspace,
  type NativeStubs,
  recordingBridge,
} from "./support.ts";

const props = { viewport: { width: 1280, height: 800 }, origin: "http://shell.test", standalone: false };

const label = (name: string) => Locator.attr("aria-label", name);

const open = (url: string, contextId: string, active = true) =>
  Effect.promise(() => Shell.invoke("tabs.create", { url, contextId, active }));

const services = <A>(bus: Layer.Layer<A>) =>
  Layer.mergeAll(
    Shell.layer,
    memoryWorkspace().layer,
    bus,
    TestGlobalEvents.layer,
    TestHtmlHost.layer(),
  ).pipe(Layer.provideMerge(TestHost.layer()));

const native: NativeStubs = {
  "window.reloadShell": () => undefined,
  "contextMenu.runAction": () => undefined,
  "permissions.respond": () => undefined,
  "notifications.click": () => undefined,
  "notifications.close": () => undefined,
  "dialog.respond": () => undefined,
};

const paramsOf = (
  calls: ReadonlyArray<{ readonly method: string; readonly params: unknown }>,
  method: string,
) =>
  Array.map(
    Array.filter(calls, (call) => call.method === method),
    (call) => call.params,
  );

it.effect("⌘K spotlight finds tabs, settings, history and closed tabs, and runs shell commands", () =>
  Effect.gen(function* () {
    const { calls, install } = recordingBridge({
      ...native,
      "extensions.list": () => [
        {
          id: "reader",
          name: "Page Reader",
          enabled: true,
          pinned: false,
          badgeText: "",
          badgeColor: "",
          iconDataUrl: "",
          hasPopup: false,
          version: "1",
        },
      ],
    });

    yield* install;
    const { layer, sent, bus } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    const news = yield* open("https://news.example/", contexts.personal, false);
    const gone = yield* open("https://closed.example/", contexts.work, false);
    yield* Effect.promise(() => Shell.invoke("tabs.close", { tabId: gone.id }));

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      const layer2 = () => root.get(Locator.className("spotlight-layer"));
      const input = () => root.get(label("Spotlight search"));
      const options = () => root.all(Locator.attr("role", "option"));
      const groups = () => Array.map(root.all(Locator.tag("h4")), Locator.textOf);

      const pick = (text: string) =>
        Option.getOrThrow(Array.findFirst(options(), (option) => Str.includes(text)(Locator.textOf(option))));

      const search = (text: string) =>
        Effect.gen(function* () {
          // The palette toggles, so only open it when it is closed.
          if (layer2().attrs?.open === undefined) {
            yield* bus.post(Bus.cases.Spotlight.make({}));
            yield* TestHost.settle;
          }

          Locator.fire(input(), "input", { value: text });
          yield* TestHost.settle;
        });

      const press = (key: string) =>
        Locator.fire(input(), "keydown", { key, alt: false, ctrl: false, meta: false, shift: false });

      yield* TestHost.settle;
      expect(layer2().attrs?.open).toBeUndefined();
      yield* bus.post(Bus.cases.Spotlight.make({}));
      yield* TestHost.settle;
      expect(layer2().attrs?.open).toBe("");
      expect(groups()).toEqual(["Tabs", "Commands", "Recently Closed"]);

      Locator.fire(input(), "input", { value: "news" });
      yield* TestHost.settle;
      expect(Locator.textOf(options()[0])).toContain("https://news.example/");
      press("Enter");
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.focus")).toEqual([{ tabId: news.id }]);
      expect(layer2().attrs?.open).toBeUndefined();

      yield* search("");
      Locator.fire(pick("https://closed.example/"), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "sessions.restore")).toHaveLength(1);
      const restored = yield* Effect.promise(() => Shell.invoke("tabs.list", {}));
      expect(
        Array.some(
          restored,
          (tab) => tab.url === "https://closed.example/" && tab.contextId === contexts.work,
        ),
      ).toBe(true);

      yield* search("settings");
      press("Enter");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.BrowserPage.make({ page: "settings" }));
      yield* search("manage extensions");
      expect(Locator.textOf(options()[0])).toContain("Manage Extensions");
      press("Enter");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.ManageExtensions.make({}));
      yield* search("page reader");
      expect(Locator.textOf(options()[0])).toContain("Page Reader");
      press("Enter");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.ManageExtensions.make({ extensionId: "reader" }));

      yield* search("");
      press("ArrowUp");
      yield* TestHost.settle;
      expect(root.model()?.spotlight.cursor).toBe(options().length - 1);
      expect(input().attrs?.["aria-activedescendant"]).toBe(options().at(-1)?.attrs?.id);
      press("ArrowDown");
      yield* TestHost.settle;
      expect(root.model()?.spotlight.cursor).toBe(0);
      press("ArrowDown");
      yield* TestHost.settle;
      press("ArrowDown");
      yield* TestHost.settle;
      expect(root.model()?.spotlight.cursor).toBe(2);
      press("ArrowUp");
      yield* TestHost.settle;
      expect(root.model()?.spotlight.cursor).toBe(1);
      expect(root.get(Locator.attr("aria-selected", "true"))).toBe(options()[1]);

      yield* search("example.org");
      expect(Array.map(options(), Locator.textOf)).toEqual(["example.orgOpen address"]);
      press("Enter");
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.create").at(-1)).toMatchObject({ url: "https://example.org" });

      // ⌘↵ opens the address in a new window of its own, which Layer 0 makes.
      const created = paramsOf(calls, "tabs.create").length;
      yield* search("example.net");
      Locator.fire(input(), "keydown", { key: "Enter", alt: false, ctrl: false, meta: true, shift: false });
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.OpenInNewWindow.make({ url: "https://example.net" }));
      expect(paramsOf(calls, "tabs.create")).toHaveLength(created);

      // ⌘↵ on an open tab moves it into a window of its own.
      yield* search("news");
      Locator.fire(pick(news.url), "click");
      yield* TestHost.settle;
      yield* search("news");
      Locator.fire(input(), "keydown", { key: "Enter", alt: false, ctrl: true, meta: false, shift: false });
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.MoveToNewWindow.make({ tabId: news.id }));

      yield* search("work");
      expect(groups()).toEqual(expect.arrayContaining(["Tabs", "History"]));
      expect(Locator.textOf(options()[0])).toContain(work.url);

      yield* search("reload shell");
      press("Enter");
      yield* TestHost.settle;
      expect(paramsOf(calls, "window.reloadShell")).toHaveLength(1);

      yield* search("anything");
      // TestHost records mounts. Deliver the Escape event from the kit's document listener.
      const { host } = yield* TestHost.TestHost;
      const portal = root.get(Locator.attr("data-dialog-portal"));
      Option.getOrThrow(Array.findFirst(host.mounts(), (mount) => mount.node === portal)).answer(
        Schema.TaggedStruct("PressedEscape", {}).make({}),
      );
      yield* TestHost.settle;
      expect(layer2().attrs?.open).toBeUndefined();

      yield* search("");
      expect(Locator.textOf(root.get(Locator.className("spotlight-footer")))).toContain("new window");
      Locator.fire(root.get(Locator.className("scrim")), "click", { pointerType: "mouse" });
      yield* TestHost.settle;
      expect(layer2().attrs?.open).toBeUndefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("the page menu offers actions for links, editable fields and images", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://shop.example/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      const menu = () => root.get(Locator.className("context-menu"));
      const items = () => Array.map(root.all(Locator.attr("role", "menuitem")), Locator.textOf);
      const item = (text: string) => Locator.fire(root.get(Locator.text(text, { exact: true })), "click");

      const request = (
        menuId: string,
        extra: { linkUrl?: string; srcUrl?: string; isEditable?: boolean } = {},
      ) =>
        emit(
          Shell.Event.cases.ContextMenuRequested.make({
            menuId,
            tabId: work.id,
            x: 2000,
            y: 40,
            isEditable: false,
            ...extra,
          }),
        );

      yield* TestHost.settle;
      request("m1", { linkUrl: "https://shop.example/cart" });
      yield* TestHost.settle;
      expect(menu().attrs?.open).toBe("");
      expect(items()).toEqual([
        "Back",
        "Forward",
        "Reload",
        "Open Link in New Tab",
        "Copy Link Address",
        "Inspect",
      ]);

      item("Copy Link Address");
      yield* TestHost.settle;
      expect(menu().attrs?.open).toBeUndefined();
      expect(paramsOf(calls, "contextMenu.runAction")).toEqual([{ menuId: "m1", action: "copyLinkAddress" }]);
      request("m2", { isEditable: true });
      yield* TestHost.settle;
      expect(items()).toEqual(expect.arrayContaining(["Cut", "Copy", "Paste"]));
      item("Reload");
      yield* TestHost.settle;
      expect(paramsOf(calls, "contextMenu.runAction").at(-1)).toEqual({ menuId: "m2", action: "reload" });

      request("m3");
      yield* TestHost.settle;
      Locator.fire(menu(), "overlay-dismiss", {});
      yield* TestHost.settle;
      expect(paramsOf(calls, "contextMenu.runAction").at(-1)).toEqual({ menuId: "m3", action: "dismiss" });
      expect(menu().attrs?.open).toBeUndefined();

      request("m4", { srcUrl: "https://shop.example/photo.png" });
      yield* TestHost.settle;
      expect(items()).toEqual(["Back", "Forward", "Reload", "Save Image As…", "Inspect"]);
      item("Save Image As…");
      yield* TestHost.settle;
      expect(paramsOf(calls, "contextMenu.runAction").at(-1)).toEqual({
        menuId: "m4",
        action: "saveImageAs",
      });
      expect(menu().attrs?.open).toBeUndefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("a notification names its extension or site, and closes by itself unless it asks to stay", () =>
  Effect.gen(function* () {
    const id = "aeblfdkhhhdcdjpifhhbdiojplfjncoa";
    const password = {
      id,
      name: "Password manager",
      iconDataUrl: "data:image/png;base64,ZXh0",
      enabled: true,
      pinned: false,
      badgeText: "",
      badgeColor: "",
      hasPopup: true,
      version: "1",
    };
    const { calls, emit, install } = recordingBridge({ ...native, "extensions.list": () => [password] });
    yield* install;
    const { layer } = yield* memoryBus;
    yield* open("https://maps.example/", contexts.personal);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;
      const show = (item: { id: string; origin?: string; body?: string; requireInteraction?: boolean }) =>
        Effect.gen(function* () {
          emit(
            Shell.Event.cases.NotificationCreated.make({
              origin: "https://ci.example",
              title: "Title " + item.id,
              body: "Body",
              ...item,
            }),
          );
          yield* TestHost.settle;
        });
      const cards = () => root.all(Locator.className("notification"));
      const wait = (seconds: number) =>
        TestClock.adjust(Duration.seconds(seconds)).pipe(Effect.andThen(TestHost.settle));

      yield* show({ id: "ext", origin: "chrome-extension://" + id, requireInteraction: false });
      expect(root.text()).toContain("Password manager");
      expect(root.text()).not.toContain("chrome-extension");
      expect(cards()[0]?.children?.length).toBeGreaterThan(0);
      yield* wait(5.9);
      expect(cards()).toHaveLength(1);
      yield* wait(0.2);
      expect(cards()).toHaveLength(0);

      // An extension that is no longer there: still no address.
      yield* show({ id: "gone", origin: "chrome-extension://" + "p".repeat(32), requireInteraction: false });
      expect(root.text()).toContain("Title gone");
      expect(root.text()).not.toContain("chrome-extension");
      yield* wait(6.1);

      // One that asks to stay does, and so does one from a host that does not say.
      yield* show({ id: "stay", requireInteraction: true });
      yield* show({ id: "unknown" });
      expect(root.text()).toContain("https://ci.example");
      yield* wait(60);
      expect(cards()).toHaveLength(2);
      Locator.fire(root.get(label("Dismiss notification Title stay")), "click");
      Locator.fire(root.get(label("Dismiss notification Title unknown")), "click");
      yield* TestHost.settle;

      // The pointer holds it. It gets its full time again afterwards.
      yield* show({ id: "held", requireInteraction: false });
      yield* wait(5);
      Locator.fire(cards()[0], "pointerenter");
      yield* TestHost.settle;
      yield* wait(60);
      expect(cards()).toHaveLength(1);
      Locator.fire(cards()[0], "pointerleave");
      yield* TestHost.settle;
      yield* wait(5);
      expect(cards()).toHaveLength(1);

      // An update replaces the card and starts its time again.
      yield* show({ id: "held", body: "Newer", requireInteraction: false });
      expect(cards()).toHaveLength(1);
      expect(root.text()).toContain("Newer");
      yield* wait(5);
      expect(cards()).toHaveLength(1);
      yield* wait(1.1);
      expect(cards()).toHaveLength(0);

      // The pointer and the keyboard hold different cards at the same time.
      yield* show({ id: "pointer", requireInteraction: false });
      yield* show({ id: "keyboard", requireInteraction: false });
      Locator.fire(cards()[0], "pointerenter");
      Locator.fire(cards()[1], "focusin");
      yield* TestHost.settle;
      yield* wait(60);
      expect(cards()).toHaveLength(2);
      Locator.fire(cards()[1], "focusout");
      yield* TestHost.settle;
      yield* wait(6.1);
      expect(root.text()).toContain("Title pointer");
      expect(cards()).toHaveLength(1);

      // Closed while held: the next one with that id is not.
      Locator.fire(root.get(label("Dismiss notification Title pointer")), "click");
      yield* TestHost.settle;
      yield* show({ id: "pointer", requireInteraction: false });
      yield* wait(6.1);
      expect(cards()).toHaveLength(0);

      // Closing by itself is not the person closing it.
      expect(paramsOf(calls, "notifications.close")).toEqual([
        { id: "stay" },
        { id: "unknown" },
        { id: "pointer" },
      ]);
      expect(paramsOf(calls, "notifications.click")).toEqual([]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("permission banners, notifications and page dialogs answer the native host", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const tab = yield* open("https://maps.example/", contexts.personal);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      const click = (text: string) => Locator.fire(root.get(Locator.text(text, { exact: true })), "click");
      yield* TestHost.settle;

      const permission = (requestId: string, name: string) =>
        emit(
          Shell.Event.cases.PermissionRequested.make({
            requestId,
            tabId: tab.id,
            origin: "https://maps.example",
            permission: name,
          }),
        );

      permission("p1", "geolocation");
      permission("p2", "midi-sysex");
      yield* TestHost.settle;
      expect(root.text()).toContain("https://maps.example wants to know your location");
      expect(root.text()).toContain("wants to use midi-sysex");
      expect(root.get(Locator.className("toasts")).attrs?.open).toBe("");
      Locator.fire(root.all(Locator.text("Allow Always", { exact: true }))[0], "click");
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Deny", { exact: true })), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "permissions.respond")).toEqual([
        { requestId: "p1", decision: "allowAlways" },
        { requestId: "p2", decision: "deny" },
      ]);
      expect(root.all(Locator.attr("role", "alertdialog"))).toHaveLength(0);

      for (const id of ["n1", "n2"]) {
        emit(
          Shell.Event.cases.NotificationCreated.make({
            id,
            origin: "https://ci.example",
            title: "Build " + id,
            body: "web deployed",
          }),
        );
      }

      yield* TestHost.settle;
      Locator.fire(root.get(label("Open notification Build n1")), "click");
      Locator.fire(root.get(label("Dismiss notification Build n2")), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "notifications.click")).toEqual([{ id: "n1" }]);
      expect(paramsOf(calls, "notifications.close")).toEqual([{ id: "n2" }]);
      expect(root.get(Locator.className("toasts")).attrs?.open).toBeUndefined();

      emit(
        Shell.Event.cases.DialogRequested.make({
          dialogId: "d1",
          tabId: tab.id,
          kind: "prompt",
          message: "Your name?",
          defaultPrompt: "Ada",
        }),
      );
      yield* TestHost.settle;
      expect(root.get(Locator.className("dialog-layer")).attrs?.open).toBe("");
      expect(root.model()?.prompt).toBe("Ada");
      Locator.fire(root.get(label("Prompt answer")), "input", { value: "Grace" });
      yield* TestHost.settle;
      click("OK");
      yield* TestHost.settle;

      for (const [dialogId, kind] of [
        ["d2", "confirm"],
        ["d3", "beforeunload"],
      ] as const) {
        emit(Shell.Event.cases.DialogRequested.make({ dialogId, tabId: tab.id, kind, message: "Leave?" }));
        yield* TestHost.settle;
        click(kind === "confirm" ? "Cancel" : "Leave");
        yield* TestHost.settle;
      }

      expect(paramsOf(calls, "dialog.respond")).toEqual([
        { dialogId: "d1", accept: true, promptText: "Grace" },
        { dialogId: "d2", accept: false },
        { dialogId: "d3", accept: true },
      ]);
      expect(root.get(Locator.className("dialog-layer")).attrs?.open).toBeUndefined();
    }).pipe(Effect.provide(services(layer)));
  }),
);

const openEditor = (version: number, initialText: string) =>
  Bus.cases.Omnibox.make({
    version,
    initialText,
    anchorRect: { x: 20, y: 60, width: 228, height: 36 },
    selectAll: true,
    mode: "edit",
    tabId: "1",
  });

it.effect("the omnibox owns its input and dropdown and picks on pointerdown", () =>
  Effect.gen(function* () {
    const { install } = recordingBridge({
      ...native,
      "autocomplete.query": ({ input }) => ({
        matches:
          input === "work"
            ? [
                {
                  contents: "work.example",
                  description: "Work",
                  destinationUrl: "https://work.example/",
                  type: "history",
                  relevance: 100,
                },
              ]
            : [],
      }),
    });

    yield* install;
    const { layer, sent, bus } = yield* memoryBus;
    yield* open("https://work.example/", contexts.work);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      const dropdown = () => root.all(Locator.className("omnibox-dropdown"));
      yield* TestHost.settle;
      expect(dropdown()).toHaveLength(0);
      yield* bus.post(openEditor(1, "work"));
      yield* TestHost.settle;
      expect(dropdown()).toHaveLength(1);
      const options = root.all(Locator.attr("role", "option"));
      expect(options).toHaveLength(1);
      const [suggestion] = options;
      expect(Locator.textOf(suggestion)).toContain("Work— work.example");
      expect(suggestion.attrs?.["aria-selected"]).toBe("true");
      Locator.fire(suggestion, "pointerdown", { button: 0, x: 30, y: 110, pointerId: 1 });
      yield* TestHost.settle;
      expect(Array.findLast(sent, Bus.guards.OmniboxDone)).toEqual(
        Option.some(
          Bus.cases.OmniboxDone.make({ version: 1, restoreFocus: true, url: "https://work.example/" }),
        ),
      );
      expect(dropdown()).toHaveLength(0);
      yield* bus.post(openEditor(2, "docs.example"));
      yield* TestHost.settle;
      Locator.fire(root.all(Locator.attr("role", "option"))[0], "pointerdown", {
        button: 0,
        x: 0,
        y: 0,
        pointerId: 1,
      });
      yield* TestHost.settle;
      expect(Array.findLast(sent, Bus.guards.OmniboxDone)).toEqual(
        Option.some(
          Bus.cases.OmniboxDone.make({ version: 2, restoreFocus: true, url: "https://docs.example" }),
        ),
      );
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("the BroadcastChannel bus reaches every other layer on the channel", () =>
  Effect.gen(function* () {
    const name = "shell-bus-test";
    const layer0 = yield* ShellBus.make(name);
    const layer2 = yield* ShellBus.make(name);
    const received = yield* layer2.messages.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* layer0.post(Bus.cases.Spotlight.make({}));
    yield* layer0.post(Bus.cases.ToggleBookmarksBar.make({}));
    const messages = yield* Fiber.join(received);

    expect(messages).toEqual([Bus.cases.Spotlight.make({}), Bus.cases.ToggleBookmarksBar.make({})]);
    expect(layer0.name).toBe(name);
  }),
);

it.live("⌘F finds in the page, ⌘D bookmarks and a right-clicked tab gets tab actions", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge({
      ...native,
      "tabs.findInPage": () => undefined,
      "tabs.stopFindInPage": () => undefined,
    });

    yield* install;
    const { layer, bus, sent } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);

    const shortcut = (id: "find" | "bookmark") =>
      bus.post(Bus.cases.PageShortcut.make({ id, tabId: work.id }));

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      const findBar = () => root.get(Locator.className("find-bar"));
      const find = () => root.get(Locator.and(Locator.tag("input"), label("Find in page")));
      const key = (key: string, shift = false) => ({ key, alt: false, ctrl: false, meta: false, shift });
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.Hello.make({}));
      yield* bus.post(
        Bus.cases.Stage.make({
          contextId: contexts.work,
          rect: { x: 272, y: 8, width: 1000, height: 780 },
        }),
      );
      yield* TestHost.settle;

      yield* shortcut("find");
      yield* TestHost.settle;
      expect(findBar().attrs?.open).toBe("");
      expect(findBar().attrs?.style).toBe("top:18px;left:890px");
      Locator.fire(find(), "input", { value: "shell" });
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.findInPage")).toEqual([{ tabId: work.id, query: "shell" }]);
      emit(
        Shell.Event.cases.FindResult.make({
          tabId: work.id,
          activeMatchOrdinal: 2,
          numberOfMatches: 5,
          finalUpdate: true,
        }),
      );
      yield* TestHost.settle;
      expect(Locator.textOf(root.get(Locator.className("find-count")))).toBe("2/5");
      Locator.fire(find(), "keydown", key("Enter"));
      Locator.fire(find(), "keydown", key("Enter", true));
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.findInPage").slice(1)).toEqual([
        { tabId: work.id, query: "shell", forward: true, findNext: true },
        { tabId: work.id, query: "shell", forward: false, findNext: true },
      ]);
      Locator.fire(find(), "keydown", key("Escape"));
      yield* TestHost.settle;
      expect(findBar().attrs?.open).toBeUndefined();
      expect(paramsOf(calls, "tabs.stopFindInPage")).toEqual([{ tabId: work.id, action: "clear" }]);

      yield* shortcut("bookmark");
      yield* TestHost.settle;
      expect(paramsOf(calls, "bookmarks.create")).toEqual([
        { title: "https://work.example/", url: "https://work.example/" },
      ]);
      expect(root.text()).toContain("Bookmarked");

      yield* bus.post(
        Bus.cases.TabMenu.make({
          tabId: work.id,
          x: 40,
          y: 60,
          spaces: [
            { id: contexts.work, label: "Work" },
            { id: contexts.personal, label: "Personal" },
          ],
        }),
      );
      yield* TestHost.settle;
      const items = Array.map(root.all(Locator.attr("role", "menuitem")), Locator.textOf);
      expect(items).toEqual(
        expect.arrayContaining([
          "New Tab",
          "Reload",
          "Duplicate Tab",
          "Pin Tab",
          "Mute Tab",
          "Move to Personal",
          "Copy URL",
          "Close Tab",
          "Close Other Tabs",
          "Close Tabs Below",
        ]),
      );
      expect(items).not.toContain("Move to Work");
      Locator.fire(root.get(Locator.text("Move to Personal", { exact: true })), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.moveToContext")).toEqual([
        { tabId: work.id, contextId: contexts.personal },
      ]);

      yield* bus.post(Bus.cases.TabMenu.make({ tabId: work.id, x: 40, y: 60, spaces: [] }));
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Close Tab", { exact: true })), "click");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.CloseTab.make({ tabId: work.id }));

      yield* open("https://remaining.example/", contexts.personal, false);
      yield* bus.post(Bus.cases.TabMenu.make({ tabId: work.id, x: 40, y: 60, spaces: [] }));
      yield* TestHost.settle;
      const detach = root.get(Locator.text("Move to New Window", { exact: true }));
      expect(detach.attrs?.disabled).toBeUndefined();
      Locator.fire(detach, "click");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.MoveToNewWindow.make({ tabId: work.id }));
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("⌘= and ⌘0 zoom the page, and the zoom pill stays until its latest zoom expires", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    const shortcut = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));
    const almost = Duration.subtract(zoomLifetime, Duration.millis(1));

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.mount(ShellApp, { ...props, native: false });
      const pill = () => root.get(Locator.className("zoom-pill"));
      yield* TestHost.settle;

      shortcut("zoomIn");
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBe("");
      expect(Locator.textOf(pill())).toBe("110%");

      // A zoom just before the pill expires restarts its wait, so the first zoom's timer never fires.
      yield* TestClock.adjust(almost);
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBe("");
      shortcut("zoomIn");
      yield* TestHost.settle;
      expect(Locator.textOf(pill())).toBe("125%");
      yield* TestClock.adjust(Duration.millis(1));
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBe("");

      // The pill stays until just before the latest zoom's lifetime is up, then goes.
      yield* TestClock.adjust(Duration.subtract(almost, Duration.millis(1)));
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBe("");
      yield* TestClock.adjust(Duration.millis(1));
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBeUndefined();

      shortcut("zoomReset");
      yield* TestHost.settle;
      expect(Locator.textOf(pill())).toBe("100%");
      yield* TestClock.adjust(zoomLifetime);
      yield* TestHost.settle;
      expect(pill().attrs?.open).toBeUndefined();

      expect(paramsOf(calls, "tabs.setZoom")).toEqual([
        { tabId: work.id, zoomFactor: 1.1 },
        { tabId: work.id, zoomFactor: 1.25 },
        { tabId: work.id, zoomFactor: 1 },
      ]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("Layer 2 follows tab switches it didn't make, so ⌘F, zoom and Escape act on the active tab", () =>
  Effect.gen(function* () {
    const { calls, emit, install } = recordingBridge({
      ...native,
      "shell.focusLayer": () => undefined,
      "tabs.findInPage": () => undefined,
      "tabs.stopFindInPage": () => undefined,
    });

    yield* install;
    const { layer } = yield* memoryBus;
    const work = yield* open("https://work.example/", contexts.work);
    const news = yield* open("https://news.example/", contexts.personal, false);
    const shortcut = (id: string) => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }));
    const after = (start: number) => calls.slice(start);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      yield* TestHost.mount(ShellApp, { ...props, native: true });
      const find = () => root.get(Locator.and(Locator.tag("input"), label("Find in page")));
      const key = (name: string) => ({ key: name, alt: false, ctrl: false, meta: false, shift: false });
      yield* TestHost.settle;

      // The user clicks the other tab in Layer 0; only the host's TabsChanged tells Layer 2.
      yield* Effect.promise(() => Shell.getShellBridge().invoke("tabs.focus", { tabId: news.id }));
      yield* TestHost.settle;

      // ⌘F takes keyboard focus for Layer 2 before anything else, then searches the new tab.
      const opened = calls.length;
      shortcut("find");
      yield* TestHost.settle;
      expect(after(opened)[0]).toEqual({ method: "shell.focusLayer", params: { layer: "overlay" } });
      Locator.fire(find(), "input", { value: "headline" });
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.findInPage")).toEqual([{ tabId: news.id, query: "headline" }]);

      // Escape returns to the tab the user is on, never the one active when Layer 2 last looked.
      const closed = calls.length;
      Locator.fire(find(), "keydown", key("Escape"));
      yield* TestHost.settle;
      expect(paramsOf(after(closed), "tabs.stopFindInPage")).toEqual([{ tabId: news.id, action: "clear" }]);
      expect(paramsOf(after(closed), "tabs.focus")).toEqual([{ tabId: news.id }]);

      const zoomed = calls.length;
      shortcut("zoomIn");
      yield* TestHost.settle;
      expect(paramsOf(after(zoomed), "tabs.setZoom")).toEqual([{ tabId: news.id, zoomFactor: 1.1 }]);

      // ⌘K too takes focus first, and closing it goes back to the active tab.
      const spotlight = calls.length;
      shortcut("spotlight");
      yield* TestHost.settle;
      expect(after(spotlight)[0]).toEqual({ method: "shell.focusLayer", params: { layer: "overlay" } });
      const dismissed = calls.length;
      shortcut("spotlight");
      yield* TestHost.settle;
      expect(paramsOf(after(dismissed), "tabs.focus")).toEqual([{ tabId: news.id }]);
      expect(paramsOf(calls, "tabs.focus")).not.toContainEqual({ tabId: work.id });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect(
  "renders only versioned omnibox snapshots and streams Spotlight results without another query",
  () =>
    Effect.gen(function* () {
      const { calls, emit, install } = recordingBridge({
        ...native,
        "autocomplete.query": ({ input }) => ({ input, queryId: 8, done: false, matches: [] }),
      });

      yield* install;
      const { layer, bus } = yield* memoryBus;
      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(Overlay, props);
        const icon = "data:image/png;base64,Zw==";

        const options = () =>
          Array.join(Array.map(root.all(Locator.attr("role", "option")), Locator.textOf), " ");

        const icons = () => Array.map(root.all(Locator.tag("img")), (img) => img.attrs?.src);

        const stream = (id: number) =>
          Effect.gen(function* () {
            emit(autocompleteUpdate(id, "go", [googleMatch, googleSearch], false));
            yield* TestHost.settle;
            expect(options()).toContain("google maps");
            expect(icons()).not.toContain(icon);
            emit(autocompleteUpdate(id, "go", [{ ...googleMatch, faviconDataUrl: icon }, googleSearch]));
            yield* TestHost.settle;
            emit(autocompleteUpdate(id - 1, "go", []));
            emit(autocompleteUpdate(id + 1, "gone", []));
            yield* TestHost.settle;
            expect(options()).toContain("google maps");
            expect(icons()).toContain(icon);
          });

        yield* TestHost.settle;

        const box = openEditor(2, "go");
        yield* bus.post(box);
        yield* TestHost.settle;
        emit(autocompleteUpdate(5, "go", [googleMatch, googleSearch]));
        yield* TestHost.settle;
        expect(options()).not.toContain("google maps");
        yield* stream(9);
        const input = () => root.get(label("Address and search bar"));
        Locator.fire(input(), "keydown", {
          key: "ArrowDown",
          ctrl: false,
          meta: false,
          shift: false,
          alt: false,
        });
        yield* TestHost.settle;
        expect(root.model()?.omnibox.cursor).toBe(1);
        yield* bus.post(openEditor(1, "stale"));
        yield* TestHost.settle;
        expect(icons()).toContain(icon);
        expect(paramsOf(calls, "autocomplete.query")).toEqual([
          { input: "go", preventInlineAutocomplete: true },
        ]);
        Locator.fire(input(), "input", {
          value: "goo",
          inputType: "insertText",
          selectionStart: 3,
          selectionEnd: 3,
        });
        yield* TestHost.settle;
        expect(options()).toContain("google maps");
        const stale = root.all(Locator.attr("role", "option"))[1];
        expect(stale.attrs?.["aria-disabled"]).toBe("true");
        Locator.fire(stale, "pointerdown", { button: 0, x: 20, y: 80, pointerId: 1 });
        yield* TestHost.settle;
        expect(root.model()?.omnibox).toMatchObject({ draft: "goo", open: true, pending: true });
        expect(root.all(Locator.className("omnibox-backdrop"))).toHaveLength(0);
        Locator.fire(root.get(Locator.className("omnibox-card")), "overlay-dismiss", {});
        yield* TestHost.settle;
        expect(root.model()?.omnibox.open).toBe(false);
        expect(paramsOf(calls, "autocomplete.stop")).toEqual([{}]);
        const before = calls.length;
        yield* bus.post(Bus.cases.Spotlight.make({}));
        yield* TestHost.settle;
        Locator.fire(root.get(label("Spotlight search")), "input", { value: "go" });
        yield* TestHost.settle;
        emit(autocompleteUpdate(7, "go", [googleSearch]));
        yield* TestHost.settle;
        expect(options()).not.toContain("google maps");
        yield* stream(9);
        expect(paramsOf(calls.slice(before), "autocomplete.query")).toEqual([{ input: "go" }]);
        yield* bus.post(Bus.cases.Spotlight.make({}));
        yield* TestHost.settle;
        emit(autocompleteUpdate(10, "go", [googleSearch]));
        yield* TestHost.settle;
        expect(root.model()?.spotlight).toEqual({ open: false, text: "", cursor: 0 });
      }).pipe(Effect.provide(services(layer)));
    }),
);

it.live("⌘D reuses a bookmark, Enter saves changed fields, and Remove deletes that same bookmark", () =>
  Effect.gen(function* () {
    const { install, calls, emit } = recordingBridge();
    yield* install;
    const { layer, sent, bus } = yield* memoryBus;
    const tab = yield* open("https://example.test/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;

      const shortcut = () => bus.post(Bus.cases.PageShortcut.make({ id: "bookmark", tabId: tab.id }));

      yield* TestHost.settle;
      yield* bus.post(Bus.cases.BookmarkAnchor.make({ anchor: { x: 950, y: 8, width: 24, height: 24 } }));
      yield* shortcut();
      yield* TestHost.settle;
      const editor = root.get(Locator.className("bookmark-editor"));
      expect(editor.attrs?.open).toBe("");
      expect(editor.attrs?.style).toContain("left:654px");
      expect(root.text()).toContain("Bookmarks Bar");
      expect(root.text()).toContain("Other Bookmarks");
      const tree = yield* Effect.promise(() => Shell.invoke("bookmarks.tree", {}));
      const node = Option.getOrThrow(Option.fromNullishOr(tree[0].children?.[0]));
      expect(node.url).toBe(tab.url);
      Locator.fire(root.get(label("Title")), "input", { value: "Example" });
      Locator.fire(root.get(label("Folder")), "change", { value: tree[1].id });
      yield* TestHost.settle;
      emit(Shell.Event.cases.AgentAccessChanged.make({ reviewRequestId: "review" }));
      yield* TestHost.settle;
      expect(HtmlLocator.value(root.get(label("Title")))).toBe("Example");
      Locator.fire(root.get(label("Title")), "keydown", {
        key: "Enter",
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
      });
      yield* TestHost.settle;
      expect(paramsOf(calls, "bookmarks.update")).toEqual([
        { id: node.id, title: "Example", parentId: tree[1].id },
      ]);
      expect(root.all(Locator.className("bookmark-editor"))).toHaveLength(0);
      expect(sent).toContainEqual(Bus.cases.BookmarksChanged.make({}));
      yield* shortcut();
      yield* TestHost.settle;
      expect(HtmlLocator.value(root.get(label("Title")))).toBe("Example");
      Locator.fire(root.get(Locator.text("Done", { exact: true })), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "bookmarks.update")).toHaveLength(1);
      yield* shortcut();
      yield* TestHost.settle;
      expect(paramsOf(calls, "bookmarks.create")).toHaveLength(1);
      Locator.fire(root.get(Locator.text("Remove", { exact: true })), "click");
      yield* TestHost.settle;
      expect(paramsOf(calls, "bookmarks.remove")).toEqual([{ id: node.id }]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live(
  "folders drill down, open background tabs and let a nested link be edited from its context menu",
  () =>
    Effect.gen(function* () {
      const { install, calls } = recordingBridge();
      yield* install;
      const { layer, bus } = yield* memoryBus;
      const tab = yield* open("https://example.test/", contexts.work);
      const link = { id: "link", title: "Notes", url: "https://notes.test/" };
      const nested = { id: "nested", title: "Work", children: [link] };
      const node = { id: "folder", title: "Projects", children: [nested] };
      const at = { tabId: tab.id, x: 200, y: 70, mode: "always" as const };

      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(Overlay, props);
        yield* TestHost.settle;
        const items = () => root.all(Locator.attr("role", "menuitem"));

        const show = () =>
          bus.post(Bus.cases.BookmarkFolder.make({ ...at, node })).pipe(Effect.andThen(TestHost.settle));

        yield* show();
        expect(root.get(Locator.className("chrome-menu")).attrs?.open).toBe("");
        expect(Locator.textOf(items()[0])).toContain("Work");
        Locator.fire(items()[0], "click", { pointerType: "mouse" });
        yield* TestHost.settle;
        expect(Locator.textOf(items()[0])).toContain("Notes");
        Locator.fire(items()[0], "mouseup", { button: 0, ctrl: true });
        yield* TestHost.settle;
        expect(paramsOf(calls, "tabs.create")).toHaveLength(1);
        Locator.fire(root.get(Locator.className("bookmark-link")), "click", {
          pointerType: "mouse",
          ctrl: true,
        });
        yield* TestHost.settle;
        expect(paramsOf(calls, "tabs.create").at(-1)).toEqual({
          url: link.url,
          active: false,
          contextId: contexts.work,
        });
        yield* show();
        Locator.fire(items()[0], "click", { pointerType: "mouse" });
        yield* TestHost.settle;
        Locator.fire(items()[0], "contextmenu", { x: 200, y: 110 });
        yield* TestHost.settle;
        expect(Array.map(items(), Locator.textOf)).toEqual([
          "Open in New Tab",
          "Open in Background Tab",
          "Copy URL",
          "Edit…",
          "Delete",
          "Add Page…",
          "Add Folder…",
          "Open bookmarks manager",
        ]);
        Locator.fire(items()[3], "click", { pointerType: "mouse" });
        yield* TestHost.settle;
        expect(HtmlLocator.value(root.get(label("URL")))).toBe(link.url);
        Locator.fire(root.get(Locator.text("Cancel", { exact: true })), "click");
        yield* TestHost.settle;
        expect(paramsOf(calls, "bookmarks.update")).toEqual([]);
        yield* bus.post(Bus.cases.BookmarkMenu.make({ ...at, node }));
        yield* TestHost.settle;
        expect(Array.map(items(), Locator.textOf)).toEqual([
          "Open All (1)",
          "Rename…",
          "Delete",
          "Add Page…",
          "Add Folder…",
          "Open bookmarks manager",
        ]);
        Locator.fire(items()[0], "click", { pointerType: "mouse" });
        yield* TestHost.settle;
        expect(paramsOf(calls, "tabs.create").at(-1)).toEqual({
          url: link.url,
          active: true,
          contextId: contexts.work,
        });
      }).pipe(Effect.provide(services(layer)));
    }),
);

it.live("a failed update never copies or deletes the original bookmark", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge({
      "bookmarks.update": ({ id }) => {
        throw new Error(id === "old" ? "Unknown method: bookmarks.update" : "Invalid url");
      },
      "bookmarks.remove": () => undefined,
    });

    yield* install;
    const { layer, bus } = yield* memoryBus;
    const tab = yield* open("https://example.test/", contexts.work);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;

      const save = (id: string) =>
        Effect.gen(function* () {
          const node = { id, title: "Old", url: tab.url, parentId: "bar" };
          yield* bus.post(
            Bus.cases.BookmarkMenu.make({ node, mode: "always", tabId: tab.id, x: 40, y: 100 }),
          );
          yield* TestHost.settle;
          Locator.fire(root.all(Locator.attr("role", "menuitem"))[3], "click", { pointerType: "mouse" });
          yield* TestHost.settle;
          Locator.fire(root.get(label("URL")), "input", { value: "https://changed.test/" });
          Locator.fire(root.get(Locator.text("Save", { exact: true })), "click");
          yield* TestHost.settle;
        });

      yield* save("old");
      yield* save("invalid");
      expect(Array.filter(calls, (c) => /^bookmarks\.(create|remove|update)$/.test(c.method))).toEqual([
        { method: "bookmarks.update", params: { id: "old", url: "https://changed.test/" } },
        { method: "bookmarks.update", params: { id: "invalid", url: "https://changed.test/" } },
      ]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("history menus show only entries in the requested direction, nearest first", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge();
    yield* install;
    const { layer, bus } = yield* memoryBus;
    const tab = yield* open("https://a.test/", contexts.work);
    const tabId = tab.id;
    const go = (url: string) => Effect.promise(() => Shell.invoke("tabs.navigate", { tabId, url }));
    yield* go("https://b.test/");
    yield* go("https://c.test/");
    yield* go("https://d.test/");
    yield* go("about:blank#squishy-settings");
    yield* Effect.promise(() => Shell.invoke("tabs.navAction", { tabId, action: "back" }));
    yield* Effect.promise(() => Shell.invoke("tabs.navAction", { tabId, action: "back" }));

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;

      const menu = (forward: boolean) =>
        bus
          .post(Bus.cases.HistoryMenu.make({ tabId, x: 100, y: 42, forward }))
          .pipe(Effect.andThen(TestHost.settle));

      const items = () => root.all(Locator.attr("role", "menuitem"));
      yield* menu(false);
      expect(Array.map(items(), Locator.textOf)).toEqual(["https://b.test/", "https://a.test/"]);
      Locator.fire(items()[0], "click", { pointerType: "mouse" });
      yield* TestHost.settle;
      yield* menu(true);
      expect(Array.map(items(), Locator.textOf)).toEqual([
        "https://c.test/",
        "https://d.test/",
        "Executor Browse Settings",
      ]);
      expect(items()[2].attrs?.title).toBe("Executor Browse Settings");
      Locator.fire(items()[1], "click", { pointerType: "mouse" });
      yield* TestHost.settle;
      expect(paramsOf(calls, "tabs.goToHistoryIndex")).toEqual([
        { tabId, index: 1 },
        { tabId, index: 3 },
      ]);
      expect(paramsOf(calls, "tabs.getHistoryEntries")).toContainEqual({ tabId });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.live("folder and bar menus show checked modes, create at the intended parent, and open the manager", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge();
    yield* install;
    const { bus, sent, layer } = yield* memoryBus;
    const web = yield* open("https://example.test/", contexts.work);
    const blank = yield* open("about:blank", contexts.work);
    const created = yield* Effect.promise(() => Shell.invoke("bookmarks.create", { title: "Personal" }));
    const folder = Option.getOrThrow(Option.fromNullishOr(created));
    const item = { id: "link", parentId: folder.id, title: "Notes", url: "https://notes.test/" };
    const child = { id: "sub", title: "Work", children: [item] };
    const personal = { id: folder.id, title: folder.title, children: [child, { ...item, id: "second" }] };

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;

      const menu = (node: typeof Bus.cases.BookmarkMenu.Type.node, tabId = web.id) =>
        bus
          .post(Bus.cases.BookmarkMenu.make({ node, tabId, x: 1220, y: 780, mode: "new-tab" }))
          .pipe(Effect.andThen(TestHost.settle));

      const items = () => root.all(Locator.attr("role", "menuitem"));
      const radios = () => root.all(Locator.attr("role", "menuitemradio"));

      const click = (text: string) =>
        Locator.fire(root.get(Locator.text(text, { exact: true })), "click", { pointerType: "mouse" });

      const type = (name: string, value: string) => Locator.fire(root.get(label(name)), "input", { value });

      const save = (title: string) =>
        Effect.gen(function* () {
          type("Title", title);
          yield* TestHost.settle;
          click("Save");
          yield* TestHost.settle;
          expect(root.all(Locator.className("bookmark-editor"))).toHaveLength(0);
        });

      const common = ["Add Page…", "Add Folder…", "Open bookmarks manager"];

      const checkModes = () => {
        expect(root.all(label("Show Bookmark Bar"))).toHaveLength(1);
        expect(Array.map(radios(), Locator.textOf)).toEqual(["Always", "✓Only on New Tab", "Never"]);
        expect(Array.map(radios(), (row) => row.attrs?.["aria-checked"])).toEqual(["false", "true", "false"]);
      };

      yield* menu(personal);
      expect(Array.map(items(), Locator.textOf)).toEqual(["Open All (2)", "Rename…", "Delete", ...common]);
      checkModes();
      Locator.fire(items()[0], "mouseup", { button: 2 });
      yield* TestGlobalEvents.fire("window", "blur");
      yield* TestHost.settle;
      yield* TestGlobalEvents.fire("window", "focus");
      yield* TestAnimationFrames.fire();
      yield* TestAnimationFrames.fire();
      yield* TestHost.settle;
      click("Add Page…");
      yield* TestHost.settle;
      expect(HtmlLocator.value(root.get(label("Title")))).toBe(web.title);
      expect(HtmlLocator.value(root.get(label("URL")))).toBe(web.url);
      yield* save("Page");
      yield* menu(folder);
      expect(Array.map(items(), Locator.textOf)).toEqual(["Rename…", "Delete", ...common]);
      click("Add Folder…");
      yield* TestHost.settle;
      expect(root.all(label("URL"))).toHaveLength(0);
      yield* save("Projects");
      yield* menu(item);
      click("Add Folder…");
      yield* TestHost.settle;
      yield* save("Sibling");
      yield* menu(null, blank.id);
      expect(Array.map(items(), Locator.textOf)).toEqual(common);
      checkModes();
      click("Add Page…");
      yield* TestHost.settle;
      expect(HtmlLocator.value(root.get(label("Title")))).toBe("");
      expect(HtmlLocator.value(root.get(label("URL")))).toBe("");
      type("URL", item.url);
      yield* save("Docs");
      yield* menu(null);
      click("Add Folder…");
      yield* TestHost.settle;
      yield* save("Reading");
      expect(paramsOf(calls, "bookmarks.create")).toEqual([
        { title: "Personal" },
        { title: "Page", url: web.url, parentId: folder.id },
        { title: "Projects", parentId: folder.id },
        { title: "Sibling", parentId: folder.id },
        { title: "Docs", url: item.url },
        { title: "Reading" },
      ]);
      expect(Array.filter(sent, Bus.guards.BookmarksChanged)).toHaveLength(5);
      yield* menu(null);
      click("Open bookmarks manager");
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.OpenBookmarksManager.make({}));
      yield* menu(personal);
      Locator.fire(radios()[2], "click", { pointerType: "mouse" });
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.SetBookmarksBar.make({ mode: "never" }));
      expect(items()).toHaveLength(0);
      yield* menu(personal);
      yield* TestGlobalEvents.fire("window", "blur");
      yield* TestHost.settle;
      yield* TestAnimationFrames.fire();
      yield* TestAnimationFrames.fire();
      yield* TestHost.settle;
      expect(items()).toHaveLength(0);
    }).pipe(Effect.provide(Layer.merge(services(layer), TestAnimationFrames.layer)));
  }),
);

it.effect("native copy uses the browser command for shortcuts and background tab menus", () =>
  Effect.gen(function* () {
    const { install, calls, emit } = recordingBridge({ ...native, "window.runCommand": () => undefined });
    yield* install;
    const { layer, bus } = yield* memoryBus;
    const active = yield* open("https://first.test/", "default");
    const other = yield* open("https://other.test/", "default", false);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      yield* TestHost.mount(ShellApp, { ...props, native: true });
      yield* TestHost.settle;
      emit(Shell.Event.cases.Accelerator.make({ id: "copyUrl", accelerator: "CmdOrCtrl+Shift+C" }));
      yield* TestHost.settle;
      expect(root.text()).toContain("Copied URL");
      yield* bus.post(Bus.cases.TabMenu.make({ tabId: other.id, x: 0, y: 0, spaces: [] }));
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Copy URL", { exact: true })), "click");
      yield* TestHost.settle;
      expect(
        Array.filter(calls, (c) => c.method === "window.runCommand" || c.method === "tabs.focus"),
      ).toEqual([
        { method: "window.runCommand", params: { command: "copyUrl", tabId: active.id } },
        { method: "window.runCommand", params: { command: "copyUrl", tabId: other.id } },
      ]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("closing the active Tab Search result reclaims the overlay after tabs.close", () =>
  Effect.gen(function* () {
    const { install, calls, emit } = recordingBridge(native);
    yield* install;
    const { layer } = yield* memoryBus;
    const active = yield* open("https://first.test/", "default");
    yield* open("https://other.test/", "default", false);
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      yield* TestHost.mount(ShellApp, { ...props, native: true });
      yield* TestHost.settle;
      emit(Shell.Event.cases.Accelerator.make({ id: "tabSearch", accelerator: "CmdOrCtrl+Shift+A" }));
      yield* TestHost.settle;
      const before = calls.length;
      Locator.fire(root.get(label("Close " + active.url)), "click");
      yield* TestHost.settle;
      expect(
        Array.filter(
          calls.slice(before),
          (c) => c.method === "tabs.close" || c.method === "shell.focusLayer",
        ),
      ).toEqual([
        { method: "tabs.close", params: { tabId: active.id } },
        { method: "shell.focusLayer", params: { layer: "overlay" } },
      ]);
      Locator.fire(root.get(label("Search tabs")), "input", { value: "other" });
      yield* TestHost.settle;
      expect(root.model()?.spotlight).toMatchObject({ open: true, text: "other" });
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect.each(["OK", "Deny"] as const)(
  "reload waits for both native prompts when %s is answered first",
  (first) =>
    Effect.gen(function* () {
      const { install, calls, emit } = recordingBridge(native);
      yield* install;
      const { layer } = yield* memoryBus;
      const tab = yield* open("https://maps.example/", "default");
      yield* Effect.gen(function* () {
        const root = yield* TestHost.mount(Overlay, { ...props, standalone: true });
        yield* TestHost.settle;
        emit(
          Shell.Event.cases.PermissionRequested.make({
            requestId: "p",
            permission: "camera",
            tabId: tab.id,
            origin: "https://maps.example",
          }),
        );
        emit(
          Shell.Event.cases.DialogRequested.make({
            dialogId: "d",
            tabId: tab.id,
            kind: "confirm",
            message: "Continue?",
          }),
        );
        yield* TestHost.settle;
        root.send(OverlayMsg.ReloadRequested());
        yield* TestHost.settle;
        expect(paramsOf(calls, "window.reloadShell")).toEqual([]);
        Locator.fire(root.get(Locator.text(first, { exact: true })), "click");
        yield* TestHost.settle;
        expect(paramsOf(calls, "window.reloadShell")).toEqual([]);
        Locator.fire(root.get(Locator.text(first === "OK" ? "Deny" : "OK", { exact: true })), "click");
        yield* TestHost.settle;
        expect(paramsOf(calls, "window.reloadShell")).toEqual([{}]);
        expect(Array.map(Array.takeRight(calls, 3), (c) => c.method)).toEqual([
          first === "OK" ? "dialog.respond" : "permissions.respond",
          first === "OK" ? "permissions.respond" : "dialog.respond",
          "window.reloadShell",
        ]);
      }).pipe(Effect.provide(services(layer)));
    }),
);

it.effect("site info preserves effective policy and disables managed changes", () =>
  Effect.gen(function* () {
    const permission = {
      type: "camera",
      setting: "default",
      effective: "block",
      managed: true,
      isSet: false,
    } as const;

    const { install, calls } = recordingBridge({
      "siteInfo.get": () => ({
        url: "https://policy.test/",
        origin: "https://policy.test",
        securityState: "secure",
        permissions: [permission],
      }),
    });

    yield* install;
    const { layer, bus } = yield* memoryBus;
    const tab = yield* open("https://policy.test/", "default");
    const info = yield* Effect.promise(() => Shell.invoke("siteInfo.get", { tabId: tab.id }));
    expect(info.permissions).toEqual([permission]);

    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, props);
      yield* TestHost.settle;
      yield* bus.post(
        Bus.cases.BrowserPanel.make({
          kind: "site",
          x: 0,
          y: 0,
          width: 20,
          height: 20,
          tabId: tab.id,
          contextId: "default",
        }),
      );
      yield* TestHost.settle;
      expect(root.text()).toContain("Managed");
      const camera = root.get(label("Camera"));
      expect(camera.attrs?.disabled).toBeDefined();
      Locator.fire(camera, "change", { value: "allow" });
      yield* TestHost.settle;
      expect(paramsOf(calls, "siteInfo.setPermission")).toEqual([]);
    }).pipe(Effect.provide(services(layer)));
  }),
);

it.effect("an empty Space blocks page shortcuts while Spotlight can hand off to the native tab", () =>
  Effect.gen(function* () {
    const { install, calls, emit } = recordingBridge({ ...native, "window.runCommand": () => undefined });
    yield* install;
    const { layer, bus, sent } = yield* memoryBus;
    const active = yield* open("https://first.test/", "default");
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Overlay, { ...props, standalone: true });
      yield* TestHost.settle;
      yield* bus.post(
        Bus.cases.Stage.make({
          rect: { x: 0, y: 0, ...props.viewport },
          contextId: contexts.work,
        }),
      );
      yield* TestHost.settle;

      yield* Effect.forEach(
        ["copyUrl", "bookmark", "find", "zoomIn", "zoomOut", "zoomReset"],
        (id) =>
          Effect.sync(() => emit(Shell.Event.cases.Accelerator.make({ id, accelerator: id }))).pipe(
            Effect.andThen(TestHost.settle),
          ),
        { concurrency: 1, discard: true },
      );

      expect(root.model()?.find.open).toBe(false);
      expect(root.model()?.zoom).toBeNull();
      expect(root.model()?.popup).toBeNull();
      expect(paramsOf(calls, "window.runCommand")).toEqual([]);
      expect(paramsOf(calls, "bookmarks.create")).toEqual([]);
      expect(paramsOf(calls, "tabs.setZoom")).toEqual([]);
      root.send(OverlayMsg.OpenSpotlight());
      yield* TestHost.settle;
      root.send(OverlayMsg.Run({ action: Action.cases.FocusTab.make({ tabId: active.id }) }));
      yield* TestHost.settle;
      expect(sent).toContainEqual(Bus.cases.FocusTab.make({ tabId: active.id }));
    }).pipe(Effect.provide(services(layer)));
  }),
);
