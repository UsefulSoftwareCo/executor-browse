#!/usr/bin/env node
// Resilient sync end-to-end suite: several real `sq serve` daemons, each with its own real
// Chromium, paired over iroh on loopback, against the TLS sync lab (`./server.mjs`) and the TCP
// fault proxy (`./fault-proxy.mjs`).
//
//   node tests/sync-lab/e2e-resilient-sync.mjs
//
// Environment:
//   SQ_BIN               sq binary (default <rift>/target/debug/sq)
//   SQUISHY_CHROME       Chromium binary (default: the malleable Chromium build)
//   E2E_ONLY             comma-separated scenario numbers to run, e.g. "1,5"
//   E2E_ARTIFACTS        directory for daemon logs and summary.json (default: a new tmp dir)
//   E2E_KEEP=1           keep daemon data directories after a passing run
//   E2E_TTL_MS           the lab's short-lived cookie TTL when its policy does not report one
//
// Scenarios:
//   1. Fresh desktop first open after the laptop's lid closes (SIGKILL) mid-sync.
//   2. Strict DBSC: the host signs in through a takeover, a laptop pushes a real stale bundle over
//      iroh, the laptop sleeps, the host's bound session survives the TTL and a host restart.
//   3. Enterprise SSO redirect takeover across enterprise.test and the IdP, subdomain refresh.
//   4. Strict rotation (Jun's concern) and DBSC-required sites behind a 250 ms latency proxy.
//   5. `target: null` is a 400, and a third device catches up from device 2 while device 1 is off.
//
// stdout ends with one JSON summary. The exit code is 0 only if every assertion passed.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSyncLab } from "./server.mjs";
import { startFaultProxy } from "./fault-proxy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RIFT_ROOT = path.resolve(HERE, "../..");
const SQ = process.env.SQ_BIN || path.join(RIFT_ROOT, "target/debug/sq");
const CHROME = process.env.SQUISHY_CHROME || "/home/rhys/agent-workspace/malleable-chromium-upstream/src/out/Default/chrome";
const ONLY = new Set((process.env.E2E_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean));
const ARTIFACTS = process.env.E2E_ARTIFACTS || mkdtempSync(path.join(os.tmpdir(), "sq-resilient-sync-"));
mkdirSync(ARTIFACTS, { recursive: true });
const createdDirs = new Set();

const OUTCOMES = ["available_immediately", "site_required_verification", "browse_failed"];
/// Error codes a site uses to ask for verification rather than fail.
const VERIFICATION_CODES = ["dbsc_required", "verification_required", "new_client_verification", "step_up_required", "family_revoked"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.error(`[e2e ${new Date().toISOString().slice(11, 23)}]`, ...args);
const brief = (value, n = 400) => {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return s && s.length > n ? s.slice(0, n) + "…" : s;
};
const tryJson = (text) => {
  if (typeof text !== "string") return text ?? null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/// Polls `fn` until it returns a truthy value. Throws with the last value seen on timeout.
async function waitFor(what, fn, { timeout = 30_000, interval = 250 } = {}) {
  const deadline = Date.now() + timeout;
  let last, lastError;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeout} ms waiting for ${what}; last=${brief(last)}${lastError ? `; error=${lastError.message}` : ""}`);
    }
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------------------------
// Process ownership: every daemon runs in its own process group (detached), and its Chromium is
// its child in that group. Strays are found only by this run's unique data directories.
// ---------------------------------------------------------------------------------------------

const daemons = new Set();

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/// Processes whose command line names `dir` (Chromium's `--user-data-dir` lives under it).
function processesUsing(dir) {
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (cmdline.includes(dir)) pids.push(Number(entry));
    } catch {}
  }
  return pids;
}

function killStrays(dir) {
  for (const pid of processesUsing(dir)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

class Daemon {
  constructor(name, { dbsc = false, dataDir } = {}) {
    this.name = name;
    this.dbsc = dbsc;
    if (dataDir) {
      this.dataDir = dataDir;
    } else {
      this.dataDir = mkdtempSync(path.join(ARTIFACTS, `${name}-`));
      createdDirs.add(this.dataDir);
    }
    this.logPath = path.join(ARTIFACTS, `${name}.log`);
    this.child = null;
    this.port = null;
    this.nodeId = null;
    this.starts = 0;
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  token() {
    return readFileSync(path.join(this.dataDir, "local.token"), "utf8").trim();
  }

  async start(lab) {
    this.starts++;
    const env = {
      ...process.env,
      SQUISHY_P2P_LOOPBACK: "1",
      TOKIO_WORKER_THREADS: "2",
      SQUISHY_CHROME: CHROME,
      SQUISHY_CHROME_NO_SANDBOX: "1",
      SQUISHY_CHROME_EXTRA_ARGS: lab.chromiumTlsFlags.join(" "),
    };
    delete env.SQ_PORT;
    delete env.SQ_TOKEN;
    delete env.SQ_DATA_DIR;
    if (this.dbsc) env.SQUISHY_DBSC_SOFTWARE_KEYS = "1";
    else delete env.SQUISHY_DBSC_SOFTWARE_KEYS;
    const out = createWriteStream(this.logPath, { flags: "a" });
    out.write(`\n===== start #${this.starts} ${new Date().toISOString()} =====\n`);
    const child = spawn(SQ, ["serve", "--port", "0", "--data-dir", this.dataDir, "--name", this.name, "--lazy-browser"], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    daemons.add(this);
    child.stderr.pipe(out, { end: false });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      out.write(chunk);
    });
    const ready = await Promise.race([
      waitFor(`${this.name} to print its address`, () => {
        const port = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
        const node = stdout.match(/node (\S+)/)?.[1];
        return port && node ? { port: Number(port), node } : null;
      }, { timeout: 30_000, interval: 50 }),
      this.exited.then(({ code, signal }) => {
        throw new Error(`${this.name} exited during startup (${code ?? signal}); see ${this.logPath}`);
      }),
    ]);
    this.port = ready.port;
    this.nodeId = ready.node;
    await waitFor(`${this.name} health`, async () => (await this.api("GET", "/v1/health", undefined, { auth: false })).status === 200, { timeout: 15_000 });
    log(`${this.name} up on ${this.port} (node ${this.nodeId.slice(0, 12)}…, dbsc keys ${this.dbsc ? "on" : "off"})`);
    return this;
  }

  /// Sudden power loss: the whole process group, daemon and Chromium, at once.
  async kill() {
    if (!this.child) return;
    const pgid = this.child.pid;
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
    await this.exited;
    await waitFor(`${this.name} group to die`, () => !groupAlive(pgid), { timeout: 10_000, interval: 50 }).catch(() => {});
    killStrays(this.dataDir);
    this.child = null;
    log(`${this.name} killed (SIGKILL)`);
  }

  /// A clean shutdown that lets Chromium flush its profile, then reaps anything left.
  async stop() {
    if (!this.child) return;
    const pgid = this.child.pid;
    try {
      process.kill(pgid, "SIGTERM");
    } catch {}
    const exited = await Promise.race([this.exited.then(() => true), sleep(20_000).then(() => false)]);
    if (exited) await waitFor(`${this.name} Chromium to exit`, () => !groupAlive(pgid), { timeout: 10_000, interval: 100 }).catch(() => {});
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
    if (!exited) await this.exited;
    killStrays(this.dataDir);
    this.child = null;
    log(`${this.name} stopped`);
  }

  async api(method, route, body, { auth = true, token, timeout = 60_000, headers = {} } = {}) {
    const started = Date.now();
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeout) };
    if (auth) init.headers.Authorization = `Bearer ${token ?? this.token()}`;
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(this.base + route, init);
    const text = await resp.text();
    return { status: resp.status, ok: resp.ok, text, body: tryJson(text), ms: Date.now() - started };
  }

  async ok(method, route, body, opts) {
    const r = await this.api(method, route, body, opts);
    if (!r.ok) throw new Error(`${this.name} ${method} ${route} -> ${r.status}: ${brief(r.text)}`);
    return r.body;
  }

  tool(name, args, opts) {
    return this.api("POST", `/v1/tools/${name}`, args, opts);
  }

  async okTool(name, args, opts) {
    const r = await this.tool(name, args, opts);
    if (!r.ok) throw new Error(`${this.name} ${name} -> ${r.status}: ${brief(r.text)}`);
    return r.body;
  }

  status() {
    return this.ok("GET", "/v1/status");
  }

  async defaultVault() {
    const status = await this.status();
    const vaults = status.vaults || [];
    const v = vaults.find((x) => x.isDefault || x.default) || vaults.find((x) => x.vaultId === "personal") || vaults[0];
    if (!v) throw new Error(`${this.name} reports no identity`);
    return v.vaultId;
  }

  async peers() {
    return ((await this.ok("GET", "/v1/peers")).peers || []).filter((p) => !p.revoked);
  }

  async cookies(domain) {
    return (await this.ok("GET", `/v1/cookies?domain=${encodeURIComponent(domain)}&values=true`)).cookies || [];
  }

  async site(siteKey) {
    const r = await this.api("GET", `/v1/sites/${encodeURIComponent(siteKey)}`);
    if (r.status === 404) return { epoch: 0, nodeId: "", cookies: [], origins: [], opfsManifests: [] };
    if (!r.ok) throw new Error(`${this.name} GET /v1/sites/${siteKey} -> ${r.status}: ${brief(r.text)}`);
    return r.body;
  }

  async protectedSites() {
    const body = await this.ok("GET", "/v1/dbsc/sites");
    return (body.sites || []).map((s) => (typeof s === "string" ? s : s.siteKey));
  }
}

async function shutdownAll() {
  await Promise.all([...daemons].map((d) => d.kill().catch(() => {})));
}

// ---------------------------------------------------------------------------------------------
// Pairing, client-protocol pushes and lab HTTP.
// ---------------------------------------------------------------------------------------------

async function expectPeer(d, name, connected, timeout = 30_000) {
  return waitFor(`${d.name} to see ${name} ${connected ? "connected" : "disconnected"}`, async () => {
    const peers = await d.peers();
    return peers.some((p) => p.name === name && Boolean(p.connected) === connected);
  }, { timeout });
}

/// `joiner` redeems a code `host` minted, then both see each other online over iroh.
async function pair(host, joiner) {
  const ticket = await host.ok("POST", "/v1/hosting/pair", {});
  if (!String(ticket.code || "").startsWith("sq-pair:")) throw new Error(`unexpected pair code ${brief(ticket)}`);
  await joiner.ok("POST", "/v1/hosting/connect", { code: ticket.code });
  await expectPeer(host, joiner.name, true);
  await expectPeer(joiner, host.name, true);
}

/// Pushes a whole-site bundle the way the extension does, over `/v1/client/ws`, on the current
/// head. The daemon stores it and sends it to paired devices over iroh.
async function clientPush(d, siteKey, cookies, { origins } = {}) {
  const vaultId = await d.defaultVault();
  const head = await d.site(siteKey);
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/v1/client/ws?token=${encodeURIComponent(d.token())}`);
  const inbox = [];
  const waiters = [];
  ws.addEventListener("message", (event) => {
    const msg = tryJson(String(event.data));
    if (!msg) return;
    inbox.push(msg);
    for (const w of [...waiters]) w();
  });
  const until = (tag, timeout = 20_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${d.name} client ws: no ${tag}; saw ${brief(inbox.map((m) => m.tag))}`)), timeout);
      const check = () => {
        const fatal = inbox.find((m) => m.tag === "Error");
        if (fatal) {
          clearTimeout(timer);
          return reject(new Error(`${d.name} client ws error ${brief(fatal)}`));
        }
        const found = inbox.find((m) => m.tag === tag);
        if (found) {
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(check), 1);
          resolve(found);
        }
      };
      waiters.push(check);
      check();
    });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error(`${d.name} client ws failed to open`)), { once: true });
  });
  try {
    ws.send(JSON.stringify({
      tag: "Hello",
      protocolVersion: 1,
      clientId: `e2e-${d.name}-${crypto.randomUUID()}`,
      clientKind: "extension",
      deviceName: `${d.name} browser`,
      capabilities: ["site-bundles", "bookmarks", "history", "flush", "apply-bundle"],
      vaultBindings: [{ contextId: "default", vaultId }],
    }));
    await until("Welcome");
    const requestId = `push-${crypto.randomUUID()}`;
    ws.send(JSON.stringify({
      tag: "SiteBundlePush",
      requestId,
      vaultId,
      siteKey,
      baseEpoch: head.epoch || 0,
      baseNodeId: head.nodeId || "",
      cookies,
      origins: origins ?? head.origins ?? [],
      opfsManifests: head.opfsManifests ?? [],
    }));
    const applied = await until("SiteBundleApplied");
    if (!applied.applied) throw new Error(`${d.name} did not apply the push: ${brief(applied)}`);
    return applied;
  } finally {
    ws.close();
  }
}

function spkiDigests(raw) {
  const der = new crypto.X509Certificate(raw).publicKey.export({ type: "spki", format: "der" });
  const digest = crypto.createHash("sha256").update(der).digest();
  return [digest.toString("base64"), digest.toString("hex")];
}

/// One HTTPS request to a lab host. `connectPort` may be the fault proxy. The certificate must
/// carry the lab's pinned SPKI: the same pin Chromium trusts.
function labHttps(lab, { url, method = "GET", cookie, body, connectPort, timeout = 20_000 }) {
  const u = new URL(url);
  const port = connectPort ?? Number(u.port || 443);
  return new Promise((resolve, reject) => {
    const headers = { Host: u.host, Accept: "application/json, text/html" };
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = https.request({
      host: "127.0.0.1",
      port,
      servername: u.hostname,
      method,
      path: u.pathname + u.search,
      headers,
      timeout,
      rejectUnauthorized: false,
      agent: false,
    }, (res) => {
      const pinned = res.socket.getPeerCertificate(true);
      if (lab.spkiSha256 && pinned?.raw && !spkiDigests(pinned.raw).includes(lab.spkiSha256)) {
        res.destroy();
        return reject(new Error(`${u.hostname} presented a certificate outside the lab pin`));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const setCookie = res.headers["set-cookie"] || [];
        resolve({ status: res.statusCode, headers: res.headers, setCookie, text, json: tryJson(text) });
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${method} ${url} timed out`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/// GET/POST a lab control URL (`auditUrl`, `policyUrl`), plain HTTP or pinned HTTPS.
async function labControl(lab, url, { method = "GET", body } = {}) {
  const u = new URL(url);
  if (u.protocol === "https:") {
    const r = await labHttps(lab, { url, method, body });
    return { status: r.status, body: r.json, text: r.text };
  }
  const init = { method, signal: AbortSignal.timeout(15_000), headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(url, init);
  const text = await resp.text();
  return { status: resp.status, body: tryJson(text), text };
}

async function auditTail(lab, url, n = 30) {
  if (!url) return null;
  try {
    const r = await labControl(lab, url);
    const entries = Array.isArray(r.body) ? r.body : r.body?.events || r.body?.entries || r.body?.audit || r.body;
    return Array.isArray(entries) ? entries.slice(-n) : entries;
  } catch (err) {
    return { error: err.message };
  }
}

/// A cookie jar from Set-Cookie headers: name -> value (Max-Age=0 or an empty value deletes).
function mergeJar(jar, setCookies) {
  const next = new Map(jar);
  for (const line of setCookies) {
    const [pair, ...attrs] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some((a) => /^\s*max-age\s*=\s*(0|-)/i.test(a)) || attrs.some((a) => {
      const m = a.match(/^\s*expires\s*=\s*(.*)$/i);
      return m && Date.parse(m[1]) < Date.now();
    });
    if (expired || value === "") next.delete(name);
    else next.set(name, value);
  }
  return next;
}
const jarHeader = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

/// The site's verdict, from a `browser_fetch` result or a direct response.
function siteVerdict(result) {
  const status = result?.status ?? 0;
  const body = typeof result?.body === "string" ? tryJson(result.body) : result?.json ?? result?.body ?? null;
  const text = typeof result?.body === "string" ? result.body : result?.text || JSON.stringify(body || {});
  const code = body?.error?.code || body?.code || body?.error || VERIFICATION_CODES.find((c) => text.includes(c)) || null;
  return { status, body, code: typeof code === "string" ? code : null, text };
}

function classify(verdict) {
  if (verdict.status >= 200 && verdict.status < 300 && verdict.body?.user) return "available_immediately";
  if ([401, 403, 409, 412, 428].includes(verdict.status) && verdict.code && VERIFICATION_CODES.includes(verdict.code)) {
    return "site_required_verification";
  }
  return "browse_failed";
}

const hostOf = (origin) => new URL(origin).hostname;
/// The registrable site for a `.test` host, matching sq's `site_key` for single-label TLDs.
const siteKeyOf = (host) => host.split(".").slice(-2).join(".");
const withPort = (origin, port) => {
  const u = new URL(origin);
  u.port = String(port);
  return u.origin;
};

/// The site's short-lived cookie TTL (ms) as its policy or audit reports it, else E2E_TTL_MS, else 3 s.
async function ttlMs(lab, site) {
  for (const url of [site?.policyUrl, site?.auditUrl].filter(Boolean)) {
    try {
      const r = await labControl(lab, url);
      if (r.status !== 200) continue;
      const p = r.body?.policy || r.body || {};
      if (Number.isFinite(p.ttlMs)) return p.ttlMs;
      for (const key of ["ttlSeconds", "cookieTtlSeconds", "boundCookieTtlSeconds"]) {
        if (Number.isFinite(p[key])) return p[key] * 1000;
      }
    } catch {}
  }
  return Number(process.env.E2E_TTL_MS) || 3_000;
}

/// `browser_fetch` and the parsed site response.
async function siteFetch(d, url, via, extra = {}) {
  const r = await d.tool("browser_fetch", { url, via, ...extra }, { timeout: 90_000 });
  const verdict = r.ok ? siteVerdict(r.body) : { status: 0, body: null, code: null, text: r.text };
  return { http: r.status, result: r.body, routedVia: r.body?.via ?? null, verdict, raw: r };
}

// ---------------------------------------------------------------------------------------------
// Scenario bookkeeping.
// ---------------------------------------------------------------------------------------------

class Scenario {
  constructor(id, name) {
    Object.assign(this, { id, name, passed: false, outcome: "browse_failed", outcomes: {}, assertions: [], observations: {}, error: null });
    this.started = Date.now();
  }

  check(name, ok, detail) {
    this.assertions.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
    log(`  [${this.id}] ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` — ${brief(detail, 600)}`}`);
    if (!ok) throw new Error(`Assertion failed: ${name}`);
  }

  observe(key, value) {
    this.observations[key] = value;
  }

  toJSON() {
    const { started, ...rest } = this;
    return { ...rest, seconds: Math.round((Date.now() - started) / 100) / 10 };
  }
}

const scenarios = [];
async function run(id, name, body) {
  if (ONLY.size && !ONLY.has(String(id))) return;
  const sc = new Scenario(id, name);
  scenarios.push(sc);
  log(`Scenario ${id}: ${name}`);
  try {
    await body(sc);
    sc.passed = sc.assertions.every((a) => a.ok) && OUTCOMES.includes(sc.outcome);
  } catch (err) {
    sc.error = err.stack || String(err);
    sc.passed = false;
    sc.outcome = "browse_failed";
    log(`  [${id}] error: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Scenarios.
// ---------------------------------------------------------------------------------------------

/// Logs `origin` into a tab via `/login?user=`, then returns the tab id.
async function browserLogin(d, origin, user, { path: landing = "/" } = {}) {
  const opened = await d.okTool("browser_open_tab", { url: `${origin}/login?user=${encodeURIComponent(user)}`, target: "headless" }, { timeout: 90_000 });
  const tabId = opened.tabId;
  if (!tabId) throw new Error(`${d.name} browser_open_tab returned no tabId: ${brief(opened)}`);
  if (landing) await d.okTool("browser_open_tab", { url: origin + landing, tabId, target: "headless" }, { timeout: 60_000 });
  return tabId;
}

const PAGE_STATE = `(async () => {
  let me = null;
  try {
    const r = await fetch('/api/me', { credentials: 'include', cache: 'no-store' });
    me = { status: r.status, body: await r.text() };
  } catch (e) { me = { error: String(e) }; }
  let draft = null;
  try { draft = localStorage.getItem('sync_draft'); } catch {}
  let app = null;
  try { app = window.__app === undefined ? null : JSON.parse(JSON.stringify(window.__app)); } catch {}
  return JSON.stringify({ href: location.href, app, me, draft, cookie: document.cookie });
})()`;

async function pageState(d, tabId) {
  const r = await d.okTool("browser_eval", { tabId, expression: PAGE_STATE, target: "headless" });
  const state = tryJson(r.value) || {};
  state.meJson = tryJson(state.me?.body);
  return state;
}

async function scenario1(lab, sc) {
  const grace = lab.rotateGrace.origin;
  const host = hostOf(grace);
  // Ordinary everyday non-DBSC session TTL so the cookie does not expire before desktop opens.
  await labControl(lab, lab.rotateGrace.policyUrl, { method: "POST", body: { ttlSeconds: 60 } });
  const laptop = await new Daemon("s1-laptop").start(lab);
  const desktop = await new Daemon("s1-desktop").start(lab);
  try {
    await pair(laptop, desktop);
    sc.check("laptop and desktop paired over iroh", true);
    sc.check("desktop starts with no cookies for the site", (await desktop.cookies(host)).length === 0);

    const tabId = await browserLogin(laptop, grace, "everyday-alice");
    const before = await pageState(laptop, tabId);
    sc.check("laptop's real Chromium is signed in as everyday-alice", before.meJson?.user === "everyday-alice" || before.app?.user === "everyday-alice", before);
    // `browser_eval` syncs Chromium's cookies back to the store, which sends them over iroh.
    await laptop.okTool("browser_eval", {
      tabId,
      target: "headless",
      expression: `localStorage.setItem("sync_draft", "draft-before-lid-close-42"); localStorage.getItem("sync_draft")`,
    });
    await waitFor("laptop to commit the sign-in cookies", async () => (await laptop.cookies(host)).length > 0, { timeout: 20_000 });
    // The laptop may rotate while this waits, so compare with its jar as it is now.
    const delivered = await waitFor("desktop to receive the laptop's cookies over iroh", async () => {
      const [mine, got] = await Promise.all([laptop.cookies(host), desktop.cookies(host)]);
      return mine.length && mine.every((c) => got.some((g) => g.name === c.name && g.value === c.value)) ? { mine, got } : null;
    }, { timeout: 30_000 });
    sc.observe("deliveredCookieNames", delivered.got.map((c) => c.name));
    sc.check("desktop holds the laptop's live cookies before the lid closes", delivered.got.length >= delivered.mine.length);

    // Lid close: no flush, no goodbye. Do not wait for QUIC idle timeout before the desktop opens.
    await laptop.kill();
    await sleep(250);
    sc.check("laptop is dead", !laptop.child);

    // Desktop: first open, no sync or reload anywhere.
    const opened = await desktop.okTool("browser_open_tab", { url: grace + "/", target: "headless" }, { timeout: 90_000 });
    const after = await pageState(desktop, opened.tabId);
    sc.observe("desktopFirstOpen", { href: after.href, app: after.app, me: after.me, hydrated: opened.hydrated ?? null });
    const user = after.app?.user ?? after.meJson?.user;
    sc.check("desktop's first open lands signed in as everyday-alice with the laptop dead", user === "everyday-alice", after);
    sc.check("desktop /api/me answers 200", after.me?.status === 200, after.me);
    // Browser-local storage from a headless laptop is not part of cookie sync-back; report it.
    sc.observe("draftCarried", after.draft === "draft-before-lid-close-42");
    sc.observe("audit", await auditTail(lab, lab.rotateGrace.auditUrl));
    sc.outcome = "available_immediately";
  } finally {
    await laptop.kill();
    await desktop.stop();
  }
}

/// A live-view socket after its first (auth) message.
async function openViewer(d, takeoverId, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/v1/takeover/${takeoverId}/ws`);
  const messages = [];
  const closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve(e.code)));
  ws.addEventListener("message", (e) => {
    const msg = tryJson(String(e.data));
    if (msg) messages.push(msg);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("live-view socket failed to open")), { once: true });
  });
  ws.send(JSON.stringify({ type: "auth", token }));
  const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => "timeout")]);
  return { ws, messages, closed, within };
}

/// Drives `POST /v1/takeover/start` through finish and checks every guard on the way.
async function takeover(sc, d, url, label) {
  const started = await d.ok("POST", "/v1/takeover/start", { url });
  const live = new URL(started.liveUrl);
  const viewPath = `/v1/takeover/${started.takeoverId}`;
  sc.check(`${label}: liveUrl carries the token only in its #fragment`,
    live.hash === `#${started.token}` && !live.search.includes(started.token) && !live.pathname.includes(started.token), started.liveUrl);

  const page = await fetch(live.origin + live.pathname, { signal: AbortSignal.timeout(10_000) });
  const html = await page.text();
  sc.check(`${label}: live page serves without credentials and without the token`, page.status === 200 && !html.includes(started.token), page.status);

  const locked = await d.tool("browser_list_tabs", { target: "headless" }, { timeout: 15_000 });
  sc.check(`${label}: agents get 423 while the sign-in holds the identity`, locked.status === 423, `${locked.status} ${brief(locked.text)}`);
  const lockedEval = await d.tool("browser_eval", { tabId: started.tabId, expression: "document.title", target: "headless" }, { timeout: 15_000 });
  sc.check(`${label}: agents cannot drive the sign-in tab (423)`, lockedEval.status === 423, lockedEval.status);

  const bad = await openViewer(d, started.takeoverId, "sq_takeover_not-the-token");
  const badCode = await bad.within(bad.closed, 10_000);
  sc.check(`${label}: live-view socket rejects a wrong token (4401)`, badCode === 4401, badCode);
  const viewer = await openViewer(d, started.takeoverId, started.token);
  await waitFor(`${label} screencast frames`, () => viewer.messages.some((m) => m.type === "frame"), { timeout: 15_000, interval: 100 })
    .catch(() => null);
  sc.check(`${label}: live-view socket streams frames after a valid auth message`, viewer.messages.some((m) => m.type === "frame"), viewer.messages.map((m) => m.type));

  const finishPath = `${viewPath}/finish`;
  const queryToken = await d.api("POST", `${finishPath}?token=${encodeURIComponent(started.token)}`, {}, { auth: false });
  sc.check(`${label}: a takeover token in ?token= opens nothing (401)`, queryToken.status === 401, queryToken.status);
  const noToken = await d.api("POST", finishPath, {}, { auth: false });
  sc.check(`${label}: finish without X-Takeover-Token is 401`, noToken.status === 401, noToken.status);
  const wrong = await d.api("POST", finishPath, {}, { auth: false, headers: { "X-Takeover-Token": "sq_takeover_wrong" } });
  sc.check(`${label}: finish with a wrong X-Takeover-Token is 401`, wrong.status === 401, wrong.status);
  // The page loaded (start waits for it); give Chromium's DBSC registration time to land.
  await sleep(2_000);
  const finished = await d.api("POST", finishPath, {}, { auth: false, headers: { "X-Takeover-Token": started.token } });
  sc.check(`${label}: finish with X-Takeover-Token succeeds`, finished.status === 200 && finished.body?.ok === true, finished.text);
  const endedCode = await viewer.within(viewer.closed, 10_000);
  sc.check(`${label}: the open viewer is told the sign-in ended (4404)`, endedCode === 4404, endedCode);
  const again = await d.api("POST", finishPath, {}, { auth: false, headers: { "X-Takeover-Token": started.token } });
  sc.check(`${label}: a finished takeover is 404`, again.status === 404, again.status);
  const gone = await fetch(live.origin + live.pathname, { signal: AbortSignal.timeout(10_000) });
  sc.check(`${label}: its live page is 404 after finish`, gone.status === 404, gone.status);
  const unlocked = await d.tool("browser_list_tabs", { target: "headless" });
  sc.check(`${label}: agents are unlocked after finish`, unlocked.ok, unlocked.status);
  return { started, finished: finished.body };
}

/// Polls `/api/me` through Chromium until the site reports a registered DBSC session.
async function boundSession(d, url, user, label) {
  return waitFor(`${label} DBSC registration`, async () => {
    const f = await siteFetch(d, url, "browser");
    const b = f.verdict.body;
    return f.verdict.status === 200 && b?.user === user && b?.dbscRegistered === true && b?.keyThumbprint ? b : null;
  }, { timeout: 45_000, interval: 1_000 });
}

async function scenario2(lab, sc, ctx) {
  const strict = lab.dbscStrict.origin;
  const host = hostOf(strict);
  const siteKey = siteKeyOf(host);
  const me = `${strict}/api/me`;
  const ttl = await ttlMs(lab, lab.dbscStrict);
  sc.observe("ttlMs", ttl);
  const hostSq = await new Daemon("s2-host", { dbsc: true }).start(lab);
  ctx.host = hostSq;
  const laptop = await new Daemon("s2-laptop").start(lab);
  try {
    const status = await hostSq.status();
    sc.observe("hostDbsc", status.dbsc);
    sc.check("host reports DBSC support (software test keys)", status.dbsc?.supported === true && status.dbsc?.tier !== "unsupported", status.dbsc);
    await pair(hostSq, laptop);
    sc.check("host and laptop paired over iroh", true);

    const t = await takeover(sc, hostSq, `${strict}/login?user=host-owner`, "dbsc-strict takeover");
    const protectedNow = await hostSq.protectedSites();
    sc.check(`host protects ${siteKey} after the takeover`, protectedNow.includes(siteKey), { protectedNow, finish: t.finished });

    const baseline = await boundSession(hostSq, me, "host-owner", "host");
    sc.observe("baseline", baseline);
    sc.check("host session is DBSC-registered with a key thumbprint", baseline.dbscRegistered === true && Boolean(baseline.keyThumbprint), baseline);

    // The laptop's real Chromium signs in on its own, then carries a stale-generation cookie.
    let stalePath = "laptop-browser-sync-back";
    try {
      await browserLogin(laptop, strict, "stale-laptop");
    } catch (err) {
      sc.observe("laptopLoginError", err.message);
    }
    // A laptop that saw DBSC headers protects the site and never exports it; this laptop is the
    // stale one, so it must export.
    await laptop.api("DELETE", `/v1/dbsc/sites?site=${encodeURIComponent(siteKey)}`);
    const staleTab = (await laptop.okTool("browser_open_tab", { url: `${strict}/`, target: "headless" }, { timeout: 60_000 })).tabId;
    await laptop.okTool("browser_eval", {
      tabId: staleTab,
      target: "headless",
      expression: `document.cookie = "dbsc_auth=stale_gen0; path=/; max-age=3600; secure; samesite=lax"; document.cookie`,
    });
    const laptopHas = await waitFor("laptop to commit its dbsc-strict cookies", async () => {
      const cookies = await laptop.cookies(host);
      return cookies.length ? cookies : null;
    }, { timeout: 15_000 }).catch(() => null);
    if (!laptopHas) {
      // The laptop's Chromium jar did not export; push the same stale bundle as its extension.
      stalePath = "laptop-client-ws-site-bundle-push";
      const current = await laptop.site(siteKey);
      const cookies = (current.cookies || []).filter((c) => c.name !== "dbsc_auth");
      cookies.push({ name: "dbsc_auth", value: "stale_gen0", domain: host, path: "/", secure: true, hostOnly: true, sameSite: "lax", session: false, expirationDate: Date.now() / 1000 + 3600 });
      await clientPush(laptop, siteKey, cookies);
    }
    sc.observe("stalePushPath", stalePath);
    const laptopCookies = await laptop.cookies(host);
    const staleValues = new Set(laptopCookies.map((c) => c.value));
    sc.observe("staleCookies", laptopCookies.map((c) => ({ name: c.name, stale: c.value === "stale_gen0" })));
    sc.check("laptop's synced store holds the injected stale_gen0 sentinel", staleValues.has("stale_gen0"), laptopCookies);
    // Delivery shows up as the host's synced copy of the site, or a preserved conflicting copy.
    const arrived = await waitFor("the stale bundle to reach host over iroh", async () => {
      const cookies = await hostSq.cookies(host);
      if (cookies.some((c) => c.value === "stale_gen0")) return { via: "store", names: cookies.map((c) => c.name) };
      const conflicts = await hostSq.api("GET", "/v1/conflicts");
      return conflicts.ok && conflicts.text.includes(siteKey) && conflicts.text.includes("stale_gen0")
        ? { via: "conflict" }
        : null;
    }, { timeout: 30_000 });
    sc.observe("staleArrival", arrived);
    sc.check("laptop actually transmitted the conflicting bundle to host over iroh", Boolean(arrived), arrived);

    // Laptop asleep.
    await laptop.kill();
    await sleep(ttl + 1_500);

    const daemonFetch = await hostSq.tool("browser_fetch", { url: me, via: "daemon" });
    sc.check("via daemon is 409 for a device-bound site", daemonFetch.status === 409, `${daemonFetch.status} ${brief(daemonFetch.text)}`);
    const auto = await siteFetch(hostSq, me, "auto");
    sc.observe("afterStalePush", auto.verdict.body);
    sc.check("via auto runs in the browser", auto.http === 200 && auto.routedVia === "browser", { http: auto.http, via: auto.routedVia });
    sc.check("host still signed in as host-owner after the stale push", auto.verdict.status === 200 && auto.verdict.body?.user === "host-owner", auto.verdict);
    sc.check("session still DBSC-registered", auto.verdict.body?.dbscRegistered === true);
    sc.check("bound cookie refreshed past the TTL (refreshCount >= 1)", auto.verdict.body?.refreshCount >= 1 && auto.verdict.body.refreshCount >= (baseline.refreshCount ?? 0), auto.verdict.body);
    sc.check("same DBSC key thumbprint: the stale push did not clobber the live session", auto.verdict.body?.keyThumbprint === baseline.keyThumbprint, { before: baseline.keyThumbprint, after: auto.verdict.body?.keyThumbprint });
    const tab = (await hostSq.okTool("browser_open_tab", { url: `${strict}/`, target: "headless" })).tabId;
    const jar = await pageState(hostSq, tab);
    sc.check("host Chromium never received the laptop's stale cookie", ![...staleValues].some((v) => String(jar.cookie || "").includes(v)), jar.cookie);
    await hostSq.okTool("browser_close_tab", { tabId: tab, target: "headless" });

    // An agent token takes the same route.
    const agent = await hostSq.ok("POST", "/v1/agent-access/tokens", { name: "e2e-agent" });
    const agentFetch = await hostSq.tool("browser_fetch", { url: me }, { token: agent.token, timeout: 90_000 });
    const agentVerdict = agentFetch.ok ? siteVerdict(agentFetch.body) : null;
    sc.check("an agent token's browser_fetch also reaches host-owner via the browser",
      agentFetch.ok && agentFetch.body?.via === "browser" && agentVerdict?.body?.user === "host-owner", `${agentFetch.status} ${brief(agentFetch.text)}`);

    // Host restart on the same data dir.
    const beforeRestart = auto.verdict.body;
    await hostSq.stop();
    await hostSq.start(lab);
    await sleep(ttl + 1_500);
    const restarted = await siteFetch(hostSq, me, "auto");
    sc.observe("afterRestart", restarted.verdict.body);
    sc.check("after restart: 200 via the browser", restarted.verdict.status === 200 && restarted.routedVia === "browser", restarted.verdict);
    sc.check("after restart: still host-owner", restarted.verdict.body?.user === "host-owner");
    sc.check("after restart: same key thumbprint", restarted.verdict.body?.keyThumbprint === baseline.keyThumbprint, { before: baseline.keyThumbprint, after: restarted.verdict.body?.keyThumbprint });
    sc.check("after restart: refreshCount incremented", restarted.verdict.body?.refreshCount > beforeRestart.refreshCount, { before: beforeRestart.refreshCount, after: restarted.verdict.body?.refreshCount });
    sc.check("after restart: protection persisted", (await hostSq.protectedSites()).includes(siteKey));
    const restartDaemon = await hostSq.tool("browser_fetch", { url: me, via: "daemon" });
    sc.check("after restart: via daemon is still 409", restartDaemon.status === 409, restartDaemon.status);
    sc.observe("audit", await auditTail(lab, lab.dbscStrict.auditUrl));
    sc.outcome = classify(restarted.verdict);
    ctx.hostHealthy = true;
  } finally {
    await laptop.kill();
  }
}

async function scenario3(lab, sc, ctx) {
  const ent = lab.enterprise;
  const entHost = hostOf(ent.origin);
  const ssoHost = hostOf(ent.ssoOrigin);
  const hostSq = await dbscHost(lab, ctx, "s3-host");
  ctx.hostHealthy = false;
  const status = await hostSq.status();
  sc.check("host reports DBSC support", status.dbsc?.supported === true, status.dbsc);
  const t = await takeover(sc, hostSq, `${ent.origin}/sso-login?user=sso-bob`, "enterprise SSO takeover");
  const finishSites = (t.finished.protectedSites || []).map((s) => (typeof s === "string" ? s : s.siteKey));
  const listed = await hostSq.protectedSites();
  const all = new Set([...finishSites, ...listed, t.started.siteKey]);
  sc.observe("protected", { finish: finishSites, listed });
  const covers = (host) => [...all].some((k) => host === k || host.endsWith("." + k));
  sc.check(`protects ${entHost}`, covers(entHost), [...all]);
  sc.check(`protects the IdP ${ssoHost}`, covers(ssoHost), [...all]);
  sc.check("finish reports the IdP site it newly protected", finishSites.some((k) => ssoHost === k || ssoHost.endsWith("." + k)), finishSites);

  const subMe = `${ent.subAOrigin}/api/me`;
  const baseline = await boundSession(hostSq, subMe, "sso-bob", "enterprise");
  sc.observe("baseline", baseline);
  await sleep((await ttlMs(lab, ent)) + 1_500);
  const f = await siteFetch(hostSq, subMe, "auto");
  sc.observe("afterTtl", f.verdict.body);
  sc.check(`${hostOf(ent.subAOrigin)} fetch runs in the browser`, f.routedVia === "browser", f.routedVia);
  sc.check("subdomain /api/me is sso-bob after the TTL", f.verdict.status === 200 && f.verdict.body?.user === "sso-bob", f.verdict);
  sc.check("subdomain session refreshed through DBSC", f.verdict.body?.dbscRegistered === true && f.verdict.body?.refreshCount >= 1, f.verdict.body);
  sc.check("same key thumbprint across the refresh", f.verdict.body?.keyThumbprint === baseline.keyThumbprint);
  const daemon = await hostSq.tool("browser_fetch", { url: subMe, via: "daemon" });
  sc.check("subdomain via daemon is 409", daemon.status === 409, daemon.status);
  sc.observe("audit", await auditTail(lab, ent.auditUrl));
  sc.outcome = classify(f.verdict);
  ctx.hostHealthy = true;
}

/// The running DBSC host if the previous scenario left it healthy, else a fresh one.
async function dbscHost(lab, ctx, name) {
  if (ctx.host?.child && ctx.hostHealthy) return ctx.host;
  await ctx.host?.kill();
  ctx.host = await new Daemon(name, { dbsc: true }).start(lab);
  return ctx.host;
}

/// Traffic crossed the proxy both ways.
const carried = (stats) => stats?.connections > 0 && stats?.bytesClientToServer > 0 && stats?.bytesServerToClient > 0;

async function proxyFor(origin, latencyMs) {
  const port = Number(new URL(origin).port);
  const proxy = await startFaultProxy({ targetHost: "127.0.0.1", targetPort: port, latencyMs, jitterMs: 0 });
  proxy.setLatency(latencyMs, 0);
  return proxy;
}

async function scenario4(lab, sc, ctx) {
  const LATENCY = 250;
  let rsProxy = null;
  let wsProxy = null;
  let stock = null;
  try {
    rsProxy = await proxyFor(lab.rotateStrict.origin, LATENCY);
    wsProxy = await proxyFor(lab.workspace.origin, LATENCY);
    const rs = withPort(lab.rotateStrict.origin, rsProxy.port);
    const ws = withPort(lab.workspace.origin, wsProxy.port);
    stock = await new Daemon("s4-stock-linux").start(lab);
    // Jun's concern, reproduced directly against the site through the proxy.
    const ttl = await ttlMs(lab, lab.rotateStrict);
    const login = await labHttps(lab, { url: `${rs}/login?user=jun-rotator`, connectPort: rsProxy.port });
    let jar = mergeJar(new Map(), login.setCookie);
    sc.check("rotate-strict login sets a session through the 250 ms proxy", jar.size > 0, { status: login.status, setCookie: login.setCookie });
    const gen0 = new Map(jar);
    const t0 = Date.now();
    const first = await labHttps(lab, { url: `${rs}/api/me`, cookie: jarHeader(jar), connectPort: rsProxy.port });
    sc.check("gen0 is accepted", first.status === 200 && first.json?.user === "jun-rotator", { status: first.status, body: first.text });
    sc.check("the proxy adds its latency", Date.now() - t0 >= LATENCY, Date.now() - t0);
    jar = mergeJar(jar, first.setCookie);
    let attempt = 0;
    const rotated = await waitFor("rotate-strict to rotate the session", async () => {
      if (jarHeader(jar) !== jarHeader(gen0)) return true;
      await sleep(500);
      // Ordinary use first; once the TTL has passed, also the refresh routes a client would call.
      const paths = Date.now() - t0 > ttl ? ["/api/me", "/api/rotate", "/refresh", "/api/refresh", "/auth/refresh"] : ["/api/me"];
      const route = paths[attempt++ % paths.length];
      const r = await labHttps(lab, { url: `${rs}${route}`, method: route === "/api/me" ? "GET" : "POST", cookie: jarHeader(jar), connectPort: rsProxy.port });
      if (r.status === 404 || r.status === 405) return false;
      if (r.status >= 400) throw new Error(`rotation request ${route} failed ${r.status} ${brief(r.text)}`);
      jar = mergeJar(jar, r.setCookie);
      return jarHeader(jar) !== jarHeader(gen0);
    }, { timeout: ttl + 15_000, interval: 0 });
    sc.check("the site rotated to a new generation", rotated === true);
    const replay = await labHttps(lab, { url: `${rs}/api/me`, cookie: jarHeader(gen0), connectPort: rsProxy.port });
    const replayVerdict = siteVerdict({ status: replay.status, body: replay.text });
    sc.observe("replay", { status: replay.status, body: replay.json ?? replay.text });
    sc.check("replaying the old generation is 401 family_revoked", replay.status === 401 && replay.text.includes("family_revoked"), replayVerdict);
    const fresh = await labHttps(lab, { url: `${rs}/api/me`, cookie: jarHeader(jar), connectPort: rsProxy.port });
    sc.observe("currentGenerationAfterReplay", { status: fresh.status, body: fresh.json ?? fresh.text });
    sc.observe("familyRevokedForCurrentGeneration", fresh.status === 401);
    sc.outcomes.rotateStrictReplay = classify(replayVerdict);
    sc.observe("rotateStrictAudit", await auditTail(lab, lab.rotateStrict.auditUrl));

    // A real browser on rotate-strict through the same proxy.
    const hostSq = await dbscHost(lab, ctx, "s4-host");
    await browserLogin(hostSq, rs, "jun-browser");
    const rsBrowser = await siteFetch(hostSq, `${rs}/api/me`, "browser");
    sc.check("host Chromium signs in to rotate-strict through the proxy", rsBrowser.verdict.status === 200 && rsBrowser.verdict.body?.user === "jun-browser", rsBrowser.verdict);

    // workspace.test requires DBSC and verification on new clients.
    const policy = await labControl(lab, lab.workspace.policyUrl, { method: "POST", body: { requireDbsc: true, requireVerificationOnNewClient: true } });
    sc.check("workspace policy set (requireDbsc, requireVerificationOnNewClient)", policy.status >= 200 && policy.status < 300, policy);

    const hostStatus = await hostSq.status();
    sc.check("DBSC host reports supported", hostStatus.dbsc?.supported === true, hostStatus.dbsc);
    await browserLogin(hostSq, ws, "ws-dana");
    const dbscOk = await waitFor("workspace DBSC verification on the DBSC host", async () => {
      const f = await siteFetch(hostSq, `${ws}/api/me`, "browser");
      return f.verdict.status === 200 && f.verdict.body?.authMode === "dbsc_verified" ? f : null;
    }, { timeout: 45_000, interval: 1_000 });
    sc.observe("dbscHost", dbscOk.verdict.body);
    sc.check("DBSC host: workspace authMode dbsc_verified", dbscOk.verdict.body?.authMode === "dbsc_verified");
    sc.outcomes.dbscHost = classify(dbscOk.verdict);
    sc.check("DBSC host classified available_immediately", sc.outcomes.dbscHost === "available_immediately", sc.outcomes.dbscHost);

    const killed = wsProxy.killActiveConnections();
    const afterCut = await siteFetch(hostSq, `${ws}/api/me`, "browser");
    sc.observe("afterConnectionCut", { killed: killed ?? null, status: afterCut.verdict.status, authMode: afterCut.verdict.body?.authMode, user: afterCut.verdict.body?.user });
    sc.check("DBSC host recovers after the proxy cuts live connections", afterCut.verdict.status === 200 && afterCut.verdict.body?.user === "ws-dana" && afterCut.verdict.body?.authMode === "dbsc_verified", afterCut.verdict);

    const stockStatus = await stock.status();
    sc.observe("stockDbsc", stockStatus.dbsc);
    sc.check("stock Linux reports dbsc.supported === false", stockStatus.dbsc?.supported === false, stockStatus.dbsc);
    sc.check("stock Linux reports tier unsupported", stockStatus.dbsc?.tier === "unsupported", stockStatus.dbsc);
    try {
      await browserLogin(stock, ws, "ws-erin");
    } catch (err) {
      sc.observe("stockLoginError", err.message);
    }
    const stockMe = await siteFetch(stock, `${ws}/api/me`, "browser");
    sc.observe("stockHost", { status: stockMe.verdict.status, body: stockMe.verdict.body ?? stockMe.verdict.text });
    sc.check("stock Linux: workspace answers 403 dbsc_required", stockMe.verdict.status === 403 && stockMe.verdict.code === "dbsc_required", stockMe.verdict);
    sc.outcomes.stockHost = classify(stockMe.verdict);
    sc.check("stock Linux classified site_required_verification", sc.outcomes.stockHost === "site_required_verification", sc.outcomes.stockHost);

    const stats = { rotateStrict: rsProxy.stats(), workspace: wsProxy.stats() };
    sc.observe("proxyStats", stats);
    sc.check("browser traffic crossed the rotate-strict proxy", carried(stats.rotateStrict), stats.rotateStrict);
    sc.check("browser traffic crossed the workspace proxy", carried(stats.workspace), stats.workspace);
    sc.observe("workspaceAudit", await auditTail(lab, lab.workspace.auditUrl));
    sc.outcome = sc.outcomes.dbscHost;
  } finally {
    await stock?.stop();
    await rsProxy?.close();
    await wsProxy?.close();
  }
}

async function scenario5(lab, sc) {
  const d1 = await new Daemon("s5-device1").start(lab);
  const d2 = await new Daemon("s5-device2").start(lab);
  const d3 = await new Daemon("s5-device3").start(lab);
  let d4;
  const siteKey = "offline-catchup.test";
  try {
    const t0 = Date.now();
    const nullTarget = await d2.tool("browser_list_tabs", { target: null }, { timeout: 5_000 });
    sc.observe("nullTarget", { status: nullTarget.status, ms: nullTarget.ms, body: brief(nullTarget.text) });
    sc.check("browser_list_tabs { target: null } is 400", nullTarget.status === 400, `${nullTarget.status} ${brief(nullTarget.text)}`);
    sc.check("…immediately (no hang, no auto-route)", Date.now() - t0 < 5_000, Date.now() - t0);
    const status = await d2.status();
    sc.check("…and no browser was started to answer it", !(status.browsers || []).some((b) => b.running), status.browsers);
    const nullOpen = await d2.tool("browser_open_tab", { url: "https://example.test/", target: null }, { timeout: 5_000 });
    sc.check("browser_open_tab { target: null } is 400 too", nullOpen.status === 400, nullOpen.status);

    await pair(d2, d1);
    await pair(d2, d3);
    sc.check("device 1 and device 3 paired with device 2", true);

    // Device 3 goes offline (reconnecting later); device 1 writes, device 2 receives.
    await d3.stop();
    const cookie = { name: "offline_note", value: "written-by-device1", domain: siteKey, path: "/", secure: true, hostOnly: true, sameSite: "lax", session: false, expirationDate: Date.now() / 1000 + 3600 };
    await clientPush(d1, siteKey, [cookie]);
    await waitFor("device 2 to receive device 1's write", async () => (await d2.cookies(siteKey)).some((c) => c.value === cookie.value), { timeout: 30_000 });
    sc.check("device 2 holds device 1's write", true);
    await d1.kill();
    await expectPeer(d2, d1.name, false, 30_000).catch(() => {});

    // Device 3 reconnects with device 1 offline.
    await d3.start(lab);
    const caught = await waitFor("device 3 to catch up from device 2", async () => (await d3.cookies(siteKey)).find((c) => c.value === cookie.value), { timeout: 45_000 });
    sc.check("reconnecting device 3 caught up from device 2 while device 1 is offline", Boolean(caught), caught);
    const d3Peers = await d3.peers();
    sc.observe("device3Peers", d3Peers.map((p) => ({ name: p.name, connected: p.connected })));
    sc.check("device 1 is offline for device 3's catch-up", !d3Peers.some((p) => p.name === d1.name && p.connected));

    // A brand new device joins device 2 with device 1 still offline.
    d4 = await new Daemon("s5-device4").start(lab);
    await pair(d2, d4);
    const joined = await waitFor("joining device 4 to catch up from device 2", async () => (await d4.cookies(siteKey)).find((c) => c.value === cookie.value), { timeout: 45_000 });
    sc.check("a newly joined device caught up from device 2 while device 1 is offline", Boolean(joined), joined);
    sc.outcome = "available_immediately";
  } finally {
    await d1.kill();
    await Promise.all([d2.stop(), d3.stop(), d4?.stop()]);
  }
}

// ---------------------------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------------------------

async function main() {
  for (const [what, file] of [["sq", SQ], ["Chromium", CHROME]]) {
    if (!existsSync(file)) throw new Error(`${what} not found at ${file}`);
  }
  log(`artifacts in ${ARTIFACTS}`);
  const lab = await startSyncLab();
  const ctx = {};
  let interrupted = false;
  const onSignal = async (signal) => {
    if (interrupted) return;
    interrupted = true;
    log(`${signal}: shutting down`);
    await shutdownAll();
    await lab.closeAll?.();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await run(1, "Everyday fresh-device first open + sudden lid close", (sc) => scenario1(lab, sc));
    await run(2, "Strict DBSC + real stale push over iroh + laptop asleep + host restart", (sc) => scenario2(lab, sc, ctx));
    await run(3, "Enterprise multi-domain SSO takeover + subdomain DBSC refresh", (sc) => scenario3(lab, sc, ctx));
    await run(4, "Strict rotation race + DBSC-required site behind a 250 ms fault proxy", (sc) => scenario4(lab, sc, ctx));
    await run(5, "target:null guard + 3-device offline catch-up", (sc) => scenario5(lab, sc));
  } finally {
    await shutdownAll();
    await lab.closeAll?.();
  }
  const passed = scenarios.length > 0 && scenarios.every((s) => s.passed);
  const summary = {
    passed,
    sq: SQ,
    chrome: CHROME,
    artifacts: ARTIFACTS,
    scenarios: scenarios.map((s) => s.toJSON()),
    outcomes: Object.fromEntries(scenarios.map((s) => [s.id, { outcome: s.outcome, ...s.outcomes }])),
    assertions: {
      total: scenarios.reduce((n, s) => n + s.assertions.length, 0),
      failed: scenarios.filter((s) => !s.passed).map((s) => `${s.id}: ${(s.assertions.find((a) => !a.ok)?.name ?? s.error?.split("\n")[0]) || "did not pass"}`),
    },
  };
  writeFileSync(path.join(ARTIFACTS, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (passed && !process.env.E2E_KEEP) {
    for (const dir of createdDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return passed;
}

main().then(
  (passed) => process.exit(passed ? 0 : 1),
  async (err) => {
    console.error(err.stack || err);
    await shutdownAll();
    console.log(JSON.stringify({ passed: false, error: String(err.message || err), artifacts: ARTIFACTS }, null, 2));
    process.exit(1);
  },
);
