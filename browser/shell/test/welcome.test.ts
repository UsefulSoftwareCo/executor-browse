// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://shell.test/"}
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer } from "effect";
import { HtmlScene, TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { SpaceName } from "../src/space-name.ts";
import { ShellApp } from "../src/app.ts";
import { BrowserImport, BrowserImportEvents } from "../src/browser-import.ts";
import { LoadWorkspace, SavePreferences, WorkspaceClient, workspaceLayer } from "../src/persist.ts";
import { defaults } from "../src/workspace.ts";
import { Msg } from "../src/model.ts";
import { watchBar } from "../src/new-tab.ts";
import { shortcutLabel } from "../src/shortcuts.ts";
import { settingsUrl } from "../src/tabs.ts";
import { memoryBus, recordingBridge } from "./support.ts";

const props = { viewport: { width: 1040, height: 720 }, origin: "squishy-shell://app", native: true };

const tab: Shell.Tab = {
  id: "initial",
  windowId: "window",
  contextId: "default",
  index: 0,
  url: "chrome://newtab/",
  title: "New Tab",
  active: true,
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
};

const state: Shell.WindowState = {
  bounds: { x: 0, y: 0, ...props.viewport },
  fullscreen: false,
  focused: true,
  maximized: false,
  displays: [],
  theme: "light",
  accentColor: "#408afe",
};

const label = (name: string) => Locator.attr("aria-label", name);

const welcome = Locator.className("welcome");

const visit = { url: "https://example.test", title: "Example", visitCount: 8, lastVisitTime: 42 };

function start(window?: Shell.WindowState, tabs = [tab]) {
  const scene = HtmlScene.start(ShellApp, props);

  if (window === undefined) {
    scene.keepPending("window");
  } else {
    scene.loaded("window", window);
  }

  scene
    .loaded("tabs", tabs)
    .loaded("access", { clients: [], pending: [] })
    .loaded("extensions", [])
    .loaded("downloads", []);

  for (const { command } of scene.pending) {
    scene.keepPending(command);
  }

  scene
    .subscription("shell/initial-tabs", Msg.InitialTabs({ tabs }))
    .expectMount(Locator.className("bookmark-bar"), watchBar({}))
    .loaded("bookmarks", [])
    .keepPending("history");

  for (const { command } of scene.pending) {
    scene.keepPending(command);
  }

  if (window !== undefined && window.incognito !== true) {
    scene.expect(welcome).toBeAbsent();
    scene
      .subscription("shell/start-workspace", Msg.StartWorkspace({ incognito: false }))
      .resolve(LoadWorkspace, defaults)
      .keepPending("hosting");

    for (const { command } of scene.pending) {
      scene.keepPending(command);
    }
  }

  return scene;
}

it("first run offers one action per task without a second address field", () => {
  const scene = start(state);
  scene.expect(welcome).toHaveCount(1);
  scene.loaded("history", []);
  scene.expect(welcome).toHaveCount(1);
  scene.expect(Locator.text("Welcome to Executor Browse", { exact: true })).toHaveCount(1);
  scene.expect(label("Set up Executor Browse")).toHaveCount(1);
  scene.expect(Locator.className("new-tab-mark")).toHaveAttribute("alt", "Executor Browse");
  scene.expect(label("Bookmarks Bar")).toBeAbsent();
  scene.expect(label("Search or enter an address")).toBeAbsent();
  scene.expect(Locator.attr("type", "checkbox")).toBeAbsent();
  scene.expect(Locator.inside(welcome, Locator.tag("li"))).toHaveCount(3);
  scene.expect(label("Dismiss setup shortcuts")).toHaveCount(1);
  scene.expect(Locator.text("Import from another browser", { exact: true })).toHaveCount(1);
  scene.expect(Locator.text("Sync devices", { exact: true })).toHaveCount(1);
  scene.click(Locator.text("Connect an agent", { exact: true }));
  expect(scene.pending).toContainEqual(
    expect.objectContaining({
      command: expect.objectContaining({
        name: "tabs.create",
        args: { url: settingsUrl, contextId: "default", active: true },
      }),
    }),
  );
});

function keepPending(scene: ReturnType<typeof start>) {
  for (const { command } of scene.pending) {
    scene.keepPending(command);
  }
}

it("opening and closing the importer cannot mark an import complete", () => {
  const scene = start(state).loaded("history", []);
  const name = "Import from another browser";
  const button = label(name);
  scene.click(Locator.text(name, { exact: true }));
  expect(scene.get(button).attrs?.["aria-description"]).toBeUndefined();
  keepPending(scene);

  scene.childEmit(BrowserImport, "import", BrowserImportEvents.Closed());
  expect(Array.some(scene.pending, ({ command }) => command.name === "tabs.create")).toBe(false);
  expect(scene.get(button).attrs?.["aria-description"]).toBeUndefined();

  keepPending(scene);

  scene.click(button);
  expect(scene.get(button).attrs?.["aria-description"]).toBeUndefined();
  expect(scene.pending.some(({ command }) => command.name === SavePreferences.name)).toBe(false);
});

it("checks off a completed import exactly once and keeps incomplete imports pending", () => {
  const scene = start(state).loaded("history", []);
  const name = "Import from another browser";
  const checked = () => scene.get(label(name)).attrs?.["aria-description"] === "Completed";
  scene.click(Locator.text(name, { exact: true }));
  keepPending(scene);

  scene.childEmit(BrowserImport, "import", BrowserImportEvents.Refreshed());
  expect(checked()).toBe(false);
  keepPending(scene);

  scene.childEmit(BrowserImport, "import", BrowserImportEvents.Finished());
  expect(checked()).toBe(true);
  keepPending(scene);

  scene.childEmit(BrowserImport, "import", BrowserImportEvents.Finished());
  expect(checked()).toBe(true);
});

it("only checks connected agents and paired devices, including offline peers", () => {
  const client = {
    id: "one",
    name: "Test",
    createdAt: 0,
    kind: "interactive" as const,
    scope: "full" as const,
  };

  const hosting = { enabled: true, running: true, crashes: 0, transportReady: true, connectedDevices: [] };

  const scene = start(state)
    .loaded("history", [])
    .loaded("access", { clients: [{ ...client, expiresAt: 500 }], pending: [] })
    .loaded("hosting", hosting);

  const checked = (name: string) => scene.get(label(name)).attrs?.["aria-description"] === "Completed";
  expect(checked("Connect an agent")).toBe(false);
  expect(checked("Sync devices")).toBe(false);
  scene
    .loaded("access", { clients: [client], pending: [] });
  expect(checked("Connect an agent")).toBe(false);
  scene
    .loaded("access", { clients: [{ ...client, lastUsedAt: 1 }], pending: [] })
    .loaded("hosting", { ...hosting, pairedDevices: [{ deviceId: "peer", address: "desktop" }] });
  expect(checked("Connect an agent")).toBe(true);
  expect(checked("Sync devices")).toBe(true);
  scene
    .loaded("access", { clients: [{ ...client, lastUsedAt: 1, revokedAt: 100 }], pending: [] })
    .loaded("hosting", { ...hosting, remoteHost: "desktop", remoteRejected: true });
  expect(checked("Connect an agent")).toBe(false);
  expect(checked("Sync devices")).toBe(false);
});

it("replaces the Executor Browse mark with recent sites and keeps setup open below them across tabs", () => {
  const other = { ...tab, id: "other", active: false, index: 1, url: visit.url };
  const regular = start(state, [tab, other]).loaded("history", []);
  const mark = Locator.className("new-tab-mark");
  regular.expect(mark).toHaveCount(1);
  regular.loaded("history", [visit]);
  regular.expect(mark).toBeAbsent();
  regular.expect(label("Example")).toHaveCount(1);
  regular.expect(Locator.text("Setup shortcuts", { exact: true })).toHaveCount(1);
  regular.expect(Locator.tag("details")).toBeAbsent();
  regular.expect(Locator.inside(welcome, Locator.tag("li"))).toHaveCount(3);
  regular.expect(welcome).toHaveCount(1);
  regular.loaded("history", []);
  regular.expect(mark).toHaveCount(1);
  regular.expect(Locator.className("top-sites")).toBeAbsent();
  regular.expect(welcome).toHaveCount(1);
});

it.live("dismissing setup lasts across tabs, windows and restarts until Settings brings it back", () =>
  Effect.gen(function* () {
    let prefs: unknown = null;

    const { emit, install } = recordingBridge({
      "window.setTrafficLights": () => undefined,
      "shellStorage.loadPrefs": () => prefs,
      "shellStorage.savePrefs": ({ prefs: saved }) => {
        prefs = saved;
        emit(Shell.Event.cases.ShellPrefsChanged.make({ prefs: saved, updatedAt: 1 }));

        return { ok: true, updatedAt: 1 };
      },
      "spaces.list": () => ({ spaces: [] }),
    });

    yield* install;
    const { layer } = yield* memoryBus;
    yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank" }));

    const session = <A, E, R>(use: Effect.Effect<A, E, R>) =>
      use.pipe(
        Effect.provide(
          Layer.mergeAll(
            Shell.layer,
            workspaceLayer.pipe(Layer.provideMerge(WorkspaceClient.forHost(true))),
            layer,
            TestGlobalEvents.layer,
            TestHtmlHost.layer(),
          ).pipe(Layer.provideMerge(TestHost.layer())),
        ),
      );

    const window = Effect.tap(TestHost.mount(ShellApp, props), () => TestHost.settle);
    const setting = label("Show setup shortcuts on new tabs");

    yield* session(
      Effect.gen(function* () {
        const first = yield* window;
        const second = yield* window;
        expect(second.all(welcome)).toHaveLength(1);
        Locator.fire(first.get(label("Dismiss setup shortcuts")), "click");
        yield* TestHost.settle;
        expect(first.all(welcome)).toHaveLength(0);
        expect(second.all(welcome)).toHaveLength(0);
        expect(prefs).toMatchObject({ setupDismissed: true });
      }),
    );

    yield* session(
      Effect.gen(function* () {
        const restarted = yield* window;
        expect(restarted.all(welcome)).toHaveLength(0);
        restarted.send(Msg.OpenAgentSettings());
        yield* TestHost.settle;
        Locator.fire(restarted.get(Locator.text("All settings", { exact: true })), "click");
        yield* TestHost.settle;
        Locator.fire(restarted.get(Locator.text("Advanced", { exact: true })), "click");
        yield* TestHost.settle;
        expect(restarted.get(setting).attrs?.["aria-checked"]).toBe("false");
        Locator.fire(restarted.get(setting), "click");
        yield* TestHost.settle;
        expect(restarted.get(setting).attrs?.["aria-checked"]).toBe("true");
        expect(prefs).toMatchObject({ setupDismissed: false });
        restarted.send(Msg.NewTab({ contextId: "default" }));
        yield* TestHost.settle;
        expect(restarted.all(welcome)).toHaveLength(1);
      }),
    );
  }),
);

it("hides setup and personal history in Incognito", () => {
  const incognito = start({ ...state, incognito: true }).loaded("history", [visit]);
  incognito.expect(welcome).toBeAbsent();
  incognito.expect(Locator.className("top-sites")).toBeAbsent();
});

it("only enables Space editing once profile preferences can be saved", () => {
  const scene = start();
  const actions = ["New Space"];

  const customizes = () => {
    keepPending(scene);
    scene.click(label("Default"));

    return Array.some(scene.pending, ({ command }) => command.name === "HtmlCommand.measure");
  };

  const editor = HtmlScene.start(SpaceName, { label: "Default", disabled: true });
  expect(editor.get(label("Edit Space name")).attrs?.disabled).toBeDefined();

  for (const name of actions) {
    expect(scene.get(label(name)).attrs?.disabled).toBeDefined();
  }

  scene.loaded("window", state);
  keepPending(scene);
  scene.subscription("shell/start-workspace", Msg.StartWorkspace({ incognito: false }));

  for (const name of actions) {
    expect(scene.get(label(name)).attrs?.disabled).toBeDefined();
  }

  expect(customizes()).toBe(false);
  scene.resolve(LoadWorkspace, defaults).keepPending("hosting");

  for (const name of actions) {
    expect(scene.get(label(name)).attrs?.disabled).toBeUndefined();
  }

  expect(customizes()).toBe(true);
});

it("waits for the window privacy state before revealing any history", () => {
  const scene = start().loaded("history", [visit]);
  scene.expect(Locator.className("top-sites")).toBeAbsent();
  scene.loaded("window", { ...state, incognito: true });
  scene.expect(Locator.className("top-sites")).toBeAbsent();
});

it("only windows without system buttons provide their own minimize, maximize, restore and close", () => {
  const regular = start(state);
  regular.expect(Locator.className("window-controls")).toBeAbsent();
  const custom = { ...state, drawWindowControls: true };

  for (const [button, method] of [
    ["Minimize window", "window.minimize"],
    ["Maximize window", "window.zoom"],
    ["Close window", "window.runCommand"],
  ] as const) {
    const scene = start(custom);
    scene.click(label(button));
    expect(scene.pending).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          name: method,
          args: button === "Close window" ? { command: "closeWindow" } : {},
        }),
      }),
    );
  }

  start({ ...custom, maximized: true })
    .expect(label("Restore window"))
    .toHaveCount(1);
  start({ ...custom, fullscreen: true })
    .expect(Locator.className("window-controls"))
    .toBeAbsent();
});

it("menu hints follow the registered accelerator on each platform", () => {
  expect(shortcutLabel("CmdOrCtrl+Alt+I", true)).toBe("⌘⌥I");
  expect(shortcutLabel("CmdOrCtrl+Alt+I", false)).toBe("Ctrl+Alt+I");
  expect(shortcutLabel("Ctrl+Tab", true)).toBe("⌃Tab");
  expect(shortcutLabel("CmdOrCtrl+Shift+T", false)).toBe("Ctrl+Shift+T");
});
