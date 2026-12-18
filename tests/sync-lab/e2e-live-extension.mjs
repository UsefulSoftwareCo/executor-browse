#!/usr/bin/env node
/**
 * Live Chrome extension E2E against the real HTTPS sync lab.
 *
 * Nothing is mocked: the actual unpacked `extension/` runs in a real Chromium,
 * linked to a real `sq serve` daemon through the real `sq native-host`, and talks
 * to the real lab sites over HTTPS. `chrome.webRequest`, `chrome.cookies`,
 * `chrome.tabs` and `chrome.scripting` are Chrome's own.
 *
 *   node --test tests/sync-lab/e2e-live-extension.mjs
 *
 * Environment:
 *   SQ_BIN               sq binary (default: target/debug/sq; build it with `cargo build`).
 *   SQ_CHROME            Chromium binary (default: Squishy Chromium, then Playwright's).
 *   SQ_LIVE_CHROME_MODE  "headless" (default, `--headless=new`) or "xvfb" (headed under xvfb-run).
 *   SQ_LIVE_KEEP=1       keep the temporary profile, daemon data and logs.
 *
 * Chromium must load the unpacked extension with `--load-extension`, which branded
 * Chrome no longer honours; Chromium and Chrome for Testing do. Hosts that disable
 * unprivileged user namespaces have no usable sandbox, so this lab runs Chromium
 * with `--no-sandbox`.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startSyncLab } from "./server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXTENSION = join(ROOT, "extension");
const SQ = process.env.SQ_BIN || join(ROOT, "target/debug/sq");
const MODE = process.env.SQ_LIVE_CHROME_MODE || "headless";
const KEEP = process.env.SQ_LIVE_KEEP === "1";
const HOST_NAME = "software.squishy.sq";
const DBSC_SITE = "dbsc-strict.test";
const ROTATE_SITE = "rotate-grace.test";
const TYPED = "unsaved user typing";
const REMOTE_DRAFT = "from-other-device";

function chromeBinary() {
  const candidates = [
    process.env.SQ_CHROME,
    join(homedir(), "agent-workspace/malleable-chromium-upstream/src/out/Default/chrome"),
    join(homedir(), ".cache/ms-playwright/chromium-1259/chrome-linux64/chrome"),
  ].filter(Boolean);
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error("No Chromium found. Set SQ_CHROME to a Chromium or Chrome for Testing binary.");
  return found;
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

async function until(what, fn, { timeout = 10_000, every = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline)
      throw new Error(`Timed out after ${timeout}ms waiting for ${what}` + (last ? `: ${last.message}` : ""));
    await sleep(every);
  }
}

// Bounded log ring buffers, dumped when a test fails.
function ring(name, limit = 200) {
  const lines = [];
  return {
    name,
    push(line) {
      for (const part of String(line).split("\n")) if (part.trim()) lines.push(part);
      if (lines.length > limit) lines.splice(0, lines.length - limit);
    },
    dump: () => `--- ${name} (last ${lines.length} lines) ---\n${lines.join("\n")}`,
  };
}

// Kills a detached child and everything in its process group.
async function killGroup(child, grace = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once("exit", done));
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    return;
  }
  const timer = sleep(grace).then(() => "timeout");
  if ((await Promise.race([exited, timer])) === "timeout") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    await exited;
  }
}

// ---------------------------------------------------------------------------------------------
// Real sq daemon
// ---------------------------------------------------------------------------------------------

async function startDaemon(dir) {
  if (!existsSync(SQ)) throw new Error(`Missing ${SQ}. Run cargo build, or set SQ_BIN.`);
  const port = await freePort();
  const dataDir = join(dir, "sq-data");
  // A private HOME keeps `sq` away from any managed service installed for this user,
  // which `sq native-host` would otherwise prefer over this daemon.
  const home = join(dir, "sq-home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const log = ring("sq serve");
  const child = spawn(SQ, ["serve", "--port", String(port), "--data-dir", dataDir, "--no-browser", "--name", "Live lab"], {
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.stderr.on("data", (d) => log.push(d));
  const base = `http://127.0.0.1:${port}`;
  await new Promise((done, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error("sq serve did not announce its URL\n" + log.dump())), 30_000);
    child.once("exit", (code) => fail(new Error(`sq serve exited (${code})\n` + log.dump())));
    child.stdout.on("data", (d) => {
      out += d;
      log.push(d);
      if (out.split("\n").some((line) => line.trim() === base)) {
        clearTimeout(timer);
        done();
      }
    });
  });
  const token = readFileSync(join(dataDir, "local.token"), "utf8").trim();
  async function api(path, init = {}) {
    const res = await fetch(base + "/v1" + path, {
      ...init,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...init.headers },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`sq ${init.method || "GET"} ${path} -> ${res.status} ${text}`);
    return text ? JSON.parse(text) : {};
  }
  // The real native host, registered the way `sq install` does, minus the managed service.
  const wrapper = join(dir, "sq-native-host.sh");
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec env HOME=${quote(home)} ${quote(SQ)} --port ${port} --data-dir ${quote(dataDir)} native-host "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return { child, port, base, token, api, log, home, dataDir, wrapper };
}

// ---------------------------------------------------------------------------------------------
// Minimal CDP client (flattened sessions over the browser endpoint)
// ---------------------------------------------------------------------------------------------

class Cdp {
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((done, fail) => {
      ws.onopen = done;
      ws.onerror = () => fail(new Error("CDP connection failed"));
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.calls = new Map();
    this.listeners = new Set();
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id && this.calls.has(msg.id)) {
        const { done, fail, method } = this.calls.get(msg.id);
        this.calls.delete(msg.id);
        if (msg.error) fail(new Error(`${method}: ${msg.error.message}`));
        else done(msg.result);
        return;
      }
      for (const fn of this.listeners) fn(msg);
    };
    ws.onclose = () => {
      for (const { fail, method } of this.calls.values()) fail(new Error(`${method}: CDP closed`));
      this.calls.clear();
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((done, fail) => {
      this.calls.set(id, { done, fail, method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  close() {
    this.ws.close();
  }
}

// REPL mode reaches the worker's top-level `const`s, but does not await the completion
// value itself, so await it explicitly.
async function evaluate(cdp, sessionId, expression) {
  const { result, exceptionDetails } = await cdp.send(
    "Runtime.evaluate",
    { expression: `await (${expression})`, awaitPromise: true, returnByValue: true, replMode: true },
    sessionId,
  );
  if (exceptionDetails)
    throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || "evaluation failed");
  return result.value;
}

// ---------------------------------------------------------------------------------------------
// Real Chromium with the unpacked extension
// ---------------------------------------------------------------------------------------------

function chromeFlags(profile, tlsFlags) {
  return [
    ...(MODE === "headless" ? ["--headless=new"] : []),
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--password-store=basic",
    "--use-mock-keychain",
    `--disable-extensions-except=${EXTENSION}`,
    `--load-extension=${EXTENSION}`,
    "--enable-unsafe-extension-debugging",
    ...tlsFlags,
    "about:blank",
  ];
}

async function launchChrome(dir, tlsFlags) {
  const binary = chromeBinary();
  const profile = join(dir, "chrome-profile");
  mkdirSync(profile, { recursive: true });
  const flags = chromeFlags(profile, tlsFlags);
  const [command, args] = MODE === "xvfb" ? ["xvfb-run", ["-a", binary, ...flags]] : [binary, flags];
  const log = ring("chromium");
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], detached: true });
  child.stderr.on("data", (d) => log.push(d));
  const port = await until(
    "Chromium's DevTools port",
    () => {
      if (child.exitCode !== null) throw new Error(`Chromium exited (${child.exitCode})\n` + log.dump());
      return existsSync(join(profile, "DevToolsActivePort")) &&
        readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    },
    { timeout: 20_000 },
  );
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
  return { child, cdp, profile, binary, flags, log, product: version.Browser };
}

// Chromium names an unpacked extension by the SHA-256 of its real path, with the first
// 32 hex digits mapped onto a-p. Some builds ship other extensions with a background.js.
function unpackedExtensionId(path) {
  const hex = createHash("sha256").update(realpathSync(path)).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

// The extension's own service worker: Chrome starts it from the unpacked manifest.
async function extensionWorker(browser, swLog) {
  const id = unpackedExtensionId(EXTENSION);
  const target = await until(
    `the service worker of extension ${id}`,
    async () => {
      const { targetInfos } = await browser.cdp.send("Target.getTargets");
      return targetInfos.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${id}/background.js`);
    },
    { timeout: 15_000 },
  );
  const { sessionId } = await browser.cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  browser.cdp.on((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.consoleAPICalled")
      swLog.push(`[${msg.params.type}] ` + msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
    if (msg.method === "Runtime.exceptionThrown")
      swLog.push("[exception] " + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  });
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  const worker = { id, targetId: target.targetId, sessionId, eval: (expr) => evaluate(browser.cdp, sessionId, expr) };
  const manifest = JSON.parse(readFileSync(join(EXTENSION, "manifest.json"), "utf8"));
  assert.equal(await worker.eval(`chrome.runtime.getManifest().version`), manifest.version, "the unpacked extension runs");
  return worker;
}

async function openTab(browser, url) {
  const { targetId } = await browser.cdp.send("Target.createTarget", { url });
  const { sessionId } = await browser.cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.cdp.send("Page.enable", {}, sessionId);
  await browser.cdp.send("Runtime.enable", {}, sessionId);
  const tab = {
    targetId,
    sessionId,
    eval: (expr) => evaluate(browser.cdp, sessionId, expr),
    send: (method, params) => browser.cdp.send(method, params, sessionId),
    close: () => browser.cdp.send("Target.closeTarget", { targetId }),
    async loaded(origin) {
      await until(
        `${origin} to load`,
        () => tab.eval(`document.readyState === "complete" && location.origin === ${JSON.stringify(origin)}`),
        { timeout: 20_000 },
      );
    },
  };
  // An ordinary navigation away from edited content may ask to leave. A user confirms it.
  browser.cdp.on((msg) => {
    if (msg.sessionId === sessionId && msg.method === "Page.javascriptDialogOpening")
      browser.cdp.send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {});
  });
  return tab;
}

// Real key events, so the page sees keydown/keypress/input exactly as from a keyboard.
async function type(tab, text) {
  for (const ch of text) {
    await tab.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
    await tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
  }
}

async function click(tab, selector) {
  const box = await tab.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(box, `${selector} exists`);
  for (const type of ["mousePressed", "mouseReleased"])
    await tab.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
}

// ---------------------------------------------------------------------------------------------
// A second sq client: another device's profile pushing over the real v1 protocol
// ---------------------------------------------------------------------------------------------

async function peerClient(daemon, vaultId) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/v1/client/ws?token=${encodeURIComponent(daemon.token)}`);
  const inbox = [];
  const waiters = new Set();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    inbox.push(msg);
    for (const w of waiters) if (w.match(msg)) (waiters.delete(w), w.done(msg));
  };
  await new Promise((done, fail) => {
    ws.onopen = done;
    ws.onerror = () => fail(new Error("peer WebSocket failed"));
  });
  function next(what, match, timeout = 10_000) {
    const seen = inbox.find(match);
    if (seen) return Promise.resolve(seen);
    return new Promise((done, fail) => {
      const w = { match, done };
      waiters.add(w);
      setTimeout(() => waiters.delete(w) && fail(new Error(`peer timed out waiting for ${what}`)), timeout);
    });
  }
  ws.send(JSON.stringify({
    tag: "Hello",
    protocolVersion: 1,
    clientId: "live-lab-other-device",
    clientKind: "extension",
    deviceName: "Other device",
    // sq requires the item capabilities from every extension-kind client.
    capabilities: ["site-bundles", "flush", "apply-bundle", "bookmarks", "history", "opfs", "cookie-snapshots"],
    vaultBindings: [{ contextId: "other-device-profile", vaultId }],
  }));
  const welcome = await next("Welcome", (m) => m.tag === "Welcome" || m.tag === "Error");
  assert.equal(welcome.tag, "Welcome", JSON.stringify(welcome));
  return {
    async push(bundle) {
      const requestId = randomUUID();
      ws.send(JSON.stringify({ tag: "SiteBundlePush", vaultId, requestId, ...bundle }));
      return next(
        `SiteBundleApplied ${requestId}`,
        (m) => m.requestId === requestId && (m.tag === "SiteBundleApplied" || m.tag === "Error"),
      );
    },
    close: () => ws.close(),
  };
}

// ---------------------------------------------------------------------------------------------
// Shared fixture: lab + daemon + Chromium + linked extension
// ---------------------------------------------------------------------------------------------

let dir, lab, daemon, browser, worker, vaultId;
const swLog = ring("extension service worker");

function dumpLogs() {
  for (const log of [swLog, daemon?.log, browser?.log]) if (log) console.error(log.dump());
}

async function live(t, fn) {
  try {
    await fn();
  } catch (e) {
    dumpLogs();
    throw e;
  }
}

const extensionStatus = () => worker.eval(`(async () => { await ready; return status(); })()`);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "sq-live-ext-"));
  lab = await startSyncLab();
  assert.ok(lab.dbscStrict?.origin && lab.rotateGrace?.origin, "the lab exposes dbscStrict and rotateGrace origins");
  assert.ok(Array.isArray(lab.chromiumTlsFlags), "the lab provides Chromium TLS flags");
  daemon = await startDaemon(dir);
  browser = await launchChrome(dir, lab.chromiumTlsFlags);
  worker = await extensionWorker(browser, swLog);

  // Register the real `sq native-host` for exactly this unpacked extension, in the
  // per-profile directory Chromium searches on Linux.
  const hosts = join(browser.profile, "NativeMessagingHosts");
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, HOST_NAME + ".json"), JSON.stringify({
    name: HOST_NAME,
    description: "Executor Browse live lab",
    path: daemon.wrapper,
    type: "stdio",
    allowed_origins: [`chrome-extension://${worker.id}/`],
  }));

  // Link exactly like setup does: a runtime message from the extension's own page, with no
  // token typed in, so the worker asks the native host for the token, port and Identities.
  const page = await openTab(browser, `chrome-extension://${worker.id}/popup.html`);
  await until("the popup page", () => page.eval(`document.readyState === "complete" && !!chrome.runtime?.id`));
  const linked = await page.eval(`chrome.runtime.sendMessage({ type: "enable" })`);
  await page.close();
  assert.equal(linked?.consented, true, "extension linked: " + JSON.stringify(linked));
  assert.equal(linked.paused, false);
  vaultId = linked.vaultId;
  const identities = await daemon.api("/vaults");
  assert.ok(identities.vaults.some((v) => v.vaultId === vaultId), `linked to the daemon's Identity ${vaultId}`);
  // The real WebSocket handshake with sq completed: Welcome populated the device summary.
  await until("the extension to connect to sq", async () => {
    const s = await extensionStatus();
    return s.summary?.p2p && !s.connecting && !s.reconnecting && !s.error;
  }, { timeout: 15_000 });
  console.error(`[live-ext] ${browser.product} (${MODE}) extension ${worker.id} linked to sq :${daemon.port} as ${vaultId}`);
  console.error(`[live-ext] launch: ${browser.binary} ${browser.flags.join(" ")}`);
});

after(async () => {
  try {
    browser?.cdp.close();
  } catch {}
  await killGroup(browser?.child);
  await (lab?.closeAll ?? lab?.close)?.call(lab);
  await killGroup(daemon?.child);
  if (dir && !KEEP) rmSync(dir, { recursive: true, force: true });
  else if (dir) console.error(`[live-ext] kept ${dir}`);
});

// ---------------------------------------------------------------------------------------------
// 1. Live chrome.webRequest.onHeadersReceived beats the cookie push debounce
// ---------------------------------------------------------------------------------------------

test("live webRequest sees the DBSC registration header and no bound cookie ever reaches sq", { timeout: 60_000 }, (t) =>
  live(t, async () => {
    const origin = new URL(lab.dbscStrict.origin).origin;
    assert.equal(new URL(origin).hostname, DBSC_SITE);
    const tab = await openTab(browser, origin + "/login?user=live-ext-user");
    await tab.loaded(origin);
    await sleep(1200);

    const state = await extensionStatus();
    const bound = state.boundSites?.find((entry) => entry.siteKey === DBSC_SITE);
    assert.ok(bound, "boundSites contains dbsc-strict.test: " + JSON.stringify(state.boundSites));
    assert.equal(bound.source, "dbsc");

    // The login really did set cookies in Chrome's jar, so a push was due.
    const jar = await worker.eval(`chrome.cookies.getAll({ domain: ${JSON.stringify(DBSC_SITE)} })`);
    assert.ok(jar.length > 0, "the lab login set cookies in Chrome");

    async function nothingSynced(when) {
      const { cookies } = await daemon.api(`/cookies?vault=${vaultId}&domain=${DBSC_SITE}&limit=2000`);
      assert.deepEqual(cookies, [], `sq holds no ${DBSC_SITE} cookies ${when}`);
      const { sites } = await daemon.api(`/sites?vault=${vaultId}`);
      assert.equal(sites.some((s) => s.siteKey === DBSC_SITE), false, `sq has no ${DBSC_SITE} bundle ${when}`);
    }
    await nothingSynced("after 1.2s");
    // Well past the 400ms cookie debounce and any follow-up flush.
    await sleep(3000);
    await nothingSynced("after 4.2s");
    const later = await extensionStatus();
    assert.ok(later.boundSites.some((e) => e.siteKey === DBSC_SITE && e.source === "dbsc"), "protection persists");
    await tab.close();
  }),
);

// ---------------------------------------------------------------------------------------------
// 2. Zero-click automatic safe restore that never interrupts typing
// ---------------------------------------------------------------------------------------------

test("a remote update waits while the user types and applies on the next ordinary navigation", { timeout: 90_000 }, (t) =>
  live(t, async () => {
    const origin = new URL(lab.rotateGrace.origin).origin;
    assert.equal(new URL(origin).hostname, ROTATE_SITE);
    const tab = await openTab(browser, origin + "/");
    await browser.cdp.send("Target.activateTarget", { targetId: tab.targetId });
    await tab.loaded(origin);

    // The extension captured the open site into sq on its own.
    const head = await until(`sq to hold a ${ROTATE_SITE} bundle`, async () => {
      const { sites } = await daemon.api(`/sites?vault=${vaultId}`);
      return sites.find((s) => s.siteKey === ROTATE_SITE);
    }, { timeout: 20_000 });
    assert.ok(head.epoch > 0);
    assert.notEqual(await tab.eval(`localStorage.getItem("sync_draft")`), REMOTE_DRAFT);

    // The user is actively editing the page.
    await click(tab, "#compose-input");
    assert.equal(await tab.eval(`document.activeElement?.id`), "compose-input");
    await type(tab, TYPED);
    assert.equal(await tab.eval(`document.querySelector("#compose-input").value`), TYPED);
    const marker = randomUUID();
    const before = await tab.eval(`(window.__sqLiveMarker = ${JSON.stringify(marker)}, performance.timeOrigin)`);
    const navigations = [];
    const stopWatching = browser.cdp.on((msg) => {
      if (msg.sessionId === tab.sessionId && msg.method === "Page.frameNavigated" && !msg.params.frame.parentId)
        navigations.push(msg.params.frame.url);
    });

    // Another device publishes a newer version of the site, on top of the current head.
    const peer = await peerClient(daemon, vaultId);
    let applied;
    try {
      for (let attempt = 0; attempt < 3 && !applied?.applied; attempt++) {
        const view = await daemon.api(`/sites/${ROTATE_SITE}?vault=${vaultId}`);
        const origins = view.origins.some((o) => o.origin === origin)
          ? view.origins.map((o) =>
            o.origin === origin ? { ...o, localStorage: { ...o.localStorage, sync_draft: REMOTE_DRAFT } } : o)
          : [...view.origins, { origin, localStorage: { sync_draft: REMOTE_DRAFT }, indexedDb: [], opfs: [], opfsComplete: true }];
        applied = await peer.push({
          siteKey: ROTATE_SITE,
          baseEpoch: view.epoch,
          baseNodeId: view.nodeId,
          cookies: view.cookies,
          origins,
          opfsManifests: view.opfsManifests || [],
        });
        assert.equal(applied.tag, "SiteBundleApplied", JSON.stringify(applied));
      }
    } finally {
      peer.close();
    }
    assert.equal(applied.applied, true, "sq accepted the other device's version: " + JSON.stringify(applied));
    const remote = await daemon.api(`/sites/${ROTATE_SITE}?vault=${vaultId}`);
    assert.equal(remote.origins.find((o) => o.origin === origin)?.localStorage?.sync_draft, REMOTE_DRAFT);

    // The extension received it and holds it for this origin instead of touching the page.
    await until("the extension to stage the remote update", async () =>
      (await extensionStatus()).pendingReloadOrigins?.includes(origin), { timeout: 10_000 });
    await sleep(2500);

    assert.deepEqual(navigations, [], "the edited tab was not reloaded or navigated");
    assert.equal(await tab.eval(`window.__sqLiveMarker`), marker, "same document");
    assert.equal(await tab.eval(`performance.timeOrigin`), before, "same document");
    assert.equal(await tab.eval(`document.querySelector("#compose-input").value`), TYPED, "typing survived");
    assert.notEqual(await tab.eval(`localStorage.getItem("sync_draft")`), REMOTE_DRAFT, "no live write under the user");
    stopWatching();

    // An ordinary navigation, with no popup and no "Reload tab" click, applies the update.
    await tab.send("Page.navigate", { url: origin + "/", transitionType: "typed" });
    try {
      await until(`sync_draft from the other device on ${origin}`, async () =>
        (await tab.eval(`location.origin === ${JSON.stringify(origin)} && localStorage.getItem("sync_draft")`)) === REMOTE_DRAFT,
        { timeout: 20_000, every: 200 });
    } catch (e) {
      const { pendingReloadOrigins, failedRestores, error, recoveryOrigin } = await extensionStatus();
      e.message += "\nextension: " + JSON.stringify({ pendingReloadOrigins, failedRestores, error, recoveryOrigin });
      throw e;
    }

    const state = await extensionStatus();
    assert.equal(state.pendingReloadOrigins.includes(origin), false, "the update was consumed");
    assert.equal(state.failedRestores?.[origin], undefined, "the restore succeeded");
    const { targetInfos } = await browser.cdp.send("Target.getTargets");
    assert.equal(
      targetInfos.some((t) => t.url.startsWith(`chrome-extension://${worker.id}/popup.html`)),
      false,
      "no popup was involved",
    );
    await tab.close();
  }),
);
