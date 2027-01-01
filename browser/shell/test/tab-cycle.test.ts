// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://shell.test/"}
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option, Predicate } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { type Model, Msg } from "../src/model.ts";
import { WorkspaceClient, workspaceLayer } from "../src/persist.ts";
import { memoryBus, recordingBridge } from "./support.ts";

const props = { viewport: { width: 1280, height: 800 }, origin: "squishy-shell://app", native: true };

const page = (id: string, used = 0, more: Partial<Shell.Tab> = {}): Shell.Tab => ({
  id,
  windowId: "w",
  contextId: "default",
  url: "https://example.test/" + id,
  title: "Page " + id,
  active: false,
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
  lastActiveAt: used,
  ...more,
});

/** A window opened tab by tab from A, so the last one is active. `lag` holds back the host's replies. */
function browser(tabs: readonly Shell.Tab[], changes: Partial<Model> = {}) {
  const start = tabs.map((tab, i) => ({ ...tab, active: i === tabs.length - 1 }));
  let model: Model = { ...ShellApp.init(props).model, ...changes, tabs: start };
  let strip: readonly Shell.Tab[] = start;
  let clock = 1000;
  let revision = 0;
  let lag = false;
  const names: string[] = [];

  const step = (msg: Parameters<typeof ShellApp.update>[1]) => {
    const result = ShellApp.update(model, msg, props);
    model = result.model;

    for (const command of result.commands) {
      const args = "args" in command && Predicate.isObject(command.args) ? command.args : {};

      if (command.name.startsWith("shortcuts.") && "id" in args) {
        names.push(command.name + " " + String(args.id));
      }

      if (command.name === "tabs.focus" && "tabId" in args) {
        strip = strip.map((tab) => ({
          ...tab,
          active: tab.id === args.tabId,
          lastActiveAt: tab.id === args.tabId ? (clock += 100) : tab.lastActiveAt,
        }));

        if (!lag) {
          host(strip);
        }
      }
    }
  };

  const host = (next: readonly Shell.Tab[], link?: Shell.PointedLink) => {
    strip = next;
    step(Msg.TabsChanged({ tabs: next, revision: ++revision, link }));
  };

  const at = () =>
    Option.getOrUndefined(model.selecting)?.id ?? strip.find((tab) => tab.active)?.id;

  const press = (id: string) => {
    step(Msg.Shortcut({ id }));

    return at();
  };

  return {
    step,
    host,
    press,
    names,
    strip: () => strip,
    model: () => model,
    delay: (on: boolean) => void (lag = on),
    add: (tab: Shell.Tab, link?: Shell.PointedLink) =>
      host([...strip, { ...tab, lastActiveAt: (clock += 100) }], link),
    drop: (id: string, active: string) =>
      host(strip.filter((tab) => tab.id !== id).map((tab) => ({ ...tab, active: tab.id === active }))),
    /** Ctrl down, Tab (or with `-`, Shift+Tab) for each step, Ctrl up. */
    hold: (steps: string) => {
      press("ctrlPress");

      return Array.fromIterable(steps).map((key) => press(key === "-" ? "previousTab" : "nextTab")).join("");
    },
  };
}

const five = Array.map(["A", "B", "C", "D", "E"], (id, i) => page(id, i + 1));

// Recorded from Helium 0.23.4.1 with "most recently used" on and the same key presses.
const helium = [
  ["+", "D"],
  ["+", "E"],
  ["+", "D"],
  ["+", "E"],
  ["+++", "DCB"],
  ["+", "C"],
  ["+", "B"],
  ["++-", "CDC"],
  ["-", "A"],
  ["++++++", "CDBEAC"],
  ["+", "A"],
  ["+", "C"],
] as const;

it("Ctrl+Tab walks tabs like Helium: a tap goes back and forth, holding Ctrl goes further back", () => {
  const { hold } = browser(five);

  for (const [keys, visited] of helium) {
    expect(hold(keys), keys).toBe(visited);
  }
});

it("keeps that order when keys outrun the browser's replies", () => {
  const { hold, delay } = browser(five);
  delay(true);

  for (const [keys, visited] of helium) {
    expect(hold(keys), keys).toBe(visited);
  }
});

it("a tab that closes during a walk leaves the next one in line", () => {
  const onward = browser(five);
  expect(onward.hold("++")).toBe("DC");
  onward.drop("C", "D");
  expect(onward.press("nextTab")).toBe("B");
  expect(onward.press("nextTab")).toBe("A");

  // The browser may already have picked the tab that's next in line.
  const same = browser(five);
  expect(same.hold("++")).toBe("DC");
  same.drop("C", "B");
  expect(same.press("nextTab")).toBe("A");

  const waiting = browser(five);
  expect(waiting.hold("+")).toBe("D");
  waiting.drop("B", "D");
  expect(waiting.press("nextTab")).toBe("C");
  expect(waiting.press("nextTab")).toBe("A");
});

it("picking a tab during a walk starts a new one from there", () => {
  const { hold, step, press } = browser(five);
  expect(hold("++")).toBe("DC");
  step(Msg.Focus({ tabId: "A" }));
  expect(press("nextTab")).toBe("C");
});

it("a page nobody has seen comes last, and a link opened in the background comes next", () => {
  const { add, hold } = browser(five);
  add(page("agent", 0, { openerTabId: "E" }));
  expect(hold("+++++")).toBe("DCBAagent");
  expect(hold("+")).toBe("A");
  add(page("link", 0, { openerTabId: "A" }), { tabId: "A", url: page("link").url });
  expect(hold("+")).toBe("link");
  expect(hold("+")).toBe("A");
});

it("stays in the current Space, pinned tabs included", () => {
  const tabs = [page("A", 1, { pinned: true }), page("other", 9, { contextId: "x" }), page("B", 2), page("C", 3)];
  expect(browser(tabs).hold("+++")).toBe("BAC");
});

it("one tab stays where it is and an empty Space does nothing", () => {
  const single = browser([page("A")]);
  expect(single.hold("+-")).toBe("AA");
  expect(single.names).toEqual([]);
  const { model, commands } = ShellApp.update(single.model(), Msg.Shortcut({ id: "nextTab" }), props);
  expect(model.cycle).toBeUndefined();
  expect(commands).toEqual([]);
  expect(ShellApp.update({ ...model, tabs: [] }, Msg.Shortcut({ id: "nextTab" }), props).commands).toEqual([]);
});

it("the other tab shortcuts still follow the sidebar, and so does Ctrl+Tab when asked", () => {
  for (const suffix of ["Arrow", "Page", "Bracket"]) {
    const { press, names } = browser(five);
    expect([press("nextTab" + suffix), press("nextTab" + suffix), press("previousTab" + suffix)]).toEqual([
      "A",
      "B",
      "A",
    ]);
    expect(names).toEqual([]);
  }

  const { hold, names } = browser(five, { cycleInOrder: true });
  expect([hold("+"), hold("+"), hold("-")]).toEqual(["A", "B", "A"]);
  expect(names).toEqual([]);
});

it("takes the Ctrl key from the page only until the next press, a pause or another window", () => {
  const on = ["shortcuts.register ctrlPress", "shortcuts.register ctrlShiftPress"];
  const off = ["shortcuts.unregister ctrlPress", "shortcuts.unregister ctrlShiftPress"];
  const { press, step, names, model } = browser(five);
  const taken = () => names.splice(0);
  press("nextTab");
  press("nextTab");
  expect(taken()).toEqual(on);
  press("ctrlPress");
  press("ctrlPress");
  expect(taken()).toEqual(off);

  const state: Shell.WindowState = {
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    fullscreen: false,
    focused: true,
    maximized: false,
    displays: [],
    theme: "dark",
    accentColor: "#000000",
  };

  press("previousTab");
  step(Msg.WindowChanged({ state }));
  expect(taken()).toEqual(on);
  step(Msg.WindowChanged({ state: { ...state, focused: false } }));
  expect(taken()).toEqual(off);

  press("nextTab");
  const version = model().cycle?.version ?? 0;
  press("nextTab");
  step(Msg.CycleEnded({ version }));
  expect(taken()).toEqual(on);
  step(Msg.CycleEnded({ version: version + 1 }));
  expect(taken()).toEqual(off);
});

it.live("the choice in Settings applies to every window and is remembered", () =>
  Effect.gen(function* () {
    let prefs: unknown = null;

    const { emit, install, calls } = recordingBridge({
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

    const services = Layer.mergeAll(
      Shell.layer,
      workspaceLayer.pipe(Layer.provideMerge(WorkspaceClient.forHost(true))),
      layer,
      TestGlobalEvents.layer,
      TestHtmlHost.layer(),
    ).pipe(Layer.provideMerge(TestHost.layer()));

    const window = Effect.tap(TestHost.mount(ShellApp, props), () => TestHost.settle);
    const setting = Locator.attr("aria-label", "Ctrl+Tab switches to the tabs used most recently");

    yield* Effect.gen(function* () {
      const first = yield* window;
      const second = yield* window;
      first.send(Msg.OpenAgentSettings());
      yield* TestHost.settle;
      Locator.fire(first.get(Locator.text("All settings", { exact: true })), "click");
      yield* TestHost.settle;
      Locator.fire(first.get(Locator.text("Advanced", { exact: true })), "click");
      yield* TestHost.settle;
      expect(first.get(setting).attrs?.["aria-checked"]).toBe("true");
      Locator.fire(first.get(setting), "click");
      yield* TestHost.settle;
      expect(first.get(setting).attrs?.["aria-checked"]).toBe("false");
      expect(second.model()?.cycleInOrder).toBe(true);
      expect(prefs).toMatchObject({ cycleInOrder: true });
    }).pipe(Effect.provide(services));

    yield* Effect.gen(function* () {
      expect((yield* window).model()?.cycleInOrder).toBe(true);
    }).pipe(Effect.provide(services));

    expect(calls.filter((call) => call.method === "shortcuts.unregister")).toEqual([]);
  }),
);
