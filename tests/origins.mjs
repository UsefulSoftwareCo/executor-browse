import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { worker, enabled, connect, load, captured, MARK_HOST } from "./worker-fixture.mjs";

// A site can keep storage on several subdomains, of which any can be closed.
const siteKey = "example.org", docs = "https://docs.example.org", app = "https://app.example.org";
const route = "/v1/sites/" + siteKey;
const cookie = { name: "theme", value: "a", domain: ".example.org", path: "/", secure: true, session: false, expirationDate: Date.now() / 1000 + 3600 };
const data = (origin, localStorage) => ({ origin, localStorage, indexedDb: [], opfs: [], opfsComplete: true });
const token = (name) => name + "-0123456789abcdef";
const pushes = (socket) => socket.sent.filter((m) => m.tag === "SiteBundlePush");
const update = (epoch, origins, cookies = [cookie], nodeId = "peer") => ({
  tag: "SiteBundleUpdate", vaultId: "personal", siteKey, epoch, nodeId, cookies, origins, opfsManifests: [],
});

// A browser with real pages behind its tabs, and the version sq holds for the site.
async function browser(stored = enabled(), session) {
  const f = await worker(stored, {}, session);
  f.pages = { [docs]: { doc: "one" }, [app]: { login: token("first") } };
  // Whether a page had storage of its own before it was first opened here.
  Object.assign(f, { before: null, files: {}, databases: {}, copies: 0, kept: [], watched: new Set() });
  f.chrome.scripting.registerContentScripts = async ([{ id, js }]) => { assert.deepEqual([...js], ["before.js"]); f.watched.add(id); };
  f.chrome.scripting.unregisterContentScripts = async ({ ids }) => ids.forEach((id) => f.watched.delete(id));
  f.open = (...origins) => {
    f.tabs.length = 0;
    origins.forEach((origin, i) => f.tabs.push({ id: i + 1, url: origin + "/", active: !i, status: "complete" }));
  };
  const mark = f.chrome.cookies.set;
  f.chrome.cookies.set = async (c) => {
    if (new URL(c.url).hostname === MARK_HOST) return mark(c);
    const at = f.cookies.findIndex((x) => x.name === c.name);
    f.cookies.splice(at < 0 ? f.cookies.length : at, at < 0 ? 0 : 1, { ...cookie, ...c, domain: "." + siteKey });
    return c;
  };
  f.remove = f.chrome.cookies.remove = async ({ name }) => {
    const at = f.cookies.findIndex((c) => c.name === name);
    return at < 0 ? null : f.cookies.splice(at, 1)[0];
  };
  f.chrome.tabs.reload = async (id) => f.emit("tabs.onUpdated", id, { status: "complete" }, f.tabs.find((t) => t.id === id));
  f.chrome.scripting.executeScript = async ({ target, files, func, args }) => {
    const tab = f.tabs.find((t) => t.id === target.tabId), origin = new URL(tab.url).origin;
    if (func?.name === "isTabSafeForAutoRestore") return [{ documentId: "doc" + tab.id, result: { safe: true } }];
    if (func?.name === "loadedAt") return [{ documentId: "doc" + tab.id, result: f.loadedAt ?? Infinity }];
    if (func?.name === "readStored") return [{ documentId: "doc" + tab.id, result: { ...f.pages[origin] } }];
    if (func?.name === "storageBefore") return [{ documentId: "doc" + tab.id, result: f.before }];
    if (func?.name === "readSiteFileChunk") return captured("YQ==", "doc" + tab.id);
    if (!files && f.files[origin])
      return captured(args[1] ? f.files[origin] : { ...data(origin, { ...f.pages[origin] }), opfsPending: f.files[origin], opfsComplete: false }, "doc" + tab.id);
    if (!files) return captured({ ...data(origin, { ...f.pages[origin] }), indexedDb: f.databases[origin] || [] }, "doc" + tab.id);
    const sender = { tab: { ...tab }, frameId: 0, documentId: "doc" + tab.id, url: tab.url };
    const { localStorage, indexedDb, restoreId, keepFiles } = await f.message({ type: "getHydrationData", origin }, sender);
    const original = f.pages[origin];
    f.pages[origin] = localStorage;
    f.databases[origin] = indexedDb;
    f.kept.push(keepFiles === true);
    if (f.arriving) [f.files[origin], f.arriving] = [f.arriving];
    f.copies += Object.keys(f.stored).filter((key) => key.startsWith("opfs:")).length;
    const result = await f.message({ type: "hydrationComplete", origin, restoreId, ok: true, written: (f.files[origin] || []).map((x) => [x.path, x.lastModified]) }, sender);
    if (!result.ok) {
      // hydrate.js puts the page back and says so.
      f.pages[origin] = original;
      await f.message({ type: "hydrationComplete", origin, restoreId, ok: false, rolledBack: true, error: result.error }, sender);
    }
    return [{ result }];
  };
  f.save = (frame) => { f.routes[route] = { ...frame, vaultId: "personal" }; return frame; };
  f.ack = async (socket, push, epoch, applied = true) => {
    if (applied) f.save({ ...push, epoch, nodeId: "local", origins: push.preserveOrigins ? f.routes[route].origins : push.origins });
    await socket.receive({ tag: "SiteBundleApplied", vaultId: "personal", siteKey, requestId: push.requestId, epoch, nodeId: "local", applied, ...(applied ? {} : { conflictId: "c" }) });
  };
  f.edit = (change) => f.run(async (versions, save) => { change(versions); await save(); });
  f.settle = async () => { for (let i = 0; i < 6; i++) await f.tick(); };
  return f;
}

// Both subdomains synced once with both pages open.
async function synced() {
  const f = await browser();
  f.cookies.push({ ...cookie });
  f.open(docs, app);
  const socket = await connect(f);
  const [push] = pushes(socket);
  assert.deepEqual(push.origins.map((o) => o.origin).sort(), [app, docs]);
  await f.ack(socket, push, 1);
  return { f, socket };
}
const last = (socket) => pushes(socket).at(-1);
const sent = (push, origin) => push.origins.find((o) => o.origin === origin)?.localStorage;

test("a change on an open subdomain is sent with the saved data of a closed one", async () => {
  const { f, socket } = await synced();
  f.open(app);
  f.pages[app].login = token("second");
  await f.message({ type: "sync" });
  assert.equal(pushes(socket).length, 2);
  assert.equal(last(socket).preserveOrigins, undefined);
  assert.equal(last(socket).baseEpoch, 1);
  assert.deepEqual(sent(last(socket), app), { login: token("second") });
  assert.deepEqual(sent(last(socket), docs), { doc: "one" });
  await f.ack(socket, last(socket), 2);
  await f.message({ type: "sync" });
  assert.equal(pushes(socket).length, 2, "nothing is sent twice");
});

test("a new subdomain is sent while the first one is closed", async () => {
  const f = await browser();
  f.open(docs);
  const socket = await connect(f);
  await f.ack(socket, pushes(socket)[0], 1);
  f.open(app);
  await f.message({ type: "sync" });
  assert.deepEqual(last(socket).origins.map((o) => o.origin).sort(), [app, docs]);
});

test("without sq's saved copy a closed subdomain is never left out", async () => {
  const { f, socket } = await synced();
  delete f.routes[route];
  f.open(app);
  f.pages[app].login = token("second");
  await f.message({ type: "sync" });
  assert.equal(pushes(socket).slice(1).every((p) => p.preserveOrigins), true);
});

for (const [what, change, expected] of [
  ["change", (page) => { page.login = token("second"); }, { login: token("second") }],
  ["removal", (page) => { delete page.login; }, {}],
]) {
  test(`an unsent ${what} is kept and sent after an update that left the page alone`, async () => {
    const { f, socket } = await synced();
    f.open(app);
    change(f.pages[app]);
    await socket.receive(f.save(update(2, [data(docs, { doc: "one" }), data(app, { login: token("first") })], [{ ...cookie, value: "b" }])));
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, expected);
    assert.equal(f.cookies[0].value, "b");
    assert.equal(last(socket).baseEpoch, 2);
    assert.deepEqual(sent(last(socket), app), expected);
  });
}

test("an update made at the same time does not undo what was already sent", async () => {
  for (const applied of [true, false]) {
    const { f, socket } = await synced();
    f.open(app);
    delete f.pages[app].login;
    await f.message({ type: "sync" });
    const mine = last(socket);
    const other = f.save(update(2, [data(docs, { doc: "one" }), data(app, { login: token("first"), seen: "5" })]));
    if (applied) await f.ack(socket, mine, 2);
    else await f.ack(socket, mine, 2, false);
    f.save(other);
    await socket.receive(other);
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, {}, `applied ${applied}`);
  }
});

test("page storage sent together with a session cookie stays with it", async () => {
  // The time of a visit does not belong to a session. A short number can.
  for (const [value, together] of [[token("cookie"), true], ["987654321", true], [String(Date.now()), false]]) {
    for (const answer of ["lost", "won, then replaced"]) {
      const { f, socket } = await synced();
      f.open(app);
      f.pages[app].login = token("second");
      f.cookies[0].value = value;
      await f.message({ type: "sync" });
      assert.deepEqual(sent(last(socket), app), { login: token("second") });
      const other = update(2, [data(docs, { doc: "one" }), data(app, { login: token("first") })], [{ ...cookie, value: "b" }]);
      await f.ack(socket, last(socket), 2, answer !== "lost");
      await socket.receive(f.save(other));
      await f.settle();
      assert.equal(f.cookies[0].value, "b");
      assert.deepEqual({ ...f.pages[app] }, { login: token(together ? "first" : "second") }, `${value} ${answer}`);
    }
  }
});

test("a page that stayed the same follows an update, also after a worker restart", async () => {
  for (const restart of [false, true]) {
    let { f, socket } = await synced();
    f.open(app);
    if (restart) {
      const g = await browser({ ...f.stored });
      g.cookies.push(...f.cookies);
      g.open(app);
      f.save(f.routes[route]);
      g.routes[route] = f.routes[route];
      f = g;
      socket = await connect(f);
    }
    await socket.receive(f.save(update(2, [data(docs, { doc: "one" }), data(app, {})])));
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, {});
  }
});

test("a version saved by an earlier release is compared per subdomain before anything changes", async () => {
  const { f } = await synced();
  await f.edit((versions) => { for (const v of versions.values()) { delete v.common; delete v.before; delete v.offered; } });
  const g = await browser({ ...f.stored }, f.session);
  g.cookies.push(...f.cookies);
  g.routes[route] = f.routes[route];
  g.open(app);
  g.pages[app] = { login: token("second") };
  const socket = await connect(g);
  await g.settle();
  assert.deepEqual(sent(last(socket), app), { login: token("second") });
  assert.deepEqual(sent(last(socket), docs), { doc: "one" });
});

test("earlier cookies are offered before another device's version replaces them", async () => {
  const f = await browser();
  f.cookies.push({ ...cookie, value: "here" });
  f.save(update(4, [], [{ ...cookie, value: "there" }]));
  const socket = await connect(f);
  const [offer] = pushes(socket);
  assert.equal(offer.baseEpoch, 0);
  assert.equal(offer.cookies[0].value, "here");
  assert.equal(f.cookies[0].value, "here");
  await f.ack(socket, offer, 1, false);
  await f.settle();
  assert.equal(f.cookies[0].value, "there");
});

test("pages that save something on every load stop reloading each other", async () => {
  const { f, socket } = await synced();
  f.open(app);
  let reloads = 0;
  const reload = f.chrome.tabs.reload;
  f.chrome.tabs.reload = async (id) => { reloads++; await reload(id); };
  for (let epoch = 2; epoch < 12; epoch++) {
    await socket.receive(f.save(update(epoch, [data(docs, { doc: "one" }), data(app, { login: token("first"), seen: String(epoch) })])));
    await f.settle();
  }
  assert.equal(reloads, 3);
  f.advance(31_000);
  await f.tick(31_000);
  await f.settle();
  assert.equal(reloads, 4);
  assert.equal(f.pages[app].seen, "11");
});

// What a browser that does not sync files sends.
const quiet = (origin, localStorage) => ({ origin, localStorage, indexedDb: [], opfs: [] });

test("an update that says nothing about files is applied and leaves them alone", async () => {
  const { f, socket } = await synced();
  f.open(app);
  f.files[app] = [{ path: "notes", size: 1, lastModified: 5 }];
  await socket.receive(f.save(update(2, [quiet(docs, { doc: "one" }), quiet(app, { login: token("second") })], [{ ...cookie, value: "b" }])));
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("second") });
  assert.equal(f.cookies[0].value, "b");
  assert.deepEqual(f.kept, [true]);
  assert.equal(f.copies, 0, "files that stay need no copy");
});

test("files that stay are part of the saved version", async () => {
  const { f, socket } = await synced();
  f.open(app);
  f.arriving = [{ path: "notes", size: 1, lastModified: 5 }];
  const opfsManifests = [{ origin: app, path: "notes", size: 1, lastModified: 5, rootHash: "root" }];
  const get = async (epoch, item, files) => {
    await socket.receive(f.save({ ...update(epoch, [data(docs, { doc: "one" }), item]), opfsManifests: files }));
    await f.settle();
  };
  await get(2, { ...quiet(app, { login: token("second") }), opfsFileCount: 1 }, opfsManifests);
  await get(3, quiet(app, { login: token("third") }), []);
  assert.deepEqual(f.kept, [false, true]);
  // As an earlier release would have saved it. The same data with its files is no change.
  await f.edit((versions) => { delete versions.get(siteKey).common; });
  await get(4, { ...quiet(app, { login: token("third") }), opfsFileCount: 1 }, opfsManifests);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
  assert.deepEqual(f.kept, [false, true], "not restored again");
});

test("without a mark only what changed makes a site wait", async () => {
  const { f, socket } = await synced();
  f.open();
  await socket.receive(f.save(update(2, [quiet(docs, { doc: "one" }), quiet(app, { login: token("first") })], [{ ...cookie, value: "b" }])));
  await f.settle();
  assert.equal(f.cookies[0].value, "b");
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

test("an update whose files are known to be incomplete is still refused", async () => {
  const { f, socket } = await synced();
  f.open(app);
  await socket.receive(f.save(update(2, [data(docs, { doc: "one" }), { ...data(app, { login: token("second") }), opfsComplete: false }])));
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("first") });
  assert.match((await f.message({ type: "applyPendingOrigin", origin: app })).error, /incomplete/);
});

// A browser with storage of its own meets a site that another device has synced.
async function meeting(before, cookies = []) {
  const f = await browser();
  f.before = before;
  f.cookies.push(...cookies);
  // Chrome runs due timers while the unused backup is still being dropped.
  const { remove } = f.chrome.storage.local;
  f.chrome.storage.local.remove = async (keys) => { f.tick(0); await sleep(5); return remove(keys); };
  f.pages[app] = { login: token("here"), visitor: token("v1") };
  f.save(update(4, [data(docs, { doc: "two" }), data(app, { login: token("there"), visitor: token("v2") })]));
  const socket = await connect(f);
  await socket.receive({ ...f.routes[route], tag: "SiteBundleUpdate" });
  f.open(app);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  await f.settle();
  return { f, socket };
}

test("a session from before the first sync is offered whole before it is replaced", async () => {
  for (const before of [true, null]) {
    const { f, socket } = await meeting(before);
    assert.equal(f.pages[app].login, token("here"));
    assert.equal(pushes(socket).length, 1);
    const offer = last(socket);
    assert.deepEqual([offer.baseEpoch, offer.preserveOrigins], [0, undefined]);
    assert.deepEqual(sent(offer, app), { login: token("here"), visitor: token("v1") });
    assert.deepEqual(offer.origins.map((o) => o.origin), [app], "nothing of the other side");
    await f.ack(socket, offer, 1, false);
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, { login: token("there"), visitor: token("v2") });
    assert.equal(pushes(socket).length, 1, "offered once");
    assert.equal(f.watched.size, 1, "the site is watched while a page is still to come");
  }
});

test("an offer that sq never answered is made again", async () => {
  const { f, socket } = await meeting(true);
  assert.equal(pushes(socket).length, 1);
  socket.close();
  await f.tick(5000);
  const again = await connect(f);
  assert.notEqual(again, socket);
  await again.receive({ ...f.routes[route], tag: "SiteBundleUpdate" });
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("here"), visitor: token("v1") }, "not replaced without an answer");
  assert.equal(pushes(again).length, 1);
  assert.deepEqual(sent(last(again), app), { login: token("here"), visitor: token("v1") });
  await f.ack(again, last(again), 1, false);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there"), visitor: token("v2") });
});

test("a session made after the offer is offered too, but not without end", async () => {
  const { f, socket } = await meeting(true);
  for (let i = 1; i <= 5; i++) {
    f.pages[app] = { login: token("later" + i) };
    if (pushes(socket).length >= i) await f.ack(socket, pushes(socket)[i - 1], i, false);
    await f.settle();
  }
  assert.deepEqual(pushes(socket).map((push) => sent(push, app).login), ["here", "later1", "later2"].map(token));
  assert.deepEqual({ ...f.pages[app] }, { login: token("later5") });
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app, docs].sort((a, b) => (a === docs ? -1 : 1)));
});

test("a browser with cookies of its own has been there before", async () => {
  // The page signed in by itself, from a cookie it already had.
  const { f, socket } = await meeting(false, [{ ...cookie, name: "sid", value: token("here") }]);
  for (let i = 0; i < 3; i++) {
    const open = pushes(socket).length;
    await f.ack(socket, last(socket), i + 1, false);
    await f.settle();
    if (pushes(socket).length === open) break;
  }
  assert.ok(pushes(socket).some((push) => sent(push, app)?.login === token("here")), "its storage was offered");
  assert.deepEqual({ ...f.pages[app] }, { login: token("there"), visitor: token("v2") });
});

// An update waits for the first page of a site this browser has never synced.
async function waitingVisit(before, epoch = 4, node = "peer", more = []) {
  const f = await browser();
  Object.assign(f, { before });
  f.pages[app] = {};
  const theirs = [cookie, ...more, { ...cookie, name: "sid", value: token("there") }];
  const socket = await connect(f);
  const next = (epoch, pages = [data(app, { login: token("there") })]) => socket.receive(f.save(update(epoch, pages, theirs, node)));
  await next(epoch);
  const put = (name, value, extra) => {
    const c = { ...cookie, name, value, ...extra };
    f.remove({ name });
    f.cookies.push(c);
    f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...c } });
  };
  const visit = async (...origins) => {
    f.open(...origins);
    for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "loading" }, { ...tab, status: "loading" });
    for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
    await f.settle();
  };
  const jar = () => Object.fromEntries(f.cookies.map((c) => [c.name, c.value]));
  return { f, socket, next, put, visit, jar };
}
// Clicks Restore in the popup until the update is there.
const byHand = async (f, origin = app, times = 2) => {
  const said = [];
  while (said.length < times && said.at(-1) !== "done") {
    const { error, reloaded } = await f.message({ type: "applyPendingOrigin", origin });
    said.push(reloaded ? "done" : /changed here/.test(error) ? "changed" : error);
  }
  return said;
};
const offers = (socket) => pushes(socket).map((push) => push.cookies.map((c) => c.name + "=" + c.value).join());

test("dates and visitor counts of a first visit are not even offered", async () => {
  const { f, socket, put, visit, jar } = await waitingVisit(false);
  put("last", String(Date.now()));
  put("_ga", "GA1.2.1234567890.1798650000");
  await visit(app);
  assert.deepEqual(jar(), { theme: "a", sid: token("there") });
  assert.deepEqual(offers(socket), []);
});

test("a first visit never wins against the session of another device", async () => {
  // sq would prefer this browser's version: the update has a low number.
  for (const [name, value, clicked] of [["lang", "en", false], ["visit", "a1b2c3d4e5", false], ["visit", "a1b2c3d4e5", true]]) {
    const { f, socket, put, visit, jar } = await waitingVisit(false, 1, "aaa");
    put(name, value);
    if (!clicked) {
      await visit(app);
      assert.deepEqual(offers(socket), []);
      assert.equal(jar().sid, token("there"), "what a site sets by itself is not in the way");
      continue;
    }
    f.open(app);
    await used(f, app);
    put("sid", token("here"));
    await visit(app);
    assert.equal(offers(socket).length, 1, "a sign-in is");
    await f.ack(socket, last(socket), 1, false);
    await socket.receive(f.save(update(1, [data(app, { login: token("there") })], [cookie, { ...cookie, name: "sid", value: token("there") }], "aaa")));
    await f.settle();
    await visit(app);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app], "the user can still apply it");
    const click = () => f.message({ type: "applyPendingOrigin", origin: app });
    assert.match((await click()).error, /Restore again/);
    assert.equal(jar().sid, token("here"));
    assert.equal((await click()).reloaded, true);
    assert.equal(jar().sid, token("there"));
  }
});

test("a sign-in on a page that waited for its storage is not replaced", async () => {
  const { f, socket, visit } = await waitingVisit(false);
  f.pages[docs] = {};
  await visit(docs);
  assert.deepEqual({ ...f.pages[app] }, {}, "closed");
  f.before = "used";
  for (const [own, kept] of [[{ login: token("here") }, true], [{ login: token("there") }, false]]) {
    f.pages[app] = { ...own };
    await visit(app);
    assert.deepEqual({ ...f.pages[app] }, kept ? own : { login: token("there") });
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, kept ? [app] : []);
  }
  assert.deepEqual(offers(socket), []);
});

test("a page that was closed when its session was renewed and then ended elsewhere is emptied", async () => {
  for (const empty of [[data(docs, { doc: "one" }), data(app, {})], [data(docs, { doc: "one" })]]) {
    const { f, socket } = await synced();
    const load = () => { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); return f.settle(); };
    f.open(docs);
    await socket.receive(f.save(update(2, [data(docs, { doc: "one" }), data(app, { login: token("renewed") })])));
    await f.settle();
    await socket.receive(f.save(update(3, empty)));
    await f.settle();
    f.open(docs, app);
    await load();
    await f.message({ type: "sync" });
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, {});
    assert.equal(pushes(socket).length, 1, "the earlier session is not sent again");
  }
});

test("cookies go back too when a first sync cannot be saved", async () => {
  const { f, socket, put, visit, jar } = await waitingVisit(false);
  const set = f.chrome.storage.local.set;
  let broken = 0;
  f.chrome.storage.local.set = async (items) => {
    if (jar().sid === token("there") && !broken++) throw Error("The disk is full");
    return set(items);
  };
  f.pages[app] = { visitor: token("v1") };
  put("lang", "en");
  f.before = "used";
  await visit(app);
  await f.ack(socket, last(socket), 1, false);
  await f.settle();
  assert.deepEqual([jar().lang, broken], ["en", 0], "what changed here waits for its user");
  await byHand(f);
  assert.equal(broken > 0, true);
  const mine = f.pages[app].visitor === token("v1");
  assert.equal(jar().sid, mine ? undefined : token("there"), "never half of each side");
  assert.equal(jar().lang, mine ? "en" : undefined);
});

test("a sign-in or sign-out during a restore stays", async () => {
  // Between two of the update's cookies or right after its session, with and
  // without a failure to save.
  for (const at of ["c", token("there")]) for (const full of [false, true]) for (const act of ["in", "out"]) {
    const { f, socket, put, visit, jar } = await waitingVisit(true, 4, "peer", [{ ...cookie, name: "first", value: "c" }]);
    put("sid", token("here"));
    await visit(app);
    const { local } = f.chrome.storage, set = local.set, write = f.chrome.cookies.set;
    let done = false;
    f.chrome.cookies.set = async (c) => {
      const result = await write(c);
      if (c.value === at && !done) {
        done = true;
        if (act === "in") put("sid", token("newer"));
        else f.remove({ name: "sid" });
      }
      return result;
    };
    let failed = !full;
    local.set = async (items) => {
      if (done && !failed) { failed = true; throw Error("The disk is full"); }
      return set(items);
    };
    await f.ack(socket, last(socket), 1, false);
    await f.settle();
    assert.equal(jar().sid, token("here"));
    await byHand(f);
    for (let i = 0; i < 4; i++) {
      await f.settle();
      assert.notEqual(jar().sid, token("here"), "the earlier session never returns");
      const mine = jar().sid === (act === "in" ? token("newer") : undefined);
      assert.ok(mine || pushes(socket).some((push) => push.cookies.every((c) => c.value !== token("here")) && (act === "out" || push.cookies.some((c) => c.value === token("newer")))), act + full + at + ": replaced without an offer");
      if (pushes(socket).length > 1) await f.ack(socket, last(socket), i + 2, false);
    }
    assert.ok(done);
  }
});

test("a page that was never synced here does not bring an old session back", async () => {
  // Emptied since the first sync, empty in the first version, or first seen empty later.
  for (const when of ["since", "first", "later"]) {
    const { f, socket, visit } = await waitingVisit(false);
    f.pages[docs] = {};
    if (when !== "since") await socket.receive(f.save(update(5, [data(docs, {}), ...(when === "first" ? [data(app, {})] : [])])));
    await visit(docs);
    if (when !== "first") await socket.receive(f.save(update(6, [data(docs, {}), ...(when === "later" ? [data(app, {})] : [])])));
    await f.settle();
    f.before = true;
    f.pages[app] = { login: token("old") };
    await visit(docs, app);
    await f.message({ type: "sync" });
    await f.settle();
    assert.ok(!pushes(socket).some((push) => sent(push, app)?.login), when + ": not sent");
    assert.deepEqual({ ...f.pages[app] }, { login: token("old") }, when);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app], when + ": the user decides");
    // An empty page needs neither a question nor a reload.
    let reloads = 0;
    f.chrome.tabs.reload = async () => { reloads++; };
    f.pages[app] = {};
    await visit(docs, app);
    assert.equal(reloads, 0);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [], when);
  }
});

test("an update for several closed pages is applied on whichever opens first", async () => {
  for (const first of [docs, app]) {
    const { f, socket, next, visit, jar } = await waitingVisit(false);
    f.pages[docs] = {};
    // The first version has one page, still empty, so its cookies are applied at once.
    await next(5, [data(docs, {})]);
    await f.settle();
    assert.equal(jar().sid, token("there"));
    const theirs = [cookie, { ...cookie, name: "sid", value: token("renewed") }];
    await socket.receive(f.save(update(6, [data(docs, { doc: "two" }), data(app, { login: token("renewed") })], theirs)));
    await f.settle();
    const want = { [docs]: { doc: "two" }, [app]: { login: token("renewed") } }, second = first === docs ? app : docs;
    await visit(first);
    assert.deepEqual({ ...f.pages[first] }, want[first], first);
    assert.equal(jar().sid, token("renewed"), first);
    await visit(first, second);
    assert.deepEqual({ ...f.pages[second] }, want[second], second);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
  }
});

test("pages that come with a later version need no click when they only date a visit", async () => {
  for (const note of [true, false]) {
    const f = await browser();
    f.pages = { [docs]: {}, [app]: {} };
    const socket = await connect(f);
    const theirs = [cookie, { ...cookie, name: "sid", value: token("there") }];
    await socket.receive(f.save(update(1, [], theirs)));
    await f.settle();
    await socket.receive(f.save(update(2, [data(docs, { doc: "two" }), data(app, { login: token("there") })], theirs)));
    await f.settle();
    assert.equal(f.watched.size, 1, "watched from before they open");
    // Without the note only a date can be told from a session.
    f.before = note ? false : null;
    f.pages[docs] = f.pages[app] = note ? { visitor: token("v1") } : { seen: String(Date.now()) };
    f.open(docs, app);
    for (let i = 0; i < 4; i++) {
      for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
      await f.settle();
    }
    assert.deepEqual([{ ...f.pages[docs] }, { ...f.pages[app] }], [{ doc: "two" }, { login: token("there") }]);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
  }
});

test("a page that opened empty under an earlier session waits for its user", async () => {
  const { f, socket, next, visit, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, {}), data(app, {})]);
  await visit(docs);
  // Opened now, signed in by itself, and in use until another device switched.
  f.loadedAt = Date.now() + 1000;
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "captureOriginStorage" && f.tabs.find((t) => t.id === x.target.tabId)?.url === app + "/"
    ? Promise.reject(Error("The frame was removed.")) : run(x);
  await visit(docs, app);
  f.pages[app] = { login: token("there") };
  f.advance(60_000);
  const theirs = [cookie, { ...cookie, name: "sid", value: token("other") }];
  await socket.receive(f.save(update(9, [data(docs, {}), data(app, {})], theirs)));
  await f.settle();
  busy = false;
  f.advance(3600_000);
  for (let i = 0; i < 3; i++) { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); await f.settle(); }
  assert.equal(jar().sid, token("other"));
  assert.ok(!pushes(socket).some((push) => sent(push, app)?.login === token("there") && push.cookies.some((c) => c.value === token("other"))), "never one session's page beside another's cookies");
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") }, "and never replaced without a word");
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app]);
});

test("a page that opens while an update is being restored follows it", async () => {
  const { f, socket, next, visit, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, {})]);
  await f.settle();
  const theirs = [cookie, { ...cookie, name: "sid", value: token("renewed") }];
  await socket.receive(f.save(update(6, [data(docs, { doc: "two" }), data(app, { login: token("renewed") })], theirs)));
  await f.settle();
  // docs opens between the cookies of the restore that app has begun.
  const write = f.chrome.cookies.set;
  let opened = false;
  f.chrome.cookies.set = async (c) => {
    if (c.value === token("renewed") && !opened) {
      opened = true;
      const tab = { id: 7, url: docs + "/", active: false, status: "complete" };
      f.tabs.push(tab);
      f.emit("tabs.onUpdated", 7, { status: "complete" }, tab);
    }
    return write(c);
  };
  f.pages[docs] = {};
  await visit(app);
  await f.settle();
  assert.ok(opened);
  assert.equal(jar().sid, token("renewed"));
  assert.deepEqual([{ ...f.pages[docs] }, { ...f.pages[app] }], [{ doc: "two" }, { login: token("renewed") }]);
});

test("a page that opened while a restore came to nothing takes the update on its next load", async () => {
  const { f, socket, next, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, {})]);
  await f.settle();
  const theirs = [cookie, { ...cookie, name: "sid", value: token("renewed") }];
  await socket.receive(f.save(update(6, [data(docs, { doc: "two" }), data(app, { login: token("renewed") })], theirs)));
  await f.settle();
  // The tab goes from app to docs while app is being read.
  const run = f.chrome.scripting.executeScript;
  let moved = false;
  f.chrome.scripting.executeScript = async (x) => {
    if (x.func?.name === "captureOriginStorage" && !moved) {
      moved = true;
      f.open(docs);
      f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
      throw Error("The frame was removed.");
    }
    return run(x);
  };
  f.open(app);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  for (let i = 0; i < 4; i++) await f.settle();
  assert.ok(moved);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  await f.settle();
  assert.deepEqual({ ...f.pages[docs] }, { doc: "two" });
  assert.equal(jar().sid, token("renewed"));
});

for (const [outcome, fails] of [["comes to nothing", true], ["is done", false]]) test("a page that was open before an update is not taken along when a restore " + outcome, async () => {
  const { f, socket, next, visit, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, {}), data(app, {})]);
  await visit(docs);
  // Opened now, signed in by itself, and in use until another device switched.
  f.loadedAt = Date.now() + 1000;
  const run = f.chrome.scripting.executeScript;
  const at = (x) => f.tabs.find((t) => t.id === x.target.tabId)?.url;
  let busy = true, closed = false;
  f.chrome.scripting.executeScript = async (x) => {
    if (x.func?.name !== "captureOriginStorage") return run(x);
    if (busy && at(x) === app + "/") throw Error("The frame was removed.");
    if (fails && !busy && !closed && at(x) === docs + "/") {
      closed = true;
      f.tabs.splice(f.tabs.findIndex((t) => t.url === docs + "/"), 1);
      throw Error("The frame was removed.");
    }
    return run(x);
  };
  await visit(docs, app);
  f.pages[app] = { login: token("there") };
  f.advance(60_000);
  const theirs = [cookie, { ...cookie, name: "sid", value: token("other") }];
  await socket.receive(f.save(update(9, [data(docs, { doc: "two" }), data(app, { login: token("other") })], theirs)));
  busy = false;
  for (let i = 0; i < 4; i++) await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
  f.advance(3600_000);
  for (let i = 0; i < 3; i++) { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); await f.settle(); }
  assert.equal(closed, fails);
  assert.equal(jar().sid, token(fails ? "there" : "other"));
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") }, "and never replaced without a word");
});

test("a page from before an update with the same cookies waits for its user", async () => {
  const { f, socket, next, visit } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, {})]);
  await visit(docs);
  f.loadedAt = Date.now() + 1000;
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "captureOriginStorage" && f.tabs.find((t) => t.id === x.target.tabId)?.url === app + "/"
    ? Promise.reject(Error("The frame was removed.")) : run(x);
  await visit(docs, app);
  f.pages[app] = { login: token("mine") };
  f.advance(10_000);
  const same = [cookie, { ...cookie, name: "sid", value: token("there") }];
  await socket.receive(f.save(update(9, [data(docs, {}), data(app, { login: token("other") })], same)));
  await f.settle();
  busy = false;
  f.advance(3600_000);
  for (let i = 0; i < 3; i++) { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); await f.settle(); }
  assert.deepEqual({ ...f.pages[app] }, { login: token("mine") });
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app]);
});

for (const [epoch, node, newer] of [[4, "peer", [9, "peer"]], [1, "aaa", [1, "aab"]]]) test("a sign-in from before a newer first update is offered, over " + epoch, async () => {
  const { f, socket } = await waitingVisit(false, epoch, node);
  f.open(app);
  f.tabs[0].status = "loading";
  f.emit("tabs.onUpdated", 1, { status: "loading" }, f.tabs[0]);
  await used(f, app);
  f.pages[app] = { login: token("mine") };
  f.advance(10_000);
  const theirs = [cookie, { ...cookie, name: "sid", value: token("other") }];
  await socket.receive(f.save(update(newer[0], [data(app, { login: token("other") })], theirs, newer[1])));
  await f.settle();
  f.tabs[0].status = "complete";
  for (let i = 0; i < 3; i++) { f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]); await f.settle(); }
  assert.deepEqual({ ...f.pages[app] }, { login: token("mine") });
  assert.ok(pushes(socket).some((push) => sent(push, app)?.login === token("mine")));
});

// Loads every open page again, long after any retry was due.
async function reloaded(f, wait = 3600_000) {
  f.advance(wait);
  for (let i = 0; i < 3; i++) { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); await f.settle(); }
}

test("a page that signs in with a session both sides have is offered", async () => {
  const f = await browser(), sid = { ...cookie, name: "sid", value: token("there") };
  f.cookies.push({ ...cookie }, { ...sid });
  f.pages[app] = {};
  f.before = false;
  const saved = f.save(update(4, [data(app, { login: token("there") })], [cookie, sid]));
  const socket = await connect(f);
  await socket.receive(saved);
  f.open(app);
  f.pages[app] = { login: token("mine") };
  await reloaded(f, 60_000);
  assert.ok(pushes(socket).some((push) => sent(push, app)?.login === token("mine")));
});

for (const [how, expired, guest] of [["signs out", false], ["signs out as a guest", false, ""], ["lets a cookie run out", true]]) test("a browser that " + how + " while the first update waits", async () => {
  const f = await browser();
  const sid = { ...cookie, name: "sid", value: token("there"), session: false, expirationDate: Date.now() / 1000 + (expired ? 30 : 86400) };
  f.cookies.push(sid);
  f.pages[app] = {};
  f.before = false;
  const saved = f.save(update(4, [data(app, { login: token("there") })], [{ ...cookie, name: "sid", value: token("there"), expirationDate: sid.expirationDate + 86400 }]));
  const socket = await connect(f);
  await socket.receive(saved);
  await f.settle();
  assert.deepEqual(pushes(socket), []);
  f.advance(60_000);
  f.remove({ name: "sid" });
  f.emit("cookies.onChanged", { removed: true, cause: expired ? "expired" : "explicit", cookie: { storeId: "0", ...sid } });
  if (guest !== undefined) {
    f.cookies.push({ ...sid, value: guest });
    f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...sid, value: guest } });
  }
  await f.settle();
  f.advance(60_000);
  f.open(app);
  await reloaded(f);
  if (guest !== undefined) {
    // sq keeps a copy of it, and prefers the other device's version.
    assert.equal(last(socket).cookies.find((c) => c.name === "sid").value, guest);
    await f.ack(socket, last(socket), 1, false);
    await socket.receive(saved);
    await reloaded(f);
  }
  assert.equal(f.cookies.find((c) => c.name === "sid")?.value, expired ? token("there") : guest);
  assert.deepEqual({ ...f.pages[app] }, expired ? { login: token("there") } : {});
  if (expired) return;
  const restore = () => f.message({ type: "applyPendingOrigin", origin: app });
  assert.match((await restore()).error, /(changed|signed in or out) here/);
  assert.deepEqual({ ...f.pages[app] }, {});
});

// before.js tells the worker about the first click or key on a page.
const used = (f, origin) => f.message({ type: "siteUsed", stored: { ...f.pages[origin] } }, { url: origin + "/", tab: { ...f.tabs.find((t) => t.url === origin + "/") }, frameId: 0, documentId: "doc1" });

for (const [what, value] of [["is replaced by a guest", "guest"], ["is removed", undefined]]) test("a cookie that " + what + " did not run out, also when it would have since", async () => {
  const f = await browser();
  const sid = { ...cookie, name: "sid", value: token("there"), expirationDate: Date.now() / 1000 + 300 };
  f.cookies.push(sid);
  f.pages[app] = {};
  f.before = false;
  const saved = f.save(update(4, [data(app, { login: token("there") })], [{ ...sid, expirationDate: Date.now() / 1000 + 9 * 86400 }]));
  const socket = await connect(f);
  await socket.receive(saved);
  await f.settle();
  f.remove({ name: "sid" });
  if (value) f.cookies.push({ ...sid, value, expirationDate: Date.now() / 1000 + 9 * 86400 });
  f.emit("cookies.onChanged", value ? { removed: false, cause: "explicit", cookie: { storeId: "0", ...sid, value } } : { removed: true, cause: "expired_overwrite", cookie: { storeId: "0", ...sid } });
  await f.settle();
  f.open(app);
  for (let i = 0; i < 3; i++) {
    await reloaded(f);
    const push = last(socket);
    if (push && !push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await socket.receive(saved); }
  }
  assert.equal(f.cookies.find((c) => c.name === "sid")?.value, value);
  assert.deepEqual({ ...f.pages[app] }, {});
});

for (const [who, does] of [["the site sets a cookie", false], ["someone signs in", true]]) test("a first update " + (does ? "waits" : "goes on") + " when " + who + " while it waits", async () => {
  const { f, socket, put, visit, next, jar } = await waitingVisit(false);
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "isTabSafeForAutoRestore" ? [{ documentId: "doc1", result: { safe: !does } }] : run(x);
  if (does) {
    await visit(app);
    await used(f, app);
  }
  put("sid", token("mine"));
  busy = false;
  await visit(app);
  for (const push of pushes(socket)) if (sent(push, app) || push.cookies.length) {
    await f.ack(socket, push, 1, false);
    await next(4);
  }
  await reloaded(f, 60_000);
  assert.equal(pushes(socket).some((push) => push.cookies.some((c) => c.value === token("mine"))), does, "sq has a copy of what someone did");
  assert.equal(jar().sid, token(does ? "mine" : "there"));
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, does ? [app] : []);
  if (!does) return;
  // The site changes another cookie on every load. The answer still counts.
  const restore = () => f.message({ type: "applyPendingOrigin", origin: app });
  put("anon", token("one"));
  const asked = restore();
  for (let i = 0; i < 3; i++) { await f.settle(); const push = last(socket); if (!push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await next(4); } }
  assert.match((await asked).error, /(changed|signed in or out) here/);
  put("anon", token("two"));
  const again = restore();
  for (let i = 0; i < 3; i++) { await f.settle(); const push = last(socket); if (!push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await next(4); } }
  assert.equal((await again).error, undefined);
  assert.equal(jar().sid, token("there"));
});

// sq keeps what is offered, and prefers the other device's version.
async function lose(f, socket, saved) {
  for (let i = 0; i < 4; i++) {
    await f.settle();
    const push = last(socket);
    if (!push || push.answered) continue;
    push.answered = true;
    await f.ack(socket, push, 1, false);
    await socket.receive(saved);
  }
}
for (const theirs of [[], [cookie]]) test("a first update without a session does not end the one from here, with " + theirs.length + " cookies", async () => {
  const f = await browser();
  f.pages[app] = {};
  f.before = false;
  const saved = f.save(update(4, [data(app, { theme: "dark" })], theirs));
  const socket = await connect(f);
  await socket.receive(saved);
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "isTabSafeForAutoRestore" ? Promise.reject(Error("The page is loading.")) : run(x);
  f.open(app);
  await used(f, app);
  const sid = { ...cookie, name: "sid", value: token("mine"), httpOnly: true, expirationDate: Date.now() / 1000 + 9 * 86400 };
  f.cookies.push(sid);
  change(f, false, sid);
  busy = false;
  for (let i = 0; i < 2; i++) { await reloaded(f, 60_000); await lose(f, socket, saved); }
  assert.equal(f.cookies.find((c) => c.name === "sid")?.value, token("mine"));
});

const change = (f, removed, c, cause = removed ? "expired_overwrite" : "explicit") => f.emit("cookies.onChanged", { removed, cause, cookie: { storeId: "0", ...c } });

for (const [what, act] of Object.entries({
  "a sign-out where the update names its cookie differently": (f, sid) => { f.cookies.length = 0; change(f, true, sid); return undefined; },
  "a sign-in, a sign-out and then a guest": (f, sid) => {
    f.cookies.length = 0;
    const mine = { ...sid, value: token("mine") };
    change(f, false, mine);
    change(f, true, mine);
    f.cookies.push({ ...sid, value: "guest" });
    change(f, false, { ...sid, value: "guest" });
    return "guest";
  },
  "a sign-in right at the first click": (f, sid) => {
    f.cookies.splice(0, 1, { ...sid, value: token("mine") });
    change(f, false, { ...sid, value: token("mine") });
    return token("mine");
  },
})) test("a first update does not undo " + what, async () => {
  const f = await browser();
  const day = Date.now() / 1000 + 9 * 86400, late = !what.includes("differently");
  const sid = { ...cookie, name: "sid", value: late ? "" : token("first"), expirationDate: day };
  f.cookies.push(sid);
  f.pages[app] = {};
  f.before = false;
  const saved = f.save(update(4, [data(app, { login: token("there") })], [{ ...cookie, name: what.includes("differently") ? "remember" : "sid", value: token("there"), expirationDate: day }]));
  const socket = await connect(f);
  await socket.receive(saved);
  await lose(f, socket, saved);
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "isTabSafeForAutoRestore" ? Promise.reject(Error("The page is loading.")) : run(x);
  f.open(app);
  // The page answers the click before the worker has read anything.
  const told = used(f, app), left = act(f, sid);
  await told;
  busy = false;
  await lose(f, socket, saved);
  await reloaded(f, 60_000);
  await lose(f, socket, saved);
  await reloaded(f, 60_000);
  assert.equal(f.cookies.find((c) => c.name === "sid")?.value, left);
  assert.equal(f.cookies.find((c) => c.name === "remember"), undefined);
  assert.deepEqual({ ...f.pages[app] }, {});
});

for (const newer of [false, true]) test("an empty page " + (newer ? "takes what a newer sign-in elsewhere brings" : "that both had seen is not filled after a sign-out"), async () => {
  const { f, socket } = await synced();
  const cookies = [cookie, { ...cookie, name: "sid", value: token("there") }];
  f.pages[app] = {};
  await f.message({ type: "sync" });
  await f.ack(socket, last(socket), 2);
  f.open(docs);
  await f.settle();
  await socket.receive(f.save(update(5, [data(docs, { doc: "one" }), data(app, { login: token("there") })], cookies)));
  await f.settle();
  assert.equal(f.cookies.find((c) => c.name === "sid").value, token("there"));
  f.advance(60_000);
  const old = f.remove({ name: "sid" });
  await old;
  f.emit("cookies.onChanged", { removed: true, cause: "expired_overwrite", cookie: { storeId: "0", ...cookie, name: "sid", value: token("there") } });
  f.pages[docs] = { doc: "out" };
  await f.message({ type: "sync" });
  await f.ack(socket, last(socket), 6);
  await f.settle();
  if (newer) await socket.receive(f.save(update(9, [data(docs, { doc: "new" }), data(app, { login: token("new") })], [cookie, { ...cookie, name: "sid", value: token("new") }])));
  await f.settle();
  f.advance(60_000);
  f.before = false;
  f.open(app, docs);
  await reloaded(f);
  assert.deepEqual({ ...f.pages[app] }, newer ? { login: token("new") } : {});
});

test("a page that another device emptied stays empty", async () => {
  const { f, socket, next, visit } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, { doc: "two" }), data(app, { login: token("there") })]);
  await visit(docs);
  f.loadedAt = Date.now() + 1000;
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "captureOriginStorage" && f.tabs.find((t) => t.id === x.target.tabId)?.url === app + "/"
    ? Promise.reject(Error("The frame was removed.")) : run(x);
  await visit(docs, app);
  f.pages[app] = { login: token("there") };
  f.advance(60_000);
  await next(6, [data(docs, { doc: "two" }), data(app, {})]);
  await f.settle();
  busy = false;
  const count = pushes(socket).length;
  await reloaded(f);
  assert.ok(!pushes(socket).slice(count).some((push) => sent(push, app)?.login), "never sent on top of the sign-out");
});

for (const [what, mine] of [["switched accounts", token("mine")], ["signed out", undefined]]) test("a page that waited while someone " + what + " is not filled with what was there before", async () => {
  const { f, socket, next, visit, put, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, { doc: "two" }), data(app, { login: token("there") })]);
  await visit(docs);
  const run = f.chrome.scripting.executeScript;
  let busy = true;
  f.chrome.scripting.executeScript = async (x) => busy && x.func?.name === "captureOriginStorage" && f.tabs.find((t) => t.id === x.target.tabId)?.url === app + "/"
    ? Promise.reject(Error("The frame was removed.")) : run(x);
  await visit(docs, app);
  f.advance(60_000);
  if (mine) put("sid", mine);
  else {
    const [old] = [f.cookies.find((c) => c.name === "sid")];
    f.remove({ name: "sid" });
    f.emit("cookies.onChanged", { removed: true, cause: "explicit", cookie: { storeId: "0", ...old } });
  }
  f.pages[docs] = { doc: "mine" };
  await f.message({ type: "sync" });
  await f.ack(socket, last(socket), 6);
  await f.settle();
  busy = false;
  if (mine) f.pages[app] = { login: mine };
  await reloaded(f);
  assert.equal(jar().sid, mine);
  assert.deepEqual({ ...f.pages[app] }, mine ? { login: mine } : {});
});

test("a page keeps the account that was switched to before it opened", async () => {
  const { f, socket, next, visit, put, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, { doc: "two" }), data(app, { login: token("there") })]);
  await visit(docs);
  assert.equal(jar().sid, token("there"));
  f.advance(60_000);
  put("sid", token("mine"));
  f.pages[docs] = { doc: "mine" };
  await f.message({ type: "sync" });
  await f.ack(socket, last(socket), 6);
  await f.settle();
  f.advance(60_000);
  f.pages[app] = { login: token("mine") };
  await visit(app, docs);
  await reloaded(f);
  assert.equal(jar().sid, token("mine"));
  assert.deepEqual({ ...f.pages[app] }, { login: token("mine") });
  // The popup says what a restore would replace, and does it when asked again.
  const restore = () => f.message({ type: "applyPendingOrigin", origin: app });
  assert.match((await restore()).error, /(changed|signed in or out) here/);
  assert.deepEqual({ ...f.pages[app] }, { login: token("mine") });
  assert.match((await f.message({ type: "status" })).failedRestores[app], /(changed|signed in or out) here/);
  await restore();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
});

test("a restore stands when only a later save fails", async () => {
  const { f, next, visit } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, { doc: "two" }), data(app, { login: token("there") })]);
  await visit(docs);
  const { local } = f.chrome.storage, set = local.set;
  let after = 0;
  local.set = async (items) => {
    if (after === 1) { after = 2; throw Error("The disk is full"); }
    const result = await set(items);
    // Something else has changed the state while this was written.
    if (Object.entries(items).some(([key, value]) => key.startsWith("recovery") && value === null) && !after) { after = 1; f.run((versions, save) => { save().catch(() => {}); }); }
    return result;
  };
  f.pages[app] = {};
  await visit(docs, app);
  assert.equal(after, 2);
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") }, "its state is saved, so it is not undone");
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

test("a page that opens empty and signs in by itself keeps that sign-in", async () => {
  for (const before of [false, "used"]) {
    const { f, socket, next, visit } = await waitingVisit(false);
    f.pages[docs] = {};
    await next(5, [data(docs, {}), data(app, {})]);
    await visit(docs);
    f.before = before;
    f.pages[app] = { login: token("here") };
    await visit(docs, app);
    await f.message({ type: "sync" });
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, { login: token("here") });
    assert.deepEqual(sent(last(socket), app), { login: token("here") });
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
  }
});

test("a page that follows later goes back whole when it cannot be saved", async () => {
  const { f, socket, next, visit } = await waitingVisit(false);
  f.pages[docs] = {};
  await next(5, [data(docs, { doc: "two" }), data(app, { login: token("there") })]);
  await visit(docs);
  const { local } = f.chrome.storage, set = local.set;
  let failed = 0;
  local.set = async (items) => {
    if (f.pages[app].login === token("there") && !failed++) throw Error("The disk is full");
    return set(items);
  };
  f.pages[app] = { login: token("old") };
  await visit(docs, app);
  assert.equal(failed > 0, true);
  await f.message({ type: "sync" });
  await f.settle();
  assert.ok(!pushes(socket).some((push) => sent(push, app)?.login === token("old")), "not sent beside these cookies");
});

test("a page without a list of files needs no reload when it holds the same", async () => {
  const { f, next, visit } = await waitingVisit(false);
  const quiet = (origin, localStorage) => ({ origin, localStorage, indexedDb: [], opfs: [] });
  f.pages[docs] = {};
  await next(5, [quiet(docs, {}), quiet(app, {})]);
  await visit(docs);
  f.pages[app] = {};
  let reloads = 0;
  f.chrome.tabs.reload = async () => { reloads++; };
  await visit(docs, app);
  assert.equal(reloads, 0);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

test("a finished restore leaves nothing to recover, even if its backup cannot be removed", async () => {
  const { f, visit, jar, next } = await waitingVisit(false);
  f.pages[app] = { seen: "1" };
  f.chrome.storage.local.remove = async () => { throw Error("The disk is busy"); };
  await visit(app);
  assert.equal(jar().sid, token("there"));
  // A page that follows later has a backup of its own.
  f.pages[docs] = { seen: "1" };
  await next(5, [data(app, { login: token("there") }), data(docs, { doc: "two" })]);
  f.before = false;
  await visit(docs, app);
  assert.deepEqual({ ...f.pages[docs] }, { doc: "two" });
  const again = await worker(f.stored);
  assert.equal((await again.message({ type: "status" })).recoveryOrigin, undefined);
});

test("a backup lasts until its restore is saved", async () => {
  const { f, visit } = await waitingVisit(false);
  f.pages[app] = { seen: "1" };
  const { local } = f.chrome.storage, set = local.set, kept = [];
  const backups = () => Object.entries(f.stored).filter(([key, value]) => key.startsWith("recovery") && value).length;
  local.set = async (items) => {
    const result = await set(items);
    const versions = await f.run(async (versions) => [...versions.values()].map((v) => Boolean(v.receiving)));
    kept.push([versions.some(Boolean), backups()]);
    return result;
  };
  // Something else saves the state all the time.
  let busy = true;
  const saving = (async () => { while (busy) { await f.run(async (versions, save) => save()); await sleep(0); } })();
  await visit(app);
  busy = false;
  await saving;
  assert.ok(kept.some(([receiving, n]) => receiving && n === 1), JSON.stringify([kept, Object.keys(f.stored)]));
  assert.ok(!kept.some(([receiving, n]) => receiving && !n), JSON.stringify(kept));
  assert.equal(backups(), 0);
});

test("a click on Restore waits for sq once, and says so when nothing was restored", async () => {
  for (const lost of [true, false]) {
    const { f, socket, put, visit, jar } = await waitingVisit(true);
    f.tabs.length = 0;
    put("sid", token("here"));
    const run = f.chrome.scripting.executeScript;
    f.chrome.scripting.executeScript = async (x) => x.func?.name === "isTabSafeForAutoRestore" ? [{ documentId: "doc1", result: { safe: false } }] : run(x);
    await visit(app);
    let answer;
    let waited = 0;
    const wait = (ms) => { waited += ms; f.advance(ms); };
    f.message({ type: "applyPendingOrigin", origin: app }).then((x) => { answer = x; });
    for (let i = 0; i < 300 && !offers(socket).length; i++) { await f.tick(); await sleep(10); }
    assert.deepEqual(offers(socket), ["sid=" + token("here")]);
    if (lost) socket.close();
    else {
      wait(14_000);
      put("sid", token("later"));
      await f.ack(socket, last(socket), 1, false);
    }
    for (let i = 0; i < 40 && !answer; i++) { wait(500); await f.tick(); await sleep(10); }
    assert.match(answer?.error ?? "", /Try again/);
    assert.ok(waited <= 17_000, String(waited));
    assert.equal(jar().sid, token(lost ? "here" : "later"));
  }
});

test("a cookie from the first visit does not hold back the update", async () => {
  const { f, socket, put, visit, jar } = await waitingVisit(false);
  put("seen", "1");
  put("lang", "en-US");
  put("last", String(Date.now()));
  put("_ga", "GA1.2.1234567890.1798650000");
  await visit(app);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
  assert.deepEqual(jar(), { theme: "a", sid: token("there") });
  assert.deepEqual(offers(socket), []);
  assert.equal((await f.message({ type: "status" })).error, "");
});

test("a sign-in made while the update waited is offered before it is replaced", async () => {
  // By someone using the page, or by a frame of the site without a trace in the page.
  for (const [before, name, value, extra] of [
    [true, "sid", token("here")], [null, "sid", token("here")], [true, "seen", "1"],
    ["used", "sid", token("here")], ["used", "sid", "short"], ["used", "other", token("here")],
    ["used", "other", "a1b2c3d4"], ["used", "other", "1", { httpOnly: true }],
  ]) {
    const { f, socket, put, visit, jar } = await waitingVisit(before);
    put(name, value, extra);
    await visit(app);
    assert.deepEqual(offers(socket), [name + "=" + value]);
    assert.equal(jar()[name], value, "not replaced without an answer");
    await f.ack(socket, last(socket), 1, false);
    await f.settle();
    assert.equal(jar()[name], value, "nor before its user says so");
    assert.deepEqual(await byHand(f), ["changed", "done"]);
    assert.equal(jar().sid, token("there"));
    assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
  }
});

test("a sign-in made during the restore is offered too", async () => {
  const { f, socket, put, visit, jar } = await waitingVisit(false);
  const run = f.chrome.scripting.executeScript;
  let once = true;
  f.chrome.scripting.executeScript = async (x) => {
    if (x.files?.[0] === "hydrate.js" && once) { once = false; await used(f, app); put("sid", token("here")); }
    return run(x);
  };
  await visit(app);
  assert.deepEqual(offers(socket), ["sid=" + token("here")]);
  await f.ack(socket, last(socket), 1, false);
  await f.settle();
  assert.equal(jar().sid, token("here"), "and only replaced when its user says so");
  const click = () => f.message({ type: "applyPendingOrigin", origin: app });
  assert.match((await click()).error, /changed here/);
  assert.equal((await click()).reloaded, true);
  assert.equal(jar().sid, token("there"));
});

test("a sign-in is offered when a newer update arrives first", async () => {
  const { f, socket, next, put, visit, jar } = await waitingVisit(true);
  put("sid", token("here"));
  await next(5);
  await f.settle();
  assert.deepEqual(offers(socket), [], "nothing is replaced before a page is open");
  assert.equal(jar().sid, token("here"));
  await visit(app);
  assert.deepEqual(offers(socket), ["sid=" + token("here")]);
  assert.equal(jar().sid, token("here"));
});

test("a click in the popup keeps the session here before it replaces it", async () => {
  const { f, socket, put, jar } = await waitingVisit(true);
  f.pages[app] = { login: token("here") };
  put("sid", token("here"));
  f.open(app);
  const clicked = f.message({ type: "applyPendingOrigin", origin: app });
  for (let i = 0; i < 20 && !pushes(socket).length; i++) await sleep(5);
  assert.deepEqual(offers(socket), ["sid=" + token("here")]);
  assert.deepEqual(sent(last(socket), app), { login: token("here") });
  assert.equal(jar().sid, token("here"));
  await f.ack(socket, last(socket), 1, false);
  assert.match((await clicked).error, /changed here/);
  assert.equal(jar().sid, token("here"));
  assert.deepEqual(await byHand(f), ["done"]);
  assert.equal(jar().sid, token("there"));
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
});

test("a click in the popup does not wait for sq without end", async () => {
  const { f, socket, put, jar } = await waitingVisit(true);
  put("sid", token("here"));
  f.open(app);
  const clicked = f.message({ type: "applyPendingOrigin", origin: app });
  for (let i = 0; i < 200 && !pushes(socket).length; i++) await sleep(5);
  await f.tick(15_000);
  assert.match((await clicked).error, /Try again/);
  assert.equal(jar().sid, token("here"));
  // After a late answer the next click goes on.
  await f.ack(socket, last(socket), 1, false);
  await f.settle();
  assert.deepEqual(await byHand(f), ["changed", "done"]);
  assert.equal(jar().sid, token("there"));
});

test("a database that a page keeps writing by itself does not hold up the first sync", async () => {
  const { f, socket, visit, jar } = await waitingVisit(false);
  const run = f.chrome.scripting.executeScript;
  let count = 0;
  f.chrome.scripting.executeScript = async (x) => {
    f.databases[app] = [{ name: "visits", version: 1, stores: [{ name: "count", records: [{ key: 1, value: count++ }] }] }];
    return run(x);
  };
  await visit(app);
  assert.equal(jar().sid, token("there"));
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
  assert.ok(pushes(socket).every((push) => push.baseEpoch === 4), "what it writes now goes on top of the update");
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

const signedIn = () => [{ name: "auth", version: 1, stores: [{ name: "user", keyPath: null, indexes: [], records: [{ key: 1, value: token("here") }] }] }];

test("a sign-in in a database of a page that opens later stays until its user decides", async () => {
  // Made in a second tab of the page, which can be gone again. The update can
  // have another record there, or an earlier sign-in under the same key.
  const preference = signedIn(), earlier = signedIn();
  Object.assign(preference[0].stores[0].records[0], { key: 2, value: "large" });
  earlier[0].stores[0].records[0].value = token("earlier");
  for (const [closed, theirs] of [[false, []], [true, []], [true, preference], [true, earlier]]) {
    const { f, socket, next, visit, jar } = await waitingVisit(false);
    await next(5, [data(docs, { doc: "theirs" }), { ...data(app, { theme: "dark-blue" }), indexedDb: theirs }]);
    await visit(docs);
    assert.equal(jar().sid, token("there"));
    if (closed) {
      f.open(docs, app);
      await used(f, app);
    }
    f.databases[app] = signedIn();
    const run = f.chrome.scripting.executeScript;
    f.chrome.scripting.executeScript = async (x) => x.func?.name === "storageBefore" && x.target.tabId === 2
      ? [{ documentId: "doc2", result: "used" }] : run(x);
    await visit(app, ...(closed ? [] : [app]));
    assert.deepEqual([f.pages[app], f.databases[app]], [{}, signedIn()], "closed " + closed);
    assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app]);
    const click = () => f.message({ type: "applyPendingOrigin", origin: app });
    assert.match((await click()).error, /already be signed in here/);
    assert.equal((await click()).reloaded, true);
    assert.deepEqual([{ ...f.pages[app] }, f.databases[app]], [{ theme: "dark-blue" }, theirs]);
    assert.ok(!pushes(socket).some((push) => JSON.stringify(push).includes(token("here"))));
  }
});

// The worker stops, and starts again with the pages still open.
async function restarted(f, prepare = () => {}) {
  await f.settle();
  const g = await browser({ ...f.stored }, f.session);
  for (const key of ["pages", "databases", "before", "loadedAt"]) g[key] = f[key];
  g.cookies.push(...f.cookies);
  g.tabs.push(...f.tabs);
  Object.assign(g.routes, f.routes);
  prepare(g);
  return { f: g, socket: await connect(g) };
}

test("a sign-in that another page passed on stays until its user decides", async () => {
  const accounts = "https://accounts.example.org";
  const earlier = signedIn();
  earlier[0].stores[0].records[0].value = token("earlier");
  for (const restart of [false, true]) for (const frame of [false, true]) {
    let { f, socket, next, visit, jar } = await waitingVisit(false);
    await next(5, [data(docs, { doc: "theirs" }), { ...data(app, { theme: "dark-blue" }), indexedDb: earlier }]);
    await visit(docs);
    assert.equal(jar().sid, token("there"));
    f.pages[accounts] = {};
    f.open(docs, app, accounts);
    if (!frame) {
      await used(f, accounts);
      f.open(docs, app);
    }
    if (restart) ({ f, socket } = await restarted(f));
    f.pages[app] = { visitor: token("visitor") };
    f.databases[app] = signedIn();
    // A click in a frame is only known to the page around it.
    const run = f.chrome.scripting.executeScript;
    f.chrome.scripting.executeScript = async (x) => x.func?.name === "storageBefore" && x.target.tabId === 3
      ? [{ documentId: "doc3", result: "used" }] : run(x);
    for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
    await f.settle();
    const what = JSON.stringify({ restart, frame });
    assert.deepEqual([{ ...f.pages[app] }, f.databases[app]], [{ visitor: token("visitor") }, signedIn()], what);
    f.tabs.forEach((tab) => { tab.active = tab.url.startsWith(app); });
    const click = () => f.message({ type: "applyPendingOrigin", origin: app });
    assert.match((await click()).error, /already be signed in here/, what);
    assert.equal((await click()).reloaded, true, what);
    assert.deepEqual([{ ...f.pages[app] }, f.databases[app]], [{ theme: "dark-blue" }, earlier], what);
    assert.ok(!pushes(socket).some((push) => JSON.stringify(push).includes(token("here"))), what);
  }
});

test("a sign-in through a page that was open before the first update stays until its user decides", async () => {
  const accounts = "https://accounts.example.org", consent = { ...cookie, name: "consent", value: "yes" };
  const theirs = signedIn(), mine = signedIn();
  theirs[0].stores[0].records[0].value = token("there");
  for (const closed of [true, false]) for (const restart of [false, true]) for (const first of [true, false]) {
    let f = await browser(), idle = false;
    const watch = (f) => {
      const run = f.chrome.scripting.executeScript;
      f.chrome.scripting.executeScript = async (x) => {
        const id = x.target.tabId, documentId = "doc" + id;
        if (x.func?.name === "storageBefore") return [{ documentId, result: f.tabs.find((t) => t.id === id).url.startsWith(accounts) ? null : false }];
        if (x.func?.name === "isTabSafeForAutoRestore" && f.tabs.find((t) => t.id === id).url.startsWith(app)) return [{ documentId, result: { safe: idle } }];
        return run(x);
      };
    };
    watch(f);
    f.cookies.push(consent);
    f.pages[accounts] = f.pages[app] = {};
    f.open(accounts);
    const saved = update(5, [...(first ? [] : [data(accounts, { theme: "dark-blue" })]), { ...data(app, {}), indexedDb: theirs }], [consent]);
    if (first) f.save(saved);
    else f.pages[accounts] = { theme: "dark-blue" };
    let socket = await connect(f);
    // The same with an ordinary update to a site that is synced already.
    if (!first) await f.ack(socket, pushes(socket).at(-1), 1);
    await socket.receive(f.save(saved));
    await f.settle();
    f.pages[app] = { visitor: token("anonymous") };
    f.open(...(closed ? [app] : [app, accounts]));
    const load = () => { for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); };
    load();
    await f.settle();
    if (restart) ({ f, socket } = await restarted(f, watch));
    f.databases[app] = mine;
    idle = true;
    load();
    for (let i = 0, seen = 0; i < 6; i++) {
      await f.settle();
      while (pushes(socket).length > seen) await f.ack(socket, pushes(socket)[seen++], 6, false);
    }
    const what = JSON.stringify({ closed, restart, first });
    assert.deepEqual([{ ...f.pages[app] }, f.databases[app]], [{ visitor: token("anonymous") }, mine], what);
    assert.equal((await byHand(f, app, 3)).at(-1), "done", what);
    assert.deepEqual([{ ...f.pages[app] }, f.databases[app]], [{}, theirs], what);
  }
});

test("a click is not forgotten while the other pages of the site are looked at", async () => {
  const { f, socket } = await synced();
  const run = f.chrome.scripting.executeScript;
  let clicks = 0;
  f.before = false;
  f.open(docs);
  f.pages[app] = {};
  f.chrome.scripting.executeScript = async (x) => {
    if (x.func?.name === "storageBefore" && !clicks++) await used(f, docs);
    return run(x);
  };
  const mail = "https://mail.example.org";
  f.pages[mail] = { visitor: token("anonymous") };
  await socket.receive(f.save(update(2, [data(docs, { doc: "one" }), data(app, { login: token("first") }), data(mail, { login: token("there") })])));
  await f.settle();
  assert.ok(clicks);
  f.open(mail, docs);
  for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
  await f.settle();
  assert.deepEqual({ ...f.pages[mail] }, { visitor: token("anonymous") });
  assert.deepEqual(await byHand(f, mail), ["You may already be signed in here. Restoring replaces that sign-in.", "done"]);
});

test("a page that never stands still follows the first sync", async () => {
  for (const [what, before, act] of [
    ["after a worker restart", false, async ({ f, visit, idle, counting }) => {
      idle(false);
      await visit(app);
      const after = await restarted(f, counting);
      idle(true);
      return after;
    }],
    ["after its first look found the page busy", false, async ({ f, socket, visit, idle }) => {
      idle(false);
      await visit(app);
      idle(true);
      return { f, socket };
    }],
    ["when someone used it, with two clicks", "used", async ({ f, socket }) => ({ f, socket })],
  ]) {
    const first = await waitingVisit(before);
    let safe = true, count = 0;
    const counting = (f) => {
      const run = f.chrome.scripting.executeScript;
      f.chrome.scripting.executeScript = async (x) => {
        f.databases[app] = [{ name: "visits", version: 1, stores: [{ name: "count", records: [{ key: 1, value: count++ }] }] }];
        return x.func?.name === "isTabSafeForAutoRestore" ? [{ documentId: "doc1", result: { safe } }] : run(x);
      };
    };
    counting(first.f);
    first.f.open(app);
    const { f, socket } = await act({ ...first, counting, idle: (value) => { safe = value; } });
    if (f !== first.f) await socket.receive(first.f.routes[route]);
    // Answers what is offered until the update is there or the user is asked.
    let seen = 0;
    const answer = async (settled = () => f.pages[app].login) => {
      for (const end = Date.now() + 20_000; !settled() && Date.now() < end; await sleep(1)) {
        await f.settle();
        while (pushes(socket).length > seen) await f.ack(socket, pushes(socket)[seen++], 4, false);
      }
    };
    for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
    await answer(before ? () => seen === 3 : undefined);
    if (before) {
      const said = [];
      while (said.length < 2 && said.at(-1) !== "done") {
        let told = false;
        const click = f.message({ type: "applyPendingOrigin", origin: app }).finally(() => { told = true; });
        const [{ error, reloaded }] = await Promise.all([click, answer(() => told)]);
        said.push(reloaded ? "done" : error);
      }
      assert.match(said[0], /changed here/, what);
      assert.equal(said[1], "done", what);
    }
    assert.equal(f.cookies.find((c) => c.name === "sid")?.value, token("there"), what);
    assert.deepEqual({ ...f.pages[app] }, { login: token("there") }, what);
  }
});

test("a sign-in that nobody saw being made is never replaced by itself", async () => {
  const theirs = [cookie], page = (origin, stored = { theme: "dark-blue" }) => data(origin, stored);
  for (const [what, act] of [
    ["in a frame of another tab of the page", async ({ f, put }) => {
      f.tabs.push({ id: 1, url: app + "/", active: true, status: "complete" }, { id: 2, url: app + "/", active: false, status: "complete" });
      const run = f.chrome.scripting.executeScript;
      f.chrome.scripting.executeScript = async (x) => x.func?.name === "storageBefore"
        ? [{ documentId: "doc" + x.target.tabId, result: x.target.tabId === 2 && "used" }] : run(x);
      put("sid", token("here"));
    }],
    ["in a database after a click", async ({ f }) => {
      f.open(app);
      f.before = "used";
      await used(f, app);
      f.databases[app] = signedIn();
    }],
    ["in a database by a tab that is closed again", async ({ f }) => {
      f.open(app);
      await used(f, app);
      f.databases[app] = signedIn();
    }],
    ["on another page, and passed on in the address", async ({ f }) => {
      f.open(docs);
      await used(f, docs);
      f.before = "own";
      f.pages[app] = { login: token("here") };
      f.open(app);
    }],
    ["before the browser was linked", async ({ f }) => {
      f.before = "own";
      f.pages[app] = { login: token("here") };
      f.open(app);
    }],
  ]) {
    const f = await browser();
    Object.assign(f, { before: false });
    f.pages[app] = {};
    const socket = await connect(f);
    await socket.receive(f.save(update(4, [page(app)], theirs)));
    const put = (name, value) => {
      const c = { ...cookie, name, value };
      f.cookies.push(c);
      f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...c } });
    };
    await act({ f, put });
    const before = JSON.stringify([f.pages[app], f.cookies]);
    for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
    for (let i = 0, seen = 0; i < 4; i++) {
      await f.settle();
      while (pushes(socket).length > seen) await f.ack(socket, pushes(socket)[seen++], seen, false);
    }
    assert.equal(pushes(socket).length > 0, true, what + ": sq gets a copy");
    assert.equal(JSON.stringify([f.pages[app], f.cookies]), before, what);
    assert.equal((await byHand(f)).at(-1), "done", what);
    assert.deepEqual({ ...f.pages[app] }, { theme: "dark-blue" }, what);
  }
});

test("on a first sync cookies and page storage come from the same side", async () => {
  const sid = (value) => ({ ...cookie, name: "sid", value });
  // Storage that the update lacks is only replaced by its user.
  for (const [what, theirs, mine, cookies, open] of [
    ["fuller storage here", { user: token("there") }, { user: token("guest"), banner: "dismissed" }, [], false],
    ["fuller storage here, cookies on both", { user: token("there") }, { user: token("here"), banner: "dismissed" }, [sid(token("here"))], true],
    ["short values there", { auth: "yes" }, { login: token("here") }, [sid(token("here"))], true],
    ["no storage there", {}, { login: token("here") }, [sid(token("here"))], true],
    ["a page the other side never had", null, { login: token("here") }, [sid(token("here"))], true],
    ["the same without cookies here", null, { login: token("here") }, [], true],
  ]) {
    const f = await browser();
    f.before = !cookies.length && !open ? "used" : null;
    f.pages[app] = open ? { ...mine } : {};
    f.cookies.push(...cookies);
    if (open) f.open(app);
    f.save(update(4, theirs ? [data(app, theirs)] : [data(docs, { doc: "theirs" })], [cookie, sid(token("there"))]));
    const socket = await connect(f);
    await socket.receive({ ...f.routes[route], tag: "SiteBundleUpdate" });
    if (!open) {
      const consent = { ...cookie, name: "consent", value: "accepted" };
      f.cookies.push(consent);
      f.pages[app] = { ...mine };
      f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...consent } });
    }
    f.open(app);
    f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
    let seen = 0;
    for (let i = 0; i < 8; i++) {
      await f.settle();
      while (pushes(socket).length > seen) {
        const push = pushes(socket)[seen++];
        assert.notEqual(push.baseEpoch, 4, what + ": sends nothing on top of the update: " + JSON.stringify(sent(push, app)));
        await f.ack(socket, push, seen, false);
      }
    }
    assert.deepEqual({ ...f.pages[app] }, mine, what + ": waits");
    assert.notEqual(f.cookies.find((c) => c.name === "sid")?.value, token("there"), what + ": cookies wait with it");
    assert.equal((await byHand(f)).at(-1), "done", what);
    if (!theirs) {
      // The other side's page is still closed. The cookies don't wait for it.
      assert.deepEqual({ ...f.pages[app] }, {}, what);
      assert.equal(f.cookies.find((c) => c.name === "sid").value, token("there"), what);
      f.before = false;
      f.open(docs, app);
      for (const tab of f.tabs) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
      for (let i = 0; i < 6; i++) {
        await f.settle();
        while (pushes(socket).length > seen) await f.ack(socket, pushes(socket)[seen++], Math.min(seen, 3), false);
      }
      // Nobody knows what was done on the first page before it was watched.
      assert.equal(f.pages[docs].doc, "one", what);
      assert.deepEqual(await byHand(f, docs), ["You may already be signed in here. Restoring replaces that sign-in.", "done"], what);
      assert.equal(f.pages[docs].doc, "theirs", what);
    }
    assert.equal(f.cookies.find((c) => c.name === "sid").value, token("there"), what);
    assert.deepEqual({ ...f.pages[app] }, theirs ?? {}, what);
    assert.ok(pushes(socket).some((push) => JSON.stringify(sent(push, app)) === JSON.stringify(mine)), what + ": kept as a conflict");
  }
});

test("cookies that change all the time are not offered without end", async () => {
  const { f, socket, put, visit } = await waitingVisit(true);
  const run = f.chrome.scripting.executeScript;
  let n = 0;
  f.chrome.scripting.executeScript = async (x) => {
    if (x.func?.name === "isTabSafeForAutoRestore") put("beat", String(++n));
    return run(x);
  };
  await visit(app);
  for (let i = 1; i <= 8; i++) {
    if (pushes(socket).length >= i) await f.ack(socket, pushes(socket)[i - 1], i % 4, false);
    await f.settle();
  }
  assert.ok(pushes(socket).length <= 4, String(pushes(socket).length));
});

test("a page opened while the site is being sent gets its storage once sq has answered", async () => {
  const f = await browser();
  f.before = false;
  f.pages = { [docs]: {}, [app]: {} };
  const socket = await connect(f);
  await socket.receive(f.save(update(4, [data(docs, { doc: "two" }), data(app, { login: token("there") })])));
  const load = (origin) => { const tab = f.tabs.find((t) => t.url === origin + "/"); f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab); };
  f.open(docs);
  load(docs);
  await f.settle();
  assert.deepEqual({ ...f.pages[docs] }, { doc: "two" });
  f.pages[docs].doc = "three";
  await f.message({ type: "sync" });
  assert.equal(pushes(socket).length, 1);
  f.open(docs, app);
  load(app);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, {}, "not while an answer is missing");
  await f.ack(socket, last(socket), 5);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") }, "without another page load");
});

test("a page that closes while it is read does not stop the site's other pages", async () => {
  const { f, socket, put, jar } = await waitingVisit(false);
  f.pages[docs] = {};
  const run = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (x) => {
    const tab = f.tabs.find((t) => t.id === x.target.tabId);
    if (tab?.url === docs + "/" && x.func?.name === "captureOriginStorage") {
      f.tabs.splice(f.tabs.indexOf(tab), 1);
      throw Error("The frame was removed.");
    }
    return run(x);
  };
  put("last", String(Date.now()));
  f.open(app, docs);
  for (const tab of [...f.tabs]) f.emit("tabs.onUpdated", tab.id, { status: "complete" }, tab);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("there") });
  assert.equal(jar().sid, token("there"));
  assert.deepEqual(offers(socket), []);
  assert.equal((await f.message({ type: "status" })).error, "");
});

test("an offered session that sq prefers stays", async () => {
  const { f, socket } = await meeting(true);
  await f.ack(socket, last(socket), 5);
  await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("here"), visitor: token("v1") });
  assert.equal(pushes(socket).length, 1);
});

test("a page opened for the first time follows the update without an offer", async () => {
  const { f, socket } = await meeting(false);
  assert.deepEqual({ ...f.pages[app] }, { login: token("there"), visitor: token("v2") });
  assert.deepEqual(pushes(socket), []);
});

test("only an unused page that started empty is a first visit", async () => {
  // The script at the start of the page, what happens on it, and the question.
  const visit = async ({ here = 0, session = 0, databases = 0, url = "https://app.example.org/inbox?page=2", active = false, blocked = false, act } = {}) => {
    const listeners = [], input = {}, told = [], storage = { length: here };
    const context = vm.createContext({
      chrome: { runtime: { sendMessage: async (message) => { told.push(message.type + (message.late ? " late" : "")); } } },
      get localStorage() { if (blocked) throw Error("denied"); return storage; }, sessionStorage: { length: session }, location: new URL(url),
      indexedDB: { databases: async () => Array(databases).fill({}) }, navigator: { userActivation: { hasBeenActive: active } },
      addEventListener: (type, fn) => {
        if (["pointerdown", "keydown", "pagehide", "pageshow"].includes(type)) return void (input[type] = fn);
        assert.equal(type, "storage");
        listeners.push(fn);
      },
      removeEventListener: (type) => { delete input[type]; },
    });
    vm.runInContext(load("before.js"), context);
    act?.({ context, told, press: (type, isTrusted, persisted) => input[type]?.({ isTrusted, persisted }), stored: () => listeners.forEach((fn) => fn()) });
    return vm.runInContext(load("auto-restore.js") + "\nstorageBefore()", context);
  };
  assert.equal(await visit(), false);
  assert.equal(await visit({ active: true }), "used");
  assert.equal(await visit({ act: ({ context }) => { delete context.navigator.userActivation; } }), "used", "an unknown state");
  assert.equal(await visit({ act: ({ context }) => { context.localStorage.length = 2; } }), false, "what a page stores by itself");
  // Someone's first click or key is reported once, and never one that a script made.
  await visit({ act: ({ press, told }) => {
    press("pointerdown", false);
    assert.deepEqual(told, ["siteOpened"]);
    press("keydown", true);
    press("pointerdown", true);
    press("pagehide");
    assert.deepEqual(told, ["siteOpened", "siteUsed", "siteLeft late"]);
  } });
  // Also on a page that cannot read its storage, and on one that comes back.
  await visit({ blocked: true, act: ({ press, told }) => {
    press("pointerdown", true);
    press("pagehide");
    press("pageshow", true, false);
    press("pageshow", true, true);
    assert.deepEqual(told, ["siteOpened", "siteUsed", "siteLeft late", "siteOpened"]);
  } });
  // A click in a frame of the page only shows in its activation.
  await visit({ act: ({ press, told }) => { press("pagehide"); assert.deepEqual(told, ["siteOpened", "siteLeft"]); } });
  await visit({ active: true, act: ({ press, told }) => { press("pagehide"); assert.deepEqual(told, ["siteOpened", "siteLeft late"]); } });
  for (const [what, how] of Object.entries({
    storage: { here: 1 }, "a sign-in on its way": { session: 1 }, databases: { databases: 1 },
    "the return from a sign-in": { url: "https://app.example.org/callback?code=abc&state=x" },
    "the return with a token": { url: "https://app.example.org/#access_token=abc" },
    "another tab": { act: ({ stored }) => stored() },
  })) {
    assert.equal(await visit(how), "own", what);
    assert.equal(await visit({ ...how, active: true }), true, what);
  }
});

test("a session stays until sq has answered its offer", async () => {
  const f = await browser();
  f.before = true;
  f.pages[app] = { login: token("here") };
  const socket = await connect(f);
  await socket.receive(update(4, [data(app, { login: token("there") })]));
  f.open(app);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  for (let i = 0; i < 4; i++) await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("here") });
  assert.deepEqual(pushes(socket).map((push) => sent(push, app)), [{ login: token("here") }]);
});

// The comparison itself, without a browser around it.
async function choosing() {
  const context = vm.createContext({ crypto: webcrypto, TextEncoder, structuredClone, URLSearchParams });
  vm.runInContext(`const encoder = new TextEncoder();
    async function digest(value) {
      const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
      return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }`, context);
  const source = load("bundles.js");
  const cut = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
  vm.runInContext(cut("function hasStorage", "// A cycle object"), context);
  vm.runInContext(load("origins.js"), context);
  const call = vm.runInContext("({ originState, chooseOrigin })", context);
  return async (common, mine, theirs, { offered, databases = {} } = {}) => {
    const side = (local, name) => ({ ...data(app, local), indexedDb: databases[name] || [] });
    const here = side(mine, "mine");
    const result = await call.chooseOrigin(common && await call.originState(side(common, "common"), []), here, side(theirs, "theirs"), [],
      offered && (await call.originState(here, [])).all);
    return result.use ? { ...result.use.localStorage } : result.clash ? "clash" : "ask";
  };
}
const store = (...records) => [{ name: "db", version: 1, stores: [{ name: "s", keyPath: null, autoIncrement: false, indexes: [], records }] }];

const user = (n) => ({ user: "10" + n, access: token("access" + n), refresh: token("refresh" + n) });
const date = String(Date.now() - 60_000);

test("a page's entries always come from one side", async () => {
  const choose = await choosing(), renewed = { ...user(0), access: token("new") }, renamed = { ...user(0), "access.v2": token("new") };
  for (const [name, common, mine, theirs, expected] of [
    ["only the update changed", user(0), user(0), user(1), user(1)],
    ["only this page changed", user(0), user(1), { ...user(0), seen: date }, user(1)],
    ["only a date changed here", user(0), { ...user(0), seen: date }, user(1), user(1)],
    ["removed here, a date there", user(0), {}, { ...user(0), seen: date }, {}],
    ["removed here, renewed there", user(0), {}, renewed, {}],
    ["renewed here, removed there", user(0), renewed, {}, {}],
    ["removed here, renewed under a new name there", user(0), {}, renamed, {}],
    ["renewed under a new name here, removed there", user(0), renamed, {}, {}],
    ["short token removed here, renewed there", { access: "123456789" }, {}, { access: "987654321" }, {}],
    ["short token renewed here, removed there", { access: "123456789" }, { access: "987654321" }, {}, {}],
    ["short tokens renewed on both sides", { access: "1" }, { access: "2" }, { access: "3" }, "clash"],
    ["a mark removed here, a date there", { signedIn: "true" }, {}, { signedIn: "true", seen: date }, {}],
    ["a mark changed here, a date there", { signedIn: "true" }, { signedIn: "false" }, { signedIn: "true", seen: date }, { signedIn: "false" }],
    ["a mark changed there, a date here", { signedIn: "1" }, { signedIn: "1", seen: date }, { signedIn: "0" }, { signedIn: "0" }],
    ["removed here, a setting changed there", { ...user(0), theme: "dark" }, { theme: "dark" }, { ...user(0), theme: "light" }, "ask"],
    ["a date that is far away can be a number", { access: "1234567890" }, {}, { access: "2234567890" }, {}],
    ["both removed, one kept more", user(0), {}, { refresh: token("refresh0") }, {}],
    ["two different users", {}, user(1), user(2), "clash"],
    ["two switches to different users", user(0), user(1), user(2), "clash"],
    ["two users in different entries", {}, { user: "101", refresh: token("r1") }, { access: token("a2") }, "clash"],
    ["two users under their own names", {}, { "session.ann": token("ann") }, { "session.bob": token("bob") }, "clash"],
    ["one entry removed here, another written there", { ...user(0), cache: token("c") }, user(0), { ...renewed, cache: token("c") }, "ask"],
  ]) assert.deepEqual(await choose(common, mine, theirs), expected, name);
  assert.deepEqual(await choose({}, user(1), user(2), { offered: true }), user(2), "sq kept the other one");
});

test("no pair of changes ever leads to entries of both sides", async () => {
  const choose = await choosing();
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const names = ["user", "access", "refresh", "access.v2", "cache", "seen"];
  const value = (side) => random(3) ? token(side + random(9)) : random(2) ? String(Date.now() - random(999)) : String(random(5));
  const change = (from, side) => {
    const to = { ...from };
    for (const name of names) if (!random(3)) { if (random(2)) to[name] = value(side); else delete to[name]; }
    return to;
  };
  const answers = {};
  for (let i = 0; i < 1500; i++) {
    const common = random(5) ? change({}, "common") : undefined, mine = change(common || {}, "mine"), theirs = change(common || {}, "theirs");
    const result = await choose(common, mine, theirs, { offered: !random(2) });
    const which = typeof result === "string" ? result : ["mine", "theirs"].find((side) => {
      try { assert.deepEqual(result, { mine, theirs }[side]); return true; } catch { return false; }
    });
    assert.ok(which, JSON.stringify({ common, mine, theirs, result }));
    answers[which] = (answers[which] || 0) + 1;
  }
  for (const side of ["mine", "theirs", "clash", "ask"]) assert.ok(answers[side] > 20, JSON.stringify(answers));
});

test("on first contact the copy that holds the other one is used", async () => {
  const choose = await choosing(), a = token("a"), b = token("b");
  const full = { login: a, visitor: a }, visited = { visitor: b };
  assert.deepEqual(await choose(undefined, visited, full), full);
  assert.deepEqual(await choose(undefined, full, visited), full);
  assert.deepEqual(await choose(undefined, {}, full), full);
  assert.deepEqual(await choose(undefined, full, {}), full);
  assert.equal(await choose(undefined, { one: a }, { two: b }), "ask");
  const databases = { mine: store([1, 1], [2, 2]), theirs: store() };
  assert.deepEqual(await choose(undefined, { visitor: a }, { visitor: b }, { databases }), { visitor: a });
});

test("databases belong to the entries beside them", async () => {
  const choose = await choosing(), a = token("a"), b = token("b");
  const databases = { common: store([1, 1]), mine: store([1, 1], [2, 2]), theirs: store([1, 1]) };
  assert.deepEqual(await choose({ login: a }, { login: a }, { login: a, seen: date }, { databases }), { login: a });
  assert.equal(await choose({ login: a }, { login: a }, { login: b }, { databases }), "clash");
  assert.equal(await choose({ login: a }, { login: a }, {}, { databases }), "ask");
});

test("cookies of a first visit are only replaced unasked if every page of it is accounted for", async () => {
  const accounts = "https://accounts.example.org";
  const cases = {
    "nobody used the other page": { left: {}, unasked: true },
    "the other page is still open and unused": { open: true, unasked: true },
    "the other page was used": { left: { late: true } },
    "the other page went without a word": {},
    "Chrome put the other page to sleep": { asleep: true },
    "the other page was not watched": { unwatched: true, left: {} },
    "the note of the other page could not be saved": { full: true },
    "the note was saved later": { full: true, later: true, left: {}, unasked: true },
  };
  for (const restart of [false, true]) for (const [name, { left, open, asleep, unwatched, full, later, unasked = false }] of Object.entries(cases)) {
    const first = await waitingVisit(false), { visit } = first, what = name + (restart ? ", with a restart" : "");
    let { f, socket } = first, busy = true;
    const next = () => socket.receive(update(4, [data(app, { login: token("there") })], [cookie, { ...cookie, name: "sid", value: token("there") }]));
    const watch = (f) => { const run = f.chrome.scripting.executeScript; f.chrome.scripting.executeScript = async (x) => {
      const id = x.target.tabId;
      if (x.func?.name === "storageBefore" && id === 9) {
        if (f.tabs.some((t) => t.id === 9 && t.discarded) || !f.tabs.some((t) => t.id === 9)) throw Error("No tab");
        return [{ documentId: "doc9", result: unwatched ? null : false }];
      }
      return busy && x.func?.name === "isTabSafeForAutoRestore" ? [{ documentId: "doc" + id, result: { safe: false } }] : run(x);
    }; };
    watch(f);
    const other = { id: 9, url: accounts + "/", active: false, status: "complete" };
    const tell = (message) => f.message(message, { url: other.url, tab: { ...other }, frameId: 0, documentId: "doc9" });
    await visit(app);
    f.tabs.push(other);
    f.pages[accounts] = {};
    await f.saved();
    const { local } = f.chrome.storage, { set } = local;
    if (full) local.set = async () => { throw Error("The disk is full"); };
    if (!unwatched) await tell({ type: "siteOpened" });
    f.emit("tabs.onUpdated", 9, { status: "complete" }, other);
    await f.settle();
    if (later) local.set = set;
    if (left) await tell({ type: "siteLeft", ...left });
    if (asleep) other.discarded = true;
    else if (!open) f.tabs.pop();
    if (restart) await f.saved();
    if (restart) ({ f, socket } = await restarted(f, watch));
    await next();
    await f.settle();
    // What signs in shows in the cookies, and so does a site that only counts visitors.
    f.cookies.push({ ...cookie, name: "sid", value: token("mine") });
    f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...cookie, name: "sid", value: token("mine") } });
    await f.settle();
    busy = false;
    f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
    for (let i = 0; i < 3; i++) {
      await reloaded(f, 60_000);
      const push = last(socket);
      if (push && !push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await next(); }
    }
    assert.equal(f.cookies.find((c) => c.name === "sid").value, token(unasked ? "there" : "mine"), what);
    assert.equal(pushes(socket).some((push) => push.cookies.some((c) => c.value === token("mine"))), !unasked, what + ", so sq gets a copy");
  }
});

test("what a worker could not save about open pages reaches the next one", async () => {
  // No save works from the first update on. The next worker saves again, or cannot either.
  for (const again of [false, true]) {
    let f = await browser();
    f.before = false;
    f.pages[app] = {};
    let socket = await connect(f);
    await f.saved();
    const full = (f) => { f.chrome.storage.local.set = async () => { throw Error("The disk is full"); }; };
    const tell = (type, id) => f.message({ type }, { url: docs + "/", tab: { id: 9, url: docs + "/" }, frameId: 0, documentId: id });
    const known = () => JSON.parse(f.inside("JSON.stringify([[...current.touched], [...current.documents].map(([site, ids]) => [site, [...ids]])])"));
    const notes = () => Object.entries(f.session).find(([key]) => key.startsWith("notes:"))?.[1];
    full(f);
    await socket.receive(update(4, [data(app, { login: token("there") })]));
    // The second message arrives while the first one's save fails.
    await Promise.all([tell("siteOpened", "closed"), tell("siteOpened", "missing")]);
    await tell("siteLeft", "closed");
    assert.ok(notes());
    assert.doesNotMatch(JSON.stringify(f.session), /example|missing/);
    for (let i = 0; i < 2; i++) {
      ({ f, socket } = await restarted(f, (f) => { if (again) full(f); }));
      assert.deepEqual(known(), [[[siteKey, false]], [[siteKey, [["missing", true]]]]]);
      await f.run((versions, save) => save()).catch(() => {});
      await f.saved();
      assert.equal(Boolean(notes()), again);
    }
  }
});

test("the newest notes about open pages count, and none are guessed", async () => {
  let f = await browser();
  f.before = false;
  f.pages[app] = {};
  let socket = await connect(f);
  await f.saved();
  const { local, session } = f.chrome.storage, save = local.set;
  const tell = (id) => f.message({ type: "siteOpened" }, { url: docs + "/", tab: { id: 9, url: docs + "/" }, frameId: 0, documentId: id });
  const documents = () => JSON.parse(f.inside('JSON.stringify([...current.documents.get("example.org").keys()])'));
  await socket.receive(update(4, [data(app, { login: token("there") })]));
  await f.saved();
  local.set = async () => { throw Error("The disk is full"); };
  await tell("first");
  // The disk works again, but the older notes in Chrome's memory cannot be removed.
  local.set = save;
  session.set = async () => { throw Error("No memory"); };
  await tell("second");
  assert.ok(Object.entries(f.session).some(([key, value]) => key.startsWith("notes:") && value));
  ({ f, socket } = await restarted(f));
  assert.deepEqual(documents(), ["first", "second"], "newer on disk");
  await f.run((versions, save) => save());
  f.chrome.storage.local.set = async () => { throw Error("The disk is full"); };
  await tell("third");
  ({ f, socket } = await restarted(f));
  assert.deepEqual(documents(), ["first", "second", "third"], "newer in memory");
  // Without them nobody knows what is missing, so sync stops, as without the rest of what is saved.
  const key = Object.keys(f.session).find((key) => key.startsWith("notes:"));
  const unreadable = Object.defineProperty({ ...f.session }, key, { get() { throw Error("Unreadable"); } });
  const g = await worker({ ...f.stored }, {}, unreadable);
  assert.match((await g.message({ type: "status" })).error, /Could not read saved data/);
  assert.equal(g.stored.paused, true);
});

test("a failed save of one site does not touch another one's first visit", async () => {
  let f = await browser();
  let socket = await connect(f);
  await f.saved();
  const { local } = f.chrome.storage, { set } = local;
  let refused = 0;
  local.set = async () => { refused++; throw Error("The disk is full"); };
  await socket.receive({ ...update(4, [data("https://app.example.net", { login: token("there") })], [{ ...cookie, domain: ".example.net" }]), siteKey: "example.net" });
  await f.saved();
  assert.ok(refused);
  local.set = set;
  ({ f, socket } = await restarted(f));
  f.before = false;
  f.pages[app] = {};
  // sq would prefer this browser's version, so an offer signs the other device out.
  await socket.receive(f.save(update(1, [data(app, { login: token("there") })], [cookie, { ...cookie, name: "sid", value: token("there") }], "aaa")));
  const lang = { ...cookie, name: "lang", value: "en" };
  f.cookies.push(lang);
  f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...lang } });
  f.open(app);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  await f.settle();
  await reloaded(f, 60_000);
  assert.deepEqual(offers(socket), []);
  assert.equal(f.cookies.find((c) => c.name === "sid")?.value, token("there"));
});

test("a later page of a site that was in use here before its first update is not replaced unasked", async () => {
  for (const before of [true, false]) for (const restart of [false, true]) {
    let f = await browser();
    f.before = false;
    f.loadedAt = Infinity;
    const consent = { ...cookie, name: "consent", value: "yes" };
    if (before) f.cookies.push(consent);
    f.pages[app] = {};
    const theirs = signedIn(), mine = signedIn();
    theirs[0].stores[0].records[0].value = token("there");
    const saved = f.save(update(5, [{ ...data(app, {}), indexedDb: theirs }], [consent]));
    let socket = await connect(f);
    await socket.receive(saved);
    await f.settle();
    f.open(docs);
    f.pages[docs] = {};
    for (let i = 0; i < 3; i++) {
      await reloaded(f, 60_000);
      const push = last(socket);
      if (push && !push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await socket.receive(saved); }
    }
    if (restart) ({ f, socket } = await restarted(f));
    // No click was seen. The page only has what another one passed on.
    f.pages[app] = { visitor: token("anonymous") };
    f.databases[app] = mine;
    f.open(app);
    for (let i = 0; i < 3; i++) await reloaded(f, 60_000);
    assert.deepEqual(f.databases[app], before ? mine : theirs, JSON.stringify({ before, restart }));
  }
});

test("a page that opens in the moment before its site is watched can have been used", async () => {
  const f = await browser(), run = f.chrome.scripting.executeScript, watch = f.chrome.scripting.registerContentScripts;
  const sid = { ...cookie, name: "sid", value: token("there") };
  f.pages[app] = {};
  f.before = false;
  f.chrome.scripting.executeScript = async (x) => {
    if (x.target.tabId === 9 && x.func?.name === "storageBefore") return [{ documentId: "doc9", result: null }];
    if (x.target.tabId === 9 && x.func?.name === "isTabSafeForAutoRestore") return [{ documentId: "doc9", result: { safe: false } }];
    return run(x);
  };
  f.chrome.scripting.registerContentScripts = async (scripts) => {
    f.tabs.push({ id: 9, url: "https://accounts.example.org/", active: true, status: "complete" });
    return watch(scripts);
  };
  const saved = f.save(update(4, [data(app, { login: token("there") })], [sid]));
  const socket = await connect(f);
  await socket.receive(saved);
  await f.tick();
  assert.equal(f.tabs.length, 1);
  // It signs in and closes, before Chrome says anything about it.
  f.tabs.length = 0;
  f.cookies.push({ ...sid, value: token("mine") });
  f.emit("cookies.onChanged", { removed: false, cause: "explicit", cookie: { storeId: "0", ...sid, value: token("mine") } });
  f.open(app);
  await lose(f, socket, saved);
  await reloaded(f, 60_000);
  await lose(f, socket, saved);
  assert.equal(f.cookies.find((c) => c.name === "sid").value, token("mine"));
  assert.ok(pushes(socket).some((push) => push.cookies.some((c) => c.value === token("mine"))), "sq has a copy");
});

test("word of a click that comes late still counts", async () => {
  for (const when of ["while the pages are looked at", "just before the restore"]) {
    const { f, socket, put, next, visit, jar } = await waitingVisit(false), run = f.chrome.scripting.executeScript;
    const other = { id: 9, url: docs + "/", active: false, status: "complete" };
    const tell = (message) => f.message(message, { url: other.url, tab: { ...other }, frameId: 0, documentId: "doc9" });
    let busy = true, late = 0;
    f.chrome.scripting.executeScript = async (x) => {
      const safe = x.func?.name === "isTabSafeForAutoRestore", result = safe && busy ? [{ documentId: "doc1", result: { safe: false } }] : await run(x);
      // The pages are looked at once for the restore, and asked again at its end.
      if (!busy && (when.startsWith("while") ? x.func?.name === "storageBefore" : safe && ++late === 2)) await tell({ type: "siteLeft", late: true });
      return result;
    };
    await visit(app);
    await tell({ type: "siteOpened" });
    put("sid", token("mine"));
    if (!when.startsWith("while")) await tell({ type: "siteLeft" });
    await f.settle();
    busy = false;
    for (let i = 0; i < 3; i++) {
      await reloaded(f, 60_000);
      const push = last(socket);
      if (push && !push.answered) { push.answered = true; await f.ack(socket, push, 1, false); await next(4); }
    }
    assert.equal(jar().sid, token("mine"), when);
    assert.ok(pushes(socket).some((push) => push.cookies.some((c) => c.value === token("mine"))), when);
  }
});
