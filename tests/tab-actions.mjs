import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { connect, enabled, worker } from "./worker-fixture.mjs";

const url = "https://example.test/form";
async function fixture() {
  const f = await worker({ ...enabled(), excludedSites: ["blocked.test"] });
  const socket = await connect(f);
  f.tabs.push({ id: 7, active: true, url });
  async function action(params) {
    await socket.receive({
      tag: "CommandRequest", vaultId: "personal", requestId: "a", method: "browser_action", params,
    });
    const reply = socket.sent.at(-1);
    assert.equal(reply.tag, "CommandResponse");
    assert.equal(reply.requestId, "a");
    return reply;
  }
  return { ...f, action };
}

test("tab actions operate on the selected page through a self-contained script", async (t) => {
  const { action, chrome, tabs } = await fixture();
  const browser = await chromium.launch({ chromiumSandbox: true, executablePath: process.env.SQ_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: `
    <input id="q" onkeydown="this.title = event.key" onchange="this.dataset.saved = this.value">
    <button onclick="this.textContent = 'Done'">Save</button>
    <input id="redirect" onfocus="document.querySelector('#q').focus()">
    <div id="panel" style="height:90px; overflow:auto"><div style="height:800px"></div></div>
    <div style="height:3000px"></div>` }));
  await page.goto(url);
  chrome.scripting.executeScript = async ({ target, func, args }) => {
    assert.equal(target.tabId, 7);
    const result = await page.evaluate(func, args[0]);
    return [{ result }];
  };
  async function run(params) {
    const reply = await action(params);
    assert.equal(reply.ok, true, reply.error);
    assert.equal(reply.result.tabId, 7);
  }
  await run({ action: "type", tabId: "7", selector: "#q", text: "abc" });
  const input = page.locator("#q");
  assert.equal(await input.inputValue(), "abc");
  await run({ action: "press", key: "Enter" });
  assert.equal(await input.getAttribute("title"), "Enter");
  await run({ action: "click", selector: "button" });
  assert.equal(await page.locator("button").textContent(), "Done");
  assert.equal(await input.getAttribute("data-saved"), "abc");
  await run({ action: "click", x: 15, y: 15 });
  assert.equal(await page.evaluate(() => document.activeElement.id), "q");
  assert.equal((await action({ action: "type", selector: "#redirect", text: "wrong" })).ok, false);
  assert.equal(await input.inputValue(), "abc");
  assert.equal((await action({ action: "click", selector: "#missing" })).ok, false);
  await run({ action: "type", text: "d", enter: true });
  assert.equal(await input.inputValue(), "abcd");
  assert.equal(await input.getAttribute("title"), "Enter");
  await run({ action: "scroll", x: 15, y: 60, deltaY: 100 });
  assert.equal(await page.locator("#panel").evaluate(el => el.scrollTop), 100);
  await run({ action: "scroll", deltaY: 240 });
  assert.equal(await page.evaluate(() => scrollY), 240);
  await page.goto("https://other.test/");
  assert.equal((await action({ action: "click", selector: "button" })).ok, false);
  assert.equal(await page.locator("button").textContent(), "Save");
  await run({ action: "navigate", url: "https://example.test/next" });
  assert.equal(tabs[0].url, "https://example.test/next");
});

test("tab actions respect tab visibility and destination policy", async () => {
  const { action, tabs, calls } = await fixture();
  tabs.push(
    { id: 8, url, incognito: true },
    { id: 9, url: "https://blocked.test/" },
    { id: 10, url, pendingUrl: "https://other.test/" },
  );
  for (const tabId of [8, 9, 10, 11]) {
    assert.equal((await action({ action: "click", selector: "button", tabId })).ok, false);
    assert.equal((await action({ action: "navigate", url, tabId })).ok, false);
  }
  for (const dest of ["https://blocked.test/", "file:///tmp/test", "javascript:void(0)"])
    assert.equal((await action({ action: "navigate", url: dest })).ok, false);
  assert.equal(calls.some(([name]) => ["scripting.executeScript", "tabs.update"].includes(name)), false);
});

test("implicit actions stay in the last focused window and never fall back to another window", async () => {
  const { action, chrome, tabs } = await fixture();
  tabs[0].windowId = 1;
  tabs.push({ id: 9, windowId: 2, active: true, url });
  chrome.tabs.query = async ({ active, lastFocusedWindow }) =>
    tabs.filter(t => (!active || t.active) && (!lastFocusedWindow || t.windowId === 2));

  const navigate = { action: "navigate", url: "https://example.test/next" };
  assert.equal((await action(navigate)).result.tabId, 9);
  assert.equal(tabs[0].url, url);
  for (const patch of [{ url: "https://blocked.test/" }, { url, incognito: true }, { url, incognito: false, pendingUrl: url }]) {
    Object.assign(tabs[1], patch);
    assert.equal((await action(navigate)).ok, false);
    assert.equal(tabs[0].url, url);
  }
  assert.equal((await action({ ...navigate, tabId: 7 })).result.tabId, 7);
  assert.equal(tabs[0].url, navigate.url);
});

test("a new tab opens behind the person's tab on request", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const opened = [];
  f.chrome.tabs.create = async (tab) => (opened.push(tab), { id: 9, ...tab });
  for (const params of [{ url }, { url, active: true }, { url, active: false }]) {
    await socket.receive({
      tag: "CommandRequest", vaultId: "personal", requestId: "a", method: "browser_open_tab", params,
    });
    assert.equal(socket.sent.at(-1).ok, true, socket.sent.at(-1).error);
  }
  assert.deepEqual(opened.map((tab) => tab.active), [true, true, false]);
});
