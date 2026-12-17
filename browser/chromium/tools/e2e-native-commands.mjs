// SQUISHY_PACKAGE_CHROME=/path/to/packaged/chrome xvfb-run -a node browser/chromium/tools/e2e-native-commands.mjs
// Exercise the companion bundled alongside the browser, using a temporary
// profile and a loopback HTTP fixture. No existing daemon or profile is used.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const binary = process.env.SQUISHY_PACKAGE_CHROME;
assert.ok(binary, "set SQUISHY_PACKAGE_CHROME to a packaged browser with sq");
const profile = await mkdtemp(join(tmpdir(), "sq-commands-"));
const data = join(profile, "squishy");
const firstRequest = Promise.withResolvers();
const firstResponse = Promise.withResolvers();
const pendingRequest = Promise.withResolvers();
const started = Promise.withResolvers();
const release = Promise.withResolvers();
const server = createServer(async (req, res) => {
  if (req.url === "/first") {
    firstRequest.resolve();
    await firstResponse.promise;
    res.writeHead(302, { Location: "/landing" });
    return res.end();
  }
  if (req.url === "/pending") {
    pendingRequest.resolve();
    return;
  }
  if (req.url === "/next") {
    started.resolve();
    await release.promise;
  }
  if (req.url === "/redirect") {
    res.writeHead(302, { Location: "/unexpected" });
    return res.end();
  }
  if (req.url === "/echo") {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("X-Response", "test");
    return res.end(body);
  }
  res.setHeader("Content-Type", "text/html");
  res.end(`<title>Scoped QA</title>
    <body style="height:3000px">Local QA content
    <input id="qa" onkeydown="if(event.key==='Enter')document.title=this.value">
    <input id="redirect" onfocus="queueMicrotask(()=>document.getElementById('qa').focus())">
    <button onclick="document.title=123">OK</button></body>`);
});
async function wait(name, check) {
  for (let i = 0; i < 120; i++) {
    const result = await check();
    if (result) return result;
    await delay(125);
  }
  throw Error("Timed out waiting for " + name);
}
let ctx;
try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: binary,
    headless: false,
    chromiumSandbox: process.env.SQUISHY_E2E_NO_SANDBOX !== "1",
    args: ["--disable-background-networking", "--password-store=basic", "--squishy-data-dir=" + data],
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
  const pass = (label) => console.log("PASS", label);
  await wait("native attachment", async () =>
    (await tool("devices")).clients.some((c) => c.clientKind === "native"),
  );
  const list = await tool("list_tabs");
  assert.equal(list.target, "native");
  pass("list");
  const opening = tool("open_tab", { url: url + "first" });
  try {
    await Promise.race([
      firstRequest.promise,
      opening.then(() => assert.fail("New tab returned before the first request")),
    ]);
  } finally {
    firstResponse.resolve();
  }
  const first = await opening;
  assert.equal(first.url, url + "landing");
  assert.equal((await tool("eval", { tabId: first.tabId, expression: "location.pathname" })).value, "/landing");
  await tool("close_tab", { tabId: first.tabId });
  pass("new tab waits for its first committed document across redirects");
  const existing = new Set((await tool("list_tabs")).tabs.map((tab) => tab.tabId));
  const interrupted = assert.rejects(
    tool("open_tab", { url: url + "pending" }),
    /Tab closed during navigation|Navigation cancelled or failed/,
  );
  await Promise.race([
    pendingRequest.promise,
    interrupted.then(() => assert.fail("New tab failed before the first request")),
  ]);
  const pending = (await tool("list_tabs")).tabs.filter((tab) => !existing.has(tab.tabId));
  assert.equal(pending.length, 1);
  await tool("close_tab", { tabId: pending[0].tabId });
  await interrupted;
  pass("closing a new tab cancels its pending open");
  const { tabId } = await tool("open_tab", { url, tabId: null });
  assert.ok(tabId);
  pass("open");
  await wait("committed", async () =>
    (await tool("list_tabs", { target: "auto" })).tabs.some(
      (t) => t.tabId === tabId && t.title === "Scoped QA",
    ),
  );
  pass("auto");
  for (const opt of [{ tabId }, { tabId: null }, {}]) {
    const snap = await tool("snapshot", opt);
    assert.ok(snap.text?.includes("Local QA content"));
    pass("snapshot " + JSON.stringify(Object.keys(opt)));
  }
  assert.equal((await tool("eval", { tabId, expression: "document.title" })).value, "Scoped QA");
  pass("eval");
  assert.ok((await tool("screenshot", { tabId })).image?.startsWith("iVBOR"));
  pass("screenshot");
  const action = (action, params) => tool("action", { tabId, action, ...params });
  const evaluate = async (expression) => (await tool("eval", { tabId, expression })).value;
  await action("type", { selector: "#qa", text: "Typed QA", enter: true });
  assert.equal(await evaluate("document.title"), "Typed QA");
  pass("selector, type, Enter");
  await action("press", { key: "Backspace" });
  assert.equal(await evaluate('document.querySelector("input").value'), "Typed Q");
  pass("press");
  await assert.rejects(
    action("type", { selector: "#redirect", text: "wrong", enter: true }),
    /Could not select/,
  );
  assert.equal(await evaluate('document.querySelector("#qa").value'), "Typed Q");
  pass("focus change cannot redirect text");
  await action("click", { selector: "button" });
  assert.equal(await evaluate("document.title"), "123");
  pass("click");
  await assert.rejects(action("type", { selector: "#missing", text: "wrong" }), /502/);
  await assert.rejects(action("navigate", { url: "file:///" }), /502/);
  pass("refuse missing selector and file navigation");
  await action("scroll", { x: 25, y: 250, deltaY: 100 });
  await wait("scroll", async () => (await evaluate("scrollY")) > 0);
  pass("scroll");
  const navigating = action("navigate", { url: url + "next" });
  try {
    await Promise.race([
      started.promise,
      navigating.then(() => assert.fail("Navigation returned before commit")),
    ]);
    await assert.rejects(evaluate("document.title"), /still opening/);
  } finally {
    release.resolve();
  }
  assert.equal((await navigating).tabId, tabId);
  assert.equal(await evaluate("location.pathname"), "/next");
  pass("wait for navigation commit");
  const reused = await tool("open_tab", { url: url + "reuse", tabId });
  assert.equal(reused.tabId, tabId);
  assert.equal(await evaluate("location.pathname"), "/reuse");
  pass("reuse");
  await assert.rejects(evaluate("throw new Error('test exception')"), /test exception/);
  pass("evaluation failure");
  const echo = await tool("fetch", { url: url + "echo", method: "POST", body: "YWJj" });
  assert.equal(echo.body, "YWJj");
  assert.equal(echo.headers["x-response"], "test");
  assert.equal((await tool("fetch", { url: url + "redirect" })).status, 302);
  pass("fetch preserves text and stops at redirects");
  const extra = await tool("open_tab", { url: url + "extra" });
  await wait("second tab", async () =>
    (await tool("list_tabs")).tabs.some((t) => t.tabId === extra.tabId && t.title === "Scoped QA"),
  );
  await assert.rejects(tool("snapshot"), /Specify tabId/);
  await assert.rejects(tool("snapshot", { tabId, tab: extra.tabId }), /Conflicting tab IDs/);
  assert.equal((await tool("snapshot", { tab: tabId })).url, url + "reuse");
  await tool("close_tab", { tabId: extra.tabId });
  pass("unambiguous targeting");
  for (const args of [
    { contextId: "00000000-0000-4000-8000-000000000000", tabId },
    { tabId: 42 },
    { tabId: "missing" },
    { tabId, targetId: "other" },
  ]) {
    await assert.rejects(tool("snapshot", args), /502/);
    pass("refuse " + Object.keys(args));
  }
  await assert.rejects(tool("close_tab", {}), /502/);
  assert.ok((await tool("list_tabs")).tabs.some((t) => t.tabId === tabId));
  pass("close requires id");
  const other = crypto.randomUUID();
  await invoke("spaces.put", { id: other, label: "Other QA", color: "#143541" });
  const second = await invoke("tabs.create", { url: url + "private", contextId: other });
  const cdp = await ctx.newCDPSession(shell);
  const target = await wait("other Space", async () =>
    (await cdp.send("Target.getTargets")).targetInfos.find(
      (t) => t.url === url + "private" && t.title === "Scoped QA",
    ),
  );
  const otherId = target.targetId;
  assert.ok(otherId && otherId !== tabId);
  assert.ok(!JSON.stringify(await tool("list_tabs")).includes(otherId));
  assert.ok(!JSON.stringify(await tool("list_tabs")).includes(other));
  pass("separate Space not listed");
  for (const verb of ["eval", "snapshot", "screenshot", "action", "close_tab"]) {
    await assert.rejects(
      tool(verb, { tabId: otherId, expression: "document.title", action: "press", key: "Tab" }),
      /Tab unavailable in this Space/,
    );
    pass("cross-Space " + verb + " refused");
  }
  await invoke("tabs.close", { tabId: second.id });
  await cdp.detach();
  await tool("close_tab", { tabId });
  await wait("closed", async () => !(await tool("list_tabs")).tabs.some((t) => t.tabId === tabId));
  pass("close");
} finally {
  firstResponse.resolve();
  release.resolve();
  server.close();
  await ctx?.close();
  await rm(profile, { recursive: true, force: true });
}
