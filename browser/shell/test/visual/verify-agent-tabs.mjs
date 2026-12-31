import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createBrowserBridge } from "@squishy/shell/bridge";
import { Config, Effect, Option } from "effect";
import { chromium } from "playwright-core";
import { serve } from "../../src/node/server.ts";
import { defaults } from "../../src/workspace.ts";

// The sidebar with agents' tabs below the person's: every row drawn where the other list ends, and
// a page that waits for the person in view however long the lists are. Made-up tabs only.
const sites = [
  ["Trip to Lisbon - Itinerary", "travel.example", "#e0663c"],
  ["Weekly planning", "notes.example", "#3b82f6"],
  ["Sourdough for beginners", "bread.example", "#c08a2d"],
  ["Issues · orchard", "code.example", "#6e56cf"],
];

const agentSites = [
  ["Flights to Lisbon in May", "flights.example", "#22b07d"],
  ["🔑 Needs you: Sign in - Rail tickets", "rail.example", "#da5570"],
  ["Hotels near Alfama", "hotels.example", "#0ea5a5"],
];

const dot = (color) =>
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="${color}"/></svg>`,
  );

/** @param {import("playwright-core").Browser} browser @param {URL} url */
const open = (browser, url, { extra = 0, agents = agentSites, dark = true, sidebarCollapsed = false } = {}) =>
  Effect.promise(async () => {
    const bridge = createBrowserBridge([], { prefs: { ...defaults, sidebarCollapsed, updatedAt: 1 } });
    const rows = [...sites, ...Array.from({ length: extra }, (_, i) => ["Reading list " + i, "read.example", "#748091"])];
    const marks = new Map();

    for (const [title, host, color] of [...rows, ...agents]) {
      const tab = await bridge.invoke("tabs.create", { url: "https://" + host + "/", active: marks.size === 0 });
      const agent = marks.size >= rows.length ? { agent: "opened", lastActiveAt: 0 } : {};
      marks.set(tab.id, { title, favicon: dot(color), ...agent });
    }

    const mark = (tab) => ({ ...tab, ...marks.get(tab.id) });
    const page = await browser.newPage({
      viewport: { width: 900, height: 560 },
      deviceScaleFactor: 2,
      baseURL: url.href,
      colorScheme: dark ? "dark" : "light",
    });

    page.setDefaultTimeout(15000);
    await page.exposeFunction("agentTabsInvoke", async (method, params) => {
      if (method === "window.setTrafficLights") {
        return undefined;
      }

      const result = await bridge.invoke(method, params);

      return method === "tabs.list" ? result.map(mark) : result;
    });
    await page.addInitScript(() => {
      window.__malleableShell = { invoke: window.agentTabsInvoke, subscribe: () => () => {} };
    });
    await page.goto("/?bus=agents" + extra + agents.length + dark + sidebarCollapsed);
    await page.locator(sidebarCollapsed ? ".topbar .agent-notice" : ".tab-row").first().waitFor();

    return page;
  });

const layout = (page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const box = (element) => element.getBoundingClientRect();
      const scroll = document.querySelector(".space-scroll");

      return {
        rows: [...document.querySelectorAll(".tab-row")].map((row) => [row.textContent, box(row).top]),
        newTab: box(document.querySelector(".new-tab-row")).top,
        labels: [...document.querySelectorAll(".list-label")].map((label) => [label.textContent, box(label).top, box(label).bottom]),
        bottom: box(scroll).bottom,
      };
    }),
  );

const program = Effect.gen(function* () {
  const { url } = yield* serve({}, 0, Option.getOrUndefined(yield* Config.option(Config.String("SHELL_TEST_DIST"))));
  const executablePath = Option.getOrUndefined(
    yield* Config.option(Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH")),
  );
  const out = Option.getOrUndefined(yield* Config.option(Config.String("SHOTS")));
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch({ executablePath, args: ["--no-sandbox"] })),
    (browser) => Effect.promise(() => browser.close()),
  );

  const shot = (page, name) =>
    out === undefined
      ? Effect.void
      : Effect.promise(async () => {
          await mkdir(out, { recursive: true });
          await page.screenshot({ path: join(out, name + ".png") });
        });

  for (const dark of [true, false]) {
    const page = yield* open(browser, url, { dark });
    const { rows, newTab, labels } = yield* layout(page);
    const order = [labels[0], ...rows.slice(0, 4), ["New Tab", newTab], labels[1], ...rows.slice(4)];
    assert.equal(rows.length, 7);
    assert.deepEqual(order.map(([, top]) => top), order.map(([, top]) => top).toSorted((a, b) => a - b));
    assert.match(labels[1][0], /^Agents/);
    yield* shot(page, dark ? "agents-dark" : "agents-light");
    yield* Effect.promise(() => page.close());
  }

  const none = yield* open(browser, url, { agents: [] });
  assert.deepEqual((yield* layout(none)).labels, []);
  yield* shot(none, "no-agents-dark");

  const long = yield* open(browser, url, { extra: 60 });
  const waiting = yield* layout(long);
  assert.match(waiting.labels[1][0], /Needs you/);
  assert.ok(waiting.labels[1][2] <= waiting.bottom, "the waiting page's notice is in view below a long list");
  yield* shot(long, "long-dark");
  // The agents' rows, a second list in the same scroller, are drawn when scrolled to.
  yield* Effect.promise(() => long.evaluate(() => document.querySelector(".space-scroll").scrollTo(0, 1e6)));
  yield* Effect.promise(() => long.locator(".agent-tabs .tab-row").last().waitFor());
  yield* shot(long, "long-scrolled-dark");

  const hidden = yield* open(browser, url, { sidebarCollapsed: true });
  yield* shot(hidden, "sidebar-hidden-dark");
  console.log("PASS agent tabs");
}).pipe(Effect.scoped);

await Effect.runPromise(program);
