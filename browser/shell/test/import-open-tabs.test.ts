import { expect, it } from "@effect/vitest";
import { Array, Effect, Schema, String as Str } from "effect";
import { Shell } from "@squishy/shell";
import { restoreImportTabs } from "../src/import-open-tabs.ts";
import { HubSpace } from "../src/api.ts";
import { spaceList } from "../src/tabs.ts";
import { contexts, recordingBridge } from "./support.ts";

const source = { id: "arc-a", name: "Arc", profile: "Studio" };

const page = (url: string, pinned = false, space = "Design") => ({ url, title: "", pinned, space });

const current = () => Effect.promise(() => Shell.invoke("tabs.list", { allWindows: true }));

const saved = () =>
  Effect.promise(() => Shell.invoke("spaces.list", {})).pipe(Effect.map((result) => result.spaces));

it.effect("restores ordered pins in background Spaces and deduplicates across windows after a rename", () =>
  Effect.gen(function* () {
    const { install, bridge } = recordingBridge();
    yield* install;
    const active = yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "https://one.example/" }));
    const updates: string[] = [];
    const unsubscribe = bridge.subscribe((event) => updates.push(event._tag));
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

    const input = [
      page("https://one.example"),
      page("https://two.example/", true),
      page("https://one.example/", true),
      page("https://three.example/"),
      page("https://one.example/", false, "Research"),
    ];

    const result = yield* restoreImportTabs(source, input);
    expect(result).toEqual([
      { kind: "pinnedTabs", imported: 2, skipped: 0 },
      { kind: "tabs", imported: 2, skipped: 1 },
    ]);
    expect(Array.filter(updates, (event) => event === "SpacesChanged")).toHaveLength(2);
    expect(Array.filter(updates, (event) => event === "TabsChanged")).toHaveLength(4);

    const spaces = yield* saved();
    const tabs = yield* current();
    const [design, research] = spaces;
    expect(spaces).toHaveLength(2);
    expect(Array.every(spaces, Schema.is(HubSpace))).toBe(true);
    expect(design.id).not.toBe(research.id);
    expect(Array.map(spaceList(tabs, spaces), (space) => space.label)).toEqual([
      "Default",
      "Design · Studio · Arc",
      "Research · Studio · Arc",
    ]);
    expect(Array.map(tabs, ({ url, contextId, pinned, active }) => [url, contextId, pinned, active])).toEqual(
      [
        [active.url, "default", false, true],
        [input[1].url, design.id, true, false],
        [input[2].url, design.id, true, false],
        [input[3].url, design.id, false, false],
        [input[4].url, research.id, false, false],
      ],
    );

    yield* Effect.promise(() => Shell.invoke("tabs.detach", { tabId: tabs[1].id }));
    const renamed = { ...design, label: "Custom label" };
    yield* Effect.promise(() => Shell.invoke("spaces.put", renamed));
    const repeat = yield* restoreImportTabs({ ...source, profile: "Changed" }, input);
    expect(repeat).toEqual([
      { kind: "pinnedTabs", imported: 0, skipped: 2 },
      { kind: "tabs", imported: 0, skipped: 3 },
    ]);
    const after = yield* saved();
    const all = yield* current();
    expect(after).toEqual([renamed, research]);
    expect(all).toHaveLength(5);
  }),
);

it.effect("importing pins later promotes a matching tab just once without creating duplicates", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge();
    yield* install;
    const ordinary = page("https://one.example");
    const pin = page("https://one.example/", true);
    yield* restoreImportTabs(source, [ordinary]);
    const [original] = yield* current();
    expect(original.pinned).toBe(false);
    const result = yield* restoreImportTabs(source, [ordinary, pin, pin]);
    expect(result).toEqual([
      { kind: "pinnedTabs", imported: 1, skipped: 1 },
      { kind: "tabs", imported: 0, skipped: 1 },
    ]);
    const repeat = yield* restoreImportTabs(source, [ordinary, pin]);
    expect(repeat).toEqual([
      { kind: "pinnedTabs", imported: 0, skipped: 1 },
      { kind: "tabs", imported: 0, skipped: 1 },
    ]);
    const all = yield* current();
    expect(all).toMatchObject([{ id: original.id, contextId: original.contextId, pinned: true }]);
    expect(Array.filter(calls, (call) => call.method === "tabs.setPinned")).toHaveLength(1);
  }),
);

it.effect("identical display names do not merge unrelated profiles or replace existing Spaces", () =>
  Effect.gen(function* () {
    yield* recordingBridge().install;
    const old = { id: contexts.work, label: "Design · Studio · Arc", color: "#ffeeff" };
    yield* Effect.promise(() => Shell.invoke("spaces.put", old));

    const input = [page("https://one.example/")];
    yield* restoreImportTabs(source, input);
    yield* restoreImportTabs({ ...source, id: "arc-b" }, input);
    const spaces = yield* saved();
    expect(spaces[0]).toEqual(old);
    expect(new Set(Array.map(spaces, (space) => space.id)).size).toBe(3);
    const all = yield* current();
    expect(Array.map(all, (tab) => tab.contextId)).toEqual([spaces[1].id, spaces[2].id]);
  }),
);

it.effect("no internal or malformed URLs become tabs or Spaces", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge();
    yield* install;
    const empty = yield* restoreImportTabs(source, []);
    expect(empty).toEqual([]);
    expect(calls).toEqual([]);

    const input = Array.map(["chrome://settings", "javascript:void(0)", "file:///tmp/a", "bad"], (url) =>
      page(url),
    );

    const result = yield* restoreImportTabs(source, input);
    expect(result).toEqual([{ kind: "tabs", imported: 0, skipped: input.length }]);
    const spaces = yield* saved();
    const tabs = yield* current();
    expect(spaces).toEqual([]);
    expect(tabs).toEqual([]);
  }),
);

it.effect(
  "a Space write failure leaves counts for the other imports intact and does not expose diagnostics",
  () =>
    Effect.gen(function* () {
      const host = Shell.createBrowserBridge();

      const { install, calls } = recordingBridge({
        "spaces.put": (args) =>
          Str.startsWith(args.label, "Research")
            ? Promise.reject(new Error("private path"))
            : Shell.invoke("spaces.put", args, host),
      });

      yield* install;

      const outcome = yield* restoreImportTabs(source, [
        page("https://one.example/", true, "Research"),
        page("https://two.example/"),
      ]);

      expect(outcome).toEqual([
        {
          kind: "pinnedTabs",
          imported: 0,
          skipped: 0,
          error: "Couldn’t restore all tabs. Try importing again.",
        },
        { kind: "tabs", imported: 1, skipped: 0 },
      ]);
      expect(Array.filter(calls, (call) => call.method === "tabs.create")).toHaveLength(1);
      const tabs = yield* current();
      expect(tabs).toMatchObject([{ url: "https://two.example/" }]);
    }),
);

it.effect("missing destination state fails closed and reports each requested group", () =>
  Effect.gen(function* () {
    const { install, calls } = recordingBridge({
      "tabs.list": () => Promise.reject(new Error("unavailable")),
    });

    yield* install;

    const outcome = yield* restoreImportTabs(source, [
      page("https://one.example/"),
      page("https://two.example/", true),
    ]);

    expect(Array.map(outcome, (row) => row.kind)).toEqual(["pinnedTabs", "tabs"]);
    expect(Array.every(outcome, (row) => row.imported === 0 && row.error !== undefined)).toBe(true);
    expect(calls).toEqual([{ method: "tabs.list", params: { allWindows: true } }]);
  }),
);

it.effect("retrying a partially opened Space restores only the missing tabs", () =>
  Effect.gen(function* () {
    const host = Shell.createBrowserBridge();
    const input = [page("https://one.example/"), page("https://two.example/")];
    let blocked = true;

    const { install } = recordingBridge({
      "tabs.list": (args) => Shell.invoke("tabs.list", args, host),
      "tabs.create": (args) =>
        blocked && args.url === input[0].url
          ? Promise.reject(new Error("cannot open tab"))
          : Shell.invoke("tabs.create", args, host),
    });

    yield* install;
    const first = yield* restoreImportTabs(source, input);
    expect(first).toMatchObject([{ kind: "tabs", imported: 1, skipped: 0, error: expect.any(String) }]);
    blocked = false;
    const retry = yield* restoreImportTabs(source, input);
    expect(retry).toEqual([{ kind: "tabs", imported: 1, skipped: 1 }]);
    const all = yield* current();
    expect(Array.map(all, (tab) => tab.url)).toEqual([input[1].url, input[0].url]);
    const spaces = yield* saved();
    expect(spaces).toHaveLength(1);
  }),
);

it.effect(
  "tabs without a source Space open signed-in in the default Space while named Spaces stay separate",
  () =>
    Effect.gen(function* () {
      const chrome = { id: "chrome-a", name: "Google Chrome", profile: "Personal" };
      const { install, calls } = recordingBridge();
      yield* install;

      const existing = yield* Effect.promise(() =>
        Shell.invoke("tabs.create", { url: "https://github.com/" }),
      );

      const input = [
        page("https://x.com/home", true, ""),
        page("https://github.com/", false, ""),
        page("https://mail.google.com/mail/u/0/", false, ""),
        page("https://user:pass@intranet.example/", false, ""),
      ];

      const result = yield* restoreImportTabs(chrome, input);
      expect(result).toEqual([
        { kind: "pinnedTabs", imported: 1, skipped: 0 },
        { kind: "tabs", imported: 2, skipped: 1 },
      ]);
      expect(Array.filter(calls, (call) => call.method === "spaces.put")).toEqual([]);
      const none = yield* saved();
      expect(none).toEqual([]);

      const tabs = yield* current();
      expect(Array.map(tabs, ({ url, contextId, pinned }) => [url, contextId, pinned])).toEqual([
        [existing.url, "default", false],
        ["https://x.com/home", "default", true],
        ["https://mail.google.com/mail/u/0/", "default", false],
        ["https://user:pass@intranet.example/", "default", false],
      ]);

      const arc = yield* restoreImportTabs(source, [page("https://x.com/home")]);
      expect(arc).toEqual([{ kind: "tabs", imported: 1, skipped: 0 }]);
      const spaces = yield* saved();
      expect(Array.map(spaces, (space) => space.label)).toEqual(["Design · Studio · Arc"]);
      const after = yield* current();
      expect(after.at(-1)).toMatchObject({ url: "https://x.com/home", contextId: spaces[0].id });

      const repeat = yield* restoreImportTabs(chrome, input);
      expect(repeat).toEqual([
        { kind: "pinnedTabs", imported: 0, skipped: 1 },
        { kind: "tabs", imported: 0, skipped: 3 },
      ]);
    }),
);
