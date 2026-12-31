import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { captured, connect, enabled, load, settle, worker } from "./worker-fixture.mjs";

const siteKey = "example.org";
const origin = "https://app.example.org";
const vaultId = "personal";
const secret = "DO_NOT_LEAK_453d36c8";
const tab = { id: 8, url: origin + "/" + secret, active: true };
const storage = { origin, indexedDb: [], localStorage: { draft: secret }, opfsComplete: true };
const cookie = { domain: siteKey, name: secret, value: secret, session: true };
const frame = (tag, fields) => ({ tag, vaultId, siteKey, ...fields });
const pushes = (socket) => socket.sent.filter((m) => m.tag === "SiteBundlePush");
const status = (f) => f.message({ type: "status" });
const sync = (f) => f.message({ type: "sync" });
const retry = (f) => f.message({ type: "retryCapture", origin });
const ack = (socket, push, epoch) => socket.receive(frame("SiteBundleApplied", {
  epoch, requestId: push.requestId, nodeId: "self", applied: true,
}));
const privateError = (name) => Object.assign(Error(secret), { name });
const failure = (code, source = origin) => [{ documentId: "doc", result: { ok: false, issue: {
  origin: source, code, reason: secret, subsystem: secret, name: secret, operation: secret, retryable: true,
} } }];
const safe = (value) => assert.doesNotMatch(JSON.stringify(value), new RegExp(secret));

// Recompile with only page globals, just as executeScript serializes func.
function page() {
  const timers = new Set();
  const context = vm.createContext({
    location: { origin },
    window: { localStorage: { length: 0 } },
    navigator: { storage: { getDirectory: async () => ({ async *entries() {} }) } },
    indexedDB: { databases: async () => [] },
    setTimeout(fn, ms) {
      assert.equal(ms, 8000);
      timers.add(fn);
      return fn;
    },
    clearTimeout(fn) { timers.delete(fn); },
    URL, Blob, crypto, btoa, secret, queueMicrotask,
  });
  const run = (expression) => vm.runInContext(expression, context);
  const capture = run(load("capture.js") + "\ncaptureOriginStorage");
  const chunk = run("readSiteFileChunk");
  return { context, run, timers,
    capture: (...args) => run("(" + capture.toString() + ")")(...args),
    chunk: (...args) => run("(" + chunk.toString() + ")")(...args),
  };
}

function checkIssue(result, code) {
  assert.equal(result.ok, false, code);
  assert.equal(result.issue.code, code);
  assert.equal(result.issue.origin, origin);
  assert.deepEqual(Object.keys(result.issue).sort(),
    ["code", "name", "operation", "origin", "reason", "retryable", "subsystem"]);
  safe(result);
}

test("serialized capture fails closed for missing APIs, local storage races and OPFS errors", async () => {
  for (const [code, setup] of [
    ["DOCUMENT_GONE", "location.origin = secret"],
    ["IDB_UNAVAILABLE", "delete globalThis.indexedDB"],
    ["IDB_UNAVAILABLE", "delete indexedDB.databases"],
    ["OPFS_UNAVAILABLE", "delete navigator.storage.getDirectory"],
    ["OPFS_UNAVAILABLE", "delete globalThis.navigator"],
    ["LOCAL_STORAGE_DENIED", "Object.defineProperty(window, 'localStorage', {get(){throw Error(secret)}})"],
    ["LOCAL_STORAGE_CHANGED", "window.localStorage = {length:1, key:()=>null}"],
    ["LOCAL_STORAGE_CHANGED", "window.localStorage = {length:1, key:()=>secret, getItem:()=>null}"],
    ["IDB_ACCESS_DENIED", "indexedDB.databases = () => {throw { name:'SecurityError', message:secret }}"],
    ["STORAGE_QUOTA", "indexedDB.databases = () => {throw { name:'QuotaExceededError', message:secret }}"],
    ["CAPTURE_UNKNOWN", "indexedDB.databases = () => {throw { name:secret, message:secret }}"],
  ]) {
    const p = page();
    p.run(setup);
    checkIssue(await p.capture(origin), code);
    assert.equal(p.timers.size, 0);
  }
  const meta = { path: secret, size: 5, lastModified: 1 };
  for (const [name, code] of [
    ["NotAllowedError", "OPFS_ACCESS_DENIED"], ["NoModificationAllowedError", "OPFS_BUSY"],
    ["NotReadableError", "OPFS_NOT_READABLE"], ["NotFoundError", "OPFS_CHANGED"],
    ["QuotaExceededError", "STORAGE_QUOTA"], [secret, "CAPTURE_UNKNOWN"],
  ]) {
    const p = page();
    p.context.navigator.storage.getDirectory = () => { throw privateError(name); };
    checkIssue(await p.capture(origin), code);
    checkIssue(await p.chunk(origin, meta, 0, 5), code);
  }
  const p = page();
  p.context.navigator.storage.getDirectory = () => ({
    getFileHandle: () => ({ getFile: () => ({ ...meta, slice: () => new Blob([""]) }) }),
  });
  checkIssue(await p.chunk(origin, meta, 0, 5), "OPFS_SHORT_READ");
  delete p.context.navigator;
  checkIssue(await p.capture(origin, true), "OPFS_UNAVAILABLE");
  checkIssue(await p.chunk(origin, meta, 0, 5), "OPFS_UNAVAILABLE");
});

function database() {
  const p = page();
  p.run(`
    let closed = 0, aborted = 0;
    const cursor = {};
    const tx = {
      objectStore: () => ({ indexNames: [], keyPath: null, openCursor: () => cursor }),
      abort() { aborted++; },
    };
    const db = { name: secret, version: 1, objectStoreNames: [secret], transaction: () => tx, close() { closed++; } };
    const request = { result: db };
    indexedDB.databases = () => [{name: secret, version: 1}];
    indexedDB.open = () => request;
    function record(value) {
      cursor.result = {key: secret, value, continue: () => tx.oncomplete()};
      cursor.onsuccess();
    }
  `);
  return p;
}

test("database deadlines, blocked opens and late successes close every handle", async () => {
  for (const step of ["enumerate", "open", "transaction", "blocked"]) {
    const p = database();
    if (step === "enumerate") p.run("indexedDB.databases = () => new Promise(() => {})");
    const result = p.capture(origin);
    await settle();
    if (step === "transaction") {
      p.run("request.onsuccess()");
      await settle();
    }
    assert.equal(p.timers.size, 1);
    if (step === "blocked") p.run("request.onblocked()");
    else [...p.timers][0]();
    checkIssue(await result, step === "transaction" ? "IDB_TRANSACTION_TIMEOUT" :
      step === "blocked" ? "IDB_BLOCKED" : "IDB_OPEN_TIMEOUT");
    if (step === "open" || step === "blocked") p.run("request.onsuccess()");
    assert.equal(p.run("closed"), step === "enumerate" ? 0 : 1);
    if (step === "transaction") assert.ok(p.run("aborted") >= 1);
  }
});

test("version changes, cursor errors, aborts, cyclic and non-portable records cannot escape as success", async () => {
  for (const [code, action] of [
    ["IDB_VERSION_CHANGED", "db.onversionchange()"],
    ["IDB_ABORTED", "tx.onabort()"],
    ["IDB_TRANSACTION_CLOSED", "cursor.error = {name:'TransactionInactiveError',message:secret}; cursor.onerror()"],
    ["IDB_CYCLIC_RECORD", "const a = {}; a[secret]=a; record(a)"],
    ["IDB_UNSUPPORTED_RECORD", "record(Symbol(secret))"],
    ["IDB_UNSUPPORTED_RECORD", "record(new Error(secret))"],
    ["IDB_NON_EXTRACTABLE_KEY", "class CryptoKey {extractable=false}; record(new CryptoKey())"],
    ["IDB_KEY_EXPORT_FAILED", "class CryptoKey {extractable=true}; record(new CryptoKey())"],
  ]) {
    const p = database();
    const result = p.capture(origin);
    await settle();
    p.run("request.onsuccess()");
    await settle();
    p.run(action);
    checkIssue(await result, code);
    assert.equal(p.run("closed"), 1);
    assert.equal(p.timers.size, 0);
  }
});

async function fixture(routes) {
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  f.tabs.push({ ...tab });
  return { f, socket };
}

test("worker classifies injection failures, validates envelopes and strips injected diagnostics", async () => {
  const { f, socket } = await fixture();
  for (const [code, value] of [
    ["INJECTION_DENIED", Error("Cannot access contents " + secret)],
    ["INJECTION_POLICY", Error("Blocked by policy " + secret)],
    ["INJECTION_INTERRUPTED", Error("Frame was removed " + secret)],
    ["INJECTION_NO_RESULT", []],
    ["INJECTION_INVALID_RESULT", [{ result: storage }]],
    ["INJECTION_INVALID_RESULT", captured({ ...storage, opfsComplete: false })],
    ["INJECTION_INVALID_RESULT", failure(secret)],
    ["INJECTION_INVALID_RESULT", failure("__proto__")],
    ["INJECTION_INVALID_RESULT", failure("IDB_ABORTED", origin + "/" + secret)],
    ["CAPTURE_UNKNOWN", privateError(secret)],
    ["IDB_NON_EXTRACTABLE_KEY", failure("IDB_NON_EXTRACTABLE_KEY")],
  ]) {
    f.chrome.scripting.executeScript = async () => {
      if (value instanceof Error) throw value;
      return value;
    };
    const result = (await status(f)).captureWarnings.length ? await retry(f) : await sync(f);
    assert.equal(result.error, "");
    assert.equal(result.captureWarnings[0].code, code);
    safe(result);
    assert.equal(pushes(socket).length, 0);
  }
  assert.equal((await status(f)).captureWarnings[0].retryable, false);
  safe(f.stored);
  assert.doesNotMatch(JSON.stringify(f.stored), /example\.org/);
  await socket.receive(frame("Error", { message: secret, code: secret }));
  const state = await status(f);
  assert.ok(state.error);
  safe(state);
});

test("one jittered budget spans injection, database and file errors, with immediate negative flush ack", async () => {
  const { f, socket } = await fixture();
  let count = 0;
  f.chrome.scripting.executeScript = async () => {
    if (++count === 1) throw Error("Frame removed " + secret);
    return failure(count === 2 ? "IDB_BLOCKED" : "OPFS_BUSY");
  };
  const delays = () => [...f.timers.values()].map((t) => t.ms).filter((ms) => ms < 20000);
  await socket.receive(frame("FlushRequest", { requestId: "first" }));
  assert.deepEqual(socket.sent.at(-1), frame("FlushAck", { requestId: "first", flushed: false }));
  assert.equal(count, 1);
  assert.equal(delays().length, 1);
  assert.ok(delays()[0] >= 250 && delays()[0] <= 500);
  await socket.receive(frame("FlushRequest", { requestId: "waiting" }));
  await sync(f);
  assert.equal(count, 1);
  await f.tick(500);
  assert.equal(count, 2);
  assert.equal(delays().length, 1);
  assert.ok(delays()[0] >= 1000 && delays()[0] <= 2000);
  await f.tick(2000);
  assert.deepEqual(delays(), []);
  const [warning] = (await sync(f)).captureWarnings;
  assert.equal(count, 3);
  assert.equal(warning.attempts, 3);
  assert.equal(warning.code, "OPFS_BUSY");
  assert.ok(warning.retryAt - Date.now() > 899000 && warning.retryAt - Date.now() <= 900000);
  const restart = await worker(f.stored, {}, f.session);
  restart.tabs.push(tab);
  restart.chrome.scripting.executeScript = f.chrome.scripting.executeScript;
  await connect(restart);
  assert.equal(count, 3);
  assert.deepEqual((await status(restart)).captureWarnings, [warning]);
  f.advance(900000);
  await sync(f);
  assert.equal(count, 4);
  assert.equal((await status(f)).captureWarnings[0].attempts, 1);
  await retry(restart);
  assert.equal(count, 5);
  assert.equal((await status(restart)).captureWarnings[0].attempts, 1);
});

test("unknown failures retry once and permanent failures wait for a new document", async () => {
  for (const code of ["CAPTURE_UNKNOWN", "IDB_NON_EXTRACTABLE_KEY", "INJECTION_POLICY"]) {
    const { f } = await fixture();
    let count = 0;
    f.chrome.scripting.executeScript = async () => { count++; return failure(code); };
    await sync(f);
    await f.tick();
    await f.tick();
    await sync(f);
    const total = code === "CAPTURE_UNKNOWN" ? 2 : 1;
    assert.equal(count, total);
    f.emit("tabs.onUpdated", tab.id, { status: "loading" }, tab);
    f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
    await f.tick();
    assert.equal(count, total + 1);
    assert.equal((await status(f)).captureWarnings[0].attempts, 1);
  }
});

test("closing, navigating, pausing or excluding cancels scheduled and in-flight capture generations", async () => {
  for (const cancel of [
    (f) => f.emit("tabs.onRemoved", tab.id),
    (f) => f.emit("tabs.onUpdated", tab.id, { url: "https://elsewhere.test/" }, tab),
    (f) => f.emit("tabs.onUpdated", tab.id, { status: "loading" }, tab),
    (f) => f.message({ type: "pause", paused: true }),
    (f) => f.message({ type: "excludeSite", host: siteKey, excluded: true }),
  ]) {
    for (const inFlight of [false, true]) {
      const { f, socket } = await fixture();
      const { promise, resolve } = Promise.withResolvers();
      let count = 0;
      f.chrome.scripting.executeScript = async () => {
        count++;
        return inFlight ? promise : failure("IDB_ABORTED");
      };
      const task = sync(f);
      if (inFlight) await settle();
      else await task;
      assert.equal(count, 1);
      await cancel(f);
      resolve(captured(storage));
      await task;
      await f.tick();
      assert.equal(count, 1);
      assert.deepEqual(pushes(socket), []);
      if (inFlight) assert.deepEqual((await status(f)).captureWarnings, []);
    }
  }
});

test("a callback tab closing just after an interrupted read retires its warning across restarts", async () => {
  const { f, socket } = await fixture();
  const callback = "http://127.0.0.1:49152";
  f.tabs[0].url = callback + "/callback?code=" + secret;
  f.chrome.scripting.executeScript = async () => { throw Error("Frame removed " + secret); };
  const result = await sync(f);
  assert.equal(result.captureWarnings[0].origin, callback);
  assert.equal(result.captureWarnings[0].code, "INJECTION_INTERRUPTED");
  safe(result);
  const saved = Promise.withResolvers();
  const set = f.chrome.storage.local.set;
  f.chrome.storage.local.set = async (items) => {
    await set(items);
    if (items["sync:personal"]) saved.resolve();
  };
  f.tabs.pop();
  f.emit("tabs.onRemoved", tab.id);
  await saved.promise;
  assert.deepEqual((await status(f)).captureWarnings, []);
  assert.equal(f.badge, "+");
  const restarted = await worker(f.stored, {}, f.session);
  assert.deepEqual((await status(restarted)).captureWarnings, []);
  assert.deepEqual((await status(restarted)).excludedSites, []);
  f.cookies.push({ ...cookie, domain: "127.0.0.1" });
  await sync(f);
  assert.equal(pushes(socket).at(-1).preserveOrigins, true);
});

test("dismissal targets one warning and leaves capture retries and storage protection intact", async () => {
  const { f, socket } = await fixture();
  const other = "https://other.test";
  f.tabs.push({ id: 9, url: other });
  f.chrome.scripting.executeScript = async ({ args: [source] }) =>
    failure(source === other ? "LOCAL_STORAGE_DENIED" : "IDB_BLOCKED", source);
  const [first, second] = (await sync(f)).captureWarnings;
  const dismiss = (warning, target = warning.origin) =>
    f.message({ type: "dismissCaptureWarning", origin: target, warningId: warning.warningId });
  await dismiss(first, "https://other.example.org");
  await dismiss(first, other);
  await dismiss({ origin });
  assert.deepEqual((await status(f)).captureWarnings, [first, second]);
  const result = await dismiss(first);
  assert.deepEqual(result.captureWarnings, [second]);
  assert.deepEqual(result.excludedSites, []);
  assert.deepEqual(pushes(socket), []);
  await f.tick(500);
  assert.deepEqual((await status(f)).captureWarnings, [second]);
  f.chrome.scripting.executeScript = async () => failure("OPFS_BUSY");
  await f.tick(2000);
  const [next] = (await status(f)).captureWarnings;
  assert.equal(next.code, "OPFS_BUSY");
  assert.equal(next.attempts, 3);
  await dismiss(first);
  assert.deepEqual((await status(f)).captureWarnings, [next, second]);
  f.tabs.shift();
  f.emit("tabs.onRemoved", tab.id);
  await dismiss(next);
  const restart = await worker(f.stored, {}, f.session);
  assert.deepEqual((await status(restart)).captureWarnings, [second]);
  f.cookies.push(cookie);
  await sync(f);
  assert.equal(pushes(socket).at(-1).preserveOrigins, true);
  safe(f.stored);
});

test("partial multi-origin failures preserve all files, isolate healthy sites and survive cookie-only acknowledgments", async () => {
  const { f, socket } = await fixture();
  const other = "https://second.example.org";
  const healthy = "https://healthy.test";
  f.tabs.push({ id: 9, url: other }, { id: 10, url: healthy });
  f.cookies.push({ ...cookie });
  let blocked = true;
  f.chrome.scripting.executeScript = async ({ args: [source] }) =>
    source === other && blocked ? failure("IDB_BLOCKED", other) : captured({ ...storage, origin: source });
  const result = await sync(f);
  assert.equal(result.error, "");
  assert.equal(result.captureWarnings.length, 1);
  assert.equal(result.captureWarnings[0].origin, other);
  assert.equal(f.badge, "!");
  safe(result);
  const [partial, complete] = pushes(socket);
  assert.equal(partial.siteKey, siteKey);
  assert.equal(partial.preserveOrigins, true);
  assert.deepEqual(partial.origins, []);
  assert.deepEqual(partial.opfsManifests, []);
  assert.equal(complete.origins[0].origin, healthy);
  assert.equal(complete.preserveOrigins, undefined);
  await ack(socket, partial, 1);
  assert.deepEqual((await status(f)).captureWarnings, result.captureWarnings);
  blocked = false;
  await f.tick(500);
  const recovered = pushes(socket).at(-1);
  assert.equal(recovered.baseEpoch, 1);
  assert.deepEqual(recovered.origins.map((o) => o.origin), [origin, other]);
  assert.deepEqual((await status(f)).captureWarnings, result.captureWarnings);
  await ack(socket, recovered, 2);
  assert.deepEqual((await status(f)).captureWarnings, []);
  safe(f.stored);
});

test("a stale full acknowledgment cannot clear a newer failure, and matching recapture needs no push", async () => {
  const { f, socket } = await fixture();
  f.chrome.scripting.executeScript = async () => failure("IDB_BLOCKED");
  await sync(f);
  f.chrome.scripting.executeScript = async () => captured(storage);
  await f.tick(500);
  const [full] = pushes(socket);
  f.chrome.scripting.executeScript = async () => failure("OPFS_BUSY");
  await sync(f);
  await ack(socket, full, 1);
  assert.equal((await status(f)).captureWarnings[0].code, "OPFS_BUSY");
  f.chrome.scripting.executeScript = async () => captured(storage);
  await f.tick(500);
  assert.deepEqual((await status(f)).captureWarnings, []);
  assert.equal(pushes(socket).length, 1);
});

test("an unreadable comparison holds remote cookies and storage until local edits are verified", async () => {
  for (const edited of [false, true]) {
    const { f, socket } = await fixture();
    f.chrome.scripting.executeScript = async () => captured(storage);
    await sync(f);
    await ack(socket, pushes(socket)[0], 1);
    f.chrome.scripting.executeScript = async () => failure("IDB_ABORTED");
    const remote = frame("SiteBundleUpdate", {
      nodeId: "peer", epoch: 5, cookies: [cookie], origins: [{ ...storage, localStorage: { draft: "remote" } }],
    });
    await socket.receive(remote);
    await socket.receive({ ...remote, epoch: 4 });
    assert.deepEqual((await status(f)).pendingReloadOrigins, []);
    assert.deepEqual(f.cookies, []);
    assert.equal(pushes(socket).length, 1);
    assert.equal((await status(f)).captureWarnings[0].attempts, 1);
    f.chrome.scripting.executeScript = async () => captured(edited ?
      { ...storage, localStorage: { draft: "offline" } } : storage);
    await f.tick(500);
    if (edited) {
      assert.deepEqual((await status(f)).pendingReloadOrigins, []);
      const edit = pushes(socket)[1];
      assert.equal(edit.baseEpoch, 1);
      assert.equal(edit.origins[0].localStorage.draft, "offline");
      await ack(socket, edit, 2);
    }
    assert.deepEqual((await status(f)).captureWarnings, []);
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    assert.deepEqual(f.cookies, []);
  }
});

test("actual capture failure suppresses even the first cookie push to an older companion", async () => {
  const f = await worker(enabled());
  const socket = f.sockets[0];
  socket.open();
  await socket.receive({ tag: "Welcome", protocolVersion: 1, vaults: [],
    acceptedCapabilities: socket.sent[0].capabilities.filter((c) => c !== "cookie-snapshots") });
  f.tabs.push(tab);
  f.cookies.push(cookie);
  f.chrome.scripting.executeScript = async () => failure("LOCAL_STORAGE_DENIED");
  await f.tick();
  assert.equal((await status(f)).captureWarnings[0].code, "LOCAL_STORAGE_DENIED");
  assert.deepEqual(pushes(socket), []);
  await socket.receive(frame("FlushRequest", { requestId: "old" }));
  assert.equal(socket.sent.at(-1).flushed, false);
});

test("malformed OPFS receipts preserve storage while companion outages and auth remain global", async () => {
  const meta = { path: secret, size: 1, lastModified: 1 };
  for (const fault of ["receipt", "auth", "offline"]) {
    const { f, socket } = await fixture({
      "/v1/opfs/chunk": () => {
        if (fault === "offline") throw new TypeError(secret);
        if (fault === "auth") return new Response(secret, { status: 401 });
        return Response.json({ ...meta, origin, complete: true, rootHash: secret });
      },
    });
    f.chrome.scripting.executeScript = async ({ func }) => func.name === "captureOriginStorage"
      ? captured({ ...storage, opfsPending: [meta], opfsComplete: false })
      : [{ documentId: "doc", result: { ok: true, value: "YQ==" } }];
    f.cookies.push(cookie);
    const result = await sync(f);
    safe(result);
    if (fault === "receipt") {
      assert.equal(result.captureWarnings[0].code, "OPFS_INVALID_RECEIPT");
      assert.equal(result.error, "");
      const [push] = pushes(socket);
      assert.equal(push.preserveOrigins, true);
      assert.deepEqual(push.origins, []);
      assert.deepEqual(push.opfsManifests, []);
    } else {
      assert.match(result.error, fault === "offline" ? /reach sq/ : /token/);
      assert.deepEqual(pushes(socket), []);
      assert.deepEqual((await status(f)).captureWarnings, []);
    }
  }
});

test("restored host access resets the cooldown and preserves warnings until a matching ack", async () => {
  const { f } = await fixture();
  f.chrome.scripting.executeScript = async () => failure("INJECTION_DENIED");
  await sync(f);
  f.chrome.scripting.executeScript = async () => captured(storage);
  const next = f.nextSocket();
  f.emit("permissions.onAdded", { origins: [origin + "/*"] });
  await next;
  const socket = await connect(f);
  assert.equal(pushes(socket).length, 1);
  assert.equal((await status(f)).captureWarnings[0].code, "INJECTION_DENIED");
  await ack(socket, pushes(socket)[0], 1);
  assert.deepEqual((await status(f)).captureWarnings, []);
});

test("status and live progress are scoped to the linked Space and recognized devices and labels", async () => {
  const metrics = { stage: "Announced", bytesVerified: 42, bytesNeeded: 58,
    currentAction: "receivingBlocks", blockingReason: "peerOffline" };
  const progress = {
    spaces: [{ vaultId, ...metrics, sites: [secret] }, { vaultId: secret, ...metrics }],
    peers: [
      { deviceId: "known", spaces: [{ vaultId, ...metrics, stage: "Complete" }] },
      { deviceId: "other", spaces: [{ vaultId: secret, ...metrics }] },
      { deviceId: secret, ...metrics },
    ],
  };
  const data = {
    p2p: { peers: [{ nodeId: "known" }, { nodeId: "other" }] }, syncProgress: progress,
    sync: [{ vaultId, cookies: { count: 1, value: secret }, origins: { localStorageKeys: secret } }],
  };
  const { f, socket } = await fixture({ "/v1/status": data });
  const first = await status(f);
  safe(first);
  const summary = first.summary.syncProgress;
  assert.equal(summary.space.stage, "Announced");
  assert.equal(summary.peers.length, 1);
  assert.deepEqual(summary.peers[0], { ...metrics, deviceId: "known", stage: "Complete",
    currentAction: "Receiving blocks", blockingReason: "Peer offline" });
  await socket.receive({ tag: "SyncProgress", vaultId: secret, progress: { spaces: [{ vaultId, stage: "Applied" }] } });
  assert.deepEqual((await status(f)).summary.syncProgress, summary);
  await socket.receive({ tag: "SyncProgress", progress: {
    spaces: [{ vaultId, stage: "Applied", bytesNeeded: -1, currentAction: secret, blockingReason: secret }],
  } });
  const last = await status(f);
  safe(last);
  assert.equal(last.summary.syncProgress.space.stage, "Applied");
  assert.equal(last.summary.syncProgress.space.bytesNeeded, undefined);
  await socket.receive({ tag: "SyncProgress", syncProgress: {
    spaces: [{ vaultId, state: "blocked", blockingReason: "Corrupt data" }],
    peers: [{ deviceId: "known", spaces: [{ vaultId, state: "blocked", blockingReason: "Access revoked" }] }],
  } });
  const reasons = (await status(f)).summary.syncProgress;
  assert.equal(reasons.space.stage, "Blocked");
  assert.equal(reasons.space.blockingReason, "Corrupt data");
  assert.equal(reasons.peers[0].stage, "Blocked");
  assert.equal(reasons.peers[0].blockingReason, "Access revoked");
  delete data.syncProgress;
  assert.equal((await f.message({ type: "status", refresh: true })).summary.syncProgress, undefined);
});

test("navigation during verification holds the remote head and stops file bytes before upload", async () => {
  const { f, socket } = await fixture();
  f.chrome.scripting.executeScript = async () => captured(storage);
  await sync(f);
  await ack(socket, pushes(socket)[0], 1);
  const meta = { path: secret, size: 1, lastModified: 1 };
  f.chrome.scripting.executeScript = async ({ func }) => {
    if (func.name === "captureOriginStorage")
      return captured({ ...storage, opfsPending: [meta], opfsComplete: false });
    f.emit("tabs.onUpdated", tab.id, { status: "loading" }, tab);
    return [{ documentId: "doc", result: { ok: true, value: "YQ==" } }];
  };
  await socket.receive(frame("SiteBundleUpdate", {
    nodeId: "peer", epoch: 3, cookies: [cookie], origins: [{ ...storage, localStorage: { draft: "remote" } }],
  }));
  assert.deepEqual(f.cookies, []);
  assert.deepEqual((await status(f)).pendingReloadOrigins, []);
  assert.equal((await status(f)).error, "");
  assert.equal(f.requests.some((r) => r.url.includes("/opfs/chunk")), false);
  f.chrome.scripting.executeScript = async () => captured(storage, "replacement");
  f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
  await f.tick();
  assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
});

test("cookie-only acknowledgments preserve encrypted storage digests and OPFS references", async () => {
  const file = { path: secret, size: 1, lastModified: 1 };
  let uploads = 0;
  const { f, socket } = await fixture({
    "/v1/opfs/chunk": () => {
      uploads++;
      return Response.json({ origin, ...file, complete: true, rootHash: "c".repeat(64) });
    },
  });
  f.cookies.push({ ...cookie });
  const capture = async ({ func, args }) => {
    if (func.name === "readSiteFileChunk") return [{ documentId: "doc", result: { ok: true, value: "YQ==" } }];
    return captured(args[1] ? [file] : { ...storage, opfsPending: [file], opfsComplete: false });
  };
  f.chrome.scripting.executeScript = capture;
  await sync(f);
  await ack(socket, pushes(socket)[0], 1);
  const read = vm.runInNewContext(load("state.js") + "\nreadSavedState", {
    chrome: f.chrome, crypto, TextEncoder, TextDecoder, Blob, Response, DecompressionStream, atob, btoa,
  });
  const version = async () => (await read(f.stored.daemonToken, vaultId)).saved.versions[0][1];
  const initial = await version();
  assert.equal(initial.files.length, 1);
  assert.ok(initial.storageHash);
  f.cookies[0].value = "rotated";
  f.chrome.scripting.executeScript = async () => failure("IDB_ACCESS_DENIED");
  await sync(f);
  const partial = pushes(socket)[1];
  assert.equal(partial.preserveOrigins, true);
  assert.deepEqual(partial.origins, []);
  assert.deepEqual(partial.opfsManifests, []);
  await ack(socket, partial, 2);
  const preserved = await version();
  assert.equal(preserved.storageHash, initial.storageHash);
  assert.deepEqual(preserved.files, initial.files);
  assert.deepEqual(preserved.origins, initial.origins);
  assert.equal((await status(f)).captureWarnings.length, 1);
  safe(f.stored);
  f.chrome.scripting.executeScript = capture;
  assert.deepEqual((await retry(f)).captureWarnings, []);
  assert.equal(uploads, 1);
});

// A page whose timers follow a simulated clock, so long reads take no real time.
function clockPage() {
  let now = 0, next = 0;
  const timers = new Map();
  const p = page();
  Object.assign(p.context, {
    setTimeout(fn, ms) {
      assert.equal(ms, 8000);
      timers.set(++next, { fn, at: now + ms });
      return next;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  p.advance = (ms) => {
    now += ms;
    for (const [id, { fn, at }] of [...timers]) if (at <= now && timers.delete(id)) fn();
  };
  p.timers = timers;
  p.run(`
    let closed = 0, aborted = 0;
    const cursors = {}, remaining = { first: 60, second: 60 };
    const tx = {
      objectStore: (name) => ({ indexNames: [], keyPath: null, openCursor: () => (cursors[name] = {}) }),
      abort() { aborted++; },
    };
    const db = { name: "large", version: 1, objectStoreNames: ["first", "second"],
      transaction: () => tx, close() { closed++; } };
    const request = { result: db };
    indexedDB.databases = () => [{ name: "large", version: 1 }];
    indexedDB.open = () => request;
    function step(name) {
      const cursor = cursors[name];
      const n = remaining[name]--;
      cursor.result = n > 0 ? { key: n, value: { n }, continue() {} } : null;
      cursor.onsuccess();
    }
  `);
  return p;
}

test("an IndexedDB read may exceed 8 seconds while records arrive, but a stalled cursor still times out", async () => {
  const p = clockPage();
  const result = p.capture(origin);
  await settle();
  p.run("request.onsuccess()");
  await settle();
  // 120 records, 100 ms apart, alternate between two stores for 12 simulated seconds.
  for (let i = 0; i < 60; i++) {
    for (const store of ["first", "second"]) {
      p.advance(100);
      p.run(`step(${JSON.stringify(store)})`);
    }
  }
  p.advance(100);
  p.run("step('first'); step('second'); tx.oncomplete()");
  const done = await result;
  assert.equal(done.ok, true);
  assert.deepEqual([...done.value.indexedDb[0].stores].map((store) => store.records.length), [60, 60]);
  assert.equal(p.run("closed"), 1);
  assert.equal(p.timers.size, 0);

  const stalled = clockPage();
  const pending = stalled.capture(origin);
  await settle();
  stalled.run("request.onsuccess()");
  await settle();
  for (let i = 0; i < 10; i++) {
    stalled.advance(1000);
    stalled.run("step('first')");
  }
  stalled.advance(7999);
  assert.equal(stalled.timers.size, 1);
  stalled.advance(1);
  checkIssue(await pending, "IDB_TRANSACTION_TIMEOUT");
  assert.ok(stalled.run("aborted") >= 1);
  assert.equal(stalled.run("closed"), 1);
});

test("a version change releases the database before capture finishes", async () => {
  const p = database();
  const result = p.capture(origin);
  await settle();
  p.run("request.onsuccess()");
  await settle();
  p.run("db.onversionchange()");
  assert.equal(p.run("closed"), 1);
  checkIssue(await result, "IDB_VERSION_CHANGED");
  assert.equal(p.run("closed"), 1);
});

test("lasting or unverifiable capture failures keep the warning without holding remote logins", async () => {
  for (const [code, close] of [
    ["IDB_NON_EXTRACTABLE_KEY", true],
    ["IDB_BLOCKED", true],
    ["IDB_NON_EXTRACTABLE_KEY", false],
    ["IDB_UNSUPPORTED_RECORD", false],
    ["OPFS_UNAVAILABLE", false],
  ]) {
    const { f, socket } = await fixture();
    f.chrome.scripting.executeScript = async () => captured(storage);
    await sync(f);
    await ack(socket, pushes(socket)[0], 1);
    f.chrome.scripting.executeScript = async () => failure(code);
    await sync(f);
    assert.equal((await status(f)).captureWarnings[0].code, code);
    if (close) {
      f.tabs.length = 0;
      f.emit("tabs.onRemoved", tab.id);
      await f.tick();
    }
    const login = { ...cookie, value: "remote-login" };
    await socket.receive(frame("SiteBundleUpdate", { nodeId: "peer", epoch: 5, cookies: [login], origins: [] }));
    await f.tick();
    assert.deepEqual(f.cookies.map((c) => c.value), ["remote-login"], code);
    const state = await status(f);
    assert.equal(state.error, "");
    assert.equal(state.captureWarnings[0].code, code);
    // Remote storage still waits for an explicit restore, and local storage is never published.
    await socket.receive(frame("SiteBundleUpdate", {
      nodeId: "peer", epoch: 6, cookies: [login], origins: [{ ...storage, localStorage: { draft: "remote" } }],
    }));
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    await sync(f);
    await f.tick();
    assert.equal(pushes(socket).length, 1);
    // This jar keeps every write.
    assert.deepEqual([...new Set(f.cookies.map((c) => c.value))], ["remote-login"]);
  }
});

test("single page app route changes keep the capture cooldown until the document changes", async () => {
  const { f } = await fixture();
  let count = 0;
  f.chrome.scripting.executeScript = async () => { count++; return failure("IDB_NON_EXTRACTABLE_KEY"); };
  await sync(f);
  assert.equal(count, 1);
  assert.equal((await status(f)).captureWarnings[0].cooldown, true);
  for (let i = 0; i < 5; i++) {
    const url = origin + "/route/" + i;
    f.emit("tabs.onUpdated", tab.id, { url }, { ...tab, url });
    await sync(f);
  }
  assert.equal(count, 1);
  const [warning] = (await status(f)).captureWarnings;
  assert.equal(warning.cooldown, true);
  assert.equal(warning.attempts, 1);
  f.emit("tabs.onUpdated", tab.id, { status: "loading" }, tab);
  f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
  await f.tick();
  assert.equal(count, 2);
});

test("a flush behind a slow capture answers within the handoff budget and never publishes late", async () => {
  const { f, socket } = await fixture();
  const slow = Promise.withResolvers();
  let count = 0;
  f.chrome.scripting.executeScript = async () => {
    count++;
    return slow.promise;
  };
  const running = sync(f);
  await settle();
  assert.equal(count, 1);
  const flush = socket.receive(frame("FlushRequest", { requestId: "handoff" }));
  await settle();
  assert.equal(socket.sent.some((m) => m.tag === "FlushAck"), false);
  const budget = [...f.timers.values()].find((t) => t.ms > 0 && t.ms < 2000)?.ms;
  assert.ok(budget >= 1500 && budget <= 1800, String(budget));
  await f.tick(budget);
  await flush;
  assert.deepEqual(socket.sent.at(-1), frame("FlushAck", { requestId: "handoff", flushed: false }));
  slow.resolve(captured(storage));
  await running;
  await f.tick();
  assert.deepEqual(pushes(socket), []);
  assert.equal(count, 1);
  f.chrome.scripting.executeScript = async () => captured(storage);
  await sync(f);
  assert.equal(pushes(socket).length, 1);
});

test("retry needs a running session and a valid site, and exclusion forgets saved warnings", async () => {
  const { f } = await fixture();
  f.chrome.scripting.executeScript = async () => failure("IDB_NON_EXTRACTABLE_KEY");
  await sync(f);
  assert.match((await f.message({ type: "retryCapture" })).error, /Open the affected site/);
  assert.match((await f.message({ type: "retryCapture", origin: "not a url" })).error, /excluded/);
  await f.message({ type: "pause", paused: true });
  const paused = await retry(f);
  assert.equal(paused.ok, false);
  assert.match(paused.error, /Resume sync/);
  await f.message({ type: "pause", paused: false });
  await connect(f);
  assert.equal((await status(f)).captureWarnings.length, 1);
  const read = vm.runInNewContext(load("state.js") + "\nreadSavedState", {
    chrome: f.chrome, crypto, TextEncoder, TextDecoder, Blob, Response, DecompressionStream, atob, btoa,
  });
  const saved = async () => (await read(f.stored.daemonToken, vaultId)).saved.captureWarnings;
  assert.equal((await saved()).length, 1);
  await f.message({ type: "excludeSite", host: siteKey, excluded: true });
  assert.equal((await saved()).length, 0);
  await f.message({ type: "excludeSite", host: siteKey, excluded: false });
  assert.deepEqual((await status(f)).captureWarnings, []);
});

test("partial live progress keeps omitted fields and never borrows another Space's peer totals", async () => {
  const data = {
    p2p: { peers: [{ nodeId: "known" }, { nodeId: "other" }] },
    syncProgress: {
      spaces: [{ vaultId, stage: "Transferring", bytesNeeded: 10 }],
      peers: [
        { deviceId: "known", spaces: [{ vaultId, stage: "Receiving" }] },
        { deviceId: "other", stage: "Blocked", bytesNeeded: 99 },
      ],
    },
    sync: [],
  };
  const { f, socket } = await fixture({ "/v1/status": data });
  const progress = async () => JSON.parse(JSON.stringify((await status(f)).summary.syncProgress));
  assert.deepEqual(await progress(), {
    space: { stage: "Transferring", bytesNeeded: 10 },
    peers: [{ deviceId: "known", stage: "Receiving" }],
  });
  await socket.receive({ tag: "SyncProgress", progress: { spaces: [{ vaultId, stage: "Applying" }] } });
  assert.deepEqual(await progress(), { space: { stage: "Applying" }, peers: [{ deviceId: "known", stage: "Receiving" }] });
  await socket.receive({ tag: "SyncProgress", progress: { peers: [{ deviceId: "known", stage: "Offline" }] } });
  assert.deepEqual((await progress()).peers, [{ deviceId: "known", stage: "Receiving" }]);
  await socket.receive({ tag: "SyncProgress", vaultId, progress: { peers: [{ deviceId: "other", stage: "Waiting" }] } });
  assert.deepEqual(await progress(), {
    space: { stage: "Applying" },
    peers: [{ deviceId: "known", stage: "Receiving" }, { deviceId: "other", stage: "Waiting" }],
  });
  await socket.receive({ tag: "SyncProgress", progress: { peers: [{ deviceId: "known", spaces: [{ vaultId }] }] } });
  assert.deepEqual((await progress()).peers, [{ deviceId: "other", stage: "Waiting" }]);
});
