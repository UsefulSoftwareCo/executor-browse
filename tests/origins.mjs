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
async function browser(stored = enabled()) {
  const f = await worker(stored);
  f.pages = { [docs]: { doc: "one" }, [app]: { login: token("first") } };
  // Whether a page had storage of its own before it was first opened here.
  Object.assign(f, { before: null, files: {}, copies: 0, kept: [], watched: new Set() });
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
  f.chrome.tabs.reload = async (id) => f.emit("tabs.onUpdated", id, { status: "complete" }, f.tabs.find((t) => t.id === id));
  f.chrome.scripting.executeScript = async ({ target, files, func, args }) => {
    const tab = f.tabs.find((t) => t.id === target.tabId), origin = new URL(tab.url).origin;
    if (func?.name === "isTabSafeForAutoRestore") return [{ documentId: "doc" + tab.id, result: { safe: true } }];
    if (func?.name === "storageBefore") return [{ documentId: "doc" + tab.id, result: f.before }];
    if (func?.name === "readSiteFileChunk") return captured("YQ==", "doc" + tab.id);
    if (!files && f.files[origin])
      return captured(args[1] ? f.files[origin] : { ...data(origin, { ...f.pages[origin] }), opfsPending: f.files[origin], opfsComplete: false }, "doc" + tab.id);
    if (!files) return captured(data(origin, { ...f.pages[origin] }), "doc" + tab.id);
    const sender = { tab: { ...tab }, frameId: 0, documentId: "doc" + tab.id, url: tab.url };
    const { localStorage, restoreId, keepFiles } = await f.message({ type: "getHydrationData", origin }, sender);
    f.pages[origin] = localStorage;
    f.kept.push(keepFiles === true);
    if (f.arriving) [f.files[origin], f.arriving] = [f.arriving];
    f.copies += Object.keys(f.stored).filter((key) => key.startsWith("opfs:")).length;
    return [{ result: await f.message({ type: "hydrationComplete", origin, restoreId, ok: true, written: (f.files[origin] || []).map((x) => [x.path, x.lastModified]) }, sender) }];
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
  const g = await browser({ ...f.stored });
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
    assert.deepEqual(sent(offer, docs), { doc: "two" });
    await f.ack(socket, offer, 1, false);
    await f.settle();
    assert.deepEqual({ ...f.pages[app] }, { login: token("there"), visitor: token("v2") });
    assert.equal(pushes(socket).length, 1, "offered once");
    assert.equal(f.watched.size, 1, "only the page that is still closed is watched");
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
  const visit = async ({ here = 0, session = 0, databases = 0, url = "https://app.example.org/inbox?page=2", active = false, act } = {}) => {
    const listeners = [];
    const context = vm.createContext({
      localStorage: { length: here }, sessionStorage: { length: session }, location: new URL(url),
      indexedDB: { databases: async () => Array(databases).fill({}) }, navigator: { userActivation: { hasBeenActive: active } },
      addEventListener: (type, fn) => { assert.equal(type, "storage"); listeners.push(fn); },
    });
    vm.runInContext(load("before.js"), context);
    act?.({ context, stored: () => listeners.forEach((fn) => fn()) });
    return vm.runInContext(load("auto-restore.js") + "\nstorageBefore()", context);
  };
  assert.equal(await visit(), false);
  assert.equal(await visit({ act: ({ context }) => { context.localStorage.length = 2; } }), false, "what a page stores by itself");
  for (const [what, how] of Object.entries({
    storage: { here: 1 }, "a sign-in on its way": { session: 1 }, databases: { databases: 1 },
    "the return from a sign-in": { url: "https://app.example.org/callback?code=abc&state=x" },
    "the return with a token": { url: "https://app.example.org/#access_token=abc" },
    "a click": { act: ({ context }) => { context.navigator.userActivation.hasBeenActive = true; } },
    "another tab": { act: ({ stored }) => stored() },
    "an unknown state": { act: ({ context }) => { delete context.navigator.userActivation; } },
  })) assert.equal(await visit(how), true, what);
});

test("a session that cannot be offered waits for the user", async () => {
  const f = await browser();
  f.before = true;
  f.pages[app] = { login: token("here") };
  const socket = await connect(f);
  await socket.receive(update(4, [data(app, { login: token("there") })]));
  f.open(app);
  f.emit("tabs.onUpdated", 1, { status: "complete" }, f.tabs[0]);
  for (let i = 0; i < 4; i++) await f.settle();
  assert.deepEqual({ ...f.pages[app] }, { login: token("here") });
  assert.deepEqual(pushes(socket), []);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, [app]);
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
