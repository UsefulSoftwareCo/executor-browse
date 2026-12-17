import { expect, it } from "@effect/vitest";
import { Effect, Schema as S } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "../src/index.ts";

const Msg = UiSchema.TaggedEnum({
  Create: {},
  Notify: { action: S.Literals(["click", "close"]) },
  Created: { tab: Shell.Tab },
  Failed: { reason: S.String },
  Shortcut: { id: S.String },
  Changed: { tabs: S.Array(Shell.Tab) },
});

const Demo = Html.component({
  name: "ShellDemo",
  model: S.Struct({ active: S.String, key: S.String, count: S.Int }),
  message: Msg,
  queries: {
    tabs: { query: Shell.Tabs, args: () => ({}) },
    state: { query: Shell.WindowState, args: () => ({}) },
  },
}).make({
  init: () => ({ active: "", key: "", count: 0 }),
  subscriptions: () => [
    Shell.onShortcut(({ id }) => Msg.Shortcut({ id })),
    Shell.onTabs((tabs) => Msg.Changed({ tabs })),
  ],
  update: {
    Create: ($) =>
      $.run(
        Shell.CreateTab.make({ url: "https://test.invalid/" }).pipe(
          Command.match({
            onSuccess: (tab) => Msg.Created({ tab }),
            onFailure: (reason) => Msg.Failed({ reason }),
          }),
        ),
      ),
    Notify: ($, { action }) =>
      $.run(
        Shell.NotificationAction.make({ id: "download", action }).pipe(
          Command.match({
            onSuccess: () => Msg.Shortcut({ id: action }),
            onFailure: (reason) => Msg.Failed({ reason }),
          }),
        ),
      ),
    Created: ({ model }, { tab }) => ({ ...model, active: tab.id }),
    Failed: ({ model }, { reason }) => ({ ...model, key: reason }),
    Shortcut: ({ model }, { id }) => ({ ...model, key: id }),
    Changed: ({ model }, { tabs }) => ({ ...model, count: tabs.length }),
  },
  view: (h, model) => {
    const { tabs, state } = h.queries;

    return h.main(
      h.button.on("click", Msg.Create()).children("New"),
      h.button.on("click", Msg.Notify({ action: "click" })).children("Click"),
      h.button.on("click", Msg.Notify({ action: "close" })).children("Close"),
      h.span(AsyncResult.isSuccess(state) ? state.value.theme : "pending"),
      h.span(AsyncResult.isSuccess(tabs) ? "count " + tabs.value.length : "loading"),
      Shell.pane(h, { tab: model.active, z: 2, chromeHeight: 42, radius: 6, shadow: true }),
      Shell.overlay(h, { open: model.active !== "" }).children(model.key),
    );
  },
});

it.live("TestHost runs queries, invalidating commands, custom views and scoped subscriptions", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();
    const listeners = new Set<(e: Shell.Event) => void>();

    const restore = Shell.setShellBridge({
      invoke: browser.invoke.bind(browser),
      subscribe(listener) {
        const dispose = browser.subscribe(listener);
        listeners.add(listener);

        return () => {
          listeners.delete(listener);
          dispose();
        };
      },
    });

    yield* Effect.addFinalizer(() => Effect.sync(restore));
    yield* Effect.gen(function* () {
      const root = yield* TestHost.mount(Demo, {});
      yield* TestHost.settle;
      expect(root.text()).toContain("light");
      expect(root.text()).toContain("count 0");
      Locator.fire(root.get(Locator.text("New", { exact: true })), "click");
      yield* TestHost.settle;
      expect(root.model()).toEqual({ active: "1", key: "", count: 1 });
      expect(root.text()).toContain("count 1");
      expect(root.all(Locator.attr("tab", "1"))).toHaveLength(1);
      expect(root.all(Locator.attr("chrome-height", "42"))).toHaveLength(1);
      expect(root.all(Locator.attr("open", ""))).toHaveLength(1);

      for (const listener of listeners) {
        listener(Shell.Event.cases.Accelerator.make({ id: "launch", accelerator: "Ctrl+K" }));
      }

      yield* TestHost.settle;
      expect(root.model()?.key).toBe("launch");
    }).pipe(Effect.provide([TestHtmlHost.layer(), TestHost.layer(), Shell.layer]), Effect.scoped);
    expect(listeners.size).toBe(0);
  }),
);

it.live("translates notification actions", () =>
  Effect.gen(function* () {
    const browser = Shell.createBrowserBridge();
    const notifications: string[] = [];

    const restore = Shell.setShellBridge({
      invoke(method, params) {
        if (method === "notifications.click" || method === "notifications.close") {
          notifications.push(method);

          return Promise.resolve();
        }

        return browser.invoke(method, params);
      },
      subscribe: browser.subscribe.bind(browser),
    });

    yield* Effect.addFinalizer(() => Effect.sync(restore));
    const root = yield* TestHost.mount(Demo, {});
    const click = (label: string) => Locator.fire(root.get(Locator.text(label, { exact: true })), "click");
    yield* TestHost.settle;
    click("Click");
    yield* TestHost.settle;
    expect(root.model()?.key).toBe("click");
    click("Close");
    yield* TestHost.settle;
    expect(root.model()?.key).toBe("close");
    expect(notifications).toEqual(["notifications.click", "notifications.close"]);
  }).pipe(Effect.provide([TestHtmlHost.layer(), TestHost.layer(), Shell.layer])),
);
