import assert from "node:assert/strict";
import { createBrowserBridge } from "@squishy/shell/bridge";
import { Config, Effect, Option } from "effect";
import { chromium } from "playwright-core";
import { serve } from "../../src/node/server.ts";
import { defaults } from "../../src/workspace.ts";

const viewport = { width: 1440, height: 900 };

const narrowToolbar = Effect.fn("narrowToolbar")(
  /**
   * @param {import("playwright-core").Browser} browser
   * @param {URL} url
   */
  function* (browser, url) {
    const bridge = createBrowserBridge([], { prefs: { ...defaults, sidebarWidth: 342, updatedAt: 1 } });
    yield* Effect.promise(() => bridge.invoke("tabs.create", { url: "https://docs.example/guide" }));
    const state = yield* Effect.promise(() => bridge.invoke("window.getState", {}));

    const pins = Array.from({ length: 8 }, (_, index) => ({
      id: "pin-" + index,
      name: "Extension " + index,
      enabled: true,
      pinned: true,
      badgeText: "",
      badgeColor: "#365bc9",
      iconDataUrl: "",
      hasPopup: true,
      version: "1",
    }));

    const page = yield* Effect.promise(() =>
      browser.newPage({ viewport: { width: 760, height: 600 }, baseURL: url.href }),
    );

    page.setDefaultTimeout(5000);
    yield* Effect.promise(() =>
      page.exposeFunction("toolbarInvoke", (method, params) => {
        if (method === "window.getState") {
          return { ...state, drawWindowControls: true };
        }

        if (method === "extensions.list") {
          return pins;
        }

        return method === "window.setTrafficLights" ? undefined : bridge.invoke(method, params);
      }),
    );
    yield* Effect.promise(() =>
      page.addInitScript(() => {
        Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
        window.__malleableShell = { invoke: window.toolbarInvoke, subscribe: () => () => {} };
      }),
    );
    yield* Effect.promise(() => page.goto("/?bus=narrow"));
    yield* Effect.promise(() => page.locator('.sidebar-handle[aria-valuenow="342"]').waitFor());
    yield* Effect.promise(() => page.locator(".topbar .window-controls").waitFor());
    yield* Effect.promise(() => page.locator(".topbar .extension").nth(7).waitFor());
    yield* Effect.promise(() => page.locator(".topbar .site").waitFor());

    const layout = yield* Effect.promise(() =>
      page.evaluate(() => {
        const toolbar = document.querySelector(".topbar");
        const rect = (selector) => toolbar.querySelector(selector).getBoundingClientRect();
        const pins = toolbar.querySelector(".extensions");
        const blocked = [];

        for (const button of toolbar.querySelectorAll(".tools button, .window-controls button")) {
          const box = button.getBoundingClientRect();
          const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);

          if (!button.contains(center)) {
            blocked.push(button.getAttribute("aria-label"));
          }
        }

        return {
          sidebar: document.querySelector(".sidebar").getBoundingClientRect().width,
          overflow: toolbar.scrollWidth - toolbar.clientWidth,
          closeRight: rect('[aria-label="Close window"]').right,
          address: rect(".address-display").width,
          visiblePins: pins.clientWidth,
          pinnedWidth: pins.scrollWidth,
          blocked,
        };
      }),
    );

    assert.equal(layout.sidebar, 342);
    assert.equal(layout.overflow, 0);
    assert.equal(layout.closeRight, 760);
    assert.deepEqual(layout.blocked, []);
    assert.ok(layout.address >= 120, "address width = " + layout.address);
    assert.ok(layout.visiblePins >= 28 && layout.visiblePins < layout.pinnedWidth);
    yield* Effect.promise(() => page.close());

    return layout;
  },
);

const measure = Effect.fn("measure")(
  /**
   * @param {import("playwright-core").Page} page
   * @param {boolean} expanded
   */
  function* (page, expanded) {
    const layout = yield* Effect.promise(() =>
      page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const address = rect(".omnibox");

        const controls = document.querySelectorAll(".topbar :is(button, svg, img, .lights i)");

        const center = (box) => box.y + box.height / 2;
        const centers = [center(address)];

        for (const control of controls) {
          const box = control.getBoundingClientRect();

          if (box.width > 0) {
            centers.push(center(box));
          }
        }

        const strip = document.querySelector(".space-strip")?.getBoundingClientRect() ?? new DOMRect();
        const scroll = document.querySelector(".space-scroll")?.getBoundingClientRect() ?? new DOMRect();

        const buttons = [];

        for (const button of document.querySelectorAll(".space-button")) {
          const { x, width } = button.getBoundingClientRect();
          buttons.push([x, width, button.textContent]);
        }

        return {
          headerCount: document.querySelectorAll(".space-header").length,
          heading: document.querySelector(".space-scroll > .space-header:first-child")?.getAttribute("title"),
          active: document.querySelector('.space-button[aria-selected="true"]')?.getAttribute("aria-label"),
          buttons,
          strip: [strip.left, strip.top, strip.width, strip.height, strip.bottom],
          scroll: [scroll.top, scroll.bottom],
          toolbar: rect(".topbar").height,
          sidebar: document.querySelector(".sidebar")?.getBoundingClientRect().right ?? 0,
          cluster: rect(".toolbar-start").width,
          left: address.left,
          width: address.width,
          centers,
          firstLight: rect(".lights i").left,
          lightTop: rect(".lights i").top,
          navigationIcons: document.querySelectorAll(".toolbar-start button svg").length,
        };
      }),
    );

    assert.equal(layout.toolbar, 40);
    assert.equal(layout.sidebar, expanded === true ? 220 : 0);
    assert.equal(layout.firstLight, 14);
    assert.equal(layout.lightTop, 14);
    assert.equal(layout.navigationIcons, 4);
    assert.equal(layout.left, layout.cluster + 8);
    assert.ok(layout.centers.length >= 8);

    for (const y of layout.centers) {
      assert.ok(Math.abs(y - 20) <= 1, "center y = " + y);
    }

    if (expanded === true) {
      assert.equal(layout.left, 228);
      assert.equal(layout.headerCount, 1);
      assert.equal(layout.heading, layout.active);
      assert.deepEqual(layout.buttons, [
        [67, 26, ""],
        [97, 26, ""],
        [127, 26, ""],
      ]);
      assert.deepEqual(layout.strip, [0, 864, 220, 36, 900]);
      assert.deepEqual(layout.scroll, [40, 864]);
    } else {
      assert.ok(layout.left < 220);
    }

    return layout;
  },
);

/**
 * @param {import("playwright-core").Browser} browser
 * @param {URL} url
 */
async function compactOverlays(browser, url) {
  const page = await browser.newPage({ viewport: { width: 512, height: 296 }, baseURL: url.href });
  page.setDefaultTimeout(5000);
  await page.goto("/?bus=compact");
  await page.getByRole("button", { name: "More", exact: true }).click();
  const menu = page.locator(".more-panel");
  await page.locator(".more-panel:focus-within").waitFor();
  const clipped = await menu.locator(".chrome-item").evaluateAll((items) =>
    items
      .filter((item) => item.scrollHeight > item.clientHeight || item.scrollWidth > item.clientWidth)
      .map((item) => item.textContent),
  );
  await menu.hover();
  await page.mouse.wheel(0, 500);
  await page.waitForFunction(() => document.querySelector(".more-panel")?.scrollTop > 0);
  await page.mouse.wheel(0, -500);
  await page.waitForFunction(() => document.querySelector(".more-panel")?.scrollTop === 0);
  await page.keyboard.press("End");
  await page.waitForFunction(() => document.querySelector(".more-panel")?.scrollTop > 0);
  // Give the browser time to dispatch pointer events caused by scrolling.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  const focused = menu.locator(".chrome-item:focus");
  assert.equal(await focused.textContent(), "Browser Settings");
  assert.ok(await focused.evaluate((item) => item.getBoundingClientRect().bottom <= innerHeight));
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused.textContent(), "Executor Browse Settings");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  await page.keyboard.press("ControlOrMeta+k");
  await page.locator(".spotlight input:focus").waitFor();
  for (const width of [512, 360]) {
    await page.setViewportSize({ width, height: 296 });
    const inside = await page.locator(".spotlight-footer").evaluate((footer) => {
      const box = footer.getBoundingClientRect();
      return (
        box.bottom <= innerHeight &&
        footer.scrollWidth <= footer.clientWidth &&
        footer.scrollHeight <= footer.clientHeight
      );
    });
    if (!inside) {
      clipped.push("Spotlight footer at " + width);
    }
    assert.equal(await page.locator(".spotlight-footer kbd").count(), 5);
    await page.keyboard.press("ArrowUp");
    await page.waitForFunction(() => {
      const selected = document.querySelector(".spotlight .selected")?.getBoundingClientRect();
      const results = document.querySelector(".spotlight .results")?.getBoundingClientRect();
      return selected && results && selected.top >= results.top && selected.bottom <= results.bottom;
    });
  }
  assert.deepEqual(clipped, []);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Executor Browse Settings" }).click();
  const settings = page.locator(".settings-page");
  await settings.getByRole("button", { name: "Agents", exact: true }).click();
  await settings.getByRole("button", { name: "Manage", exact: true }).click();
  await settings.getByLabel("Agent or script name").waitFor();
  await settings.getByText("Set up manually", { exact: true }).click();
  await settings.getByRole("button", { name: "Set up sq" }).click();
  await settings.getByRole("button", { name: "Copy CLI prompt" }).waitFor();
  const layout = await settings.evaluate((sheet) => {
    const heading = sheet.querySelector("h2");
    const outside = [...sheet.querySelectorAll("section button")].filter((button) => {
      const section = button.closest("section").getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return box.left < section.left || box.right > section.right || button.scrollWidth > button.clientWidth;
    });
    return {
      overflow: sheet.scrollWidth - sheet.clientWidth,
      titleLines: Math.round(heading.offsetHeight / parseFloat(getComputedStyle(heading).lineHeight)),
      outside: outside.map((button) => button.textContent),
    };
  });
  assert.deepEqual(layout.outside, []);
  assert.equal(layout.overflow, 0);
  assert.ok(layout.titleLines > 0 && layout.titleLines <= 2, "Settings title lines = " + layout.titleLines);
  await page.close();
}

/**
 * @param {import("playwright-core").Browser} browser
 * @param {URL} url
 */
async function compactImport(browser, url) {
  const bridge = createBrowserBridge([], { prefs: { ...defaults, updatedAt: 1 } });
  await bridge.invoke("tabs.create", { url: "chrome://newtab/" });
  const page = await browser.newPage({ baseURL: url.href });
  const longest = "W".repeat(256);
  page.setDefaultTimeout(5000);
  await page.exposeFunction("importInvoke", (method, params) => {
    if (method === "browserImport.list") {
      return ["Personal", "Research", longest].map((profile, index) => ({
        id: String(index),
        name: "Chrome",
        browser: "chrome",
        profile,
        lastUsed: 1722400000000 - index,
        isDefault: index === 0,
        kinds: ["bookmarks"],
      }));
    }
    return method === "window.setTrafficLights" ? undefined : bridge.invoke(method, params);
  });
  await page.addInitScript(() => {
    window.__malleableShell = { invoke: window.importInvoke, subscribe: () => () => {} };
  });
  for (const [width, height] of [[360, 296], [360, 350], [490, 300]]) {
    await page.setViewportSize({ width, height });
    await page.goto("/?bus=import");
    const start = page.getByRole("button", { name: "Import from another browser" });
    await start.waitFor();
    const hidden = await page.locator(".welcome-setup button").evaluateAll((buttons) =>
      buttons
        .filter((button) => button.getBoundingClientRect().bottom > innerHeight)
        .map((button) => button.textContent),
    );
    await start.click();
    const last = page.locator(".import-list > .import-source").last();
    await last.waitFor();
    assert.equal(await last.locator("bdi").textContent(), longest);
    const reachable = await last.evaluate((row) => {
      row.scrollIntoView({ block: "nearest" });
      const box = row.getBoundingClientRect();
      return row.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    assert.deepEqual({ hidden, reachable }, { hidden: [], reachable: true }, width + "×" + height);
  }
  await page.close();
}

const verify = Effect.fn("verify")(
  /** @param {URL} url */
  function* (url) {
    const executablePath = yield* Config.option(Config.String("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"));

    const browser = yield* Effect.acquireRelease(
      Effect.promise(() =>
        chromium.launch({
          executablePath: Option.getOrUndefined(executablePath),
          ignoreDefaultArgs: ["--hide-scrollbars"],
        }),
      ),
      (browser) => Effect.promise(() => browser.close()),
    );

    const narrow = yield* narrowToolbar(browser, url);
    yield* Effect.promise(() => compactOverlays(browser, url));
    yield* Effect.promise(() => compactImport(browser, url));

    if (process.argv.includes("--narrow")) {
      return { narrow };
    }

    const context = yield* Effect.promise(() =>
      browser.newContext({ viewport, colorScheme: "dark", baseURL: url.href }),
    );

    context.setDefaultTimeout(5000);
    const page = yield* Effect.promise(() => context.newPage());
    const errors = [];
    context.on("weberror", (event) => errors.push(event.error().message));
    yield* Effect.promise(() => page.goto("/?bus=verify"));
    const extensions = page.getByRole("button", { name: "Extensions", exact: true });
    yield* Effect.promise(() => extensions.waitFor());

    const removed = page.locator(
      '.topbar :is([aria-label="Appearance"], [aria-label="Search (⌘K)"], [aria-label="Toggle Bookmarks Bar"])',
    );

    const removedCount = yield* Effect.promise(() => removed.count());
    assert.equal(removedCount, 0);
    yield* Effect.promise(() => extensions.click());
    yield* Effect.promise(() => page.locator(".extensions-panel:focus-within").waitFor());
    yield* Effect.promise(() => page.keyboard.press("Escape"));
    yield* Effect.promise(() => page.locator(".extensions-panel").waitFor({ state: "hidden" }));

    yield* Effect.promise(() => page.getByRole("button", { name: "New Tab", exact: true }).click());
    yield* Effect.promise(() => page.locator(".sidebar").waitFor());
    yield* Effect.promise(() => page.locator(".omnibox-card input:focus").waitFor());
    yield* Effect.promise(() => page.keyboard.press("Escape"));
    yield* Effect.promise(() => page.locator(".omnibox-card").waitFor({ state: "hidden" }));
    const addSpace = page.getByRole("button", { name: "New Space", exact: true });
    yield* Effect.promise(() => addSpace.waitFor());

    const initialSpaces = yield* Effect.promise(() =>
      page
        .locator(".space-button")
        .evaluateAll((buttons) => buttons.map((el) => el.getAttribute("aria-label"))),
    );

    assert.deepEqual(initialSpaces, ["Default"]);

    for (const name of ["Work", "Personal"]) {
      yield* Effect.promise(() => addSpace.click());
      yield* Effect.promise(() => page.getByLabel("Space name", { exact: true }).fill(name));
      yield* Effect.promise(() => page.getByRole("button", { name: "Create Space" }).click());
      yield* Effect.promise(() => page.getByRole("tab", { name, exact: true }).waitFor());
    }

    const main = yield* measure(page, true);

    const hidden = yield* Effect.promise(() => page.locator("malleable-pane[hidden]").count());

    const stageLeft = yield* Effect.promise(() =>
      page.locator(".stage.new-tab").evaluate((stage) => stage.getBoundingClientRect().left),
    );

    assert.equal(hidden, 1);
    assert.equal(stageLeft, main.sidebar);

    const edges = yield* Effect.promise(() =>
      page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
        const bar = rect(".bookmark-bar");
        const stage = rect(".stage.new-tab");
        const sidebar = rect(".sidebar");

        return [bar.top, bar.bottom, stage.top, bar.left, sidebar.right, stage.right, stage.bottom];
      }),
    );

    assert.deepEqual(edges, [40, 70, 70, 220, 220, 1440, 900]);
    yield* Effect.promise(() => page.screenshot({ animations: "disabled", path: "new-tab-dark.png" }));
    yield* Effect.promise(() => page.emulateMedia({ colorScheme: "light" }));
    yield* Effect.promise(() => page.screenshot({ animations: "disabled", path: "new-tab-light.png" }));
    yield* Effect.promise(() => page.emulateMedia({ colorScheme: "dark" }));
    const omnibox = page.getByRole("textbox", { name: "Address and search bar" });
    const address = page.getByRole("button", { name: "Address and search bar" });
    yield* Effect.promise(() => address.click());
    yield* Effect.promise(() => omnibox.fill("about:blank#toolbar"));
    yield* Effect.promise(() => omnibox.press("Enter"));

    const paneEdge = Effect.promise(() =>
      page.locator("malleable-pane:not([hidden])").evaluate((pane) => pane.getBoundingClientRect().left),
    );

    const paneLeft = yield* paneEdge;

    assert.equal(paneLeft, main.sidebar);
    yield* Effect.promise(() =>
      page.route("https://docs.example/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Docs</title>" }),
      ),
    );
    yield* Effect.promise(() => address.click());
    yield* Effect.promise(() => omnibox.fill("https://docs.example/guide"));
    yield* Effect.promise(() => omnibox.press("Enter"));
    yield* Effect.promise(() =>
      page.locator(".address-display", { hasText: "docs.example/guide" }).waitFor(),
    );

    const verifyEditor = Effect.fn("verifyEditor")(
      /** @param {"dark" | "light"} colorScheme */ function* (colorScheme) {
        yield* Effect.promise(() => page.emulateMedia({ colorScheme }));
        yield* measure(page, true);
        const toolbar = page.locator(".topbar");
        const button = (name) => toolbar.getByRole("button", { name, exact: true });
        yield* Effect.promise(() => button("Reload").waitFor());
        yield* Effect.promise(() => button("Bookmark this tab").waitFor());
        yield* Effect.promise(() =>
          page.screenshot({ animations: "disabled", path: "resting-" + colorScheme + ".png" }),
        );
        yield* Effect.promise(() => address.click());
        yield* Effect.promise(() => page.locator(".omnibox-card input:focus").waitFor());
        yield* Effect.promise(() => omnibox.fill("docs"));
        yield* Effect.promise(() =>
          page.locator(".omnibox-dropdown li", { hasText: "docs.example/guide" }).waitFor(),
        );

        const aligned = yield* Effect.promise(() =>
          page.evaluate(() => {
            const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
            const anchor = rect(".topbar .omnibox");
            const editor = rect(".omnibox-card .omnibox");
            const results = rect(".omnibox-dropdown");

            return [
              editor.left - anchor.left,
              editor.top - anchor.top,
              editor.width - anchor.width,
              editor.height - anchor.height,
              results.top - editor.bottom,
              results.left - editor.left,
              results.width - editor.width,
              rect(".omnibox-card input").left - rect(".address-display span").left,
              rect(".omnibox-card svg").left - rect(".topbar .site svg").left,
            ];
          }),
        );

        assert.deepEqual(aligned, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
        yield* Effect.promise(() =>
          page.screenshot({ animations: "disabled", path: "editing-" + colorScheme + ".png" }),
        );
        yield* Effect.promise(() => page.keyboard.press("ControlOrMeta+l"));

        yield* Effect.promise(() =>
          page.waitForFunction(() => {
            const input = document.querySelector(".omnibox-card input");

            return input.selectionStart === 0 && input.selectionEnd === 4;
          }),
        );

        const selection = yield* Effect.promise(() =>
          omnibox.evaluate((input) => [input.selectionStart, input.selectionEnd]),
        );

        assert.deepEqual(selection, [0, 4]);
        yield* Effect.promise(() => page.mouse.click(50, 450));
        yield* Effect.promise(() => page.locator(".omnibox-card").waitFor({ state: "hidden" }));

        yield* Effect.promise(() => button("More").click());
        yield* Effect.promise(() => page.getByRole("menuitem", { name: "Executor Browse Settings" }).click());
        const sheet = page.locator('.stage .settings-page[aria-label="Executor Browse Settings"]');
        const visit = (name) => Effect.promise(() => sheet.getByRole("button", { name, exact: true }).click());
        yield* visit("Sync");
        yield* Effect.promise(() => sheet.getByRole("heading", { name: "Sync", exact: true }).waitFor());
        yield* visit("All settings");
        yield* visit("Agents");
        yield* Effect.promise(() => sheet.getByText("Agent access").waitFor());
        yield* Effect.promise(() => sheet.getByText("Connect an agent").waitFor());
        const manual = sheet.getByText("Set up manually", { exact: true });
        const endpoint = sheet.getByText("MCP server URL");
        yield* Effect.promise(() => sheet.getByRole("button", { name: "Copy Agent prompt" }).waitFor());
        yield* Effect.promise(() => endpoint.waitFor({ state: "hidden" }));
        yield* Effect.promise(() => manual.click());
        yield* Effect.promise(() => endpoint.waitFor());
        yield* Effect.promise(() => manual.click());
        yield* visit("All settings");
        yield* visit("Advanced");
        yield* Effect.promise(() => sheet.getByRole("button", { name: "Recover Stock UI" }).waitFor());
        yield* visit("All settings");

        const bounds = yield* Effect.promise(() =>
          sheet.evaluate((el) => {
            const rect = el.getBoundingClientRect();

            return [rect.left, rect.right, rect.top, rect.bottom, el.scrollWidth - el.clientWidth];
          }),
        );

        assert.deepEqual(bounds, [220, 1440, 40, 900, 0]);
        yield* Effect.promise(() =>
          page.screenshot({ animations: "disabled", path: "settings-" + colorScheme + ".png" }),
        );
        yield* Effect.promise(() => sheet.getByRole("button", { name: "Close Settings" }).click());
        yield* Effect.promise(() => sheet.waitFor({ state: "hidden" }));

        yield* Effect.forEach(
          [
            ["Secure connection", ".site-panel"],
            ["Downloads", ".downloads-panel"],
            ["More", ".more-panel"],
          ],
          ([name, selector]) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => button(name).click());
              yield* Effect.promise(() => page.locator(selector).waitFor());
              yield* Effect.promise(() =>
                page.screenshot({ animations: "disabled", path: name + "-" + colorScheme + ".png" }),
              );
              const editors = yield* Effect.promise(() => omnibox.count());
              assert.equal(editors, 0);
              yield* Effect.promise(() => page.keyboard.press("ControlOrMeta+l"));
              yield* Effect.promise(() => page.locator(".omnibox-card input:focus").waitFor());
              yield* Effect.promise(() => page.locator(selector).waitFor({ state: "hidden" }));
              yield* Effect.promise(() => page.keyboard.press("Escape"));
              yield* Effect.promise(() => page.locator(".omnibox-card").waitFor({ state: "hidden" }));
            }),
          { concurrency: 1 },
        );
      },
    );

    yield* verifyEditor("dark");
    yield* verifyEditor("light");
    yield* Effect.promise(() => page.mouse.move(1000, 600));

    yield* Effect.promise(() => extensions.focus());
    yield* Effect.promise(() => page.keyboard.press("ControlOrMeta+k"));
    yield* Effect.promise(() => page.locator(".spotlight input:focus").waitFor());
    yield* Effect.promise(() => page.keyboard.press("Escape"));
    yield* Effect.promise(() => page.locator(".spotlight").waitFor({ state: "hidden" }));

    yield* Effect.promise(() => extensions.and(page.locator(":focus")).waitFor());

    const peer = yield* Effect.promise(() => context.newPage());
    yield* Effect.promise(() => peer.goto("/?bus=peer"));
    yield* Effect.promise(() => peer.getByRole("tab", { name: "Work" }).waitFor());
    yield* Effect.promise(() => page.bringToFront());

    yield* Effect.forEach(
      [page, peer],
      (view) =>
        Effect.forEach(
          /** @type {const} */ (["light", "dark"]),
          (colorScheme) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => view.emulateMedia({ colorScheme }));

              const styles = yield* Effect.promise(() =>
                view.evaluate(() => {
                  const shell = getComputedStyle(document.querySelector(".shell"));
                  const overlay = getComputedStyle(document.querySelector(".overlay-layer"));

                  return [
                    [shell.colorScheme, shell.color],
                    [overlay.colorScheme, overlay.color],
                  ];
                }),
              );

              const color = colorScheme === "light" ? "rgb(29, 29, 31)" : "rgb(236, 236, 239)";
              assert.deepEqual(styles, [
                ["light dark", color],
                ["light dark", color],
              ]);
            }),
          { concurrency: 1 },
        ),
      { concurrency: 2 },
    );

    const handle = page.getByRole("separator", { name: "Resize sidebar" });
    yield* Effect.promise(() => page.mouse.move(217, 400));
    yield* Effect.promise(() => page.mouse.down());
    yield* Effect.promise(() => page.mouse.move(297, 400, { steps: 5 }));

    yield* Effect.promise(() => page.locator('.sidebar-handle[aria-valuenow="300"]').waitFor());
    const resized = yield* paneEdge;

    assert.equal(resized, 300);
    yield* Effect.promise(() => page.mouse.up());

    yield* Effect.forEach(
      [page, peer],
      (view) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => view.locator('.sidebar-handle[aria-valuenow="300"]').waitFor());

          const edges = yield* Effect.promise(() =>
            view.evaluate(() => {
              const rect = (selector) => document.querySelector(selector).getBoundingClientRect();

              return [rect(".sidebar").right, rect(".omnibox").left, rect(".sidebar-handle").right];
            }),
          );

          assert.deepEqual(edges, [300, 308, 300]);
        }),
      { concurrency: 2 },
    );

    yield* Effect.promise(() => page.screenshot({ path: "main-resized.png" }));
    yield* Effect.promise(() => handle.dblclick());

    yield* Effect.forEach(
      [page, peer],
      (view) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => view.locator('.sidebar-handle[aria-valuenow="220"]').waitFor());
          yield* measure(view, true);
        }),
      { concurrency: 2 },
    );

    const reset = yield* paneEdge;

    assert.equal(reset, 220);

    const nameField = page.getByLabel("Space name", { exact: true });
    const iconSearch = page.getByLabel("Search Space icons");

    yield* Effect.promise(() => page.getByRole("button", { name: "New Space", exact: true }).click());
    yield* Effect.promise(() => nameField.fill("Studio"));
    const hiddenSearch = yield* Effect.promise(() => iconSearch.count());
    const swatches = page.locator(".space-colors");
    const hiddenSwatches = yield* Effect.promise(() => swatches.count());
    assert.equal(hiddenSearch, 0);
    assert.equal(hiddenSwatches, 0);
    yield* Effect.promise(() => page.getByRole("button", { name: "Change Space icon and color" }).click());
    yield* Effect.promise(() => swatches.getByRole("button", { name: "Orange" }).click());
    yield* Effect.promise(() => iconSearch.fill("telescope"));
    yield* Effect.promise(() => page.getByRole("button", { name: "Telescope", exact: true }).waitFor());
    yield* Effect.promise(() => page.keyboard.press("Escape"));
    yield* Effect.promise(() => iconSearch.waitFor({ state: "hidden" }));
    const draftName = yield* Effect.promise(() => nameField.inputValue());
    assert.equal(draftName, "Studio");
    yield* Effect.promise(() => page.getByRole("button", { name: "Cancel", exact: true }).click());

    yield* Effect.promise(() => page.getByRole("tab", { name: "Work" }).click());
    yield* Effect.promise(() => page.locator('.space-header[title="Work"]').waitFor());
    yield* Effect.promise(() => page.getByText("No tabs", { exact: true }).waitFor());
    yield* measure(page, true);
    yield* Effect.promise(() => page.getByRole("tab", { name: "Default" }).click());
    yield* Effect.promise(() => page.keyboard.press("Alt+2"));
    yield* Effect.promise(() => page.locator('.space-header[title="Work"]').waitFor());
    yield* Effect.promise(() => page.getByText("No tabs", { exact: true }).waitFor());
    yield* measure(page, true);
    yield* Effect.promise(() => page.keyboard.press("ControlOrMeta+k"));
    yield* Effect.promise(() => page.locator(".spotlight input:focus").waitFor());
    yield* Effect.promise(() => page.locator(".spotlight").getByRole("option").first().click());
    yield* Effect.promise(() => page.getByRole("tab", { name: "Default", selected: true }).waitFor());
    yield* Effect.promise(() => page.mouse.move(1000, 600));

    const capture = Effect.fn("capture")(
      /** @param {"dark" | "light"} colorScheme */ function* (colorScheme) {
        yield* Effect.promise(() => page.emulateMedia({ colorScheme }));
        yield* measure(page, true);
        yield* Effect.promise(() => page.screenshot({ path: "main-" + colorScheme + ".png" }));
      },
    );

    yield* capture("dark");
    yield* capture("light");
    yield* Effect.promise(() => page.locator(".tab-row").dragTo(page.getByRole("tab", { name: "Work" })));
    yield* Effect.promise(() => page.getByRole("tab", { name: "Work", selected: true }).waitFor());

    yield* Effect.promise(() => page.locator(".tab-row").dragTo(page.getByRole("tab", { name: "Personal" })));
    yield* Effect.promise(() => page.getByRole("tab", { name: "Personal", selected: true }).waitFor());

    yield* Effect.promise(() => peer.getByRole("tab", { name: "Default", selected: true }).waitFor());
    const peerTabs = yield* Effect.promise(() => peer.locator(".tab-row").count());
    assert.equal(peerTabs, 0);

    yield* Effect.promise(() => page.locator(".tab-row").click({ button: "right" }));
    yield* Effect.promise(() => page.getByText("Split Right", { exact: true }).click());
    const divider = page.getByRole("separator", { name: "Resize split" });
    yield* Effect.promise(() => divider.waitFor());
    yield* Effect.promise(() => page.mouse.move(830, 400));
    yield* Effect.promise(() => page.mouse.down());
    yield* Effect.promise(() => page.mouse.move(930, 400, { steps: 5 }));
    yield* Effect.promise(() => page.mouse.up());

    const splitEdges = yield* Effect.promise(() =>
      page.locator("malleable-pane:not([hidden])").evaluateAll((panes) =>
        panes.map((pane) => {
          const box = pane.getBoundingClientRect();

          return [box.left, box.right];
        }),
      ),
    );

    assert.deepEqual(splitEdges, [
      [220, 926],
      [934, 1440],
    ]);
    yield* Effect.promise(() => page.getByRole("button", { name: "Exit Split" }).click());
    yield* Effect.promise(() => divider.waitFor({ state: "hidden" }));
    const restoredEdge = yield* paneEdge;
    assert.equal(restoredEdge, 220);
    yield* Effect.promise(() => page.getByRole("button", { name: "Hide sidebar" }).click());
    yield* Effect.promise(() => peer.locator(".sidebar").waitFor({ state: "hidden" }));
    yield* Effect.promise(() => page.locator(".sidebar").waitFor({ state: "hidden" }));
    const collapsed = yield* measure(page, false);
    assert.ok(collapsed.width > main.width);
    assert.deepEqual(errors, []);

    return { main, collapsed, narrow };
  },
);

await Config.option(Config.String("SHELL_TEST_DIST")).pipe(
  Effect.flatMap((directory) => serve({}, 0, Option.getOrUndefined(directory))),
  Effect.flatMap(({ url }) => verify(url)),
  Effect.tap(Effect.logInfo),
  Effect.scoped,
  Effect.runPromise,
);
