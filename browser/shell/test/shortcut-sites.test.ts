import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer } from "effect";
import { TestGlobalEvents, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Shell } from "@squishy/shell";
import { ShellApp } from "../src/app.ts";
import { Msg } from "../src/model.ts";
import { topSites } from "../src/new-tab.ts";
import { memoryBus, memoryWorkspace, recordingBridge } from "./support.ts";

const props = { viewport: { width: 1200, height: 750 }, origin: "squishy-shell://app", native: true };

const site = { url: "https://docs.example/read", title: "Docs", visitCount: 32, lastVisitTime: 10 };

const icon = "data:image/png;base64,ZmF2aWNvbg==";

it("the preview ranks frequent imported sites beyond the first 200 rows", () => {
  const recent = Array.makeBy(500, (index) => ({
    url: "https://site" + index + ".example/",
    title: "Recent",
    visitCount: 1,
    lastVisitTime: 1000 - index,
  }));

  const sites = topSites([...recent, site, { ...site, url: "https://docs.example/", visitCount: 12 }]);
  expect(sites).toHaveLength(8);
  expect(sites[0]).toEqual({ ...site, visitCount: 44 });
  expect(sites[1]).toEqual(recent[0]);
});

it("breaks ties by the latest visit to any page on a site and leaves out private or unvisited URLs", () => {
  const other = { ...site, url: "https://other.example/", visitCount: 33, lastVisitTime: 20 };

  const sites = topSites([
    site,
    { ...site, url: "https://docs.example/recent", visitCount: 1, lastVisitTime: 21 },
    other,
    { ...site, url: "https://hidden@private.example/" },
    { ...site, url: "file:///local" },
    { ...site, url: "https://unvisited.example/", visitCount: 0 },
  ]);

  expect(sites).toEqual([{ ...site, visitCount: 33, lastVisitTime: 21 }, other]);
});

it.effect("new tabs and visible bookmarks use profile icons without opening their sites", () =>
  Effect.gen(function* () {
    const bookmark = { id: "a", title: "Reading", url: "https://reading.example/", profileIcons: true };
    const hidden = { ...bookmark, id: "b", url: "https://overflow.example/" };

    const bridge = recordingBridge({
      "history.search": () => [
        { ...site, profileIcons: true },
        { ...site, url: "https://old.example/", title: "Older host" },
      ],
      "bookmarks.tree": () => [{ id: "bar", title: "Bar", children: [bookmark, hidden] }],
      "bookmarks.favicon": ({ url }) => (url === hidden.url ? null : icon),
    });

    yield* bridge.install;
    yield* Effect.promise(() => Shell.invoke("tabs.create", { url: "about:blank", active: true }));
    const bus = yield* memoryBus;

    const layer = Layer.mergeAll(
      Shell.layer,
      memoryWorkspace().layer,
      bus.layer,
      TestGlobalEvents.layer,
      TestHtmlHost.layer(),
    ).pipe(Layer.provideMerge(TestHost.layer()));

    yield* Effect.gen(function* () {
      const shell = yield* TestHost.mount(ShellApp, props);

      const requests = () =>
        Array.map(
          Array.filter(bridge.calls, (c) => c.method === "bookmarks.favicon"),
          (c) => c.params,
        );

      yield* TestHost.settle;
      expect(bridge.calls).toContainEqual({
        method: "history.search",
        params: { query: "", limit: 1000, topSites: true },
      });
      expect(requests()).toEqual([{ url: site.url }]);
      expect(shell.get(Locator.inside(Locator.className("top-sites"), Locator.tag("img"))).attrs?.src).toBe(
        icon,
      );
      shell.send(Msg.BookmarkCapacity({ count: 1 }));
      yield* TestHost.settle;
      expect(requests()).toEqual([{ url: site.url }, { url: bookmark.url }]);
      expect(
        shell.get(Locator.inside(Locator.className("bookmark-bar"), Locator.tag("img"))).attrs?.src,
      ).toBe(icon);
      shell.send(Msg.BookmarkCapacity({ count: 2 }));
      yield* TestHost.settle;
      expect(requests().at(-1)).toEqual({ url: hidden.url });
      expect(shell.all(Locator.inside(Locator.className("bookmark-bar"), Locator.tag("img")))).toHaveLength(
        1,
      );
      expect(Locator.textOf(shell.get(Locator.attr("title", hidden.url)))).toContain("O");
      expect(Array.filter(bridge.calls, (c) => c.method === "tabs.create")).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  }),
);
