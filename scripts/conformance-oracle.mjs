#!/usr/bin/env node
/**
 * Executor Browse Unification v1 — Black-Box Protocol & Partition Conformance Oracle
 *
 * Sole specification: docs/unification-contract.md
 * Zero external dependencies — uses only Node 24 built-ins (native fetch & WebSocket).
 *
 * Usage:
 *   node scripts/conformance-oracle.mjs --bin /path/to/sq [options]
 *
 * Options:
 *   --bin <path>         Path to `sq` binary (or SQ_BIN env var)
 *   --filter <regex>     Run only suites whose id matches regex
 *   --timeout-ms <ms>    Default async wait timeout (default: 15000)
 *   --keep-tmp           Keep temporary data directories after exit
 *   --verbose            Log wire messages and daemon output
 *   --json               Emit JSON summary report to stdout at the end
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

// ---------------------------------------------------------------------------
// CLI & Config
// ---------------------------------------------------------------------------

const { values: cli } = parseArgs({
  options: {
    bin: { type: "string" },
    filter: { type: "string" },
    "timeout-ms": { type: "string" },
    "keep-tmp": { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
});

if (cli.help) {
  console.log(`Usage: node scripts/conformance-oracle.mjs --bin /path/to/sq [options]

Options:
  --bin <path>         Path to sq binary (default: $SQ_BIN or ./target/debug/sq)
  --filter <regex>     Only run suites matching regex
  --timeout-ms <ms>    Default wait timeout in ms (default: 15000)
  --keep-tmp           Preserve temporary data dirs for debugging
  --verbose            Stream daemon logs and wire traces
  --json               Print JSON report summary at end
`);
  process.exit(0);
}

const SQ_BIN = path.resolve(
  cli.bin || process.env.SQ_BIN || path.join(process.cwd(), "target/debug/sq"),
);
const DEFAULT_TIMEOUT_MS = Number(cli["timeout-ms"] || process.env.CONFORMANCE_TIMEOUT_MS || 15000);
const VERBOSE = Boolean(cli.verbose || process.env.CONFORMANCE_VERBOSE === "1");
const KEEP_TMP = Boolean(cli["keep-tmp"] || process.env.CONFORMANCE_KEEP_TMP === "1");
const FILTER_RE = cli.filter
  ? new RegExp(cli.filter)
  : process.env.CONFORMANCE_FILTER
    ? new RegExp(process.env.CONFORMANCE_FILTER)
    : null;

const MANDATORY_CAPABILITIES = [
  "site-bundles",
  "flush",
  "apply-bundle",
  "bookmarks",
  "history",
];

const CANONICAL_MCP_TOOLS = [
  "browser_status",
  "browser_contexts",
  "browser_devices",
  "browser_open_tab",
  "browser_list_tabs",
  "browser_close_tab",
  "browser_snapshot",
  "browser_screenshot",
  "browser_eval",
  "browser_action",
  "browser_fetch",
  "browser_origins",
  "browser_conflicts",
];

// ---------------------------------------------------------------------------
// Global Resource Tracking (No Orphan Processes or Temp Dirs)
// ---------------------------------------------------------------------------

const activeDaemons = new Set();
const activeSockets = new Set();
const tempDirs = new Set();

function logVerbose(...args) {
  if (VERBOSE) {
    console.error("[oracle]", ...args);
  }
}

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `sq-oracle-${prefix}-`));
  tempDirs.add(dir);
  return dir;
}

function cleanupTempDir(dir) {
  if (KEEP_TMP) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.delete(dir);
  } catch {
    // best-effort cleanup
  }
}

async function cleanupAll() {
  for (const ws of [...activeSockets]) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  activeSockets.clear();

  await Promise.all(
    [...activeDaemons].map((d) =>
      d.stop().catch(() => {
        // ignore
      }),
    ),
  );
  activeDaemons.clear();

  if (!KEEP_TMP) {
    for (const dir of [...tempDirs]) {
      cleanupTempDir(dir);
    }
  }
}

process.on("SIGINT", async () => {
  await cleanupAll();
  process.exit(130);
});
process.on("SIGTERM", async () => {
  await cleanupAll();
  process.exit(143);
});

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function allocateEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitUntil(fn, { timeoutMs = DEFAULT_TIMEOUT_MS, intervalMs = 75, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      if (err && err.fatal) throw err;
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const detail = lastErr ? `: ${lastErr.message}` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${detail}`);
}

function checkFileMode0600(filePath, label) {
  assert.ok(fs.existsSync(filePath), `${label} must exist at ${filePath}`);
  if (process.platform !== "win32") {
    const mode = fs.statSync(filePath).mode & 0o777;
    assert.equal(
      mode,
      0o600,
      `${label} (${filePath}) must have 0600 permissions, got 0${mode.toString(8)}`,
    );
  }
}

function walkFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * Raw byte scan of every file under `dataDir` (SQLite DB, WAL/SHM, blocks/*, etc.)
 * asserting that none of the forbidden plaintext secrets appear in raw UTF-8,
 * base64, or hex encoding.
 */
function assertNoPlaintextSecretsOnDisk(dataDir, secrets, { requireSqlite = true } = {}) {
  const files = walkFiles(dataDir);
  let sqliteFound = false;
  let totalBytes = 0;
  let blockFiles = 0;

  const needles = [];
  for (const secret of secrets) {
    const raw = Buffer.from(secret, "utf8");
    const b64 = Buffer.from(raw.toString("base64"), "utf8");
    const hex = Buffer.from(raw.toString("hex"), "utf8");
    needles.push({ secret, encoding: "utf8", buf: raw });
    needles.push({ secret, encoding: "base64", buf: b64 });
    needles.push({ secret, encoding: "hex", buf: hex });
  }

  for (const filePath of files) {
    const rel = path.relative(dataDir, filePath);
    if (rel === "sync.sqlite3" || rel.startsWith("sync.sqlite3")) {
      sqliteFound = true;
    }
    if (rel.startsWith(`blocks${path.sep}`) || rel.startsWith("blocks/")) {
      blockFiles += 1;
    }
    let data;
    try {
      data = fs.readFileSync(filePath);
    } catch {
      continue;
    }
    totalBytes += data.length;
    for (const needle of needles) {
      if (data.includes(needle.buf)) {
        assert.fail(
          `Plaintext secret leak on disk! Found "${needle.secret}" (${needle.encoding}) in ${rel}`,
        );
      }
    }
  }

  if (requireSqlite) {
    assert.ok(
      sqliteFound,
      `Expected sync.sqlite3 to exist under ${dataDir} (found files: ${files.map((f) => path.relative(dataDir, f)).join(", ")})`,
    );
  }
  logVerbose(
    `disk-scan(${path.basename(dataDir)}): scanned ${files.length} files (${totalBytes} bytes, ${blockFiles} block files) — 0 leaks`,
  );
  return { filesScanned: files.length, totalBytes, blockFiles };
}

// ---------------------------------------------------------------------------
// Raw WebSocket Upgrade Probe (for exact HTTP 401 / 101 verification)
// ---------------------------------------------------------------------------

function probeWsUpgrade({ port, wsPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: wsPath,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        ...headers,
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`WS upgrade probe timed out for ${wsPath}`));
    }, 5000);

    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ upgraded: false, status: res.statusCode, headers: res.headers, body });
      });
    });

    req.on("upgrade", (res, socket) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ upgraded: true, status: res.statusCode || 101, headers: res.headers, body: "" });
    });

    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    req.end();
  });
}

// ---------------------------------------------------------------------------
// WebSocket Client Harness (Node 24 native WebSocket)
// ---------------------------------------------------------------------------

class WsClient {
  constructor(url, label = "ws") {
    this.url = url;
    this.label = label;
    this.ws = null;
    this.inbox = [];
    this.waiters = [];
    this.listeners = [];
    this.closed = false;
    this.closeInfo = null;
    this.welcome = null;
  }

  async connect(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      activeSockets.add(this);

      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`[${this.label}] WS connect timed out after ${timeoutMs}ms (${this.url})`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(this);
      });

      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        const msg = ev?.message || "WebSocket error";
        reject(new Error(`[${this.label}] WS error: ${msg}`));
      });

      ws.addEventListener("message", (ev) => {
        let parsed;
        try {
          parsed = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        } catch (err) {
          logVerbose(`[${this.label}] non-JSON WS message:`, ev.data, err.message);
          return;
        }
        logVerbose(`[${this.label}] <=`, JSON.stringify(parsed));

        // Notify reactive listeners first (e.g., FlushRequest / CommandRequest handlers).
        for (const fn of [...this.listeners]) {
          try {
            fn(parsed);
          } catch (err) {
            logVerbose(`[${this.label}] listener error:`, err);
          }
        }

        // Fulfill first matching waiter or enqueue into inbox.
        const idx = this.waiters.findIndex((w) => {
          try {
            return w.predicate(parsed);
          } catch {
            return false;
          }
        });
        if (idx !== -1) {
          const [waiter] = this.waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(parsed);
        } else {
          this.inbox.push(parsed);
        }
      });

      ws.addEventListener("close", (ev) => {
        this.closed = true;
        this.closeInfo = { code: ev.code, reason: ev.reason };
        activeSockets.delete(this);
        while (this.waiters.length > 0) {
          const waiter = this.waiters.shift();
          clearTimeout(waiter.timer);
          waiter.reject(
            new Error(
              `[${this.label}] WS closed (code=${ev.code}, reason=${ev.reason || ""}) while waiting for ${waiter.label}`,
            ),
          );
        }
      });
    });
  }

  onMessage(fn) {
    this.listeners.push(fn);
    return () => {
      const idx = this.listeners.indexOf(fn);
      if (idx !== -1) this.listeners.splice(idx, 1);
    };
  }

  send(msg) {
    assert.ok(this.ws && this.ws.readyState === WebSocket.OPEN, `[${this.label}] WS is not open`);
    const raw = JSON.stringify(msg);
    logVerbose(`[${this.label}] =>`, raw);
    this.ws.send(raw);
  }

  waitFor(predicate, { timeoutMs = DEFAULT_TIMEOUT_MS, label = "message" } = {}) {
    const idx = this.inbox.findIndex((m) => {
      try {
        return predicate(m);
      } catch {
        return false;
      }
    });
    if (idx !== -1) {
      const [msg] = this.inbox.splice(idx, 1);
      return Promise.resolve(msg);
    }
    if (this.closed) {
      return Promise.reject(new Error(`[${this.label}] WS already closed while waiting for ${label}`));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        label,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i !== -1) this.waiters.splice(i, 1);
          const recent = this.inbox.slice(-5).map((m) => m.tag || Object.keys(m)[0]).join(", ");
          reject(
            new Error(
              `[${this.label}] Timed out after ${timeoutMs}ms waiting for ${label} (buffered: [${recent}])`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  drainMatching(predicate) {
    const matched = [];
    const keep = [];
    for (const msg of this.inbox) {
      if (predicate(msg)) matched.push(msg);
      else keep.push(msg);
    }
    this.inbox = keep;
    return matched;
  }

  async hello({
    clientId,
    clientKind = "native",
    deviceName = "Oracle Test Client",
    capabilities = [...MANDATORY_CAPABILITIES],
    vaultBindings = [{ contextId: "default", vaultId: "personal" }],
  }) {
    this.send({
      tag: "Hello",
      protocolVersion: 1,
      clientId,
      clientKind,
      deviceName,
      capabilities,
      vaultBindings,
    });
    const welcome = await this.waitFor((m) => m.tag === "Welcome", {
      timeoutMs: 5000,
      label: "Welcome",
    });
    assert.equal(welcome.protocolVersion, 1, "Welcome.protocolVersion must be 1");
    assert.equal(typeof welcome.nodeId, "string", "Welcome.nodeId must be string");
    assert.ok(welcome.nodeId.length > 0, "Welcome.nodeId must be non-empty");
    assert.ok(Array.isArray(welcome.vaults), "Welcome.vaults must be an array");
    assert.ok(
      Array.isArray(welcome.acceptedCapabilities),
      "Welcome.acceptedCapabilities must be an array",
    );
    this.welcome = welcome;
    return welcome;
  }

  close() {
    activeSockets.delete(this);
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Daemon Process Harness
// ---------------------------------------------------------------------------

class DaemonHandle {
  constructor({ label, dataDir, port, extraArgs = [], env = {}, sidecarToken = null }) {
    this.label = label;
    this.dataDir = dataDir;
    this.port = port;
    this.extraArgs = extraArgs;
    this.env = env;
    this.sidecarToken = sidecarToken;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.wsBaseUrl = `ws://127.0.0.1:${port}`;
    this.child = null;
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    this.stdoutLines = [];
    this.stderrLines = [];
    this.token = sidecarToken;
    this.mcpSessionId = null;
  }

  static async spawn({
    label = "sq",
    dataDir = makeTempDir(label),
    port = null,
    name = label,
    extraArgs = [],
    env = {},
    sidecarToken = null,
  } = {}) {
    const resolvedPort = port ?? (await allocateEphemeralPort());
    const daemon = new DaemonHandle({
      label,
      dataDir,
      port: resolvedPort,
      extraArgs: [...(name ? ["--name", name] : []), ...extraArgs],
      env,
      sidecarToken,
    });
    await daemon.start();
    return daemon;
  }

  async start() {
    const args = [
      "serve",
      "--port",
      String(this.port),
      "--data-dir",
      this.dataDir,
      "--no-browser",
      ...this.extraArgs,
    ];
    logVerbose(`[${this.label}] spawning: ${SQ_BIN} ${args.join(" ")}`);

    const child = spawn(SQ_BIN, args, {
      env: { ...process.env, ...this.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = false;
    this.exitCode = null;
    this.exitSignal = null;
    activeDaemons.add(this);

    const record = (buf, store, streamName) => {
      const text = buf.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        store.push(line);
        if (store.length > 200) store.shift();
        if (VERBOSE) console.error(`[${this.label}:${streamName}] ${line}`);
      }
    };
    child.stdout.on("data", (d) => record(d, this.stdoutLines, "out"));
    child.stderr.on("data", (d) => record(d, this.stderrLines, "err"));
    child.on("exit", (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      activeDaemons.delete(this);
    });

    try {
      await waitUntil(
        async () => {
          if (this.exited) {
            const err = new Error(
              `Daemon ${this.label} exited prematurely (code=${this.exitCode}, signal=${this.exitSignal})\n${this.logsSummary()}`,
            );
            err.fatal = true;
            throw err;
          }
          try {
            const res = await fetch(`${this.baseUrl}/v1/health`);
            return res.status === 200;
          } catch {
            return false;
          }
        },
        { timeoutMs: DEFAULT_TIMEOUT_MS, intervalMs: 60, label: `${this.label} /v1/health ready` },
      );
    } catch (err) {
      if (!String(err.message).includes(`--- ${this.label} stdout ---`)) {
        err.message = `${err.message}\n${this.logsSummary()}`;
      }
      throw err;
    }

    if (!this.sidecarToken) {
      const tokenPath = path.join(this.dataDir, "local.token");
      await waitUntil(
        () => fs.existsSync(tokenPath) && fs.readFileSync(tokenPath, "utf8").trim().length > 0,
        { timeoutMs: 3000, intervalMs: 50, label: `${this.label} local.token` },
      );
      this.token = fs.readFileSync(tokenPath, "utf8").trim();
    }
  }

  logsSummary() {
    const out = this.stdoutLines.slice(-25).join("\n");
    const err = this.stderrLines.slice(-25).join("\n");
    return `--- ${this.label} stdout ---\n${out}\n--- ${this.label} stderr ---\n${err}`;
  }

  async stop() {
    if (!this.child || this.exited) {
      activeDaemons.delete(this);
      return;
    }
    const child = this.child;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    activeDaemons.delete(this);
  }

  async http(method, urlPath, { token = this.token, body = undefined, headers = {} } = {}) {
    const reqHeaders = { ...headers };
    if (token !== null && token !== undefined) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }
    let payload;
    if (body !== undefined) {
      reqHeaders["Content-Type"] = reqHeaders["Content-Type"] || "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const text = await res.text();
    let json = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    logVerbose(`[${this.label}] HTTP ${method} ${urlPath} -> ${res.status}`);
    return { status: res.status, headers: res.headers, text, json };
  }

  async mcp(method, params = {}, { token = this.token, id = crypto.randomInt(1, 1_000_000), sessionId = this.mcpSessionId } = {}) {
    const reqHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (token !== null && token !== undefined) {
      reqHeaders.Authorization = `Bearer ${token}`;
    }
    if (sessionId) {
      reqHeaders["Mcp-Session-Id"] = sessionId;
    }
    const res = await fetch(`${this.baseUrl}/mcp`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const returnedSession = res.headers.get("mcp-session-id");
    if (returnedSession) {
      this.mcpSessionId = returnedSession;
    }
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    let json = null;
    if (contentType.includes("text/event-stream")) {
      // Parse Streamable HTTP SSE frame(s) and select matching JSON-RPC id (or last valid JSON frame).
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          json = parsed;
          if (parsed.id === id) break;
        } catch {
          // ignore non-JSON SSE keepalives
        }
      }
    } else if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    logVerbose(`[${this.label}] MCP ${method} -> HTTP ${res.status}`);
    return { status: res.status, headers: res.headers, text, json };
  }

  async connectWs({ token = this.token, label = `${this.label}-ws` } = {}) {
    const qs = token !== null && token !== undefined ? `?token=${encodeURIComponent(token)}` : "";
    const client = new WsClient(`${this.wsBaseUrl}/v1/client/ws${qs}`, label);
    await client.connect();
    return client;
  }

  async listVaults() {
    const res = await this.http("GET", "/v1/vaults");
    assert.equal(res.status, 200, `GET /v1/vaults failed: ${res.status} ${res.text}`);
    const list = Array.isArray(res.json) ? res.json : res.json?.vaults;
    assert.ok(Array.isArray(list), `GET /v1/vaults must return array or { vaults: [] }, got: ${res.text}`);
    return list;
  }

  async ensureVault(vaultId, { name = vaultId[0].toUpperCase() + vaultId.slice(1), color = "#4f46e5" } = {}) {
    const existing = await this.listVaults();
    if (existing.some((v) => (v.vaultId ?? v.id) === vaultId)) {
      return existing;
    }
    const res = await this.http("POST", "/v1/vaults", {
      body: { vaultId, name, color },
    });
    assert.ok(
      res.status === 200 || res.status === 201,
      `POST /v1/vaults (${vaultId}) failed: ${res.status} ${res.text}`,
    );
    const updated = await this.listVaults();
    assert.ok(
      updated.some((v) => (v.vaultId ?? v.id) === vaultId),
      `Vault "${vaultId}" missing from GET /v1/vaults after creation`,
    );
    return updated;
  }

  async listConflicts() {
    const res = await this.http("GET", "/v1/conflicts");
    assert.equal(res.status, 200, `GET /v1/conflicts failed: ${res.status} ${res.text}`);
    const list = Array.isArray(res.json) ? res.json : res.json?.conflicts;
    assert.ok(
      Array.isArray(list),
      `GET /v1/conflicts must return array or { conflicts: [] }, got: ${res.text}`,
    );
    return list;
  }
}

// ---------------------------------------------------------------------------
// Protocol Assertion Helpers
// ---------------------------------------------------------------------------

function extractCookies(bundle) {
  return Array.isArray(bundle?.cookies) ? bundle.cookies : [];
}

function cookieValue(bundle, name) {
  const c = extractCookies(bundle).find((item) => item?.name === name);
  return c ? c.value : undefined;
}

function localStorageValue(bundle, originPrefix, key) {
  const origins = Array.isArray(bundle?.origins) ? bundle.origins : [];
  const entry = origins.find((o) => typeof o?.origin === "string" && o.origin.startsWith(originPrefix));
  if (!entry) return undefined;
  const ls = entry.localStorage ?? entry.local_storage;
  if (!ls) return undefined;
  if (Array.isArray(ls)) {
    const pair = ls.find((p) => (Array.isArray(p) ? p[0] === key : p?.key === key));
    return Array.isArray(pair) ? pair[1] : pair?.value;
  }
  return ls[key];
}

function extractMcpText(mcpRes) {
  const result = mcpRes?.json?.result;
  if (!result) return "";
  if (Array.isArray(result.content)) {
    return result.content
      .map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
      .join("\n");
  }
  if (result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return JSON.stringify(result);
}

function assertHostingStatusShape(status) {
  assert.equal(typeof status, "object", "HostingStatus must be an object");
  assert.ok(status !== null, "HostingStatus must not be null");
  assert.equal(typeof status.enabled, "boolean", "HostingStatus.enabled must be boolean");
  assert.equal(typeof status.running, "boolean", "HostingStatus.running must be boolean");
  assert.equal(typeof status.deviceId, "string", "HostingStatus.deviceId must be string");
  assert.ok(status.deviceId.length > 0, "HostingStatus.deviceId must be non-empty");
  assert.equal(
    typeof status.localBackendRunning,
    "boolean",
    "HostingStatus.localBackendRunning must be boolean",
  );
  assert.ok(
    Number.isInteger(status.mcpPort) && status.mcpPort >= 1 && status.mcpPort <= 65535,
    `HostingStatus.mcpPort must be integer 1..65535, got ${status.mcpPort}`,
  );
  assert.ok(
    Number.isInteger(status.crashes) && status.crashes >= 0,
    `HostingStatus.crashes must be non-negative integer, got ${status.crashes}`,
  );
  assert.equal(
    typeof status.transportReady,
    "boolean",
    "HostingStatus.transportReady must be boolean",
  );
  assert.equal(
    typeof status.cookieEncryptionAvailable,
    "boolean",
    "HostingStatus.cookieEncryptionAvailable must be boolean",
  );
  assert.equal(
    typeof status.pairingActive,
    "boolean",
    "HostingStatus.pairingActive must be boolean",
  );
  if (status.pairingCodeId !== undefined && status.pairingCodeId !== null) {
    assert.equal(typeof status.pairingCodeId, "string", "HostingStatus.pairingCodeId must be string");
  }
  assert.equal(
    typeof status.pairingRevision,
    "string",
    "HostingStatus.pairingRevision must be string",
  );
  assert.ok(Array.isArray(status.pairedDevices), "HostingStatus.pairedDevices must be an array");
  for (const pd of status.pairedDevices) {
    assert.equal(typeof pd.deviceId, "string", "pairedDevices[].deviceId must be string");
    assert.equal(typeof pd.address, "string", "pairedDevices[].address must be string");
  }
  assert.ok(
    Array.isArray(status.connectedDevices),
    "HostingStatus.connectedDevices must be an array",
  );
  for (const cd of status.connectedDevices) {
    assert.equal(typeof cd.deviceId, "string", "connectedDevices[].deviceId must be string");
    assert.ok(
      cd.role === "interactive" || cd.role === "headless",
      `connectedDevices[].role must be "interactive" | "headless", got ${cd.role}`,
    );
    assert.equal(typeof cd.online, "boolean", "connectedDevices[].online must be boolean");
    if (cd.lastSeenAt !== undefined) {
      assert.ok(Number.isFinite(cd.lastSeenAt), "connectedDevices[].lastSeenAt must be finite");
    }
  }
  assert.equal(typeof status.nodeId, "string", "HostingStatus.nodeId must be string");
  assert.ok(status.nodeId.length > 0, "HostingStatus.nodeId must be non-empty");
  assert.equal(typeof status.irohOnline, "boolean", "HostingStatus.irohOnline must be boolean");
}

function assertAgentAccessShape(access) {
  assert.equal(typeof access, "object", "AgentAccess must be an object");
  assert.ok(access !== null, "AgentAccess must not be null");
  assert.ok(Array.isArray(access.clients), "AgentAccess.clients must be an array");
  assert.ok(Array.isArray(access.pending), "AgentAccess.pending must be an array");
  assert.ok(
    Number.isInteger(access.total) && access.total >= 0,
    `AgentAccess.total must be non-negative integer, got ${access.total}`,
  );
  assert.ok(
    Number.isInteger(access.offset) && access.offset >= 0,
    `AgentAccess.offset must be non-negative integer, got ${access.offset}`,
  );
  assert.equal(typeof access.hasMore, "boolean", "AgentAccess.hasMore must be boolean");

  for (const client of access.clients) {
    assert.equal(typeof client.id, "string", "AgentClient.id must be string");
    assert.equal(typeof client.name, "string", "AgentClient.name must be string");
    assert.ok(
      client.kind === "interactive" || client.kind === "headless",
      `AgentClient.kind must be "interactive" | "headless", got ${client.kind}`,
    );
    assert.ok(Number.isFinite(client.createdAt), "AgentClient.createdAt must be finite number");
    assert.equal(client.scope, "full", `AgentClient.scope must be "full", got ${client.scope}`);
  }
  for (const req of access.pending) {
    assert.equal(typeof req.requestId, "string", "AgentRequest.requestId must be string");
    assert.equal(typeof req.clientName, "string", "AgentRequest.clientName must be string");
    assert.ok(Number.isFinite(req.requestedAt), "AgentRequest.requestedAt must be finite number");
  }
}

// ---------------------------------------------------------------------------
// Suite 1: Auth & Health Gate
// ---------------------------------------------------------------------------

async function suite1AuthAndHealth() {
  const daemon = await DaemonHandle.spawn({ label: "auth-standalone" });
  try {
    // 1. GET /v1/health unauthenticated: exact minimal payload, zero user data.
    const health = await daemon.http("GET", "/v1/health", { token: null });
    assert.equal(health.status, 200, `GET /v1/health expected 200, got ${health.status}`);
    assert.equal(health.json?.ok, true, "health.ok must be true");
    assert.equal(health.json?.protocolVersion, 1, "health.protocolVersion must be 1");
    assert.equal(health.json?.authRequired, true, "health.authRequired must be true");
    const extraKeys = Object.keys(health.json).filter(
      (k) => !["ok", "protocolVersion", "authRequired"].includes(k),
    );
    assert.deepEqual(
      extraKeys,
      [],
      `GET /v1/health must return ZERO user/extra data, found extra keys: ${extraKeys.join(", ")}`,
    );

    // 2. All protected HTTP endpoints must reject missing and invalid tokens with 401.
    const protectedEndpoints = [
      ["GET", "/v1/vaults", undefined],
      ["GET", "/v1/hosting/status", undefined],
      ["GET", "/v1/agent-access/clients", undefined],
      ["GET", "/v1/conflicts", undefined],
      ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
    ];

    for (const [method, urlPath, body] of protectedEndpoints) {
      const noAuth = await daemon.http(method, urlPath, { token: null, body });
      assert.equal(
        noAuth.status,
        401,
        `${method} ${urlPath} without token must return 401, got ${noAuth.status}`,
      );

      const badAuth = await daemon.http(method, urlPath, {
        token: "invalid-bearer-token-0000",
        body,
      });
      assert.equal(
        badAuth.status,
        401,
        `${method} ${urlPath} with invalid token must return 401, got ${badAuth.status}`,
      );
    }

    // 3. WebSocket upgrade /v1/client/ws must reject missing & invalid token with 401.
    const wsNoAuth = await probeWsUpgrade({ port: daemon.port, wsPath: "/v1/client/ws" });
    assert.equal(wsNoAuth.upgraded, false, "WS without token must not upgrade");
    assert.equal(wsNoAuth.status, 401, `WS without token expected 401, got ${wsNoAuth.status}`);

    const wsBadHeader = await probeWsUpgrade({
      port: daemon.port,
      wsPath: "/v1/client/ws",
      headers: { Authorization: "Bearer wrong-ws-token" },
    });
    assert.equal(wsBadHeader.upgraded, false, "WS with bad Authorization header must not upgrade");
    assert.equal(
      wsBadHeader.status,
      401,
      `WS with bad Authorization header expected 401, got ${wsBadHeader.status}`,
    );

    const wsBadQuery = await probeWsUpgrade({
      port: daemon.port,
      wsPath: "/v1/client/ws?token=wrong-ws-token",
    });
    assert.equal(wsBadQuery.upgraded, false, "WS with bad ?token must not upgrade");
    assert.equal(
      wsBadQuery.status,
      401,
      `WS with bad ?token expected 401, got ${wsBadQuery.status}`,
    );

    // 4. <data_dir>/local.token has 0600 perms and grants access to HTTP, MCP, and WS.
    const localTokenPath = path.join(daemon.dataDir, "local.token");
    checkFileMode0600(localTokenPath, "local.token");
    assert.ok(daemon.token.length >= 16, "local.token must be a strong non-empty token");

    for (const [method, urlPath] of [
      ["GET", "/v1/vaults"],
      ["GET", "/v1/hosting/status"],
      ["GET", "/v1/agent-access/clients"],
      ["GET", "/v1/conflicts"],
    ]) {
      const okRes = await daemon.http(method, urlPath);
      assert.equal(
        okRes.status,
        200,
        `${method} ${urlPath} with local.token expected 200, got ${okRes.status}: ${okRes.text}`,
      );
    }

    const standalone = await daemon.http("GET", "/v1/hosting/status");
    assert.equal(standalone.json.enabled, true, "Standalone sq starts ready to pair");
    assert.equal(standalone.json.running, true);

    const mcpOk = await daemon.mcp("tools/list", {});
    assert.equal(
      mcpOk.status,
      200,
      `POST /mcp tools/list with local.token expected 200, got ${mcpOk.status}: ${mcpOk.text}`,
    );

    // WS auth via Authorization: Bearer header
    const wsBearerOk = await probeWsUpgrade({
      port: daemon.port,
      wsPath: "/v1/client/ws",
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    assert.equal(
      wsBearerOk.upgraded,
      true,
      `WS with valid Authorization: Bearer must upgrade (101), got ${wsBearerOk.status}`,
    );

    // WS auth via ?token= query param + Hello/Welcome
    const wsClient = await daemon.connectWs({ label: "auth-ws-ok" });
    try {
      await wsClient.hello({
        clientId: "auth-probe-1",
        clientKind: "native",
        vaultBindings: [],
      });
    } finally {
      wsClient.close();
    }
  } finally {
    await daemon.stop();
    cleanupTempDir(daemon.dataDir);
  }

  // 5. Sidecar mode: --sidecar --control-token-file <path>
  const sidecarDir = makeTempDir("auth-sidecar");
  const sidecarDataDir = path.join(sidecarDir, "data");
  fs.mkdirSync(sidecarDataDir, { recursive: true });
  const controlToken = `sq-sidecar-${crypto.randomBytes(24).toString("hex")}`;
  const controlTokenFile = path.join(sidecarDir, "control.token");
  fs.writeFileSync(controlTokenFile, `${controlToken}\n`, { mode: 0o600 });

  const sidecar = await DaemonHandle.spawn({
    label: "auth-sidecar",
    dataDir: sidecarDataDir,
    extraArgs: ["--sidecar", "--control-token-file", controlTokenFile],
    sidecarToken: controlToken,
  });
  try {
    const h = await sidecar.http("GET", "/v1/health", { token: null });
    assert.equal(h.status, 200);
    assert.deepEqual(h.json, { ok: true, protocolVersion: 1, authRequired: true });

    const unauth = await sidecar.http("GET", "/v1/vaults", { token: null });
    assert.equal(unauth.status, 401, "Sidecar must reject unauthenticated requests");

    const wrong = await sidecar.http("GET", "/v1/vaults", { token: "wrong-token" });
    assert.equal(wrong.status, 401, "Sidecar must reject invalid token");

    const authed = await sidecar.http("GET", "/v1/vaults", { token: controlToken });
    assert.equal(
      authed.status,
      200,
      `Sidecar must accept --control-token-file token, got ${authed.status}`,
    );

    const status = await sidecar.http("GET", "/v1/hosting/status", { token: controlToken });
    assert.equal(status.status, 200);

    assert.equal(status.json.enabled, false, "A fresh browser must opt in to hosting");
    assert.equal(status.json.running, false);
    assert.equal(status.json.localBackendRunning, true);

    const enable = await sidecar.http("POST", "/v1/hosting/enabled", { body: { enabled: true } });
    assert.equal(enable.status, 200);
    assert.equal((await sidecar.http("POST", "/v1/hosting/stop")).status, 200);
    const stopped = await sidecar.http("GET", "/v1/hosting/status");
    assert.equal(stopped.json.enabled, true, "Stopping for the session preserves the preference");
    assert.equal(stopped.json.running, false);
    await sidecar.stop();
    await sidecar.start();
    const restarted = await sidecar.http("GET", "/v1/hosting/status");
    assert.equal(restarted.json.enabled, true);
    assert.equal(restarted.json.running, true);

    const ws = await sidecar.connectWs({ token: controlToken, label: "sidecar-ws" });
    try {
      await ws.hello({ clientId: "sidecar-native-1", clientKind: "native", vaultBindings: [] });
    } finally {
      ws.close();
    }
  } finally {
    await sidecar.stop();
    cleanupTempDir(sidecarDir);
  }
}

// ---------------------------------------------------------------------------
// Suite 2: Multi-Tenant Vault Isolation & Encryption at Rest
// ---------------------------------------------------------------------------

async function suite2VaultIsolationAndEncryption() {
  const SECRET_PERSONAL_COOKIE = "SECRET_PERSONAL_TOKEN_XYZ";
  const SECRET_WORK_COOKIE = "SECRET_WORK_TOKEN_ABC";
  const SECRET_PERSONAL_LS = "SECRET_PERSONAL_STORAGE_XYZ_4419";
  const SECRET_WORK_LS = "SECRET_WORK_STORAGE_ABC_8821";
  const ALL_SECRETS = [
    SECRET_PERSONAL_COOKIE,
    SECRET_WORK_COOKIE,
    SECRET_PERSONAL_LS,
    SECRET_WORK_LS,
  ];

  const dataDir = makeTempDir("vault-isolation");
  let daemon = await DaemonHandle.spawn({ label: "vault-iso", dataDir });

  try {
    // Verify master.key exists with 0600 permissions.
    checkFileMode0600(path.join(dataDir, "master.key"), "master.key");

    // Create two distinct vaults: personal and work.
    await daemon.ensureVault("personal", { name: "Personal", color: "#4f46e5" });
    await daemon.ensureVault("work", { name: "Work", color: "#10b981" });

    // Attach two clients bound strictly to separate vaults.
    const clientP = await daemon.connectWs({ label: "iso-personal" });
    const clientW = await daemon.connectWs({ label: "iso-work" });
    const leakedToP = [];
    const leakedToW = [];

    clientP.onMessage((m) => {
      if (m.vaultId === "work" || JSON.stringify(m).includes(SECRET_WORK_COOKIE) || JSON.stringify(m).includes(SECRET_WORK_LS)) {
        leakedToP.push(m);
      }
    });
    clientW.onMessage((m) => {
      if (m.vaultId === "personal" || JSON.stringify(m).includes(SECRET_PERSONAL_COOKIE) || JSON.stringify(m).includes(SECRET_PERSONAL_LS)) {
        leakedToW.push(m);
      }
    });

    try {
      await clientP.hello({
        clientId: "iso-native-personal",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "ctx-personal", vaultId: "personal" }],
      });
      await clientW.hello({
        clientId: "iso-native-work",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "ctx-work", vaultId: "work" }],
      });

      // Include a padded value so both SQLite rows AND content-addressed block files (if spilled) are exercised.
      const largePersonalBlob = `${SECRET_PERSONAL_LS}:${"P".repeat(32768)}`;
      const largeWorkBlob = `${SECRET_WORK_LS}:${"W".repeat(32768)}`;

      // Push personal secrets to shared site (shared.example) and personal-only site.
      clientP.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "shared.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          {
            name: "auth_personal",
            value: SECRET_PERSONAL_COOKIE,
            domain: ".shared.example",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
        origins: [
          {
            origin: "https://shared.example",
            localStorage: {
              secret_ls: SECRET_PERSONAL_LS,
              blob: largePersonalBlob,
            },
          },
        ],
        opfsManifests: [],
      });
      const appliedP1 = await clientP.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "personal" && m.siteKey === "shared.example",
        { label: "SiteBundleApplied personal/shared.example" },
      );
      assert.ok(appliedP1.epoch >= 1, "personal bundle epoch must be >= 1");

      clientP.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "personal-only.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          {
            name: "p_only",
            value: SECRET_PERSONAL_COOKIE,
            domain: ".personal-only.example",
            path: "/",
          },
        ],
        origins: [
          {
            origin: "https://personal-only.example",
            localStorage: { token: SECRET_PERSONAL_LS },
          },
        ],
        opfsManifests: [],
      });
      await clientP.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "personal" && m.siteKey === "personal-only.example",
        { label: "SiteBundleApplied personal/personal-only.example" },
      );

      // Push work secrets to shared site (shared.example) and work-only site.
      clientW.send({
        tag: "SiteBundlePush",
        vaultId: "work",
        siteKey: "shared.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          {
            name: "auth_work",
            value: SECRET_WORK_COOKIE,
            domain: ".shared.example",
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ],
        origins: [
          {
            origin: "https://shared.example",
            localStorage: {
              secret_ls: SECRET_WORK_LS,
              blob: largeWorkBlob,
            },
          },
        ],
        opfsManifests: [],
      });
      const appliedW1 = await clientW.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "work" && m.siteKey === "shared.example",
        { label: "SiteBundleApplied work/shared.example" },
      );
      assert.ok(appliedW1.epoch >= 1, "work bundle epoch must be >= 1");

      clientW.send({
        tag: "SiteBundlePush",
        vaultId: "work",
        siteKey: "work-only.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          {
            name: "w_only",
            value: SECRET_WORK_COOKIE,
            domain: ".work-only.example",
            path: "/",
          },
        ],
        origins: [
          {
            origin: "https://work-only.example",
            localStorage: { token: SECRET_WORK_LS },
          },
        ],
        opfsManifests: [],
      });
      await clientW.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "work" && m.siteKey === "work-only.example",
        { label: "SiteBundleApplied work/work-only.example" },
      );

      // Allow any erroneous cross-vault fanout to arrive, then assert zero leakage.
      await sleep(350);
      assert.deepEqual(
        leakedToP,
        [],
        `Vault isolation breach: personal client received work data: ${JSON.stringify(leakedToP)}`,
      );
      assert.deepEqual(
        leakedToW,
        [],
        `Vault isolation breach: work client received personal data: ${JSON.stringify(leakedToW)}`,
      );

      // Verify MCP browser_origins isolation per vault.
      const originsPersonal = await daemon.mcp("tools/call", {
        name: "browser_origins",
        arguments: { vault: "personal" },
      });
      assert.equal(originsPersonal.status, 200, `browser_origins(personal) failed: ${originsPersonal.text}`);
      const originsPersonalText = extractMcpText(originsPersonal);
      assert.ok(
        originsPersonalText.includes("personal-only.example"),
        `browser_origins(personal) must include personal-only.example, got: ${originsPersonalText}`,
      );
      assert.ok(
        !originsPersonalText.includes("work-only.example"),
        `browser_origins(personal) must NOT leak work-only.example, got: ${originsPersonalText}`,
      );

      const originsWork = await daemon.mcp("tools/call", {
        name: "browser_origins",
        arguments: { vault: "work" },
      });
      assert.equal(originsWork.status, 200, `browser_origins(work) failed: ${originsWork.text}`);
      const originsWorkText = extractMcpText(originsWork);
      assert.ok(
        originsWorkText.includes("work-only.example"),
        `browser_origins(work) must include work-only.example, got: ${originsWorkText}`,
      );
      assert.ok(
        !originsWorkText.includes("personal-only.example"),
        `browser_origins(work) must NOT leak personal-only.example, got: ${originsWorkText}`,
      );

      // Scan disk while live (covers WAL + blocks).
      assertNoPlaintextSecretsOnDisk(dataDir, ALL_SECRETS, { requireSqlite: true });
    } finally {
      clientP.close();
      clientW.close();
    }

    // Stop daemon cleanly (flushes SQLite WAL into main sync.sqlite3) and scan ALL bytes on disk again.
    await daemon.stop();
    assertNoPlaintextSecretsOnDisk(dataDir, ALL_SECRETS, { requireSqlite: true });

    // Restart daemon on same dataDir to verify encrypted vault DEKs unwrap cleanly across restart.
    daemon = await DaemonHandle.spawn({ label: "vault-iso-restarted", dataDir });
    const vaultsAfterRestart = await daemon.listVaults();
    const ids = vaultsAfterRestart.map((v) => v.vaultId ?? v.id);
    assert.ok(ids.includes("personal"), "personal vault must survive restart");
    assert.ok(ids.includes("work"), "work vault must survive restart");

    const originsAfterRestart = await daemon.mcp("tools/call", {
      name: "browser_origins",
      arguments: { vault: "work" },
    });
    assert.equal(originsAfterRestart.status, 200);
    assert.ok(
      extractMcpText(originsAfterRestart).includes("work-only.example"),
      "Encrypted work vault data must be readable after restart",
    );
  } finally {
    await daemon.stop();
    cleanupTempDir(dataDir);
  }
}

// ---------------------------------------------------------------------------
// Suite 3: Per-Site (eTLD+1) Bundle Versioning & First-Class Conflict Stashing
// ---------------------------------------------------------------------------

function classifyGitHubBundle(bundle) {
  const sess = cookieValue(bundle, "gh_sess");
  const hasAFlag = cookieValue(bundle, "only_in_a") === "A_ONLY";
  const hasBFlag = cookieValue(bundle, "only_in_b") === "B_ONLY";
  const lsUser = localStorageValue(bundle, "https://github.com", "user");
  const lsA = localStorageValue(bundle, "https://github.com", "token_a");
  const lsB = localStorageValue(bundle, "https://github.com", "token_b");

  const isPureA =
    sess === "ALICE_SESSION_A" &&
    hasAFlag &&
    !hasBFlag &&
    lsUser === "alice" &&
    lsA === "A_LS_VAL" &&
    lsB === undefined;

  const isPureB =
    sess === "BOB_SESSION_B" &&
    hasBFlag &&
    !hasAFlag &&
    lsUser === "bob" &&
    lsB === "B_LS_VAL" &&
    lsA === undefined;

  if (isPureA) return "A";
  if (isPureB) return "B";
  return `HYBRID_OR_CORRUPT(sess=${sess}, aFlag=${hasAFlag}, bFlag=${hasBFlag}, lsUser=${lsUser}, lsA=${lsA}, lsB=${lsB})`;
}

async function suite3SiteBundlesAndConflicts() {
  const daemon = await DaemonHandle.spawn({ label: "conflicts" });
  try {
    await daemon.ensureVault("personal", { name: "Personal", color: "#4f46e5" });

    const clientA = await daemon.connectWs({ label: "conflict-A" });
    const clientB = await daemon.connectWs({ label: "conflict-B" });
    const observer = await daemon.connectWs({ label: "conflict-observer" });

    let latestGithubBundle = null;
    const conflictEvents = [];
    observer.onMessage((m) => {
      if (m.tag === "SiteBundleUpdate" && m.vaultId === "personal" && m.siteKey === "github.com") {
        latestGithubBundle = m;
      }
      if (m.tag === "SiteConflictDetected") {
        conflictEvents.push(m);
      }
    });

    try {
      for (const [c, id] of [
        [clientA, "conflict-client-a"],
        [clientB, "conflict-client-b"],
        [observer, "conflict-observer-c"],
      ]) {
        await c.hello({
          clientId: id,
          clientKind: "native",
          capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
          vaultBindings: [{ contextId: "default", vaultId: "personal" }],
        });
      }

      // Step 1: Initial base bundle v1 on github.com at baseEpoch: 0.
      clientA.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "github.com",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          { name: "gh_base", value: "BASE_V1", domain: ".github.com", path: "/", secure: true },
        ],
        origins: [
          { origin: "https://github.com", localStorage: { stage: "base_v1" } },
        ],
        opfsManifests: [],
      });
      const v1 = await clientA.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "github.com",
        { label: "github.com v1 SiteBundleApplied" },
      );
      assert.ok(v1.epoch >= 1, `Expected v1 epoch >= 1, got ${v1.epoch}`);
      assert.ok(typeof v1.nodeId === "string" && v1.nodeId.length > 0, "v1.nodeId must be non-empty");

      await waitUntil(() => latestGithubBundle && latestGithubBundle.epoch === v1.epoch, {
        timeoutMs: 5000,
        label: "observer received v1 github.com update",
      });

      // Step 2: Client A advances github.com from ancestor (v1.epoch, v1.nodeId) -> Bundle A.
      clientA.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "github.com",
        baseEpoch: v1.epoch,
        baseNodeId: v1.nodeId,
        cookies: [
          { name: "gh_sess", value: "ALICE_SESSION_A", domain: ".github.com", path: "/", secure: true, httpOnly: true },
          { name: "only_in_a", value: "A_ONLY", domain: ".github.com", path: "/" },
        ],
        origins: [
          { origin: "https://github.com", localStorage: { user: "alice", token_a: "A_LS_VAL" } },
        ],
        opfsManifests: [],
      });
      const vA = await clientA.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "github.com" && m.epoch > v1.epoch,
        { label: "github.com Bundle A SiteBundleApplied" },
      );
      await waitUntil(() => latestGithubBundle && latestGithubBundle.epoch === vA.epoch, {
        timeoutMs: 5000,
        label: "observer received Bundle A update",
      });
      assert.equal(classifyGitHubBundle(latestGithubBundle), "A");

      // Step 3: Client B concurrently pushes Bundle B from the SAME ancestor (v1.epoch, v1.nodeId).
      clientB.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "github.com",
        baseEpoch: v1.epoch,
        baseNodeId: v1.nodeId,
        cookies: [
          { name: "gh_sess", value: "BOB_SESSION_B", domain: ".github.com", path: "/", secure: true, httpOnly: true },
          { name: "only_in_b", value: "B_ONLY", domain: ".github.com", path: "/" },
        ],
        origins: [
          { origin: "https://github.com", localStorage: { user: "bob", token_b: "B_LS_VAL" } },
        ],
        opfsManifests: [],
      });

      // Wait for daemon acknowledgement / conflict notification.
      const vB = await clientB.waitFor(
        (m) =>
          (m.tag === "SiteBundleApplied" || m.tag === "SiteConflictDetected") &&
          m.siteKey === "github.com",
        { label: "github.com Bundle B conflict response" },
      );
      await sleep(300);

      // Verify loser is stashed in GET /v1/conflicts.
      const conflicts = await daemon.listConflicts();
      const ghConflict = conflicts.find(
        (c) => (c.siteKey ?? c.site_key) === "github.com" && (c.vaultId ?? c.vault_id) === "personal",
      );
      assert.ok(
        ghConflict,
        `Expected stashed conflict for personal/github.com in GET /v1/conflicts, got: ${JSON.stringify(conflicts)}`,
      );
      const conflictId = ghConflict.conflictId ?? ghConflict.id;
      assert.ok(
        typeof conflictId === "string" && conflictId.length > 0,
        `Conflict must have non-empty id/conflictId, got: ${JSON.stringify(ghConflict)}`,
      );
      if (vB.conflictId) {
        assert.equal(vB.conflictId, conflictId, "WS conflictId must match GET /v1/conflicts id");
      }

      // Verify active bundle is strictly pure A or pure B — NEVER a hybrid merge!
      const initialWinner = classifyGitHubBundle(latestGithubBundle);
      assert.ok(
        initialWinner === "A" || initialWinner === "B",
        `Cookies/storage MUST NOT be item-merged into a hybrid! Got: ${initialWinner}`,
      );
      const expectedAfterRestore = initialWinner === "A" ? "B" : "A";
      const epochBeforeRestore = latestGithubBundle.epoch;

      // Step 4: POST /v1/conflicts/:id/restore cleanly restores the stashed loser bundle intact.
      observer.drainMatching((m) => m.tag === "SiteBundleUpdate" && m.siteKey === "github.com");
      const restoreRes = await daemon.http(
        "POST",
        `/v1/conflicts/${encodeURIComponent(conflictId)}/restore`,
      );
      assert.equal(
        restoreRes.status,
        200,
        `POST /v1/conflicts/${conflictId}/restore failed: ${restoreRes.status} ${restoreRes.text}`,
      );

      const restoredUpdate = await observer.waitFor(
        (m) =>
          m.tag === "SiteBundleUpdate" &&
          m.vaultId === "personal" &&
          m.siteKey === "github.com" &&
          m.epoch > epochBeforeRestore,
        { label: "SiteBundleUpdate after conflict restore" },
      );
      const afterRestoreKind = classifyGitHubBundle(restoredUpdate);
      assert.equal(
        afterRestoreKind,
        expectedAfterRestore,
        `Restoring conflict must activate intact loser bundle (${expectedAfterRestore}), got ${afterRestoreKind}`,
      );

      // Verify conflict is no longer active/pending.
      const conflictsAfterRestore = await daemon.listConflicts();
      const stillOpen = conflictsAfterRestore.find(
        (c) => (c.conflictId ?? c.id) === conflictId && !c.resolved && !c.resolvedAt && !c.status?.match(/restored|dismissed|resolved/i),
      );
      assert.equal(
        stillOpen,
        undefined,
        `Restored conflict ${conflictId} should no longer be open in GET /v1/conflicts`,
      );

      // Step 5: Verify POST /v1/conflicts/:id/dismiss works on a second conflict (gitlab.com).
      clientA.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "gitlab.com",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [{ name: "gl_base", value: "v1", domain: ".gitlab.com", path: "/" }],
        origins: [],
        opfsManifests: [],
      });
      const gl1 = await clientA.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "gitlab.com",
        { label: "gitlab.com v1" },
      );
      clientA.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "gitlab.com",
        baseEpoch: gl1.epoch,
        baseNodeId: gl1.nodeId,
        cookies: [{ name: "gl_sess", value: "GL_A", domain: ".gitlab.com", path: "/" }],
        origins: [],
        opfsManifests: [],
      });
      await clientA.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "gitlab.com" && m.epoch > gl1.epoch,
        { label: "gitlab.com vA" },
      );
      clientB.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "gitlab.com",
        baseEpoch: gl1.epoch,
        baseNodeId: gl1.nodeId,
        cookies: [{ name: "gl_sess", value: "GL_B", domain: ".gitlab.com", path: "/" }],
        origins: [],
        opfsManifests: [],
      });
      await clientB.waitFor(
        (m) =>
          (m.tag === "SiteBundleApplied" || m.tag === "SiteConflictDetected") &&
          m.siteKey === "gitlab.com",
        { label: "gitlab.com conflict" },
      );
      await sleep(200);
      const glConflicts = await daemon.listConflicts();
      const glConflict = glConflicts.find((c) => (c.siteKey ?? c.site_key) === "gitlab.com");
      assert.ok(glConflict, "Expected gitlab.com conflict before dismiss");
      const glId = glConflict.conflictId ?? glConflict.id;
      const dismissRes = await daemon.http(
        "POST",
        `/v1/conflicts/${encodeURIComponent(glId)}/dismiss`,
      );
      assert.equal(
        dismissRes.status,
        200,
        `POST /v1/conflicts/${glId}/dismiss failed: ${dismissRes.status} ${dismissRes.text}`,
      );
      const afterDismiss = await daemon.listConflicts();
      const glStillOpen = afterDismiss.find(
        (c) => (c.conflictId ?? c.id) === glId && !c.resolved && !c.resolvedAt && !c.status?.match(/restored|dismissed|resolved/i),
      );
      assert.equal(glStillOpen, undefined, `Dismissed conflict ${glId} should no longer be open`);
    } finally {
      clientA.close();
      clientB.close();
      observer.close();
    }

    // Verify stashed conflict payloads were also encrypted at rest (no plaintext secrets on disk).
    await daemon.stop();
    assertNoPlaintextSecretsOnDisk(daemon.dataDir, ["ALICE_SESSION_A", "BOB_SESSION_B"], {
      requireSqlite: true,
    });
  } finally {
    await daemon.stop();
    cleanupTempDir(daemon.dataDir);
  }
}

// ---------------------------------------------------------------------------
// Suite 4: Daemon-Owned Cooperative Flush & Handoff
// ---------------------------------------------------------------------------

async function suite4CooperativeFlushAndHandoff() {
  const daemon = await DaemonHandle.spawn({ label: "flush-handoff" });
  try {
    await daemon.ensureVault("personal", { name: "Personal", color: "#4f46e5" });

    const nativeClient = await daemon.connectWs({ label: "flush-native" });
    const extClient = await daemon.connectWs({ label: "flush-extension" });
    const stalledClient = await daemon.connectWs({ label: "flush-stalled" });

    try {
      // 1. Hello / Welcome capability negotiation (mandatory core + closed additive set).
      const nativeWelcome = await nativeClient.hello({
        clientId: "native-macbook-1",
        clientKind: "native",
        deviceName: "Oracle Native Browser",
        capabilities: [
          ...MANDATORY_CAPABILITIES,
          "multi-vault",
          "native-idb",
          "executor-commands",
          "space-metadata",
          "nonexistent-bogus-cap",
        ],
        vaultBindings: [{ contextId: "default", vaultId: "personal" }],
      });
      for (const cap of MANDATORY_CAPABILITIES) {
        assert.ok(
          nativeWelcome.acceptedCapabilities.includes(cap),
          `Welcome.acceptedCapabilities must include mandatory core capability "${cap}"`,
        );
      }
      assert.ok(
        !nativeWelcome.acceptedCapabilities.includes("nonexistent-bogus-cap"),
        "Welcome.acceptedCapabilities must NOT accept unknown capabilities outside the closed additive set",
      );

      const extWelcome = await extClient.hello({
        clientId: "chrome-ext-1",
        clientKind: "extension",
        deviceName: "Oracle Chrome Extension",
        capabilities: [...MANDATORY_CAPABILITIES, "tab-commands"],
        vaultBindings: [{ contextId: "chrome-profile-1", vaultId: "personal" }],
      });
      for (const cap of MANDATORY_CAPABILITIES) {
        assert.ok(
          extWelcome.acceptedCapabilities.includes(cap),
          `Extension Welcome must include mandatory capability "${cap}"`,
        );
      }

      // 2. Native client acquires active holder lease on (personal, handoff.example).
      nativeClient.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "handoff.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [{ name: "state", value: "native_initial", domain: ".handoff.example", path: "/" }],
        origins: [{ origin: "https://handoff.example", localStorage: { step: "1" } }],
        opfsManifests: [],
      });
      const initialApplied = await nativeClient.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "handoff.example",
        { label: "native initial handoff.example apply" },
      );
      nativeClient.send({
        tag: "TabsSnapshot",
        vaultId: "personal",
        tabs: [
          {
            id: "native-tab-1",
            url: "https://handoff.example/session",
            title: "Handoff App",
            active: true,
          },
        ],
      });
      await sleep(150);

      // Wire up native client cooperative FlushRequest -> flush push + FlushAck.
      const receivedFlushRequests = [];
      nativeClient.onMessage((msg) => {
        if (msg.tag === "FlushRequest" && msg.siteKey === "handoff.example") {
          receivedFlushRequests.push(msg);
          nativeClient.send({
            tag: "SiteBundlePush",
            vaultId: msg.vaultId,
            siteKey: msg.siteKey,
            baseEpoch: initialApplied.epoch,
            baseNodeId: initialApplied.nodeId,
            cookies: [
              { name: "state", value: "native_flushed_clean", domain: ".handoff.example", path: "/" },
            ],
            origins: [{ origin: "https://handoff.example", localStorage: { step: "2_flushed" } }],
            opfsManifests: [],
          });
          nativeClient.send({
            tag: "FlushAck",
            requestId: msg.requestId,
            vaultId: msg.vaultId,
            siteKey: msg.siteKey,
            flushed: true,
          });
        }
      });

      // 3. Extension client activates (personal, handoff.example) -> daemon sends FlushRequest to native holder.
      extClient.drainMatching((m) => m.tag === "SiteBundleUpdate" && m.siteKey === "handoff.example");
      const handoffStart = Date.now();
      extClient.send({
        tag: "TabsSnapshot",
        vaultId: "personal",
        tabs: [
          {
            id: "ext-tab-1",
            url: "https://handoff.example/session",
            title: "Handoff App",
            active: true,
          },
        ],
      });

      // If daemon triggers flush on SiteBundlePush rather than TabsSnapshot alone, follow up after brief pause.
      let flushReq = receivedFlushRequests[0];
      if (!flushReq) {
        try {
          flushReq = await waitUntil(() => receivedFlushRequests[0], {
            timeoutMs: 800,
            intervalMs: 40,
            label: "FlushRequest after TabsSnapshot",
          });
        } catch {
          extClient.send({
            tag: "SiteBundlePush",
            vaultId: "personal",
            siteKey: "handoff.example",
            baseEpoch: initialApplied.epoch,
            baseNodeId: initialApplied.nodeId,
            cookies: [{ name: "state", value: "ext_takeover", domain: ".handoff.example", path: "/" }],
            origins: [],
            opfsManifests: [],
          });
          flushReq = await waitUntil(() => receivedFlushRequests[0], {
            timeoutMs: 4000,
            intervalMs: 40,
            label: "FlushRequest to active holder on handoff.example",
          });
        }
      }

      assert.equal(flushReq.vaultId, "personal", "FlushRequest.vaultId must match");
      assert.equal(flushReq.siteKey, "handoff.example", "FlushRequest.siteKey must match");
      assert.ok(
        typeof flushReq.requestId === "string" && flushReq.requestId.length > 0,
        "FlushRequest.requestId must be a non-empty string",
      );

      // Verify extension receives the flushed state promptly after FlushAck.
      const flushedUpdate = await extClient.waitFor(
        (m) =>
          (m.tag === "SiteBundleUpdate" &&
            m.siteKey === "handoff.example" &&
            cookieValue(m, "state") === "native_flushed_clean") ||
          (m.tag === "SiteBundleApplied" && m.siteKey === "handoff.example"),
        { timeoutMs: 4000, label: "flushed bundle delivery to requester" },
      );
      const handoffElapsed = Date.now() - handoffStart;
      assert.ok(flushedUpdate, "Requester must receive flushed update or completion");
      assert.ok(
        handoffElapsed < 3000,
        `Cooperative flush handoff should be fast (<3000ms), took ${handoffElapsed}ms`,
      );

      // 4. Unresponsive / dead holder must time out (~2s) without wedging the requester.
      await stalledClient.hello({
        clientId: "stalled-holder-1",
        clientKind: "native",
        deviceName: "Unresponsive Holder",
        capabilities: [...MANDATORY_CAPABILITIES],
        vaultBindings: [{ contextId: "default", vaultId: "personal" }],
      });

      stalledClient.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "stalled-holder.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [{ name: "holder", value: "stalled", domain: ".stalled-holder.example", path: "/" }],
        origins: [],
        opfsManifests: [],
      });
      const stalledApplied = await stalledClient.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "stalled-holder.example",
        { label: "stalled-holder initial apply" },
      );
      stalledClient.send({
        tag: "TabsSnapshot",
        vaultId: "personal",
        tabs: [
          {
            id: "stalled-tab-1",
            url: "https://stalled-holder.example/",
            title: "Stalled",
            active: true,
          },
        ],
      });
      await sleep(150);

      // Record FlushRequest on stalledClient, intentionally NEVER sending FlushAck!
      let stalledSawFlush = false;
      stalledClient.onMessage((msg) => {
        if (msg.tag === "FlushRequest" && msg.siteKey === "stalled-holder.example") {
          stalledSawFlush = true;
        }
      });

      const timeoutStart = Date.now();
      extClient.send({
        tag: "TabsSnapshot",
        vaultId: "personal",
        tabs: [
          {
            id: "ext-tab-2",
            url: "https://stalled-holder.example/",
            title: "Takeover",
            active: true,
          },
        ],
      });
      extClient.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "stalled-holder.example",
        baseEpoch: stalledApplied.epoch,
        baseNodeId: stalledApplied.nodeId,
        cookies: [{ name: "holder", value: "ext_recovered", domain: ".stalled-holder.example", path: "/" }],
        origins: [],
        opfsManifests: [],
      });

      // Requester MUST complete despite silent holder (2s daemon timeout -> well under 6s).
      const recoveryApplied = await extClient.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "stalled-holder.example",
        { timeoutMs: 6000, label: "SiteBundleApplied after unresponsive holder timeout" },
      );
      const recoveryElapsed = Date.now() - timeoutStart;
      assert.ok(recoveryApplied.epoch > stalledApplied.epoch, "Requester push must succeed after timeout");
      assert.ok(
        stalledSawFlush,
        "Daemon must have sent FlushRequest to unresponsive holder before timing out",
      );
      assert.ok(
        recoveryElapsed < 6000,
        `Unresponsive holder timeout must not wedge requester (<6000ms), took ${recoveryElapsed}ms`,
      );

      // Verify daemon remains responsive after timeout.
      const health = await daemon.http("GET", "/v1/health", { token: null });
      assert.equal(health.status, 200, "Daemon must remain healthy after flush timeout");
    } finally {
      nativeClient.close();
      extClient.close();
      stalledClient.close();
    }
  } finally {
    await daemon.stop();
    cleanupTempDir(daemon.dataDir);
  }
}

// ---------------------------------------------------------------------------
// Suite 5: Bidirectional Bookmarks & History + Tombstones
// ---------------------------------------------------------------------------

function extractSyncItems(msg) {
  return msg.items ?? msg.upserts ?? msg.bookmarks ?? msg.history ?? msg.entries ?? [];
}

function extractSyncTombstones(msg) {
  return msg.tombstones ?? msg.deletes ?? msg.deletedIds ?? [];
}

function listContainsKey(list, key) {
  if (!Array.isArray(list)) return false;
  return list.some((entry) => {
    if (typeof entry === "string") return entry === key;
    if (entry && typeof entry === "object") {
      return (
        entry.id === key ||
        entry.url === key ||
        entry.itemKey === key ||
        entry.item_key === key
      );
    }
    return false;
  });
}

function listContainsActiveItem(list, key) {
  if (!Array.isArray(list)) return false;
  return list.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    if (entry.deleted === true || entry.tombstone === true) return false;
    return entry.id === key || entry.url === key || entry.itemKey === key || entry.item_key === key;
  });
}

async function suite5BookmarksHistoryAndTombstones() {
  const daemon = await DaemonHandle.spawn({ label: "bm-hist" });
  try {
    await daemon.ensureVault("personal", { name: "Personal", color: "#4f46e5" });
    await daemon.ensureVault("work", { name: "Work", color: "#10b981" });

    const clientA = await daemon.connectWs({ label: "bh-A" });
    const clientB = await daemon.connectWs({ label: "bh-B" });
    const clientWork = await daemon.connectWs({ label: "bh-work-iso" });

    const workLeaks = [];
    clientWork.onMessage((m) => {
      if (m.tag === "BookmarksSync" || m.tag === "HistorySync") {
        const s = JSON.stringify(m);
        if (s.includes("bm-keep-1") || s.includes("hist-keep.example")) {
          workLeaks.push(m);
        }
      }
    });

    try {
      await clientA.hello({
        clientId: "bh-client-a",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "default", vaultId: "personal" }],
      });
      await clientB.hello({
        clientId: "bh-client-b",
        clientKind: "extension",
        capabilities: [...MANDATORY_CAPABILITIES],
        vaultBindings: [{ contextId: "ext-default", vaultId: "personal" }],
      });
      await clientWork.hello({
        clientId: "bh-client-work",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "work-ctx", vaultId: "work" }],
      });

      // Allow any initial empty sync messages to settle.
      await sleep(150);
      clientA.drainMatching((m) => m.tag === "BookmarksSync" || m.tag === "HistorySync");
      clientB.drainMatching((m) => m.tag === "BookmarksSync" || m.tag === "HistorySync");

      const t1 = Date.now();
      const bmKeep = {
        id: "bm-keep-1",
        parentId: "root",
        title: "Executor Browse Keep",
        url: "https://bm-keep.example/docs",
        hlc: t1,
        updatedAt: t1,
      };
      const bmDel = {
        id: "bm-del-1",
        parentId: "root",
        title: "Executor Browse Delete",
        url: "https://bm-delete.example/temp",
        hlc: t1 + 1,
        updatedAt: t1 + 1,
      };

      // --- 1. Bookmark additions A -> B ---
      let bmSchema = "items";
      let bmSyncB = null;
      for (const [schema, payload] of [
        ["items", { tag: "BookmarksDelta", vaultId: "personal", items: [bmKeep, bmDel], tombstones: [] }],
        ["upserts", { tag: "BookmarksDelta", vaultId: "personal", upserts: [bmKeep, bmDel], deletes: [] }],
      ]) {
        clientA.send(payload);
        try {
          bmSyncB = await clientB.waitFor(
            (m) =>
              m.tag === "BookmarksSync" &&
              m.vaultId === "personal" &&
              listContainsActiveItem(extractSyncItems(m), "bm-keep-1") &&
              listContainsActiveItem(extractSyncItems(m), "bm-del-1"),
            { timeoutMs: 2500, label: `Client B BookmarksSync additions (${schema})` },
          );
          bmSchema = schema;
          break;
        } catch {
          // Try alternate BookmarksDelta field naming.
        }
      }
      assert.ok(bmSyncB, "Client B must receive BookmarksSync with both bookmarks");

      // --- 2. History additions A -> B ---
      const histKeep = {
        url: "https://hist-keep.example/article",
        title: "Keep History",
        lastVisitTime: t1 + 10,
        visitCount: 2,
        hlc: t1 + 10,
      };
      const histDel = {
        url: "https://hist-delete.example/temp",
        title: "Delete History",
        lastVisitTime: t1 + 11,
        visitCount: 1,
        hlc: t1 + 11,
      };

      let histSchema = "items";
      let histSyncB = null;
      for (const [schema, payload] of [
        ["items", { tag: "HistoryDelta", vaultId: "personal", items: [histKeep, histDel], tombstones: [] }],
        ["upserts", { tag: "HistoryDelta", vaultId: "personal", upserts: [histKeep, histDel], deletes: [] }],
      ]) {
        clientA.send(payload);
        try {
          histSyncB = await clientB.waitFor(
            (m) =>
              m.tag === "HistorySync" &&
              m.vaultId === "personal" &&
              listContainsActiveItem(extractSyncItems(m), histKeep.url) &&
              listContainsActiveItem(extractSyncItems(m), histDel.url),
            { timeoutMs: 2500, label: `Client B HistorySync additions (${schema})` },
          );
          histSchema = schema;
          break;
        } catch {
          // Try alternate HistoryDelta field naming.
        }
      }
      assert.ok(histSyncB, "Client B must receive HistorySync with both history items");

      // Cross-vault isolation check for bookmarks & history.
      await sleep(200);
      assert.deepEqual(
        workLeaks,
        [],
        `Work vault must never receive personal bookmarks/history: ${JSON.stringify(workLeaks)}`,
      );

      // --- 3. Deletion tombstones B -> A ---
      const t2 = t1 + 5000;
      clientA.drainMatching((m) => m.tag === "BookmarksSync" || m.tag === "HistorySync");

      // Send bookmark deletion tombstone matching the detected wire schema.
      const bmDelPayloads =
        bmSchema === "upserts"
          ? [
              { tag: "BookmarksDelta", vaultId: "personal", upserts: [], deletes: ["bm-del-1"] },
              {
                tag: "BookmarksDelta",
                vaultId: "personal",
                upserts: [],
                deletes: [{ id: "bm-del-1", hlc: t2, deletedAt: t2 }],
              },
            ]
          : [
              {
                tag: "BookmarksDelta",
                vaultId: "personal",
                items: [],
                tombstones: [{ id: "bm-del-1", itemKey: "bm-del-1", hlc: t2, deletedAt: t2 }],
              },
              { tag: "BookmarksDelta", vaultId: "personal", items: [], tombstones: ["bm-del-1"] },
            ];

      let bmDelSyncA = null;
      for (const payload of bmDelPayloads) {
        clientB.send(payload);
        try {
          bmDelSyncA = await clientA.waitFor(
            (m) =>
              m.tag === "BookmarksSync" &&
              m.vaultId === "personal" &&
              (listContainsKey(extractSyncTombstones(m), "bm-del-1") ||
                !listContainsActiveItem(extractSyncItems(m), "bm-del-1")),
            { timeoutMs: 1800, label: "Client A BookmarksSync deletion" },
          );
          break;
        } catch {
          // Try alternate tombstone wire shape.
        }
      }
      assert.ok(bmDelSyncA, "Client A must receive BookmarksSync propagating deletion of bm-del-1");
      assert.ok(
        !listContainsActiveItem(extractSyncItems(bmDelSyncA), "bm-del-1"),
        "Deleted bookmark bm-del-1 must not appear as active item in BookmarksSync",
      );

      // Send history deletion tombstone from B -> A.
      const histDelPayloads =
        histSchema === "upserts"
          ? [
              { tag: "HistoryDelta", vaultId: "personal", upserts: [], deletes: [histDel.url] },
              {
                tag: "HistoryDelta",
                vaultId: "personal",
                upserts: [],
                deletes: [{ url: histDel.url, id: histDel.url, hlc: t2, deletedAt: t2 }],
              },
            ]
          : [
              {
                tag: "HistoryDelta",
                vaultId: "personal",
                items: [],
                tombstones: [{ id: histDel.url, url: histDel.url, itemKey: histDel.url, hlc: t2, deletedAt: t2 }],
              },
              { tag: "HistoryDelta", vaultId: "personal", items: [], tombstones: [histDel.url] },
            ];

      let histDelSyncA = null;
      for (const payload of histDelPayloads) {
        clientB.send(payload);
        try {
          histDelSyncA = await clientA.waitFor(
            (m) =>
              m.tag === "HistorySync" &&
              m.vaultId === "personal" &&
              (listContainsKey(extractSyncTombstones(m), histDel.url) ||
                !listContainsActiveItem(extractSyncItems(m), histDel.url)),
            { timeoutMs: 1800, label: "Client A HistorySync deletion" },
          );
          break;
        } catch {
          // Try alternate tombstone wire shape.
        }
      }
      assert.ok(histDelSyncA, "Client A must receive HistorySync propagating deletion of histDel");
      assert.ok(
        !listContainsActiveItem(extractSyncItems(histDelSyncA), histDel.url),
        "Deleted history entry must not appear as active item in HistorySync",
      );
      // Remember schemas for reconnect zombie-replay test below.
      daemon._bmSchema = bmSchema;
      daemon._histSchema = histSchema;
    } finally {
      clientA.close();
      clientB.close();
      clientWork.close();
    }

    // --- 4. No resurrection on reconnect (and stale older-HLC replay must not resurrect!) ---
    const freshClient = await daemon.connectWs({ label: "bh-reconnect-fresh" });
    const staleClient = await daemon.connectWs({ label: "bh-reconnect-stale" });
    try {
      const bmFrames = [];
      const histFrames = [];
      freshClient.onMessage((m) => {
        if (m.tag === "BookmarksSync" && m.vaultId === "personal") bmFrames.push(m);
        if (m.tag === "HistorySync" && m.vaultId === "personal") histFrames.push(m);
      });

      await freshClient.hello({
        clientId: "bh-fresh-reconnect",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES],
        vaultBindings: [{ contextId: "default", vaultId: "personal" }],
      });
      await staleClient.hello({
        clientId: "bh-stale-reconnect",
        clientKind: "extension",
        capabilities: [...MANDATORY_CAPABILITIES],
        vaultBindings: [{ contextId: "ext-default", vaultId: "personal" }],
      });

      // Stale client replays the old pre-deletion HLC (staleTs < t2) for bm-del-1 and hist-delete.example.
      const staleTs = 1000;
      const zombieBm = {
        id: "bm-del-1",
        parentId: "root",
        title: "Zombie Bookmark",
        url: "https://bm-delete.example/temp",
        hlc: staleTs,
        updatedAt: staleTs,
      };
      const zombieHist = {
        url: "https://hist-delete.example/temp",
        title: "Zombie History",
        lastVisitTime: staleTs,
        visitCount: 1,
        hlc: staleTs,
      };
      staleClient.send(
        daemon._bmSchema === "upserts"
          ? { tag: "BookmarksDelta", vaultId: "personal", upserts: [zombieBm], deletes: [] }
          : { tag: "BookmarksDelta", vaultId: "personal", items: [zombieBm], tombstones: [] },
      );
      staleClient.send(
        daemon._histSchema === "upserts"
          ? { tag: "HistoryDelta", vaultId: "personal", upserts: [zombieHist], deletes: [] }
          : { tag: "HistoryDelta", vaultId: "personal", items: [zombieHist], tombstones: [] },
      );

      await sleep(500);

      for (const frame of bmFrames) {
        assert.ok(
          !listContainsActiveItem(extractSyncItems(frame), "bm-del-1"),
          `Deleted bookmark bm-del-1 resurrected on reconnect! Frame: ${JSON.stringify(frame)}`,
        );
      }
      for (const frame of histFrames) {
        assert.ok(
          !listContainsActiveItem(extractSyncItems(frame), "https://hist-delete.example/temp"),
          `Deleted history entry resurrected on reconnect! Frame: ${JSON.stringify(frame)}`,
        );
      }
    } finally {
      freshClient.close();
      staleClient.close();
    }
  } finally {
    await daemon.stop();
    cleanupTempDir(daemon.dataDir);
  }
}

// ---------------------------------------------------------------------------
// Suite 6: Two-Daemon iroh P2P Selective Vault Sync & Offline Partition Recovery
// ---------------------------------------------------------------------------

async function suite6TwoDaemonP2pSelectiveSyncAndPartition() {
  const dataDir1 = makeTempDir("p2p-d1");
  const dataDir2 = makeTempDir("p2p-d2");
  const port1 = await allocateEphemeralPort();
  const port2 = await allocateEphemeralPort();

  let d1 = await DaemonHandle.spawn({ label: "p2p-d1", dataDir: dataDir1, port: port1, name: "oracle-d1" });
  let d2 = await DaemonHandle.spawn({ label: "p2p-d2", dataDir: dataDir2, port: port2, name: "oracle-d2" });

  try {
    // 1. Setup vaults on Daemon 1 (personal + work) and personal on Daemon 2.
    await d1.ensureVault("personal", { name: "Personal", color: "#4f46e5" });
    await d1.ensureVault("work", { name: "Work", color: "#10b981" });
    await d2.ensureVault("personal", { name: "Personal", color: "#4f46e5" });

    // Ensure hosting/iroh transport is enabled and ready on both daemons.
    for (const d of [d1, d2]) {
      const st = await d.http("GET", "/v1/hosting/status");
      assert.equal(st.status, 200);
      if (!st.json?.enabled) {
        const en = await d.http("POST", "/v1/hosting/enabled", { body: { enabled: true } });
        assert.equal(en.status, 200, `POST /v1/hosting/enabled failed on ${d.label}: ${en.text}`);
      }
      await waitUntil(
        async () => {
          const s = await d.http("GET", "/v1/hosting/status");
          return s.status === 200 && s.json?.transportReady === true;
        },
        { timeoutMs: 15000, intervalMs: 150, label: `${d.label} transportReady` },
      );
    }

    // 2. Selective pairing: pair Daemon 2 with Daemon 1 ONLY for vaultIds: ["work"].
    const pairRes = await d1.http("POST", "/v1/hosting/pair", {
      body: { vaultIds: ["work"] },
    });
    assert.equal(pairRes.status, 200, `POST /v1/hosting/pair failed: ${pairRes.status} ${pairRes.text}`);
    assert.equal(pairRes.json?.host, "iroh", `pair.host must be "iroh", got ${pairRes.json?.host}`);
    assert.ok(
      typeof pairRes.json?.code === "string" && pairRes.json.code.startsWith("sq-pair:"),
      `pair.code must start with "sq-pair:", got ${pairRes.json?.code}`,
    );
    assert.ok(
      typeof pairRes.json?.pairingCodeId === "string" && pairRes.json.pairingCodeId.length > 0,
      "pair.pairingCodeId must be non-empty string",
    );

    const connectRes = await d2.http("POST", "/v1/hosting/connect", {
      body: { host: "iroh", code: pairRes.json.code },
    });
    assert.equal(
      connectRes.status,
      200,
      `POST /v1/hosting/connect failed: ${connectRes.status} ${connectRes.text}`,
    );

    // Wait for peers to pair & connect.
    await waitUntil(
      async () => {
        const s1 = await d1.http("GET", "/v1/hosting/status");
        const s2 = await d2.http("GET", "/v1/hosting/status");
        const p1 = (s1.json?.pairedDevices?.length ?? 0) > 0;
        const p2 = (s2.json?.pairedDevices?.length ?? 0) > 0;
        return p1 && p2;
      },
      { timeoutMs: 15000, intervalMs: 200, label: "Daemon 1 & Daemon 2 paired" },
    );

    // Wait until Daemon 2 has the authorized "work" vault synced/registered.
    await waitUntil(
      async () => {
        const vaults2 = await d2.listVaults();
        return vaults2.some((v) => (v.vaultId ?? v.id) === "work");
      },
      { timeoutMs: 10000, intervalMs: 150, label: "Daemon 2 has authorized work vault" },
    );

    // 3. Push data to BOTH personal and work on Daemon 1.
    const c1 = await d1.connectWs({ label: "p2p-c1" });
    const c2 = await d2.connectWs({ label: "p2p-c2" });
    const d2PersonalLeaks = [];
    c2.onMessage((m) => {
      if (
        m.vaultId === "personal" &&
        (m.siteKey === "personal-private.example" || JSON.stringify(m).includes("PERSONAL_MUST_NEVER_SYNC"))
      ) {
        d2PersonalLeaks.push(m);
      }
    });

    let sharedEpoch;
    let sharedNodeId;
    try {
      await c1.hello({
        clientId: "p2p-client-1",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [
          { contextId: "ctx-p", vaultId: "personal" },
          { contextId: "ctx-w", vaultId: "work" },
        ],
      });
      await c2.hello({
        clientId: "p2p-client-2",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [
          { contextId: "ctx-p", vaultId: "personal" },
          { contextId: "ctx-w", vaultId: "work" },
        ],
      });

      // Push personal secret on Daemon 1 (MUST NOT sync to Daemon 2).
      c1.send({
        tag: "SiteBundlePush",
        vaultId: "personal",
        siteKey: "personal-private.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          { name: "priv_tok", value: "PERSONAL_MUST_NEVER_SYNC", domain: ".personal-private.example", path: "/" },
        ],
        origins: [
          { origin: "https://personal-private.example", localStorage: { secret: "PERSONAL_LS_PRIVATE" } },
        ],
        opfsManifests: [],
      });
      await c1.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "personal" && m.siteKey === "personal-private.example",
        { label: "D1 personal-private.example applied" },
      );

      // Push work bundle on Daemon 1 (MUST sync to Daemon 2).
      c1.send({
        tag: "SiteBundlePush",
        vaultId: "work",
        siteKey: "work-shared.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          { name: "work_sess", value: "WORK_SYNCED_V1", domain: ".work-shared.example", path: "/", secure: true },
        ],
        origins: [
          { origin: "https://work-shared.example", localStorage: { workspace: "acme-v1" } },
        ],
        opfsManifests: [],
      });
      const wApplied1 = await c1.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.vaultId === "work" && m.siteKey === "work-shared.example",
        { label: "D1 work-shared.example applied" },
      );

      // Assert work syncs to Daemon 2!
      const wSynced2 = await c2.waitFor(
        (m) =>
          m.tag === "SiteBundleUpdate" &&
          m.vaultId === "work" &&
          m.siteKey === "work-shared.example" &&
          cookieValue(m, "work_sess") === "WORK_SYNCED_V1",
        { timeoutMs: 15000, label: "D2 received work-shared.example over iroh P2P" },
      );
      assert.equal(
        localStorageValue(wSynced2, "https://work-shared.example", "workspace"),
        "acme-v1",
        "Synced work localStorage must match",
      );
      sharedEpoch = wApplied1.epoch;
      sharedNodeId = wApplied1.nodeId;

      // Wait briefly while P2P link is proven live, then verify ZERO personal leakage to Daemon 2!
      await sleep(1000);
      assert.deepEqual(
        d2PersonalLeaks,
        [],
        `Selective vault isolation breach: personal vault leaked to Daemon 2 via WS: ${JSON.stringify(d2PersonalLeaks)}`,
      );
      const d2OriginsPersonal = await d2.mcp("tools/call", {
        name: "browser_origins",
        arguments: { vault: "personal" },
      });
      assert.equal(d2OriginsPersonal.status, 200);
      assert.ok(
        !extractMcpText(d2OriginsPersonal).includes("personal-private.example"),
        `Selective vault isolation breach: personal-private.example found on Daemon 2!`,
      );
      assertNoPlaintextSecretsOnDisk(
        dataDir2,
        ["PERSONAL_MUST_NEVER_SYNC", "PERSONAL_LS_PRIVATE", "personal-private.example"],
        { requireSqlite: true },
      );
    } finally {
      c1.close();
      c2.close();
    }

    // 4. Offline Partition Recovery & Deterministic Cross-Daemon Conflict Resolution:
    // Stop Daemon 2 -> mutate work-shared.example on Daemon 1 (epoch + 1).
    await d2.stop();
    {
      const c1Offline = await d1.connectWs({ label: "p2p-d1-offline" });
      try {
        await c1Offline.hello({
          clientId: "p2p-d1-offline-writer",
          clientKind: "native",
          capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
          vaultBindings: [{ contextId: "ctx-w", vaultId: "work" }],
        });
        c1Offline.send({
          tag: "SiteBundlePush",
          vaultId: "work",
          siteKey: "work-shared.example",
          baseEpoch: sharedEpoch,
          baseNodeId: sharedNodeId,
          cookies: [
            { name: "work_sess", value: "D1_PARTITION_LOSER", domain: ".work-shared.example", path: "/" },
            { name: "from_d1_only", value: "1", domain: ".work-shared.example", path: "/" },
          ],
          origins: [{ origin: "https://work-shared.example", localStorage: { branch: "d1" } }],
          opfsManifests: [],
        });
        await c1Offline.waitFor(
          (m) => m.tag === "SiteBundleApplied" && m.siteKey === "work-shared.example",
          { label: "D1 offline mutation applied" },
        );
      } finally {
        c1Offline.close();
      }
    }

    // Stop Daemon 1, bring Daemon 2 online alone (true offline partition), advance D2 by 2 epochs so D2 has strictly higher epoch!
    await d1.stop();
    d2 = await DaemonHandle.spawn({ label: "p2p-d2-offline", dataDir: dataDir2, port: port2, name: "oracle-d2" });
    {
      const c2Offline = await d2.connectWs({ label: "p2p-d2-offline" });
      try {
        await c2Offline.hello({
          clientId: "p2p-d2-offline-writer",
          clientKind: "native",
          capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
          vaultBindings: [{ contextId: "ctx-w", vaultId: "work" }],
        });
        c2Offline.send({
          tag: "SiteBundlePush",
          vaultId: "work",
          siteKey: "work-shared.example",
          baseEpoch: sharedEpoch,
          baseNodeId: sharedNodeId,
          cookies: [{ name: "work_sess", value: "D2_STEP_1", domain: ".work-shared.example", path: "/" }],
          origins: [{ origin: "https://work-shared.example", localStorage: { branch: "d2_1" } }],
          opfsManifests: [],
        });
        const step1 = await c2Offline.waitFor(
          (m) => m.tag === "SiteBundleApplied" && m.siteKey === "work-shared.example",
          { label: "D2 offline step 1" },
        );
        c2Offline.send({
          tag: "SiteBundlePush",
          vaultId: "work",
          siteKey: "work-shared.example",
          baseEpoch: step1.epoch,
          baseNodeId: step1.nodeId,
          cookies: [
            { name: "work_sess", value: "D2_HIGHER_EPOCH_WINNER", domain: ".work-shared.example", path: "/" },
            { name: "from_d2_only", value: "2", domain: ".work-shared.example", path: "/" },
          ],
          origins: [{ origin: "https://work-shared.example", localStorage: { branch: "d2_winner" } }],
          opfsManifests: [],
        });
        await c2Offline.waitFor(
          (m) => m.tag === "SiteBundleApplied" && m.siteKey === "work-shared.example" && m.epoch > step1.epoch,
          { label: "D2 offline step 2" },
        );
      } finally {
        c2Offline.close();
      }
    }

    // Stop Daemon 2, start Daemon 1 alone & attach observer BEFORE healing the partition so no live update is missed!
    await d2.stop();
    d1 = await DaemonHandle.spawn({ label: "p2p-d1-reconnected", dataDir: dataDir1, port: port1, name: "oracle-d1" });
    {
      const c1Reconn = await d1.connectWs({ label: "p2p-d1-reconn" });
      try {
        await c1Reconn.hello({
          clientId: "p2p-d1-observer",
          clientKind: "native",
          capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
          vaultBindings: [{ contextId: "ctx-w", vaultId: "work" }],
        });

        // Now bring Daemon 2 back online to heal the partition!
        d2 = await DaemonHandle.spawn({
          label: "p2p-d2-reconnected",
          dataDir: dataDir2,
          port: port2,
          name: "oracle-d2",
        });

        // Wait for D1 to receive the deterministic higher-epoch winner from D2 without hybrid merge.
        const converged = await c1Reconn.waitFor(
          (m) =>
            m.tag === "SiteBundleUpdate" &&
            m.vaultId === "work" &&
            m.siteKey === "work-shared.example" &&
            cookieValue(m, "work_sess") === "D2_HIGHER_EPOCH_WINNER",
          { timeoutMs: 20000, label: "D1 converged to D2 higher-epoch winner after partition" },
        );
        assert.equal(cookieValue(converged, "from_d2_only"), "2", "Winner cookies must be intact");
        assert.equal(
          cookieValue(converged, "from_d1_only"),
          undefined,
          "Loser cookies must NOT be hybrid-merged into winner after partition recovery",
        );

        // Loser must be stashed in GET /v1/conflicts on at least one (ideally both) converging daemons.
        await waitUntil(
          async () => {
            const c1List = await d1.listConflicts();
            const c2List = await d2.listConflicts();
            const hasConflict = (list) =>
              list.some((c) => (c.siteKey ?? c.site_key) === "work-shared.example");
            return hasConflict(c1List) || hasConflict(c2List);
          },
          { timeoutMs: 10000, intervalMs: 200, label: "partition loser stashed in /v1/conflicts" },
        );
      } finally {
        c1Reconn.close();
      }
    }

    // 5. Revocation (/v1/hosting/revoke) MUST stop further sync!
    const st1 = await d1.http("GET", "/v1/hosting/status");
    const st2 = await d2.http("GET", "/v1/hosting/status");
    assert.equal(st1.status, 200);
    assert.equal(st2.status, 200);

    const peerDeviceId =
      st1.json.pairedDevices?.[0]?.deviceId ??
      st1.json.connectedDevices?.[0]?.deviceId ??
      st2.json.deviceId ??
      st2.json.nodeId;
    assert.ok(peerDeviceId, "Must resolve Daemon 2 deviceId for revocation");

    const revokeRes = await d1.http("POST", "/v1/hosting/revoke", {
      body: {
        deviceId: peerDeviceId,
        pairingRevision: st1.json.pairingRevision,
      },
    });
    assert.equal(
      revokeRes.status,
      200,
      `POST /v1/hosting/revoke failed: ${revokeRes.status} ${revokeRes.text}`,
    );

    // Push a post-revocation bundle to work on Daemon 1; assert Daemon 2 NEVER receives it.
    const c1Post = await d1.connectWs({ label: "p2p-c1-post-revoke" });
    const c2Post = await d2.connectWs({ label: "p2p-c2-post-revoke" });
    const postRevokeLeaks = [];
    c2Post.onMessage((m) => {
      if (m.siteKey === "post-revoke.example" || JSON.stringify(m).includes("MUST_NOT_SYNC_AFTER_REVOKE")) {
        postRevokeLeaks.push(m);
      }
    });

    try {
      await c1Post.hello({
        clientId: "p2p-c1-post",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "ctx-w", vaultId: "work" }],
      });
      await c2Post.hello({
        clientId: "p2p-c2-post",
        clientKind: "native",
        capabilities: [...MANDATORY_CAPABILITIES, "multi-vault"],
        vaultBindings: [{ contextId: "ctx-w", vaultId: "work" }],
      });

      c1Post.send({
        tag: "SiteBundlePush",
        vaultId: "work",
        siteKey: "post-revoke.example",
        baseEpoch: 0,
        baseNodeId: "",
        cookies: [
          { name: "revoked_test", value: "MUST_NOT_SYNC_AFTER_REVOKE", domain: ".post-revoke.example", path: "/" },
        ],
        origins: [{ origin: "https://post-revoke.example", localStorage: { revoked: "true" } }],
        opfsManifests: [],
      });
      await c1Post.waitFor(
        (m) => m.tag === "SiteBundleApplied" && m.siteKey === "post-revoke.example",
        { label: "D1 post-revoke.example applied" },
      );

      await sleep(2000);
      assert.deepEqual(
        postRevokeLeaks,
        [],
        `Revocation failed: post-revoke bundle still synced to Daemon 2: ${JSON.stringify(postRevokeLeaks)}`,
      );
      const d2OriginsAfterRevoke = await d2.mcp("tools/call", {
        name: "browser_origins",
        arguments: { vault: "work" },
      });
      assert.equal(d2OriginsAfterRevoke.status, 200);
      assert.ok(
        !extractMcpText(d2OriginsAfterRevoke).includes("post-revoke.example"),
        "Revocation failed: post-revoke.example appeared in Daemon 2 work origins",
      );
    } finally {
      c1Post.close();
      c2Post.close();
    }
  } finally {
    await Promise.all([d1.stop(), d2.stop()]);
    cleanupTempDir(dataDir1);
    cleanupTempDir(dataDir2);
  }
}

// ---------------------------------------------------------------------------
// Suite 7: Shell Host Control RPC Shapes + Scoped Agent Tokens + MCP Routing
// ---------------------------------------------------------------------------

async function suite7ShellRpcScopedTokensAndMcp() {
  const daemon = await DaemonHandle.spawn({ label: "shell-mcp" });
  try {
    await daemon.ensureVault("personal", { name: "Personal", color: "#4f46e5" });
    await daemon.ensureVault("work", { name: "Work", color: "#10b981" });

    // 1. Verify GET /v1/hosting/status matches malleable/packages/shell/src/protocol.ts HostingStatus + contract extensions.
    const statusRes = await daemon.http("GET", "/v1/hosting/status");
    assert.equal(statusRes.status, 200, `GET /v1/hosting/status failed: ${statusRes.text}`);
    assertHostingStatusShape(statusRes.json);

    // 2. Verify GET /v1/agent-access/clients matches protocol.ts AgentAccess shape.
    const accessRes = await daemon.http("GET", "/v1/agent-access/clients?offset=0&activeOnly=false");
    assert.equal(
      accessRes.status,
      200,
      `GET /v1/agent-access/clients failed: ${accessRes.status} ${accessRes.text}`,
    );
    assertAgentAccessShape(accessRes.json);

    // 3. Create a scoped agent token restricted strictly to vaultIds: ["work"].
    const tokenRes = await daemon.http("POST", "/v1/agent-access/tokens", {
      body: { name: "work-scoped-agent", vaultIds: ["work"] },
    });
    assert.ok(
      tokenRes.status === 200 || tokenRes.status === 201,
      `POST /v1/agent-access/tokens failed: ${tokenRes.status} ${tokenRes.text}`,
    );
    assert.equal(typeof tokenRes.json?.clientId, "string", "token response must have clientId");
    assert.ok(tokenRes.json.clientId.length > 0, "clientId must be non-empty");
    assert.equal(tokenRes.json?.name, "work-scoped-agent", "token response name must match");
    assert.equal(typeof tokenRes.json?.token, "string", "token response must have token");
    assert.ok(tokenRes.json.token.length >= 16, "agent token must be non-empty");
    assert.ok(Number.isFinite(tokenRes.json?.createdAt), "token response createdAt must be finite");
    assert.deepEqual(
      tokenRes.json?.vaultIds,
      ["work"],
      `token response vaultIds must equal ["work"], got ${JSON.stringify(tokenRes.json?.vaultIds)}`,
    );

    const { clientId: agentClientId, token: workAgentToken } = tokenRes.json;

    // Verify new agent appears in GET /v1/agent-access/clients with valid AgentClient shape.
    const accessAfter = await daemon.http("GET", "/v1/agent-access/clients?offset=0&activeOnly=true");
    assert.equal(accessAfter.status, 200);
    assertAgentAccessShape(accessAfter.json);
    const listedClient = accessAfter.json.clients.find((c) => c.id === agentClientId);
    assert.ok(
      listedClient,
      `Newly created agent ${agentClientId} must appear in GET /v1/agent-access/clients`,
    );
    assert.equal(listedClient.name, "work-scoped-agent");
    assert.equal(listedClient.kind, "headless");

    // 4. Attach a mock `native` WS client that handles CommandRequest -> CommandResponse.
    const nativeMock = await daemon.connectWs({ label: "mcp-mock-native" });
    const receivedCommands = [];
    nativeMock.onMessage((msg) => {
      if (msg.tag === "CommandRequest") {
        receivedCommands.push(msg);
        nativeMock.send({
          tag: "CommandResponse",
          requestId: msg.requestId,
          ok: true,
          result: {
            tabId: "mock-native-tab-777",
            url: msg.params?.url ?? "https://work.example/",
            vaultId: msg.vaultId,
            routedTo: "mock-native-ws",
          },
        });
      }
    });

    try {
      await nativeMock.hello({
        clientId: "mock-squishy-native-1",
        clientKind: "native",
        deviceName: "Mock Executor Browse",
        capabilities: [
          ...MANDATORY_CAPABILITIES,
          "multi-vault",
          "executor-commands",
          "tab-commands",
          "space-metadata",
        ],
        vaultBindings: [
          { contextId: "ctx-personal", vaultId: "personal" },
          { contextId: "ctx-work", vaultId: "work" },
        ],
      });
      await sleep(150);

      // Optional MCP initialize handshake with scoped token (succeeds cleanly on stateful or stateless servers).
      let scopedSessionId = null;
      const initRes = await daemon.mcp(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "conformance-oracle", version: "1.0.0" },
        },
        { token: workAgentToken, sessionId: null },
      );
      if (initRes.status === 200) {
        scopedSessionId = initRes.headers.get("mcp-session-id");
      }

      // 5. MCP tools/list must advertise all 13 canonical tools.
      const listRes = await daemon.mcp(
        "tools/list",
        {},
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(listRes.status, 200, `MCP tools/list failed: ${listRes.status} ${listRes.text}`);
      assert.equal(listRes.json?.error, undefined, `MCP tools/list returned error: ${listRes.text}`);
      const toolNames = (listRes.json?.result?.tools ?? []).map((t) => t.name);
      for (const expectedTool of CANONICAL_MCP_TOOLS) {
        assert.ok(
          toolNames.includes(expectedTool),
          `MCP tools/list missing canonical tool "${expectedTool}" (found: ${toolNames.join(", ")})`,
        );
      }

      // 6. MCP tools/call: browser_status with scoped token succeeds.
      const statusTool = await daemon.mcp(
        "tools/call",
        { name: "browser_status", arguments: {} },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(
        statusTool.status,
        200,
        `MCP browser_status failed: ${statusTool.status} ${statusTool.text}`,
      );
      assert.equal(statusTool.json?.error, undefined, `browser_status JSON-RPC error: ${statusTool.text}`);
      assert.notEqual(
        statusTool.json?.result?.isError,
        true,
        `browser_status returned isError=true: ${statusTool.text}`,
      );

      const devicesTool = await daemon.mcp(
        "tools/call",
        { name: "browser_devices", arguments: {} },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(devicesTool.status, 200);
      for (const tool of [statusTool, devicesTool]) {
        const { clients } = JSON.parse(extractMcpText(tool));
        const client = clients.find((c) => c.clientId === "mock-squishy-native-1");
        assert.deepEqual(client.vaultIds, ["work"]);
        assert.deepEqual(client.vaultBindings, [{ contextId: "ctx-work", vaultId: "work" }]);
      }

      // 7. MCP tools/call: browser_contexts with scoped token succeeds and includes work.
      const contextsTool = await daemon.mcp(
        "tools/call",
        { name: "browser_contexts", arguments: {} },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(
        contextsTool.status,
        200,
        `MCP browser_contexts failed: ${contextsTool.status} ${contextsTool.text}`,
      );
      assert.equal(
        contextsTool.json?.error,
        undefined,
        `browser_contexts JSON-RPC error: ${contextsTool.text}`,
      );
      assert.equal(JSON.parse(extractMcpText(contextsTool)).defaultVaultId, "work");
      assert.ok(
        extractMcpText(contextsTool).includes("work"),
        `browser_contexts should include authorized vault "work", got: ${extractMcpText(contextsTool)}`,
      );

      // 8. MCP tools/call: browser_open_tab on authorized vault "work" routes via CommandRequest -> CommandResponse to native WS client!
      const openWork = await daemon.mcp(
        "tools/call",
        {
          name: "browser_open_tab",
          arguments: {
            url: "https://work-portal.example/inbox",
            vault: "work",
            target: "auto",
          },
        },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(
        openWork.status,
        200,
        `MCP browser_open_tab(work) failed: ${openWork.status} ${openWork.text}`,
      );
      assert.equal(openWork.json?.error, undefined, `browser_open_tab(work) error: ${openWork.text}`);
      assert.notEqual(
        openWork.json?.result?.isError,
        true,
        `browser_open_tab(work) returned isError=true: ${openWork.text}`,
      );
      assert.ok(
        receivedCommands.length >= 1,
        "browser_open_tab with target='auto' must route CommandRequest to attached live native WS client",
      );
      const lastCmd = receivedCommands[receivedCommands.length - 1];
      assert.equal(lastCmd.vaultId, "work", "CommandRequest.vaultId must be 'work'");
      assert.ok(
        typeof lastCmd.requestId === "string" && lastCmd.requestId.length > 0,
        "CommandRequest.requestId must be non-empty",
      );
      assert.ok(
        JSON.stringify(lastCmd.params).includes("https://work-portal.example/inbox"),
        `CommandRequest.params must include target URL, got: ${JSON.stringify(lastCmd.params)}`,
      );
      assert.ok(
        extractMcpText(openWork).includes("mock-native-tab-777"),
        `browser_open_tab response must return mock native CommandResponse result, got: ${extractMcpText(openWork)}`,
      );

      // 9. Scoped token MUST be REJECTED (403) when attempting to access unauthorized vault "personal"!
      const cmdCountBefore = receivedCommands.length;
      const openPersonal = await daemon.mcp(
        "tools/call",
        {
          name: "browser_open_tab",
          arguments: {
            url: "https://personal-bank.example/",
            vault: "personal",
            target: "auto",
          },
        },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(
        openPersonal.status,
        403,
        `Scoped 'work' token accessing 'personal' via browser_open_tab MUST return HTTP 403, got ${openPersonal.status}: ${openPersonal.text}`,
      );
      assert.equal(
        receivedCommands.length,
        cmdCountBefore,
        "Unauthorized CommandRequest for 'personal' must NEVER be dispatched to native WS client",
      );

      // Also verify browser_origins on unauthorized vault "personal" returns 403.
      const originsPersonalForbidden = await daemon.mcp(
        "tools/call",
        {
          name: "browser_origins",
          arguments: { vault: "personal" },
        },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.equal(
        originsPersonalForbidden.status,
        403,
        `Scoped 'work' token accessing 'personal' via browser_origins MUST return HTTP 403, got ${originsPersonalForbidden.status}: ${originsPersonalForbidden.text}`,
      );

      // 10. Revoking the agent client immediately invalidates its token.
      const revokeAgent = await daemon.http(
        "POST",
        `/v1/agent-access/clients/${encodeURIComponent(agentClientId)}/revoke`,
      );
      assert.equal(
        revokeAgent.status,
        200,
        `POST /v1/agent-access/clients/${agentClientId}/revoke failed: ${revokeAgent.status} ${revokeAgent.text}`,
      );

      const afterRevokeMcp = await daemon.mcp(
        "tools/call",
        { name: "browser_status", arguments: {} },
        { token: workAgentToken, sessionId: scopedSessionId },
      );
      assert.ok(
        afterRevokeMcp.status === 401 || afterRevokeMcp.status === 403,
        `Revoked agent token must be rejected (401/403), got ${afterRevokeMcp.status}: ${afterRevokeMcp.text}`,
      );
    } finally {
      nativeMock.close();
    }
  } finally {
    await daemon.stop();
    cleanupTempDir(daemon.dataDir);
  }
}

// ---------------------------------------------------------------------------
// Suite Registry & Runner
// ---------------------------------------------------------------------------

const SUITES = [
  { id: "auth-health", title: "1. Auth & Health Gate", fn: suite1AuthAndHealth },
  {
    id: "vault-isolation-encryption",
    title: "2. Multi-Tenant Vault Isolation & Encryption at Rest",
    fn: suite2VaultIsolationAndEncryption,
  },
  {
    id: "site-bundles-conflicts",
    title: "3. Per-Site (eTLD+1) Bundle Versioning & Conflict Stashing",
    fn: suite3SiteBundlesAndConflicts,
  },
  {
    id: "cooperative-flush-handoff",
    title: "4. Daemon-Owned Cooperative Flush & Handoff",
    fn: suite4CooperativeFlushAndHandoff,
  },
  {
    id: "bookmarks-history-tombstones",
    title: "5. Bidirectional Bookmarks & History + Tombstones",
    fn: suite5BookmarksHistoryAndTombstones,
  },
  {
    id: "p2p-selective-vault-partition",
    title: "6. Two-Daemon iroh P2P Selective Vault Sync & Offline Partition Recovery",
    fn: suite6TwoDaemonP2pSelectiveSyncAndPartition,
  },
  {
    id: "shell-rpc-agent-mcp",
    title: "7. Shell Host Control RPC Shapes + Scoped Agent Tokens + MCP Routing",
    fn: suite7ShellRpcScopedTokensAndMcp,
  },
];

async function main() {
  if (!fs.existsSync(SQ_BIN)) {
    console.error(`Error: sq binary not found at ${SQ_BIN}`);
    console.error(`Pass --bin /path/to/sq or build with cargo build --bin sq`);
    process.exit(2);
  }

  const selected = FILTER_RE ? SUITES.filter((s) => FILTER_RE.test(s.id) || FILTER_RE.test(s.title)) : SUITES;
  if (selected.length === 0) {
    console.error(`No suites matched filter: ${FILTER_RE}`);
    process.exit(2);
  }

  console.log(`Executor Browse Unification v1 Conformance Oracle`);
  console.log(`Binary: ${SQ_BIN}`);
  console.log(`Running ${selected.length}/${SUITES.length} suites...\n`);

  const results = [];
  let failed = 0;

  for (const suite of selected) {
    const start = Date.now();
    process.stdout.write(`▶ ${suite.title} [${suite.id}] ... `);
    try {
      await suite.fn();
      const durationMs = Date.now() - start;
      console.log(`PASS (${durationMs}ms)`);
      results.push({ id: suite.id, title: suite.title, ok: true, durationMs });
    } catch (err) {
      const durationMs = Date.now() - start;
      failed += 1;
      console.log(`FAIL (${durationMs}ms)`);
      console.error(`  ✗ ${err?.stack || err?.message || String(err)}\n`);
      results.push({
        id: suite.id,
        title: suite.title,
        ok: false,
        durationMs,
        error: err?.message || String(err),
      });
    } finally {
      await cleanupAll();
    }
  }

  console.log(`\nSummary: ${results.length - failed}/${results.length} passed, ${failed} failed.`);
  if (cli.json) {
    console.log(JSON.stringify({ bin: SQ_BIN, passed: results.length - failed, failed, results }, null, 2));
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error("Fatal oracle error:", err);
  await cleanupAll();
  process.exit(1);
});
