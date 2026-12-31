// SQUISHY_PACKAGE_CHROME=/path/to/packaged/chrome xvfb-run -a node browser/chromium/tools/e2e-agent-tabs.mjs
// Which tabs the sidebar lists under Agents: those the companion's tools open, and the ones their
// pages open for them. Tabs the person opens never do. Uses a temporary profile and a loopback
// HTTP fixture. The person's clicks are real X input (python3 and libXtst), since Chromium tells
// those from an agent's. SHOTS=<folder> keeps pictures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const binary = process.env.SQUISHY_PACKAGE_CHROME;
assert.ok(binary, "set SQUISHY_PACKAGE_CHROME to a packaged browser with sq");
const profile = await mkdtemp(join(tmpdir(), "sq-agent-tabs-"));
const data = join(profile, "squishy");
const pass = (label) => console.log("PASS", label);

const server = createServer((req, res) => {
  const name = decodeURIComponent(req.url.slice(1)).replaceAll("-", " ") || "start";
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><title>${name}</title><body>
    <a id="link" target="_blank" href="/from-${req.url.slice(1)}">link</a><button>OK</button>
    <button id="later" onclick="setTimeout(()=>window.open('/later-${req.url.slice(1)}'),1000)">later</button>
    <button id="mark" onclick="document.title='🔑 Needs you: '+document.title">mark</button></body>`);
});

async function wait(name, check) {
  for (let i = 0; i < 160; i++) {
    const result = await check();
    if (result) return result;
    await delay(125);
  }
  throw Error("Timed out waiting for " + name);
}

/** A mouse click by the person, at a point of the screen. */
const realClick = (x, y) =>
  execFileSync("python3", [
    "-I",
    "-c",
    `import ctypes, sys, time
x11, xtst = ctypes.CDLL("libX11.so.6"), ctypes.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
display = ctypes.c_void_p(x11.XOpenDisplay(None))
xtst.XTestFakeMotionEvent(display, -1, int(sys.argv[1]), int(sys.argv[2]), 0)
x11.XSync(display, 0)
time.sleep(0.05)
for down in (1, 0):
    xtst.XTestFakeButtonEvent(display, 1, down, 0)
    x11.XSync(display, 0)
    time.sleep(0.03)`,
    String(Math.round(x)),
    String(Math.round(y)),
  ]);

let ctx;

async function launch(...args) {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: binary,
    headless: false,
    viewport: null,
    chromiumSandbox: process.env.SQUISHY_E2E_NO_SANDBOX !== "1",
    ignoreDefaultArgs: ["about:blank"],
    args: ["--disable-background-networking", "--password-store=basic", "--squishy-data-dir=" + data, ...args],
  });
  const shell = await wait("shell", () =>
    ctx.pages().find((p) => p.url().startsWith("squishy-shell://app/?win=") && !p.url().includes("layer=")),
  );
  await shell.waitForFunction(() => !!window.__malleableShell);
  const invoke = (method, params = {}) =>
    shell.evaluate(([m, p]) => window.__malleableShell.invoke(m, p), [method, params]);
  const status = await wait("companion", async () => {
    const s = await invoke("hosting.getStatus");
    return s.localBackendRunning && s;
  });
  const token = (await readFile(join(data, "control.token"), "utf8")).trim();
  const tool = async (name, params = {}) => {
    const response = await fetch("http://127.0.0.1:" + status.mcpPort + "/v1/tools/browser_" + name, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ target: "native", vault: "personal", ...params }),
    });
    if (!response.ok) throw Error(response.status + " " + (await response.text()).slice(0, 180));
    return response.json();
  };
  await wait("native attachment", async () =>
    (await tool("devices")).clients.some((c) => c.clientKind === "native"),
  );
  const tabs = () => invoke("tabs.list");
  const titled = (title) => wait(title, async () => (await tabs()).find((tab) => tab.title === title));
  /** What the sidebar shows, top to bottom. */
  const sidebar = () =>
    shell.evaluate(() => {
      const titles = (selector) =>
        [...document.querySelectorAll(selector)].map((row) => row.querySelector(".tab-title").textContent);
      return {
        own: titles(".space-scroll > .tab-list .tab-row, .space-scroll > :not(.agent-tabs) .tab-row"),
        agents: titles(".agent-tabs .tab-row"),
        labels: [...document.querySelectorAll(".list-label h2")].map((label) => label.textContent),
      };
    });
  const shows = (name, own, agents) =>
    wait(name, async () => {
      const now = await sidebar();
      const same = JSON.stringify([now.own, now.agents]) === JSON.stringify([own, agents]);
      shows.last = now;
      return same && now;
    }).catch((error) => {
      throw Error(error.message + ": " + JSON.stringify(shows.last) + " wanted " + JSON.stringify([own, agents]));
    });
  return { shell, invoke, tool, tabs, titled, shows };
}

const shot = async (shell, name) => {
  if (!process.env.SHOTS) return;
  await mkdir(process.env.SHOTS, { recursive: true });
  await shell.screenshot({ path: join(process.env.SHOTS, name + ".png") });
};

try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  let { shell, invoke, tool, tabs, titled, shows } = await launch();
  const start = (await tabs()).map((tab) => tab.id);
  await invoke("tabs.create", { url: url + "mine", active: true });
  for (const tabId of start) await invoke("tabs.close", { tabId });
  const mine = await titled("mine");
  await invoke("tabs.create", { url: url + "mine-too", active: false });
  const none = await shows("no agents", ["mine", "mine too"], []);
  assert.deepEqual(none.labels, []);
  assert.ok((await tabs()).every((tab) => tab.agent === undefined));
  await shot(shell, "none");
  pass("the person's tabs have no section or label");

  // Reading one of the person's tabs changes nothing. Acting on it marks it for a minute.
  const listed = (await tool("list_tabs")).tabs;
  const mineTarget = listed.find((tab) => tab.title === "mine").tabId;
  await tool("snapshot", { tabId: mineTarget });
  await tool("eval", { tabId: mineTarget, expression: "document.title" });
  await tool("screenshot", { tabId: mineTarget });
  assert.equal((await titled("mine")).agent, undefined);
  pass("a tab an agent only looks at is unchanged");
  await tool("action", { tabId: mineTarget, action: "click", selector: "button" });
  const borrowedAt = Date.now();
  await wait("borrowed", async () => (await titled("mine")).agent === "borrowed");
  await shell.locator(".space-scroll .tab-row .agent-pointer").waitFor();
  await shows("borrowed stays", ["mine", "mine too"], []);
  pass("a tab an agent uses stays the person's, with a pointer");

  const first = await tool("open_tab", { url: url + "agent-one", active: false });
  const second = await tool("open_tab", { url: url + "agent-two", active: false });
  const both = await shows("agents", ["mine", "mine too"], ["agent one", "agent two"]);
  assert.deepEqual(both.labels, ["Tabs", "Agents"]);
  const one = await titled("agent one");
  assert.deepEqual([one.agent, one.lastActiveAt, one.active], ["opened", 0, false]);
  await shot(shell, "agents");
  pass("tabs an agent opens are listed under Agents");

  await tool("action", { tabId: first.tabId, action: "click", selector: "#link" });
  await shows("popup", ["mine", "mine too"], ["agent one", "agent two", "from agent one"]);
  assert.equal((await titled("from agent one")).agent, "opened");
  assert.equal((await titled("mine")).active, true);
  pass("a tab an agent's page opens is the agent's too, and opens in the background");

  // The person looks at an agent's tab and follows a link there right after the agent clicked on
  // the same page. They get their own tab, in front, and a new tab is theirs too.
  await invoke("tabs.focus", { tabId: (await titled("agent two")).id });
  await wait("seen", async () => (await titled("agent two")).lastActiveAt > 0);
  const page = await wait("page", () => ctx.pages().find((p) => p.url() === url + "agent-two"));
  const inPage = await page.locator("#link").boundingBox();
  const pane = await shell.evaluate(() => {
    const box = document.querySelector(".stage").getBoundingClientRect();
    return [screenX + box.x, screenY + box.y];
  });
  const link = [pane[0] + inPage.x + inPage.width / 2, pane[1] + inPage.y + inPage.height / 2];
  await delay(500);
  await tool("action", { tabId: second.tabId, action: "click", selector: "button" });
  realClick(...link);
  const followed = await titled("from agent two");
  assert.deepEqual([followed.agent, followed.active], [undefined, true]);

  // On the same page in front, a click by the agent opens the agent's tab, also a moment later.
  await invoke("tabs.focus", { tabId: (await titled("agent two")).id });
  await tool("action", { tabId: second.tabId, action: "click", selector: "#later" });
  const late = await titled("later agent two");
  assert.equal(late.agent, "opened");
  await invoke("tabs.close", { tabId: late.id });
  await invoke("tabs.create", { url: url + "mine-new", active: true });
  assert.equal((await titled("mine new")).agent, undefined);
  await wait("own rows", async () => (await tabs()).length === 7);
  assert.deepEqual(
    (await tabs()).filter((tab) => !tab.agent || tab.agent === "borrowed").map((tab) => tab.title).toSorted(),
    ["from agent two", "mine", "mine new", "mine too"],
  );
  pass("a link the person follows in an agent's tab is theirs, and so is a new tab");

  // Closing one of the person's tabs shows another of theirs, whatever is next to it in the strip.
  for (const title of ["mine new", "from agent two"]) {
    await shell.locator(".tab-row", { hasText: title }).locator(".tab-main").click();
    await wait("active " + title, async () => (await titled(title)).active);
    await shell.locator(".tab-row.active .close").click();
    await wait("closed " + title, async () => !(await tabs()).some((tab) => tab.title === title));
    const active = (await tabs()).find((tab) => tab.active);
    assert.notEqual(active.agent, "opened", active.title);
  }
  pass("closing stays in the person's list");

  await tool("action", { tabId: second.tabId, action: "click", selector: "#mark" });
  await shell.locator(".agent-tabs .tab-row.needs-you").waitFor();
  await shell.locator(".agent-tabs .agent-notice").click();
  await wait("shown", async () => (await tabs()).find((tab) => tab.title.startsWith("🔑")).active);
  await shot(shell, "needs-you");
  pass("the notice stands out and leads to its tab");

  await invoke("tabs.focus", { tabId: mine.id });
  await invoke("tabs.discard", { tabId: (await titled("agent one")).id });
  await wait("discarded", async () => (await titled("agent one")).discarded);
  assert.equal((await titled("agent one")).agent, "opened");
  await invoke("tabs.setPinned", { tabId: (await titled("from agent one")).id, pinned: true });
  await shell.locator(".favorite").waitFor();
  await invoke("tabs.setPinned", { tabId: (await titled("from agent one")).id, pinned: false });
  const other = crypto.randomUUID();
  await invoke("spaces.put", { id: other, label: "Other QA", color: "#143541" });
  const moved = await invoke("tabs.moveToContext", { tabId: (await titled("from agent one")).id, contextId: other });
  assert.equal(moved.agent, "opened");
  await invoke("tabs.close", { tabId: moved.id });
  // For the restart below: a pinned tab, and one in another Space.
  const pin = await invoke("tabs.create", { url: url + "mine-pinned", active: false });
  await invoke("tabs.setPinned", { tabId: pin.id, pinned: true });
  await invoke("tabs.create", { url: url + "mine-elsewhere", active: false, contextId: other });
  await titled("mine elsewhere");
  pass("an unloaded, unpinned or moved agent tab stays one");
  const loan = await invoke("tabs.create", { url: url + "mine-lent", active: false });
  await titled("mine lent");
  const loanTarget = (await tool("list_tabs")).tabs.find((tab) => tab.title === "mine lent").tabId;
  await tool("action", { tabId: loanTarget, action: "click", selector: "button" });
  await wait("lent", async () => (await titled("mine lent")).agent === "borrowed");
  const away = await invoke("tabs.moveToContext", { tabId: loan.id, contextId: other });
  assert.equal(away.agent, "borrowed");
  await invoke("tabs.close", { tabId: away.id });
  pass("a borrowed tab keeps its pointer when it moves");

  await delay(Math.max(0, borrowedAt + 61_000 - Date.now()));
  await wait("released", async () => (await titled("mine")).agent === undefined);
  pass("a tab the agent stopped using is unmarked");

  // The strip is saved as it changes. A second start restores it, each tab in its place.
  const strip = async () =>
    (await tabs()).map((tab) => [
      tab.url.split("/").at(-1),
      tab.agent ?? "own",
      tab.pinned,
      tab.contextId,
      tab.active,
    ]);
  const before = await strip();
  assert.deepEqual(before.map(([name, agent]) => name + " " + agent).toSorted(), [
    "agent-one opened",
    "agent-two opened",
    "mine own",
    "mine-elsewhere own",
    "mine-pinned own",
    "mine-too own",
  ]);
  for (let start = 1; start <= 2; start++) {
    await delay(3000);
    await ctx.close();
    ({ shell, invoke, tool, tabs, titled, shows } = await launch("--restore-last-session"));
    await wait("restored", async () => (await tabs()).length === before.length);
    assert.deepEqual(await strip(), before);
  }
  pass("two restarts bring every tab back in its place, Space and list");
} finally {
  server.close();
  await ctx?.close();
  await rm(profile, { recursive: true, force: true });
}
