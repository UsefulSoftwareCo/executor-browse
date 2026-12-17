import { expect, it } from "@effect/vitest";
import { Array } from "effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import type { Shell } from "@squishy/shell";
import { SpaceName } from "../src/space-name.ts";
import { ShellApp } from "../src/app.ts";
import { BrowserImport, BrowserImportEvents } from "../src/browser-import.ts";
import { LoadWorkspace, SavePreferences } from "../src/persist.ts";
import { defaults } from "../src/workspace.ts";
import { Msg } from "../src/model.ts";
import { watchBar } from "../src/new-tab.ts";
import { keyHints, shortcutLabel } from "../src/shortcuts.ts";
import { settingsUrl } from "../src/tabs.ts";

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
    .loaded("bookmarks", [])
    .keepPending("history");
  scene.expectMount(Locator.className("bookmark-bar"), watchBar({}));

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
  const hint = scene.get(Locator.className("bookmark-hint"));
  expect(Locator.textOf(hint)).toBe("Save a page here with " + keyHints.bookmark);
  scene.expect(label("Search or enter an address")).toBeAbsent();
  scene.expect(Locator.attr("type", "checkbox")).toBeAbsent();
  scene.expect(Locator.inside(welcome, Locator.tag("button"))).toHaveCount(3);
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

it("replaces the Executor Browse mark with recent sites and collapses setup below them across tabs", () => {
  const other = { ...tab, id: "other", active: false, index: 1, url: visit.url };
  const regular = start(state, [tab, other]).loaded("history", []);
  const mark = Locator.className("new-tab-mark");
  regular.expect(mark).toHaveCount(1);
  regular.expect(label("Dismiss setup")).toBeAbsent();
  regular.loaded("history", [visit]);
  regular.expect(mark).toBeAbsent();
  regular.expect(label("Example")).toHaveCount(1);
  regular.expect(Locator.text("Setup shortcuts", { exact: true })).toHaveCount(1);
  expect(regular.get(welcome).tag).toBe("details");
  expect(regular.get(welcome).attrs?.open).toBeUndefined();
  regular.expect(welcome).toHaveCount(1);
  regular.expect(label("Dismiss setup")).toBeAbsent();
  regular.loaded("history", []);
  regular.expect(mark).toHaveCount(1);
  regular.expect(Locator.className("top-sites")).toBeAbsent();
  regular.expect(welcome).toHaveCount(1);
});

it("hides setup and personal history in Incognito", () => {
  const incognito = start({ ...state, incognito: true }).loaded("history", [visit]);
  incognito.expect(welcome).toBeAbsent();
  incognito.expect(Locator.className("top-sites")).toBeAbsent();
});

it("only enables Space editing once profile preferences can be saved", () => {
  const scene = start();
  const actions = ["Customize Space", "New Space"];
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

  scene.resolve(LoadWorkspace, defaults).keepPending("hosting");

  for (const name of actions) {
    expect(scene.get(label(name)).attrs?.disabled).toBeUndefined();
  }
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
