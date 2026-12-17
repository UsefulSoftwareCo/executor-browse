// SQUISHY_PACKAGE_CHROME=/path/to/packaged/chrome xvfb-run -a node browser/chromium/tools/e2e-native-identity.mjs
// Two temporary profiles take turns using the same disposable companion.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const binary = process.env.SQUISHY_PACKAGE_CHROME;
assert.ok(binary, "set SQUISHY_PACKAGE_CHROME to a packaged browser with sq");
const root = await mkdtemp(join(tmpdir(), "sq-identity-"));
const data = join(root, "squishy");
const space = randomUUID();
const server = createServer((req, res) => {
  const theme = new URL(req.url, "http://localhost").searchParams.get("theme");
  if (theme) res.setHeader("Set-Cookie", "theme=" + theme + "; Max-Age=3600; Path=/");
  res.setHeader("Content-Type", "text/html");
  res.end(
    "<title>Space</title><script>const t = new URL(location).searchParams.get('theme');" +
      "if (t) localStorage.setItem('theme', t)</script>",
  );
});

async function wait(name, check) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await delay(125);
  }
  throw Error("Timed out waiting for " + name);
}

let ctx, shell, api;
const invoke = (method, params = {}) =>
  shell.evaluate(([m, p]) => window.__malleableShell.invoke(m, p), [method, params]);

async function launch(name) {
  await ctx?.close();
  ctx = await chromium.launchPersistentContext(join(root, name), {
    executablePath: binary,
    headless: false,
    chromiumSandbox: process.env.SQUISHY_E2E_NO_SANDBOX !== "1",
    args: ["--disable-background-networking", "--password-store=basic", "--squishy-data-dir=" + data],
  });
  await wait("shell", () => {
    shell = ctx.pages().find(
      (p) => p.url().startsWith("squishy-shell://app/?win=") && !p.url().includes("layer="),
    );
    return shell;
  });
  await shell.waitForFunction(() => !!window.__malleableShell);
  await wait("companion", async () => (await invoke("hosting.getStatus")).localBackendRunning);
  const port = (await invoke("hosting.getStatus")).mcpPort;
  const token = (await readFile(join(data, "control.token"), "utf8")).trim();
  api = async (path, method = "GET", body) => {
    const response = await fetch("http://127.0.0.1:" + port + "/v1/" + path, {
      method,
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 404 && path.startsWith("sites/")) return null;
    assert.ok(response.ok, method + " " + path + " returned " + response.status);
    return response.json();
  };
}

async function verifyAccessRefresh() {
  const settings = await invoke("tabs.create", { url: "about:blank#squishy-settings", active: true });
  const page = shell.locator(".settings-page");
  await page.getByText("No approved clients", { exact: true }).waitFor({ state: "attached" });
  const requests = page.locator(".request");
  const badge = shell.getByLabel("Review agent access");
  const overlay = ctx.pages().find((p) => new URL(p.url()).searchParams.get("layer") === "overlay");
  assert.ok(overlay);
  assert.equal(await requests.count(), 0);
  const changes = await shell.evaluateHandle(() => {
    const events = [];
    const unsubscribe = window.__malleableShell.subscribe((event) => {
      if (event._tag === "AgentAccessChanged") events.push(event);
    });
    return { events, unsubscribe };
  });

  // Both changes originate outside the shell, while the same Settings tab stays open.
  const { mcpPort } = await invoke("hosting.getStatus");
  const response = await fetch(`http://127.0.0.1:${mcpPort}/agent/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientName: "Test editor" }),
  });
  assert.ok(response.ok);
  const { requestId } = await response.json();
  await wait("pending request in open Settings", () => requests.filter({ hasText: "Test editor" }).count());
  await wait("pending toolbar badge", () => badge.count());
  assert.equal(await shell.locator(".consent").count(), 0);
  assert.equal(await overlay.locator(".consent").count(), 0);
  await api("agent-access/requests/" + requestId + "/deny", "POST", {});
  await wait("removed request in open Settings", async () => (await requests.count()) === 0);
  await wait("cleared toolbar badge", async () => (await badge.count()) === 0);
  assert.equal(await page.count(), 1);
  const events = await changes.evaluate(({ events, unsubscribe }) => {
    unsubscribe();
    return events;
  });
  assert.deepEqual(events, [{ _tag: "AgentAccessChanged" }, { _tag: "AgentAccessChanged" }]);
  await invoke("tabs.close", { tabId: settings.id });
  console.log("PASS open Settings and toolbar refresh on external request and denial without prompting");
}

const site = (vault, host = "theme.localhost") => api("sites/" + host + "?vault=" + vault);
const attached = async (...vaults) => {
  const clients = (await api("status")).clients;
  return (
    clients.length === 1 &&
    clients[0].clientKind === "native" &&
    clients[0].vaultIds.toSorted().join() === vaults.join()
  );
};
const themeIs = async (vault, value) => {
  const bundle = await site(vault);
  return (
    bundle?.cookies.some((c) => c.name === "theme" && c.value === value) &&
    bundle.origins.some((o) => o.localStorage?.theme === value)
  );
};

try {
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = "http://theme.localhost:" + server.address().port + "/";
  const editWork = async (theme) => {
    await invoke("tabs.create", { url: base + "?theme=" + theme, contextId: space });
    await wait("Work " + theme, () => themeIs("work", theme));
  };
  await launch("primary");
  await wait("Personal", () => attached("personal"));
  await verifyAccessRefresh();
  const personal = (await api("vaults")).vaults.find((v) => v.vaultId === "personal");
  assert.ok(personal.instanceId);
  const page = await ctx.newPage();
  await page.goto(base + "?theme=blue");
  await wait("Personal blue", () => themeIs("personal", "blue"));
  await api("vaults", "POST", { vaultId: "work", name: "Work" });
  await api("vaults", "PATCH", { vaultId: "work", makeDefault: true });
  await invoke("spaces.put", { id: space, label: "Work Space", color: "#143541" });
  await invoke("vaults.bindContext", { contextId: space, vaultId: "work" });
  await wait("both Identities", () => attached("personal", "work"));
  await editWork("teal");
  assert.ok(await themeIs("personal", "blue"));
  console.log("PASS two Spaces keep separate cookies and storage on the same site");

  // Replace Personal while the primary browser is closed. Its next Hello
  // must drop that binding only, even though Work now heads the vault list.
  await launch("secondary");
  await wait("secondary", () => attached("personal"));
  await api("vaults/personal", "DELETE");
  const replacement = (await api("vaults", "POST", { vaultId: "personal", name: "Replacement" })).vault;
  assert.ok(replacement.instanceId && replacement.instanceId !== personal.instanceId);
  await launch("primary");
  await wait("Work alone after replacement", () => attached("work"));
  const local = await ctx.newPage();
  await local.goto(base);
  assert.equal(await local.evaluate(() => localStorage.getItem("theme")), "blue");
  await local.goto(base + "?theme=purple");
  await editWork("yellow");
  assert.equal(await site("personal"), null);
  assert.ok(await themeIs("work", "yellow"));
  assert.deepEqual((await api("vaults")).bindings.map((b) => b.contextId), [space]);
  console.log("PASS offline replacement detaches only the affected Space");

  const notes = await ctx.newPage();
  await notes.goto(base.replace("theme.", "notes."));
  await notes.evaluate(() => localStorage.setItem("note", "draft"));
  const noteIs = async (value) =>
    (await site("personal", "notes.localhost"))?.origins.some((o) => o.localStorage?.note === value);
  await invoke("vaults.bindContext", {
    contextId: "default",
    vaultId: "personal",
    instanceId: replacement.instanceId,
  });
  await wait("relinked", () => attached("personal", "work"));
  await wait("Personal purple", () => themeIs("personal", "purple"));
  await wait("draft", () => noteIs("draft"));
  await notes.evaluate(() => localStorage.setItem("note", "edited"));
  await wait("continued edits without reloading", () => noteIs("edited"));
  assert.equal(await site("work", "notes.localhost"), null);
  assert.ok(await themeIs("work", "yellow"));
  const history = async () => (await api("history?vault=personal")).history.map((v) => v.url);
  assert.ok(!(await history()).includes(base + "?theme=purple"), "a visit while detached was uploaded");
  console.log("PASS explicit link captures an open tab and observes further edits");

  await launch("primary");
  await wait("bindings after restart", () => attached("personal", "work"));
  const again = await ctx.newPage();
  await again.goto(base + "?theme=orange");
  await wait("pinned after restart", () => themeIs("personal", "orange"));
  const bindings = (await api("status")).clients[0].vaultBindings;
  assert.equal(bindings.find((b) => b.contextId === "default").instanceId, replacement.instanceId);
  assert.equal(bindings.find((b) => b.contextId === space).vaultId, "work");
  assert.ok(await themeIs("work", "yellow"));
  await api("vaults/personal", "DELETE");
  await wait("live detach", () => attached("work"));
  await api("vaults", "POST", { vaultId: "personal", name: "Another" });
  await again.goto(base + "?theme=green");
  await editWork("red");
  await assert.rejects(
    invoke("vaults.bindContext", {
      contextId: "default",
      vaultId: "personal",
      instanceId: replacement.instanceId,
    }),
    /replaced/i,
  );
  assert.ok(await attached("work"));
  await launch("primary");
  await wait("still detached", () => attached("work"));
  assert.equal(await site("personal"), null);
  assert.ok(await themeIs("work", "red"));
  console.log("PASS live deletion stays detached across recreation and restart");
} finally {
  server.close();
  await ctx?.close();
  await rm(root, { recursive: true, force: true });
}
