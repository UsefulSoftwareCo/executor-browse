import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { worker, enabled, connect, load, captured } from "./worker-fixture.mjs";

// Chrome discards session cookies when the browser closes. That must not reach sq as a
// logout for every paired device, but a deletion in a running browser still must.
const siteKey = "example.co.uk";
const origin = "https://news.example.co.uk";
const later = Date.now() / 1000 + 3600;
const K = { domain: ".example.co.uk", path: "/", name: "keep", value: "persistent-secret-1", session: false, expirationDate: later };
const S = { domain: ".example.co.uk", path: "/", name: "sid", value: "session-secret-1", session: true };
const X = { domain: ".excluded.co.uk", path: "/", name: "x", value: "excluded-secret-1", session: true };
const storage = { origin, localStorage: { draft: "a" }, indexedDb: [], opfs: [], opfsComplete: true };

const pushes = (socket, site = siteKey) =>
  socket.sent.filter((m) => m.tag === "SiteBundlePush" && m.siteKey === site);
const names = (push) => push.cookies.map((c) => c.name).sort();

async function ack(socket, push, epoch) {
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: "personal", siteKey: push.siteKey, requestId: push.requestId,
    epoch, nodeId: "local", applied: true,
  });
}

// Sync K and S once, with an optional open tab whose storage is captured.
async function synced({ tab = false, extra = {}, routes } = {}) {
  const f = await worker({ ...enabled(), ...extra }, routes);
  f.cookies.push({ ...K }, { ...S });
  if (extra.excludedSites) f.cookies.push({ ...X });
  if (tab) {
    f.tabs.push({ id: 8, url: origin + "/", active: true });
    f.chrome.scripting.executeScript = async () => captured(structuredClone(storage));
  }
  const socket = await connect(f);
  const [push] = pushes(socket);
  assert.deepEqual(names(push), ["keep", "sid"]);
  await ack(socket, push, 1);
  return f;
}

// A new worker on the saved state. Without `session` it models a browser restart.
async function relaunch(f, { cookies, session, tab = false, extra = {} }) {
  const g = await worker({ ...f.stored, ...extra }, {}, session);
  g.cookies.push(...cookies.map((c) => ({ ...c })));
  if (tab) {
    g.tabs.push({ id: 8, url: origin + "/", active: true });
    g.chrome.scripting.executeScript = async () => captured(structuredClone(storage));
  }
  return g;
}

for (const tab of [false, true]) {
  test(`a browser restart that drops a session cookie publishes nothing (${tab ? "open tab" : "no tab"})`, async () => {
    const f = await synced({ tab });
    const g = await relaunch(f, { cookies: [K], tab });
    const socket = await connect(g);
    await g.message({ type: "sync" });
    await g.tick();
    await g.message({ type: "sync" });
    assert.deepEqual(pushes(socket), [], "restart must not push [K] and log out peers");
    assert.equal(g.calls.some(([m]) => m === "cookies.set"), false, "the dropped session cookie is not resurrected");
  });
}

test("a session cookie deleted in the running browser still syncs, also after a worker restart", async () => {
  for (const restartWorker of [false, true]) {
    const f = await synced();
    let g = f, socket = f.sockets.at(-1);
    const before = pushes(socket).length;
    g.cookies.splice(g.cookies.findIndex((c) => c.name === "sid"), 1);
    if (restartWorker) {
      g = await relaunch(f, { cookies: [K], session: f.session });
      socket = await connect(g);
    }
    await g.message({ type: "sync" });
    const push = pushes(socket)[restartWorker ? 0 : before];
    assert.ok(push, restartWorker ? "worker restart" : "same worker");
    assert.deepEqual(names(push), ["keep"]);
  }
});

test("a session cookie deleted with its tab closed still syncs without erasing storage", async () => {
  const f = await synced({ tab: true });
  const socket = f.sockets.at(-1);
  f.tabs.length = 0;
  f.cookies.splice(f.cookies.findIndex((c) => c.name === "sid"), 1);
  await f.message({ type: "sync" });
  const push = pushes(socket)[1];
  assert.ok(push, "logout with the tab closed must reach sq");
  assert.equal(push.preserveOrigins, true);
  assert.deepEqual(names(push), ["keep"]);
});

function cookieChange(f, cookie, removed, cause = "explicit") {
  f.emit("cookies.onChanged", { cookie: { ...cookie, storeId: "0" }, removed, cause });
}

for (const cause of ["explicit", "expired_overwrite"]) {
  test(`offline sign-out (${cause}) survives a browser restart before reconnect`, async () => {
    const f = await synced({ tab: true });
    f.sockets.at(-1).close();
    const removed = f.cookies.pop();
    cookieChange(f, removed, true, cause);
    await f.tick();
    const g = await relaunch(f, { cookies: [K] });
    const socket = await connect(g);
    const [push] = pushes(socket);
    assert.ok(push, "a logout observed before closing Chrome must reach sq");
    assert.equal(push.baseEpoch, 1);
    assert.equal(push.preserveOrigins, true);
    assert.deepEqual(names(push), ["keep"]);
    await ack(socket, push, 2);
    const h = await relaunch(g, { cookies: [K] });
    assert.deepEqual(pushes(await connect(h)), []);
  });
}

test("removing the last session cookie after an offline rotation still signs out after restart", async () => {
  const f = await worker(enabled());
  f.cookies.push({ ...S });
  const socket = await connect(f);
  await ack(socket, pushes(socket)[0], 1);
  socket.close();
  cookieChange(f, f.cookies.pop(), true, "overwrite");
  const rotated = { ...S, value: "rotated" };
  cookieChange(f, rotated, false);
  cookieChange(f, rotated, true, "expired_overwrite");
  await f.tick();
  const g = await relaunch(f, { cookies: [] });
  const [logout] = pushes(await connect(g));
  assert.ok(logout);
  assert.deepEqual(logout.cookies, []);
  assert.equal(logout.baseEpoch, 1);
});

test("a replacement, eviction or unrelated removal is not a pending sign-out on restart", async () => {
  for (const action of ["same", "different", "overwrite", "evicted", "expired", "other scope"]) {
    const f = await synced();
    f.sockets.at(-1).close();
    if (action === "other scope") {
      cookieChange(f, { ...S, path: "/another" }, true);
    } else {
      const replaced = action === "same" || action === "different";
      cookieChange(f, f.cookies.pop(), true, replaced ? "explicit" : action);
      if (replaced) {
        f.cookies.push({ ...S, value: action === "same" ? S.value : "new" });
        cookieChange(f, f.cookies.at(-1), false);
      }
    }
    await f.tick();
    const g = await relaunch(f, { cookies: [K] });
    assert.deepEqual(pushes(await connect(g)), [], action);
  }
});

test("a saved sign-out waits for site access and remains private until sync is allowed", async () => {
  const f = await synced();
  f.sockets.at(-1).close();
  cookieChange(f, f.cookies.pop(), true);
  await f.tick();
  const g = await relaunch(f, { cookies: [K], extra: { paused: true } });
  assert.equal(g.sockets.length, 0);
  await g.message({ type: "excludeSite", host: siteKey, excluded: true });
  await g.message({ type: "pause", paused: false });
  assert.deepEqual(pushes(await connect(g)), []);
  g.chrome.permissions.contains = async () => false;
  await g.message({ type: "excludeSite", host: siteKey, excluded: false });
  assert.deepEqual(pushes(await connect(g)), []);
  const h = await relaunch(g, { cookies: [K] });
  const [push] = pushes(await connect(h));
  assert.ok(push);
  assert.deepEqual(names(push), ["keep"]);
  for (const item of [K, S]) assert.equal(JSON.stringify([g.stored, g.session]).includes(item.value), false);
});

test("a session seen again on resume cancels an unacknowledged offline sign-out", async () => {
  const f = await synced();
  f.sockets.at(-1).close();
  cookieChange(f, f.cookies.pop(), true);
  await f.tick();
  await f.message({ type: "pause", paused: true });
  f.cookies.push({ ...S });
  await f.message({ type: "pause", paused: false });
  assert.deepEqual(pushes(await connect(f)), []);
  const g = await relaunch(f, { cookies: [K] });
  assert.deepEqual(pushes(await connect(g)), []);
});

test("a cookie read begun before sign-out cannot cancel it after the event", async () => {
  const f = await synced();
  const socket = f.sockets.at(-1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const query = f.chrome.tabs.query;
  let queries = 0;
  f.chrome.tabs.query = async (...args) => {
    // The first query sends tabs. The second follows the cookie read.
    if (++queries === 2) {
      entered.resolve();
      await release.promise;
    }
    return query(...args);
  };
  const syncing = f.message({ type: "sync" });
  await entered.promise;
  cookieChange(f, f.cookies.pop(), true);
  socket.close();
  await f.tick();
  release.resolve();
  await syncing;
  const g = await relaunch(f, { cookies: [K] });
  const [logout] = pushes(await connect(g));
  assert.ok(logout);
  assert.deepEqual(names(logout), ["keep"]);
});

test("a cookie removal that wakes a suspended worker survives closing Chrome while offline", async () => {
  const f = await synced();
  const wake = (emit) => cookieChange({ emit }, S, true, "expired_overwrite");
  const g = await worker(f.stored, {}, f.session, wake);
  g.cookies.push(K);
  await g.tick();
  const h = await relaunch(g, { cookies: [K] });
  const [logout] = pushes(await connect(h));
  assert.ok(logout);
  assert.deepEqual(names(logout), ["keep"]);
});

test("a removal that wakes a paused, excluded or unlinked worker is ignored", async () => {
  const f = await synced();
  const wake = (emit) => cookieChange({ emit }, S, true);
  for (const overrides of [{ paused: true }, { excludedSites: [siteKey] }, { consented: false }]) {
    const g = await worker({ ...f.stored, ...overrides }, {}, f.session, wake);
    await g.tick();
    assert.deepEqual(g.stored["sync:personal"], f.stored["sync:personal"]);
    assert.equal(g.timers.size, 0);
    assert.deepEqual(g.calls.filter(([m]) => m.startsWith("cookies.")), []);
  }
});

test("an acknowledgment of a pre-logout snapshot cannot forget a later deletion", async () => {
  const f = await synced();
  const socket = f.sockets.at(-1);
  f.cookies[0].value = "updated";
  await f.message({ type: "sync" });
  const older = pushes(socket)[1];
  assert.deepEqual(names(older), ["keep", "sid"]);
  cookieChange(f, f.cookies.pop(), true);
  await f.tick();
  assert.equal(pushes(socket).length, 2);
  await ack(socket, older, 2);
  socket.close();
  await f.tick();
  const g = await relaunch(f, { cookies: f.cookies });
  const [logout] = pushes(await connect(g));
  assert.ok(logout);
  assert.equal(logout.baseEpoch, 2);
  assert.deepEqual(names(logout), ["keep"]);
});

test("changes during an in-flight push wait for its ack and then push on the new baseEpoch", async () => {
  const f = await synced();
  const socket = f.sockets.at(-1);
  f.cookies[0].value = "v2";
  await f.message({ type: "sync" });
  const first = pushes(socket)[1];
  assert.equal(first.baseEpoch, 1);
  f.cookies[0].value = "v3";
  cookieChange(f, f.cookies[0], false);
  await f.tick();
  // Must not pipeline a second push on stale baseEpoch 1 while `first` is unacknowledged.
  assert.equal(pushes(socket).length, 2);
  await ack(socket, first, 2);
  await f.tick();
  const second = pushes(socket)[2];
  assert.ok(second);
  assert.equal(second.baseEpoch, 2);
  assert.equal(second.cookies.find((c) => c.name === "keep")?.value, "v3");
});

test("a pending offline sign-out is submitted before a newer remote version on cold reconnect", async () => {
  const f = await synced();
  f.sockets.at(-1).close();
  cookieChange(f, f.cookies.pop(), true);
  await f.tick();
  const g = await relaunch(f, { cookies: [K] });
  const socket = g.sockets[0];
  socket.open();
  await socket.receive({
    tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities: socket.sent[0].capabilities,
  });
  await socket.receive({
    tag: "SiteBundleUpdate", vaultId: "personal", siteKey, epoch: 2, nodeId: "peer",
    cookies: [K, { ...S, value: "remote" }], origins: [], opfsManifests: [],
  });
  const [logout] = pushes(socket);
  assert.ok(logout);
  assert.equal(logout.baseEpoch, 1);
  assert.deepEqual(names(logout), ["keep"]);
  assert.equal(g.calls.some(([m]) => m === "cookies.set"), false);
});

test("after a restart, rotations, new logins and explicit deletions still sync", async () => {
  const f = await synced();
  // Rotation of the persistent cookie.
  let g = await relaunch(f, { cookies: [{ ...K, value: "persistent-secret-2" }] });
  let socket = await connect(g);
  let [push] = pushes(socket);
  assert.deepEqual(push.cookies.map((c) => c.value), ["persistent-secret-2"]);
  // A new login after the restart, then an explicit logout in the same browser session.
  g = await relaunch(f, { cookies: [K] });
  socket = await connect(g);
  assert.equal(pushes(socket).length, 0);
  g.cookies.push({ ...S, value: "session-secret-2" });
  await g.message({ type: "sync" });
  [push] = pushes(socket);
  assert.deepEqual(names(push), ["keep", "sid"]);
  await ack(socket, push, 2);
  g.cookies.splice(g.cookies.findIndex((c) => c.name === "sid"), 1);
  await g.message({ type: "sync" });
  assert.equal(pushes(socket).length, 2);
  assert.deepEqual(names(pushes(socket)[1]), ["keep"]);
});

test("session cookies kept by session restore are adopted, so a later deletion syncs", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K, S] });
  const socket = await connect(g);
  assert.equal(pushes(socket).length, 0);
  g.cookies.splice(g.cookies.findIndex((c) => c.name === "sid"), 1);
  await g.message({ type: "sync" });
  const [push] = pushes(socket);
  assert.ok(push, "deleting a restored session cookie is a logout");
  assert.deepEqual(names(push), ["keep"]);
});

test("a remote update after a restart applies without an offline logout push", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K] });
  const socket = await connect(g);
  await socket.receive({
    tag: "SiteBundleUpdate", vaultId: "personal", siteKey, epoch: 3, nodeId: "peer",
    cookies: [{ ...K, value: "persistent-remote" }, S], origins: [], opfsManifests: [],
  });
  assert.equal(pushes(socket).length, 0);
  assert.equal(g.cookies.find((c) => c.name === "keep" && c.value === "persistent-remote") !== undefined, true);
});

test("exclusions and pause are honored across a restart", async () => {
  const f = await synced({ extra: { excludedSites: ["excluded.co.uk"] } });
  assert.equal(pushes(f.sockets.at(-1), "excluded.co.uk").length, 0);
  // Restart into a paused browser: nothing connects or pushes until resume.
  const g = await relaunch(f, { cookies: [K, X], extra: { paused: true } });
  assert.equal(g.sockets.length, 0);
  g.cookies[0].value = "persistent-secret-3";
  await g.message({ type: "pause", paused: false });
  const socket = await connect(g);
  const [push] = pushes(socket);
  assert.deepEqual(push.cookies.map((c) => c.value), ["persistent-secret-3"], "the paused-time edit is kept");
  assert.equal(socket.sent.some((m) => m.tag === "SiteBundlePush" && m.siteKey === "excluded.co.uk"), false);
});

test("restart tracking stores no cookie contents outside the encrypted state", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K] });
  await connect(g);
  const plain = JSON.stringify([g.stored, g.session, f.session]);
  for (const c of [K, S, X]) assert.equal(plain.includes(c.value), false, c.name);
  assert.deepEqual(Object.keys(g.session), g.session.browserSession ? ["browserSession"] : []);
});

test("handoff after restarting cannot publish a dropped session as a logout", async () => {
  for (const tab of [false, true]) {
    const f = await synced({ tab });
    const g = await relaunch(f, { cookies: [K] });
    const socket = await connect(g);
    await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "handoff", siteKey });
    assert.equal(socket.sent.at(-1).tag, "FlushAck");
    assert.equal(socket.sent.at(-1).flushed, true);
    assert.equal(pushes(socket).length, 0);
    g.cookies[0].value = "new-persistent";
    await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "edited", siteKey });
    const [push] = pushes(socket);
    assert.equal(push.cookies[0].value, "new-persistent");
    if (tab) assert.equal(push.preserveOrigins, true);
  }
});

test("opening an empty tab after a restart does not log out paired browsers", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K], tab: true });
  g.chrome.scripting.executeScript = async () => captured({ ...storage, localStorage: {} });
  const socket = await connect(g);
  assert.equal(pushes(socket).length, 0);
  g.chrome.scripting.executeScript = async () => captured(structuredClone(storage));
  await g.message({ type: "sync" });
  assert.deepEqual(pushes(socket)[0].origins[0].localStorage, { draft: "a" });
});

test("deleting the last cookie while paused in this browser session syncs on resume", async () => {
  const f = await worker(enabled());
  f.cookies.push({ ...S });
  const socket = await connect(f);
  await ack(socket, pushes(socket)[0], 1);
  await f.message({ type: "pause", paused: true });
  f.cookies.length = 0;
  await f.message({ type: "pause", paused: false });
  const next = await connect(f);
  const [push] = pushes(next);
  assert.ok(push);
  assert.deepEqual(push.cookies, []);
  assert.equal(push.baseEpoch, 1);
});

test("partial session restore distinguishes an observed logout from cookies never restored", async () => {
  const f = await worker(enabled());
  f.cookies.push({ ...S }, { ...S, name: "sid2" }, { ...K });
  const first = await connect(f);
  await ack(first, pushes(first)[0], 1);
  const g = await relaunch(f, { cookies: [K, S] });
  assert.equal(pushes(await connect(g)).length, 0);
  const h = await relaunch(g, { cookies: [K], session: g.session });
  const [push] = pushes(await connect(h));
  assert.ok(push);
  assert.deepEqual(names(push), ["keep"]);
});

test("a naturally expired persistent cookie still leaves an active synced site", async () => {
  const f = await worker(enabled());
  f.cookies.push({ ...K, expirationDate: Date.now() / 1000 - 1 }, { ...S });
  const socket = await connect(f);
  await ack(socket, pushes(socket)[0], 1);
  f.cookies.shift();
  await f.message({ type: "sync" });
  const push = pushes(socket)[1];
  assert.ok(push);
  assert.deepEqual(names(push), ["sid"]);
});

test("a handoff while a subdomain is excluded does not publish a parent-cookie deletion", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K, S], session: f.session, extra: { excludedSites: ["private.example.co.uk"] } });
  const socket = await connect(g);
  await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "handoff", siteKey });
  assert.equal(socket.sent.at(-1).tag, "FlushAck");
  assert.equal(pushes(socket).length, 0);
});

test("reordered tabs, databases, files and newly opened empty origins do not publish an offline logout", async () => {
  const other = "https://books.example.co.uk";
  const empty = "https://empty.example.co.uk";
  const capture = (reverse) => async ({ args: [url] }) => {
    const order = (list) => reverse ? list.reverse() : list;
    const data = url === empty
      ? { ...storage, localStorage: {} }
      : {
          ...storage,
          indexedDb: order([{ name: "a", stores: [] }, { name: "b", stores: [] }]),
          opfs: order([{ path: "a", b64: "YQ==" }, { path: "b", b64: "Yg==" }]),
        };
    return captured({ ...data, origin: url });
  };
  const f = await worker(enabled());
  f.cookies.push({ ...K }, { ...S });
  f.tabs.push({ id: 1, url: origin }, { id: 2, url: other });
  f.chrome.scripting.executeScript = capture(false);
  const first = await connect(f);
  await ack(first, pushes(first)[0], 1);
  const g = await relaunch(f, { cookies: [K] });
  g.tabs.push(...f.tabs.toReversed(), { id: 3, url: empty });
  g.chrome.scripting.executeScript = capture(true);
  const socket = await connect(g);
  assert.equal(pushes(socket).length, 0);
  g.chrome.scripting.executeScript = async (request) => {
    const results = await capture(true)(request);
    if (request.args[0] === other) results[0].result.value.opfs[0].b64 = "Yw==";
    return results;
  };
  await g.message({ type: "sync" });
  assert.equal(pushes(socket).length, 1, "changed file contents must still sync");
});

test("a session cookie restored and deleted between captures is a real logout", async () => {
  const g = await relaunch(await synced(), { cookies: [K] });
  const socket = await connect(g);
  const cookie = { ...S, storeId: "0" };
  g.cookies.push(cookie);
  g.emit("cookies.onChanged", { cause: "explicit", cookie, removed: false });
  await g.tick();
  assert.equal(pushes(socket).length, 0);
  g.cookies.pop();
  g.emit("cookies.onChanged", { cause: "explicit", cookie, removed: true });
  await g.tick();
  assert.equal(pushes(socket).length, 1);
  assert.deepEqual(names(pushes(socket)[0]), ["keep"]);
});

test("deleting a restored cookie before the first scheduled capture still logs out peers", async () => {
  const g = await relaunch(await synced(), { cookies: [K] });
  const socket = g.sockets.at(-1);
  socket.open();
  await socket.receive({
    tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities: socket.sent[0].capabilities,
  });
  g.emit("cookies.onChanged", { cause: "explicit", cookie: { ...S, storeId: "0" }, removed: true });
  await g.tick();
  assert.equal(pushes(socket).length, 1);
  assert.deepEqual(names(pushes(socket)[0]), ["keep"]);
});

test("withholding host access leaves the saved site intact even during handoff", async () => {
  const f = await synced();
  const g = await relaunch(f, { cookies: [K], session: f.session });
  g.chrome.permissions = { contains: async () => false };
  g.chrome.cookies.getAll = async () => [];
  const socket = await connect(g);
  await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "hold", siteKey });
  assert.equal(pushes(socket).length, 0);
  assert.equal(socket.sent.at(-1).flushed, false);
  assert.match((await g.message({ type: "status" })).error, /access/i);
  g.chrome.permissions.contains = async () => true;
  g.chrome.cookies.getAll = async () => g.cookies;
  await g.message({ type: "sync" });
  assert.deepEqual(names(pushes(socket)[0]), ["keep"]);
});

test("restoring host access cannot publish a snapshot taken with access withheld", async () => {
  const f = await synced();
  const socket = f.sockets.at(-1);
  const full = f.chrome.cookies.getAll;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.chrome.permissions.contains = async () => false;
  f.chrome.cookies.getAll = async (filter) => {
    if (filter.partitionKey) {
      entered.resolve();
      await release.promise;
    }
    return [];
  };
  const capture = f.message({ type: "sync" });
  await entered.promise;
  f.chrome.cookies.getAll = full;
  f.chrome.permissions.contains = async () => true;
  f.emit("permissions.onAdded", { origins: ["http://*/*", "https://*/*"] });
  release.resolve();
  await capture;
  assert.equal(pushes(socket).length, 1, "a filtered jar was sent as a logout");
  assert.equal(socket.readyState, 3);
});

test("permission changes leave paused and unlinked browsers disconnected", async () => {
  for (const stored of [{}, { ...enabled(), paused: true }]) {
    const f = await worker(stored);
    f.emit("permissions.onRemoved", { origins: ["https://*/*"] });
    f.emit("permissions.onAdded", { origins: ["https://*/*"] });
    await f.tick();
    assert.deepEqual([f.requests, f.calls, f.sockets], [[], [], []]);
  }
});

test("a failed companion fetch distinguishes limited Chrome access from an offline companion", async () => {
  const f = await worker({}, { "/v1/health": new TypeError("Failed to fetch") });
  const check = { type: "checkCompanion" };
  assert.match((await f.message(check)).error, /reach sq/);
  f.chrome.permissions.contains = async ({ origins }) => {
    assert.deepEqual(Array.from(origins), ["http://127.0.0.1/*"]);
    return false;
  };
  const result = await f.message(check);
  assert.equal(result.code, "site-access");
  assert.match(result.error, /site access/i);
  assert.doesNotMatch(result.error, /sq serve/);
  assert.equal(f.stored.consented, false);
});

test("a pause during another site's slow capture keeps the restored session observation", async () => {
  const g = await relaunch(await synced(), { cookies: [K, S] });
  g.tabs.push({ id: 7, url: "https://slow.test/" });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  g.chrome.scripting.executeScript = async () => {
    entered.resolve();
    await release.promise;
    return captured({ ...storage, origin: "https://slow.test" });
  };
  const connected = connect(g);
  await entered.promise;
  await g.message({ type: "pause", paused: true });
  release.resolve();
  await connected;
  const h = await relaunch(g, { cookies: [K], session: g.session });
  await h.message({ type: "pause", paused: false });
  const [push] = pushes(await connect(h));
  assert.ok(push, "explicit logout after pausing must survive worker suspension");
  assert.deepEqual(names(push), ["keep"]);
});

// SHA-256 of JSON.stringify(cookieKey(S)), shared with sq and the native client.
const sidScope = "908dda37d6c75254567b5278d8d290e08aa8b3cf823b217a6ddc2e6eef01243b";

test("unrelated cookie and storage edits carry the missing session across acknowledgments and restarts", async () => {
  const f = await relaunch(await synced({ tab: true }), { cookies: [{ ...K, value: "light" }] });
  const socket = await connect(f);
  const [edit] = pushes(socket);
  assert.deepEqual(edit.preserveSessionCookies, [sidScope]);
  assert.equal(edit.preserveOrigins, true);
  assert.equal(JSON.stringify(edit).includes(S.value), false);
  await ack(socket, edit, 2);

  const g = await relaunch(f, { cookies: f.cookies, tab: true });
  g.chrome.scripting.executeScript = async () => captured({ ...storage, localStorage: { draft: "b" } });
  const next = await connect(g);
  const [storageEdit] = pushes(next);
  assert.equal(storageEdit.baseEpoch, 2);
  assert.deepEqual(storageEdit.origins[0].localStorage, { draft: "b" });
  assert.deepEqual(storageEdit.preserveSessionCookies, [sidScope]);
  await ack(next, storageEdit, 3);
  await g.message({ type: "sync" });
  assert.equal(pushes(next).length, 1);
  cookieChange(g, S, true);
  await g.tick();
  assert.equal(pushes(next).length, 2, "the local jar is unchanged but the preserved session was removed");
  assert.equal(pushes(next)[1].preserveSessionCookies, undefined);
});

test("rotation and removal affect only the matching scope after a partial restore", async () => {
  const f = await worker(enabled());
  f.cookies.push(K, S, { ...S, name: "sid2" });
  const first = await connect(f);
  await ack(first, pushes(first)[0], 1);
  const g = await relaunch(f, { cookies: [{ ...S, name: "sid2", value: "rotated" }] });
  const socket = await connect(g);
  const [edit] = pushes(socket);
  assert.deepEqual(edit.preserveSessionCookies, [sidScope]);
  assert.deepEqual(names(edit), ["sid2"]);
  await ack(socket, edit, 2);
  g.cookies.length = 0;
  await g.message({ type: "sync" });
  assert.deepEqual(pushes(socket)[1].cookies, []);
  assert.deepEqual(pushes(socket)[1].preserveSessionCookies, [sidScope]);
});

test("an older companion cannot silently discard restart-dropped sessions", async () => {
  const g = await relaunch(await synced(), { cookies: [{ ...K, value: "light" }] });
  const socket = g.sockets[0];
  socket.open();
  await socket.receive({
    tag: "Welcome", protocolVersion: 1, vaults: [],
    acceptedCapabilities: socket.sent[0].capabilities.filter((c) => c !== "session-cookie-preservation"),
  });
  await g.tick();
  assert.deepEqual(pushes(socket), []);
  await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "handoff", siteKey });
  assert.equal(socket.sent.at(-1).flushed, false);
});

test("a second edit while preservation is pending uses the acknowledged base", async () => {
  const g = await relaunch(await synced(), { cookies: [{ ...K, value: "light" }] });
  const socket = await connect(g);
  const [first] = pushes(socket);
  g.cookies[0].value = "lighter";
  await g.message({ type: "sync" });
  assert.equal(pushes(socket).length, 1);
  await ack(socket, first, 2);
  await g.tick();
  const second = pushes(socket)[1];
  assert.equal(second.baseEpoch, 2);
  assert.deepEqual(second.preserveSessionCookies, [sidScope]);
  assert.equal(second.cookies[0].value, "lighter");
  await ack(socket, second, 3);

  socket.close();
  cookieChange(g, S, true, "expired_overwrite");
  await g.tick();
  const h = await relaunch(g, { cookies: g.cookies });
  const [logout] = pushes(await connect(h));
  assert.equal(logout.baseEpoch, 3);
  assert.equal(logout.preserveSessionCookies, undefined);
});

test("an older marker without session or scope metadata learns the scope from a matching replay", async () => {
  const f = await synced();
  const state = vm.runInNewContext(load("state.js") + "\n({readSavedState, encryptPrivate})", {
    chrome: f.chrome, crypto, TextEncoder, TextDecoder, Blob, Response, DecompressionStream, atob, btoa,
  });
  const { state: keys, saved } = await state.readSavedState(f.stored.daemonToken, "personal");
  const marker = saved.versions[0][1].markers.find((m) => !m.expires);
  delete marker.browserSession;
  delete marker.scopeHash;
  f.stored[keys.stateKey] = await state.encryptPrivate(keys, keys.stateKey, saved);
  const g = await relaunch(f, { cookies: [{ ...K, value: "light" }] });
  const socket = await connect(g);
  assert.deepEqual(pushes(socket), []);
  await socket.receive({
    tag: "SiteBundleUpdate", vaultId: "personal", siteKey, epoch: 1, nodeId: "local",
    cookies: [K, S], origins: [], opfsManifests: [],
  });
  await g.message({ type: "sync" });
  assert.deepEqual(pushes(socket)[0].preserveSessionCookies, [sidScope]);
  assert.deepEqual(g.cookies.map((c) => c.name), ["keep"]);
});

const winner = {
  tag: "SiteBundleUpdate", vaultId: "personal", siteKey, epoch: 17, nodeId: "peer",
  cookies: [{ ...K, value: "peer" }, S], origins: [{ ...storage, localStorage: { draft: "peer" } }],
};

test("a closed site's pending restore survives worker restart without publishing background rotations", async () => {
  const f = await synced({ tab: true });
  f.tabs.length = 0;
  await f.sockets[0].receive(winner);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [origin]);

  const g = await relaunch(f, { cookies: [{ ...K, value: "rotated" }, S], session: f.session });
  const socket = await connect(g);
  assert.deepEqual(pushes(socket), [], "initial capture must wait for the known winner");
  await socket.receive(winner);
  g.cookies[0].value = "rotated again";
  cookieChange(g, g.cookies[0], false);
  await g.tick();
  await g.message({ type: "sync" });
  await socket.receive({ tag: "FlushRequest", vaultId: "personal", requestId: "handoff", siteKey });
  assert.equal(socket.sent.find((m) => m.tag === "FlushAck").flushed, false);
  assert.deepEqual(pushes(socket), []);
  assert.equal(g.cookies[0].value, "rotated again");
  assert.equal((await g.message({ type: "status" })).error, "");

  // With a live document, preserve genuine edits on their original base before offering the winner.
  g.tabs.push({ id: 8, url: origin + "/", active: true });
  g.chrome.scripting.executeScript = async () => captured({ ...storage, localStorage: { draft: "local" } });
  await g.message({ type: "sync" });
  const [edit] = pushes(socket);
  assert.equal(edit.baseEpoch, 1);
  assert.equal(edit.baseNodeId, "local");
  assert.equal(edit.cookies.find((c) => c.name === K.name).value, "rotated again");
  assert.equal(edit.origins[0].localStorage.draft, "local");
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: "personal", siteKey, requestId: edit.requestId,
    epoch: 2, nodeId: "local", applied: false, conflictId: "saved",
  });
  assert.deepEqual((await g.message({ type: "status" })).pendingReloadOrigins, [origin]);
  assert.equal(pushes(socket).length, 1);
});

test("rotations during a losing push and after conflict dismissal wait for the winner", async () => {
  const f = await synced({ tab: true, routes: { "/v1/conflicts/saved/dismiss": {} } });
  const socket = f.sockets[0];
  f.tabs.length = 0;
  f.cookies[0].value = "offline edit";
  await socket.receive(winner);
  const edit = pushes(socket)[1];
  assert.equal(edit.baseEpoch, 1);
  assert.equal(edit.preserveOrigins, true);
  f.cookies[0].value = "rotated";
  cookieChange(f, f.cookies[0], false);
  await f.tick();
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: "personal", siteKey, requestId: edit.requestId,
    epoch: 2, nodeId: "local", applied: false, conflictId: "saved",
  });
  await f.tick();
  await socket.receive(winner);
  await socket.receive({
    tag: "SiteConflictDetected", vaultId: "personal", siteKey, conflictId: "saved",
    winnerEpoch: winner.epoch, loserEpoch: 2,
  });
  assert.deepEqual(await f.message({ type: "conflict", conflictId: "saved", action: "dismiss" }), { ok: true });
  f.cookies[0].value = "after dismissal";
  cookieChange(f, f.cookies[0], false);
  await f.tick();
  await f.message({ type: "sync" });
  assert.equal(pushes(socket).length, 2);
  assert.equal(f.cookies[0].value, "after dismissal");
});

test("closing a tab during capture retry keeps the deferred winner ahead of cookie-only snapshots", async () => {
  const f = await synced({ tab: true });
  const socket = f.sockets[0];
  f.chrome.scripting.executeScript = async () => [];
  await socket.receive(winner);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
  f.tabs.length = 0;
  f.emit("tabs.onRemoved", 8);
  f.cookies[0].value = "rotated";
  cookieChange(f, f.cookies[0], false);
  await f.tick();
  assert.equal(pushes(socket).length, 1);
  assert.equal(f.cookies[0].value, "rotated");
});

test("applying the winner releases closed-site rotations on the restored base", async () => {
  const f = await synced({ tab: true });
  const socket = f.sockets[0];
  const tab = f.tabs.pop();
  await socket.receive({ ...winner, cookies: [K, S] });
  f.tabs.push(tab);
  const sender = { tab, frameId: 0, documentId: "doc", url: tab.url };
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files) return captured(structuredClone(storage));
    const { restoreId } = await f.message({ type: "getHydrationData", origin }, sender);
    const result = await f.message({ type: "hydrationComplete", origin, restoreId, ok: true }, sender);
    return [{ result }];
  };
  assert.equal((await f.message({ type: "applyPendingOrigin", origin })).ok, true);
  f.tabs.length = 0;
  f.cookies[0].value = "new rotation";
  cookieChange(f, f.cookies[0], false);
  await f.tick();
  const rotation = pushes(socket)[1];
  assert.equal(rotation.baseEpoch, winner.epoch);
  assert.equal(rotation.baseNodeId, winner.nodeId);
  assert.equal(rotation.preserveOrigins, true);
});
