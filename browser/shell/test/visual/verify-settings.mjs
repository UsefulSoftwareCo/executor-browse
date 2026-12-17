import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright";
import { createBrowserBridge } from "@squishy/shell/bridge";

const dist = new URL("../../dist/", import.meta.url);
const origin = "https://settings.test";
const request = { requestId: "abc123456", clientName: "Editor", requestedAt: 1, vaultIds: ["personal"] };

async function verify(browser, width) {
  const page = await browser.newPage({
    viewport: { width, height: 880 },
    colorScheme: width < 900 ? "dark" : "light",
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const bridge = createBrowserBridge();
  await bridge.invoke("tabs.create", { url: "chrome://newtab/" });
  let pending = [];
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/"))
      return route.fulfill({ body: "null", contentType: "application/json" });
    const asset = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    return route.fulfill({ path: fileURLToPath(new URL(asset, dist)) });
  });
  await page.exposeFunction("invokeTest", async (method, params) => {
    if (method === "agentAccess.listClients") return { clients: [], pending };
    return bridge.invoke(method, params);
  });
  await page.addInitScript(() => {
    const listeners = new Set();
    window.emitTest = (event) => listeners.forEach((listener) => listener(event));
    window.__malleableShell = {
      native: false,
      invoke: window.invokeTest,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } });
    window.shifts = [];
    if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.shifts.push({
            value: entry.value,
            sources: entry.sources.map(({ node, previousRect, currentRect }) => ({
              name: node?.className || node?.parentElement?.className,
              from: [previousRect.x, previousRect.y, previousRect.width, previousRect.height],
              to: [currentRect.x, currentRect.y, currentRect.width, currentRect.height],
            })),
          });
        }
      }).observe({ type: "layout-shift", buffered: true });
    }
  });
  const emit = (event) => page.evaluate((event) => window.emitTest(event), event);
  const stop = bridge.subscribe((event) => void emit(event));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const settle = () =>
    page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
  const geometry = async (selectors) => {
    await settle();
    return page.evaluate((selectors) => {
      const rect = (selector) => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        return [x, y, width, height];
      };
      return Object.fromEntries(selectors.map((selector) => [selector, rect(selector)]));
    }, selectors);
  };
  const agentGeometry = () =>
    geometry([
      ".omnibox",
      ".settings-back",
      ".agent-task button",
      ".agent-repair summary",
      ".agent-repair > button",
      ".setup-group > .setup-row > .settings-row > .setup-expand",
      ".setup-group",
    ]);
  try {
    await page.goto(origin);
    await button("Connect an agent").waitFor();
    if (width < 650) await button("Hide sidebar").click();
    await button("Connect an agent").press("Enter");
    await button("Copy Agent prompt").waitFor();
    await page.locator(".settings-page h2:focus").waitFor();
    const initial = await agentGeometry();
    const host = await bridge.invoke("hosting.getStatus", {});
    await page.evaluate(() => (window.shifts.length = 0));
    await emit({ _tag: "HostingStatusChanged", status: { ...host, transportReady: false } });
    await button("Check again").waitFor();
    await settle();
    assert.deepEqual(
      await button("Check again").evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return [x, y, width, height];
      }),
      initial[".agent-task button"],
    );
    await emit({ _tag: "HostingStatusChanged", status: host });
    await button("Copy Agent prompt").waitFor();
    assert.deepEqual(await agentGeometry(), initial);
    assert.deepEqual(await page.evaluate(() => window.shifts), []);
    await page.evaluate(() => (window.shifts.length = 0));
    await button("Copy Agent prompt").click();
    await button("Agent prompt copied").waitFor();
    assert.deepEqual(await agentGeometry(), initial);
    await button("Check requests").click();
    await page.getByText("No pending requests.", { exact: false }).first().waitFor();
    assert.deepEqual(await agentGeometry(), initial);
    await button("Copy Agent prompt").waitFor();
    assert.deepEqual(await agentGeometry(), initial);
    assert.deepEqual(await page.evaluate(() => window.shifts), []);
    await button("Manage").press("Enter");
    const name = page.getByLabel("Agent or script name");
    await name.waitFor();
    await name.fill("My agent");
    const managed = await agentGeometry();
    await page.evaluate(() => (window.shifts.length = 0));
    pending = [request];
    await emit({ _tag: "AgentAccessChanged" });
    const review = button("Review request from Editor · abc123456");
    await review.waitFor();
    assert.deepEqual(await agentGeometry(), managed);
    assert.equal(
      await name.evaluate((input) => input === document.activeElement && input.value === "My agent"),
      true,
    );
    await review.press("Enter");
    await page.locator('[aria-label="Close request"]:focus').waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".agent-task button:focus").waitFor();
    pending = [];
    await emit({ _tag: "AgentAccessChanged" });
    await button("Copy Agent prompt").waitFor();
    assert.deepEqual(await agentGeometry(), managed);
    assert.deepEqual(await page.evaluate(() => window.shifts), []);
    await button("All settings").press("Enter");
    await page.locator('.settings-index [aria-label="Agents"]:focus').waitFor();
    await button("Sync").press("Enter");
    await page.locator(".settings-page h2:focus").waitFor();
    const toggle = page.getByRole("switch", { name: "Sync on this device" });
    const cycleSync = async (selectors) => {
      await toggle.waitFor();
      const layout = () =>
        geometry([
          ".sync-section",
          ".sync-heading",
          ".host-state",
          '[role="switch"]',
          ".sync-description",
          ".sync-setup",
          ".sync-section .agent-help",
          ...selectors,
        ]);
      const before = await layout();
      await page.evaluate(() => (window.shifts.length = 0));
      await toggle.click();
      await button("Copy device ID").waitFor();
      assert.equal(await toggle.getAttribute("aria-checked"), "true");
      assert.deepEqual(await layout(), before);
      assert.deepEqual(await page.evaluate(() => window.shifts), []);
      const running = await bridge.invoke("hosting.getStatus", {});
      await emit({ _tag: "HostingStatusChanged", status: { ...running, irohOnline: false } });
      await page.locator(".host-state", { hasText: "Offline" }).waitFor();
      assert.deepEqual(await layout(), before);
      await emit({
        _tag: "HostingStatusChanged",
        status: { ...running, running: false, localBackendRunning: false, transportReady: false },
      });
      await page.locator(".host-state", { hasText: "Paused" }).waitFor();
      assert.equal(await page.getByText("Local MCP remains available.", { exact: false }).isVisible(), false);
      assert.deepEqual(await layout(), before);
      await emit({ _tag: "HostingStatusChanged", status: running });
      await page.locator(".host-state", { hasText: "Syncing" }).waitFor();
      await toggle.click();
      await button("Pause until restart").click();
      await page.locator(".host-state", { hasText: "Paused" }).waitFor();
      await page.getByText("Local MCP remains available.", { exact: true }).waitFor();
      assert.deepEqual(await layout(), before);
      assert.deepEqual(await page.evaluate(() => window.shifts), []);
      await toggle.click();
      await page.locator(".host-state", { hasText: "Off" }).waitFor();
      assert.deepEqual(await layout(), before);
      await toggle.click();
      await button("Copy device ID").waitFor();
      await toggle.click();
      await button("Turn off sync").click();
      await button("Copy device ID").waitFor({ state: "detached" });
      assert.equal(await toggle.getAttribute("aria-checked"), "false");
      assert.deepEqual(await layout(), before);
      assert.deepEqual(await page.evaluate(() => window.shifts), []);
    };
    await cycleSync([
      ".sync-setup b",
      ".vault-choices",
      ".pairing-actions button:first-child",
      ".pairing-actions button:last-child",
    ]);
    await button("Enter pairing code").click();
    await cycleSync(['[aria-label="Pairing code"]', ".sync-setup .actions"]);
    await page.getByLabel("Pairing code", { exact: true }).fill("sample");
    pending = [request];
    await emit({ _tag: "AgentAccessChanged" });
    await button("Review agent access").press("Enter");
    await page.locator(".request button:focus").waitFor();
    await button("Sync").click();
    assert.equal(await page.getByLabel("Pairing code", { exact: true }).count(), 0);
    await button("All settings").click();
    assert.equal(await page.locator(".settings-page").count(), 1);
    assert.equal(await page.locator(".settings-page").evaluate((el) => el.scrollWidth - el.clientWidth), 0);
    assert.deepEqual(errors, []);
    console.log(browser.browserType().name(), width, "passed");
  } finally {
    stop();
    await page.close();
  }
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch(
    engine === chromium
      ? {
          chromiumSandbox: true,
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
        }
      : {},
  );
  try {
    const results = await Promise.allSettled([1152, 820, 704, 390].map((width) => verify(browser, width)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  } finally {
    await browser.close();
  }
}
