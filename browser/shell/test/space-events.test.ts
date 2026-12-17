// @vitest-environment happy-dom
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, String as Str } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Msg } from "../src/model.ts";
import { WorkspaceClient, workspaceLayer } from "../src/persist.ts";
import { defaults } from "../src/workspace.ts";
import { contexts, memoryBus, recordingBridge } from "./support.ts";

const props = { viewport: { width: 1280, height: 800 }, origin: "squishy-shell://app", native: true };

const studio = { id: contexts.work, label: "Studio", color: "#3b82f6" };

const services = Effect.gen(function* () {
  const bus = yield* memoryBus;

  return Layer.mergeAll(
    Shell.layer,
    bus.layer,
    workspaceLayer.pipe(Layer.provideMerge(WorkspaceClient.forHost(true))),
    TestGlobalEvents.layer,
    TestHtmlHost.layer(),
  ).pipe(Layer.provideMerge(TestHost.layer()));
});

it.effect("a fresh native profile starts with only Default and lists browsers before opening import", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge({
      "browserImport.list": () => [
        {
          id: "test",
          name: "Chrome",
          browser: "chrome",
          profile: "Studio",
          lastUsed: 0,
          isDefault: false,
          kinds: ["bookmarks"],
        },
      ],
    });

    yield* install;
    yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "chrome://newtab/", active: true }));
    const layer = yield* services;

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ preferences: "ready", spaces: [], activeSpaceId: "default" });
      expect(shell.get(Locator.className("space-button")).attrs?.["aria-label"]).toBe("Default");
      expect(calls).not.toContainEqual(expect.objectContaining({ method: "spaces.put" }));
      const list = { method: "browserImport.list", params: {} };
      expect(calls).toContainEqual(list);
      expect(shell.all(Locator.className("browser-import"))).toHaveLength(0);

      const open = () => shell.send(Msg.OpenImport());

      open();
      yield* TestHost.settle;
      expect(Locator.textOf(shell.get(Locator.className("import-source")))).toContain("Studio");
      expect(shell.text()).not.toContain("Looking for browsers");
      Locator.fire(shell.get(Locator.attr("aria-label", "Close import")), "click", { pointerType: "mouse" });
      yield* TestHost.settle;
      expect(shell.all(Locator.className("browser-import"))).toHaveLength(0);
      open();
      yield* TestHost.settle;
      expect(shell.all(Locator.className("import-source"))).toHaveLength(1);
      expect(Array.filter(calls, ({ method }) => Str.startsWith(method, "browserImport."))).toEqual([list]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a delayed preference save from a peer cannot undo a remote Space rename or deletion", () =>
  Effect.gen(function* () {
    yield* recordingBridge().install;
    const layer = yield* services;

    const save = (sidebarWidth: number) =>
      Effect.promise(() =>
        Shell.invoke("shellStorage.savePrefs", {
          prefs: { ...defaults, spaces: [studio], sidebarWidth, updatedAt: sidebarWidth },
        }),
      );

    yield* Effect.promise(() => Shell.invoke("spaces.put", studio));
    yield* save(240);

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ preferences: "ready", spaces: [studio], sidebarWidth: 240 });

      const renamed = { ...studio, label: "Design" };
      yield* Effect.promise(() => Shell.invoke("spaces.put", renamed));
      yield* TestHost.settle;
      expect(shell.model()?.spaces).toEqual([renamed]);

      yield* save(285);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ spaces: [renamed], sidebarWidth: 285 });

      yield* Effect.promise(() => Shell.invoke("spaces.delete", { id: studio.id }));
      yield* save(320);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ spaces: [], sidebarWidth: 320 });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a Space update during this window's sidebar save survives the save acknowledgement", () =>
  Effect.gen(function* () {
    const renamed = { ...studio, label: "Renamed during save" };
    const snapshot = { ...defaults, spaces: [studio], updatedAt: 1 };

    const { install, calls } = recordingBridge({
      "shellStorage.loadPrefs": () => snapshot,
      "shellStorage.savePrefs": () =>
        Shell.invoke("spaces.put", renamed).then(() => ({ ok: true, updatedAt: 2 })),
    });

    yield* install;
    yield* Effect.promise(() => Shell.invoke("spaces.put", studio));
    const layer = yield* services;

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ preferences: "ready", spaces: [studio] });
      shell.send(Msg.ToggleSidebar());
      yield* TestHost.settle;
      expect(calls).toContainEqual(expect.objectContaining({ method: "shellStorage.savePrefs" }));
      expect(shell.model()).toMatchObject({ spaces: [renamed], sidebarCollapsed: true });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("the last startup read sees a remote rename even if settings have the same timestamp", () =>
  Effect.gen(function* () {
    const renamed = { ...studio, label: "Updated while opening the window" };
    const snapshot = { ...defaults, spaces: [studio], updatedAt: 1 };
    let reads = 0;

    yield* recordingBridge({
      "shellStorage.loadPrefs": () => snapshot,
      "spaces.list": () => ({ spaces: [reads++ === 0 ? studio : renamed] }),
    }).install;

    const layer = yield* services;

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(shell.model()).toMatchObject({ preferences: "ready", spaces: [renamed] });
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a remote deletion during the first preferences write survives startup", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge({
      "shellStorage.loadPrefs": () => ({ ...defaults, spaces: [], updatedAt: 1 }),
      "shellStorage.savePrefs": () =>
        Shell.invoke("spaces.delete", { id: studio.id }).then(() => ({ ok: true, updatedAt: 2 })),
    });

    yield* install;
    yield* Effect.promise(() => Shell.invoke("spaces.put", studio));
    const layer = yield* services;

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      expect(calls).toContainEqual(expect.objectContaining({ method: "spaces.delete" }));
      expect(shell.model()).toMatchObject({ preferences: "ready", spaces: [] });
    }).pipe(Effect.provide(layer));
  }),
);

it("a Space-only update cannot commit a transient sidebar drag width", () => {
  const model = {
    ...ShellApp.init(props).model,
    sidebarWidth: 345,
    sidebarDrag: { pointerId: 7, offset: 0, startWidth: 240, savedWidth: 260 },
  };

  const changed = Msg.PreferencesChanged({ preferences: { spaces: [studio] } });
  const next = ShellApp.update(model, changed, props).model;
  expect(next.sidebarDrag).toEqual(model.sidebarDrag);
  expect(next.sidebarWidth).toBe(345);
  expect(next.spaces).toEqual([studio]);
});
