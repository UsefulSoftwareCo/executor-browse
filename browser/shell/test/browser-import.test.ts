import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, String as Str } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import type { ImportSource } from "@squishy/shell";
import { BrowserImport, BrowserImportEvents as Events } from "../src/browser-import.ts";
import { recordingBridge, type NativeStubs } from "./support.ts";

const layer = Layer.mergeAll(TestGlobalEvents.layer, TestHtmlHost.layer()).pipe(
  Layer.provideMerge(TestHost.layer()),
);

const source: ImportSource = {
  id: "profile-a",
  browser: "chrome",
  name: "Google Chrome",
  profile: "Personal",
  isDefault: true,
  lastUsed: 1722400000000,
  kinds: ["bookmarks", "history", "cookies", "tabs", "pinnedTabs", "addresses", "extensions"],
};

const text = (name: string) => Locator.text(name, { exact: true });

const label = (name: string) => Locator.attr("aria-label", name);

const pick = Locator.className("import-source");

const mount = Effect.fn("test.mountImport")(function* (native: NativeStubs) {
  const bridge = recordingBridge({
    "browserImport.list": () => [source],
    "browserImport.inspect": () => Array.map(source.kinds, (kind) => ({ kind, count: 12 })),
    ...native,
  });

  yield* bridge.install;
  const page = yield* TestHost.mount(BrowserImport, { open: true });
  yield* TestHost.settle;

  const click = (selector: Locator.Locator) =>
    Effect.sync(() => Locator.fire(page.get(selector), "click", { pointerType: "mouse" })).pipe(
      Effect.andThen(TestHost.settle),
    );

  const imports = () => Array.filter(bridge.calls, (call) => call.method === "browserImport.run");

  const reviews = () =>
    Array.filter(bridge.calls, (call) => call.method === "browserImport.reviewExtensions");

  return { page, click, imports, reviews };
});

it.effect("sorts detected profiles by recency and waits to inspect until a source is chosen", () =>
  Effect.gen(function* () {
    const { page, imports } = yield* mount({
      "browserImport.list": () => [
        source,
        { ...source, id: "profile-b", profile: "Research", lastUsed: source.lastUsed + 1 },
      ],
    });

    const rows = page.all(pick);
    expect(rows).toHaveLength(2);
    expect(Locator.textOf(rows[0])).toContain("Research");
    expect(Locator.textOf(rows[1])).toContain("Personal");
    expect(page.text()).toContain("Default");
    expect(page.text()).toContain("Last used");
    expect(page.all(Locator.attr("role", "checkbox"))).toHaveLength(0);
    expect(imports()).toHaveLength(0);
  }).pipe(Effect.provide(layer)),
);

it.effect("shows a distinct local icon for every browser and only offers detected profiles", () =>
  Effect.gen(function* () {
    const browsers = [
      "arc",
      "aside",
      "brave",
      "chrome",
      "chromium",
      "dia",
      "edge",
      "executor",
      "firefox",
      "helium",
      "safari",
      "vivaldi",
      "zen",
    ];

    const { page } = yield* mount({
      "browserImport.list": () =>
        Array.map(browsers, (browser) => ({ ...source, id: browser, name: browser, browser })),
    });

    const icons = page.all(Locator.className("import-icon"));
    expect(icons).toHaveLength(browsers.length);
    const urls = Array.map(icons, (image) => image.attrs?.src);
    expect(Array.dedupe(urls)).toHaveLength(browsers.length);

    for (const url of urls) {
      expect(url).toMatch(/^(?:data:image\/webp;|\/.*browser-icons\/)/);
    }

    for (const label of ["Other import options", "Bookmarks HTML", "Passwords", "Autofill"]) {
      expect(page.text()).not.toContain(label);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("pre-checks every available category and limits selection to available data", () =>
  Effect.gen(function* () {
    const { page, click, imports } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "bookmarks", count: 9 },
        { kind: "history", count: 0 },
        { kind: "cookies", count: 31 },
        { kind: "tabs", count: 4 },
        { kind: "pinnedTabs", count: 2 },
        { kind: "addresses" },
        { kind: "extensions", count: 1 },
      ],
      "browserImport.run": () => ({
        source,
        items: [{ kind: "tabs", imported: 4, skipped: 0 }],
        extensions: [],
        tabs: [],
      }),
    });

    yield* click(pick);
    expect(Locator.textOf(page.get(label("Bookmarks")))).toContain("9");
    expect(Locator.textOf(page.get(label("Cookies & signed-in sessions")))).toContain("31");
    expect(page.get(label("Browsing history")).attrs?.disabled).toBeDefined();
    expect(page.get(label("Browsing history")).attrs?.["aria-checked"]).toBe("false");

    for (const name of [
      "Bookmarks",
      "Cookies & signed-in sessions",
      "Open tabs",
      "Pinned tabs",
      "Autofill addresses",
      "Extensions",
    ]) {
      expect(page.get(label(name)).attrs?.["aria-checked"]).toBe("true");
    }

    expect(page.text()).toContain("Clear all");
    expect(page.text()).toContain("Executor Browse copies signed-in sessions from Google Chrome");
    expect(page.text()).not.toContain("Sign in to sites again");
    expect(page.text()).not.toContain("stay in");
    expect(page.text()).not.toContain("Review access once");
    yield* click(text("Clear all"));
    expect(page.get(text("Import")).attrs?.disabled).toBeDefined();
    expect(page.text()).not.toContain("signed-in sessions from");
    expect(page.text()).not.toContain("Websites may load");
    yield* click(label("Open tabs"));
    expect(page.text()).toContain("Websites may load");
    expect(page.text()).not.toContain("signed-in sessions from");
    expect(imports()).toHaveLength(0);
    yield* click(text("Import"));
    expect(imports()).toEqual([{ method: "browserImport.run", params: { id: source.id, kinds: ["tabs"] } }]);
    expect(page.text()).toContain("Import complete");
    expect(page.text()).toContain("restored tabs in the sidebar");
    expect(page.emitted).toEqual([Events.Finished()]);
    yield* click(text("Done"));
    expect(page.emitted.at(-1)).toEqual(Events.Closed());
  }).pipe(Effect.provide(layer)),
);

it.effect("explains that quitting can leave history writes running and waits for the report", () =>
  Effect.gen(function* () {
    const pending = Promise.withResolvers<void>();
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "history", count: 123 }],
      "browserImport.run": async () => {
        await pending.promise;
        return { source, tabs: [], extensions: [], items: [{ kind: "history", imported: 123, skipped: 0 }] };
      },
    });
    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("Keep this window open");
    expect(page.text()).toContain("saving items in the background");
    expect(page.emitted).toEqual([]);

    pending.resolve();
    yield* TestHost.settle;
    expect(page.text()).toContain("123 imported");
    expect(page.text()).not.toContain("Keep this window open");
    expect(page.emitted).toEqual([Events.Finished()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reports partial results, retries only failed categories and finishes once", () =>
  Effect.gen(function* () {
    let retry = false;

    const { page, click, imports } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "bookmarks", count: 10 },
        { kind: "history", count: 3 },
      ],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions: [],
        items: retry
          ? [{ kind: "history", imported: 3, skipped: 1 }]
          : [
              { kind: "bookmarks", imported: 8, skipped: 2 },
              { kind: "history", imported: 0, skipped: 0, error: "Close Chrome and try again." },
            ],
      }),
    });

    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("Partially imported");
    expect(page.text()).toContain("8 imported · 2 skipped");
    expect(page.text()).toContain("Close Chrome and try again.");
    expect(page.emitted).toEqual([Events.Refreshed()]);
    retry = true;
    yield* click(text("Retry failed items"));
    expect(imports().at(-1)?.params).toEqual({ id: source.id, kinds: ["history"] });
    expect(page.text()).toContain("8 imported · 2 skipped");
    expect(page.text()).toContain("3 imported · 1 skipped");
    expect(page.text()).not.toContain("Retry failed");
    expect(page.emitted.at(-1)).toEqual(Events.Finished());
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "offers store pages only on explicit request and handles missing result categories as failures",
  () =>
    Effect.gen(function* () {
      const extension = { id: "abcdefghijklmnopabcdefghijklmnop", name: "Demo extension" };

      const { page, click } = yield* mount({
        "browserImport.inspect": () => [
          { kind: "extensions", count: 1 },
          { kind: "history", count: 9 },
        ],
        "browserImport.installExtension": () => "skipped",
        "browserImport.run": () => ({
          source,
          tabs: [],
          extensions: [extension],
          items: [{ kind: "extensions", imported: 1, skipped: 0 }],
        }),
      });

      yield* click(pick);
      yield* click(text("Import"));
      expect(page.text()).toContain("Couldn’t confirm");
      expect(page.emitted).toEqual([Events.Refreshed()]);
      const extensions = Locator.attr("aria-expanded", "false");
      expect(Locator.textOf(page.get(extensions))).toContain("0 of 1 installed");
      expect(page.text()).not.toContain(extension.name);
      expect(page.text()).not.toContain("Chrome Web Store");
      yield* click(extensions);
      expect(page.text()).toContain(extension.name);
      expect(page.text()).toContain("Chrome Web Store");
      yield* click(Locator.attr("aria-expanded", "true"));
      expect(page.all(extensions)).toHaveLength(1);
      yield* click(extensions);
      expect(page.emitted).toEqual([Events.Refreshed()]);
      yield* click(pick);
      expect(page.emitted.at(-1)).toEqual(Events.StorePage({ extensionId: extension.id }));
    }).pipe(Effect.provide(layer)),
);

it.effect("says what was left out and why, and that uBlock Origin is built in", () =>
  Effect.gen(function* () {
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 1 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions: [{ id: "abcdefghijklmnopabcdefghijklmnop", name: "Demo extension", installed: true }],
        leftOut: [
          { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "my-extension", reason: "folder", disabled: false },
          { id: "cccccccccccccccccccccccccccccccc", name: "Dark", reason: "theme", disabled: true },
        ],
        ublock: "imported",
        items: [{ kind: "extensions", imported: 1, skipped: 0 }],
      }),
    });

    yield* click(pick);
    yield* click(text("Import"));
    const extensions = Locator.attr("aria-expanded", "false");
    expect(Locator.textOf(page.get(extensions))).toContain("1 installed · 2 not imported");
    yield* click(extensions);
    expect(page.text()).toContain("my-extension");
    expect(page.text()).toContain("Load unpacked");
    expect(page.text()).toContain("Dark");
    expect(page.text()).toContain("Disabled in " + source.name);
    expect(page.text()).toContain("uBlock Origin");
    expect(page.text()).toContain("trusted sites came along");
  }).pipe(Effect.provide(layer)),
);

it.effect("shows what was left out when nothing could be imported", () =>
  Effect.gen(function* () {
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 2 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions: [],
        leftOut: [{ id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", name: "my-extension", reason: "folder", disabled: false }],
        ublock: "failed",
        items: [{ kind: "extensions", imported: 0, skipped: 0 }],
      }),
    });

    yield* click(pick);
    yield* click(text("Import"));
    yield* click(Locator.attr("aria-expanded", "false"));
    expect(page.text()).toContain("my-extension");
    expect(page.text()).toContain("Your settings couldn’t be brought over");
    expect(page.text()).not.toContain("Select a name");
  }).pipe(Effect.provide(layer)),
);

it.effect("a discovery failure offers retry and cancel without unrelated settings links", () =>
  Effect.gen(function* () {
    const { page, click, imports } = yield* mount({
      "browserImport.list": () => {
        throw new Error("no bridge method");
      },
    });

    expect(page.text()).toContain("couldn’t list browser profiles");
    expect(page.text()).not.toContain("no bridge method");
    expect(page.text()).not.toContain("Other import options");
    expect(page.text()).not.toContain("browser settings");
    yield* click(text("Try again"));
    expect(page.text()).toContain("couldn’t list browser profiles");
    yield* click(text("Cancel"));
    expect(page.emitted).toEqual([Events.Closed()]);
    expect(imports()).toHaveLength(0);
  }).pipe(Effect.provide(layer)),
);

it.effect("an interrupted extension import retries without marking browser data as imported", () =>
  Effect.gen(function* () {
    let retry = false;

    const { page, click, imports } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 1 }],
      "browserImport.installExtension": () => "skipped",
      "browserImport.run": () => {
        if (!retry) {
          throw new Error("native import unavailable");
        }

        return {
          source,
          tabs: [],
          extensions: [{ id: "abcdefghijklmnopabcdefghijklmnop", name: "Demo extension" }],
          items: [{ kind: "extensions", imported: 1, skipped: 0 }],
        };
      },
    });

    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("Import failed");
    expect(page.text()).not.toContain("native import unavailable");
    retry = true;
    yield* click(text("Retry failed items"));
    expect(imports()).toHaveLength(2);
    expect(page.text()).toContain("Review extensions");
    expect(page.emitted).toEqual([Events.Refreshed(), Events.Refreshed()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a partially restored tab once across interrupted and successful retries", () =>
  Effect.gen(function* () {
    let attempt = 0;

    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "tabs", count: 2 }],
      "browserImport.run": () => {
        attempt += 1;

        if (attempt === 2) {
          throw new Error("unavailable");
        }

        return {
          source,
          tabs: [],
          extensions: [],
          items:
            attempt === 1
              ? [{ kind: "tabs", imported: 1, skipped: 0, error: "Try again." }]
              : [{ kind: "tabs", imported: 1, skipped: 1 }],
        };
      },
    });

    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("1 imported");
    yield* click(text("Retry failed items"));
    expect(page.text()).toContain("1 imported");
    yield* click(text("Retry failed items"));
    expect(page.text()).toContain("2 imported");
    expect(page.text()).not.toContain("skipped");
    expect(page.emitted).toEqual([Events.Refreshed(), Events.Refreshed(), Events.Finished()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("explains capped tabs before and after import without offering to retry the limit", () =>
  Effect.gen(function* () {
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "tabs", count: 517, omitted: 17 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions: [],
        items: [{ kind: "tabs", imported: 497, skipped: 3, omitted: 17 }],
      }),
    });

    yield* click(pick);
    expect(page.get(label("Open tabs")).attrs?.["aria-description"]).toContain("517 available");
    expect(page.text()).toContain("17 omitted due to the 500-tab limit");
    yield* click(text("Import"));
    expect(page.text()).toContain("497 imported · 3 skipped");
    expect(page.text()).toContain("17 omitted due to the 500-tab limit");
    expect(page.text()).not.toContain("Retry failed items");
    expect(page.emitted).toEqual([Events.Finished()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("applies the shared tab limit only when importing both open and pinned tabs", () =>
  Effect.gen(function* () {
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "tabs", count: 500 },
        { kind: "pinnedTabs", count: 17, omitted: 17 },
      ],
    });

    yield* click(pick);
    expect(page.text()).toContain("17 omitted due to the 500-tab limit");
    yield* click(label("Open tabs"));
    expect(page.text()).not.toContain("500-tab limit");
    yield* click(label("Open tabs"));
    expect(page.text()).toContain("17 omitted due to the 500-tab limit");
    yield* click(label("Pinned tabs"));
    expect(page.text()).not.toContain("500-tab limit");
    expect(page.get(text("Import")).attrs?.disabled).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("selects every available category by default, including cookies and unknown counts", () =>
  Effect.gen(function* () {
    const { page, click, imports } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "bookmarks", count: 1 },
        { kind: "history", count: 0 },
        { kind: "cookies", count: 240 },
        { kind: "tabs", count: 3 },
        { kind: "addresses" },
        { kind: "extensions", count: 2 },
      ],
      "browserImport.run": ({ kinds }) => ({
        source,
        tabs: [],
        extensions: [],
        items: Array.map(kinds, (kind) => ({
          kind,
          imported: kind === "cookies" ? 238 : 1,
          skipped: kind === "cookies" ? 2 : 0,
        })),
      }),
    });

    yield* click(pick);
    expect(page.get(label("Browsing history")).attrs?.["aria-checked"]).toBe("false");
    expect(page.get(label("Autofill addresses")).attrs?.["aria-checked"]).toBe("true");
    expect(page.get(label("Cookies & signed-in sessions")).attrs?.["aria-checked"]).toBe("true");
    expect(page.text()).toContain("Executor Browse copies signed-in sessions from Google Chrome");
    expect(page.text()).toContain("Websites may load");
    yield* click(text("Clear all"));
    expect(page.get(text("Import")).attrs?.disabled).toBeDefined();
    yield* click(label("Cookies & signed-in sessions"));
    expect(page.text()).toContain("signed-in sessions from Google Chrome");
    expect(page.text()).not.toContain("Websites may load");
    yield* click(text("Select all"));
    yield* click(text("Import"));
    expect(imports()[0].params).toEqual({
      id: source.id,
      kinds: ["bookmarks", "cookies", "tabs", "addresses", "extensions"],
    });
    expect(page.text()).toContain("Cookies & signed-in sessions");
    expect(page.text()).toContain("238 imported · 2 skipped");
    expect(page.text()).toContain("Import complete");
    expect(page.emitted).toEqual([Events.Finished()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("installs directly on Import, continues past skipped and failed items and resumes on request", () =>
  Effect.gen(function* () {
    const extensions = Array.map(["a", "b", "c", "d"], (key) => ({
      id: Str.repeat(key, 32),
      name: "Extension " + key,
      installed: key === "a",
    }));

    const requests: string[] = [];

    const { page, click, reviews } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 4 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions,
        items: [{ kind: "extensions", imported: 4, skipped: 0 }],
      }),
      "browserImport.installExtension": ({ extensionId }) => {
        requests.push(extensionId);

        if (requests.length === 2) {
          return "skipped";
        }

        if (requests.length === 3 || requests.length === 5) {
          throw new Error("unavailable");
        }

        return "installed";
      },
    });

    yield* click(pick);
    expect(requests).toEqual([]);
    yield* click(text("Import"));
    expect(reviews()).toEqual([]);
    expect(page.text()).not.toContain("Install all");
    expect(page.text()).not.toContain("Chrome Web Store…");
    expect(page.text()).not.toContain("needs approval");
    // A skipped (c) and a failed (d) install do not stop the queue.
    expect(requests).toEqual([extensions[1].id, extensions[2].id, extensions[3].id]);
    expect(page.text()).toContain("Some installs failed");
    expect(page.text()).toContain("2 of 4 installed · 1 failed");
    yield* click(text("Resume"));
    expect(requests).toEqual([
      extensions[1].id,
      extensions[2].id,
      extensions[3].id,
      extensions[2].id,
      extensions[3].id,
    ]);
    expect(page.text()).toContain("3 of 4 installed · 1 failed");
    expect(page.text()).toContain("Retry");
    expect(page.emitted).toEqual([Events.Refreshed()]);
    yield* click(Locator.attr("aria-expanded", "false"));
    expect(page.get(label("Installed Extension b")).attrs?.disabled).toBeDefined();
    expect(page.get(label("Installed Extension c")).attrs?.disabled).toBeDefined();
    yield* click(label("Install Extension d"));
    expect(requests.at(-1)).toBe(extensions[3].id);
    expect(reviews()).toEqual([]);
    expect(page.text()).toContain("4 installed");
    expect(page.text()).toContain("Import complete");
    expect(page.text()).not.toContain("Resume");
    expect(page.emitted).toEqual([Events.Refreshed(), Events.Finished()]);
    expect(page.text()).not.toContain("Some installs failed");
  }).pipe(Effect.provide(layer)),
);

it.effect("preserves failed extension installs across retries and completes only after a success", () =>
  Effect.gen(function* () {
    let retry = false;

    const { page, click } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "history", count: 1 },
        { kind: "extensions", count: 1 },
      ],
      "browserImport.run": () =>
        retry
          ? {
              source,
              tabs: [],
              extensions: [],
              items: [{ kind: "history", imported: 0, skipped: 0 }],
            }
          : {
              source,
              tabs: [],
              extensions: [{ id: "abcdefghijklmnopabcdefghijklmnop", name: "Example" }],
              items: [
                { kind: "history", imported: 0, skipped: 0, error: "Try again." },
                { kind: "extensions", imported: 1, skipped: 0 },
              ],
            },
      "browserImport.installExtension": () => (retry ? "installed" : "failed"),
    });

    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("Some installs failed");
    retry = true;
    yield* click(text("Retry failed items"));
    expect(page.text()).toContain("Some installs failed");
    expect(page.emitted).toEqual([Events.Refreshed(), Events.Refreshed()]);
    yield* click(text("Retry"));
    expect(page.emitted.at(-1)).toEqual(Events.Finished());
  }).pipe(Effect.provide(layer)),
);

it.effect("starts store prompts only when the extension category stays selected", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const extension = { id: "abcdefghijklmnopabcdefghijklmnop", name: "Example" };

    const { page, click } = yield* mount({
      "browserImport.inspect": () => [
        { kind: "history", count: 3 },
        { kind: "extensions", count: 1 },
      ],
      "browserImport.run": ({ kinds }) => ({
        source,
        tabs: [],
        extensions: [extension],
        items: Array.map(kinds, (kind) => ({ kind, imported: kind === "history" ? 3 : 1, skipped: 0 })),
      }),
      "browserImport.installExtension": ({ extensionId }) => {
        requested.push(extensionId);

        return "installed";
      },
    });

    yield* click(pick);
    yield* click(label("Extensions"));
    yield* click(text("Import"));
    expect(requested).toEqual([]);
    yield* click(text("Import another"));
    yield* click(pick);
    expect(page.get(label("Extensions")).attrs?.["aria-checked"]).toBe("true");
    expect(requested).toEqual([]);
    yield* click(text("Import"));
    expect(requested).toEqual([extension.id]);
    expect(page.text()).toContain("1 installed");
    expect(page.text()).toContain("3 imported");
    expect(page.text()).not.toContain("Install all");
    expect(page.emitted).toEqual([Events.Finished(), Events.Finished()]);
  }).pipe(Effect.provide(layer)),
);

it.effect("installs enabled extensions one by one without a review step and keeps disabled ones opt-in", () =>
  Effect.gen(function* () {
    const extensions = Array.map(["a", "b", "c", "d"], (key) => ({
      id: Str.repeat(key, 32),
      name: key,
      disabled: key === "c",
      installed: key === "d",
    }));

    const installs: string[] = [];

    const { page, click, reviews } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 4 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions,
        items: [{ kind: "extensions", imported: 4, skipped: 0 }],
      }),
      "browserImport.reviewExtensions": () => false,
      "browserImport.installExtension": ({ extensionId }) => {
        installs.push(extensionId);

        return "installed";
      },
    });

    const ids = [extensions[0].id, extensions[1].id];
    yield* click(pick);
    yield* click(text("Import"));
    expect(reviews()).toEqual([]);
    expect(installs).toEqual(ids);
    expect(page.text()).not.toContain("Review extension permissions");
    expect(page.text()).not.toContain("Installation paused");
    expect(page.text()).toContain("3 installed · 1 disabled");
    yield* click(Locator.attr("aria-expanded", "false"));
    expect(page.text()).toContain("Disabled in Google Chrome");
    yield* click(label("Install c"));
    expect(installs).toEqual([...ids, extensions[2].id]);
    expect(reviews()).toEqual([]);
    expect(page.text()).toContain("4 installed");
  }).pipe(Effect.provide(layer)),
);

it.effect("finishes when uBlock Origin's settings were all there was, and says that it stays off", () =>
  Effect.gen(function* () {
    const { page, click } = yield* mount({
      "browserImport.inspect": () => [{ kind: "extensions", count: 1 }],
      "browserImport.run": () => ({
        source,
        tabs: [],
        extensions: [],
        ublock: "imported",
        ublockOff: true,
        items: [{ kind: "extensions", imported: 0, skipped: 0 }],
      }),
    });

    yield* click(pick);
    yield* click(text("Import"));
    expect(page.text()).toContain("Import complete");
    expect(page.emitted).toEqual([Events.Finished()]);
    yield* click(Locator.attr("aria-expanded", "false"));
    expect(page.text()).toContain("Off, as in Google Chrome.");
  }).pipe(Effect.provide(layer)),
);
