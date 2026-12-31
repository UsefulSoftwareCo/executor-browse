import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { Window } from "happy-dom";
import { captured, connect, enabled, load, settle, worker, answerOffer } from "./worker-fixture.mjs";

const vaultId = "personal";
const siteKey = "example.org";
const origin = "https://app.example.org";
const other = "https://mail.example.org";
const remoteCookie = { domain: ".example.org", name: "sid", value: "remote", path: "/", session: true };
const bundle = (epoch = 2, localStorage = { theme: "remote" }) => ({
  tag: "SiteBundleUpdate", vaultId, siteKey, epoch, nodeId: "peer",
  cookies: [remoteCookie],
  origins: [{ origin, localStorage, indexedDb: [], opfsComplete: true }],
  opfsManifests: [],
});
const status = (f) => f.message({ type: "status" });
const named = (f, name) => f.calls.filter(([call]) => call === name);
const probe = vm.runInNewContext(load("auto-restore.js") + "\nisTabSafeForAutoRestore", { PublicError: Error });

// One happy-dom document per tab, each with its own isolated world, as Chrome
// gives every document a fresh world for extension scripts.
function browser(f, { hydrate = "ok" } = {}) {
  const pages = new Map();
  const storage = new Map();
  const log = { probes: [], hydrations: 0, reloads: [] };
  let documents = 0, pageElapsed = 0;
  const PageDate = { now: () => Date.now() + pageElapsed };
  function render(tabId, url, html = "<main><p>Story</p></main>") {
    const win = new Window({ url });
    win.document.body.innerHTML = html;
    const world = vm.createContext({
      document: win.document, location: win.location, navigator: win.navigator, Date: PageDate,
    });
    const page = { win, world, url, documentId: "doc" + ++documents };
    pages.set(tabId, page);
    return page;
  }
  function open(id, url, { active = false, html } = {}) {
    const tab = { id, url, active, status: "complete" };
    f.tabs.push(tab);
    render(id, url, html);
    return tab;
  }
  // An ordinary navigation within the origin replaces the document.
  async function navigate(id, html) {
    const tab = f.tabs.find((t) => t.id === id);
    tab.status = "loading";
    f.emit("tabs.onUpdated", id, { status: "loading" }, { ...tab });
    render(id, tab.url, html);
    tab.status = "complete";
    f.emit("tabs.onUpdated", id, { status: "complete" }, { ...tab });
    await settle();
  }
  function local(url) {
    if (!storage.has(url)) storage.set(url, {});
    return storage.get(url);
  }
  f.chrome.scripting.executeScript = async ({ target, func, files, args }) => {
    f.calls.push(["scripting.executeScript", { tabId: target.tabId, func: func?.name, files }]);
    const page = pages.get(target.tabId);
    if (!page || (target.documentIds && target.documentIds[0] !== page.documentId))
      throw Error("No document");
    if (func?.name === "isTabSafeForAutoRestore") {
      const result = vm.runInContext("(" + func.toString() + ")", page.world)(...args);
      log.probes.push({ tabId: target.tabId, ...result });
      return [{ documentId: page.documentId, result: structuredClone(result) }];
    }
    // These pages were opened for the first time in this browser.
    if (func?.name === "storageBefore") return [{ documentId: page.documentId, result: false }];
    if (func?.name === "readStored") return [{ documentId: page.documentId, result: { ...local(new URL(page.url).origin) } }];
    if (func?.name === "loadedAt") return [{ documentId: page.documentId, result: Infinity }];
    if (func?.name === "captureOriginStorage") {
      const [source, filesOnly] = args;
      if (filesOnly) return captured([], page.documentId);
      return captured({ origin: source, localStorage: { ...local(source) }, indexedDb: [], opfsComplete: true }, page.documentId);
    }
    assert.deepEqual([...files], ["hydrate.js"]);
    log.hydrations++;
    const source = new URL(page.url).origin;
    const sender = { url: page.url, documentId: page.documentId, tab: { id: target.tabId }, frameId: 0 };
    const data = await f.message({ type: "getHydrationData", origin: source }, sender);
    const done = { type: "hydrationComplete", origin: source, restoreId: data.restoreId };
    const mode = typeof hydrate === "function" ? hydrate(log.hydrations) : hydrate;
    if (mode !== "ok") {
      await f.message({ ...done, ok: false, error: "The database is locked.", rolledBack: mode === "rollback" }, sender);
      return [{ documentId: page.documentId, result: { ok: false } }];
    }
    Object.assign(local(source), data.localStorage);
    return [{ documentId: page.documentId, result: await f.message({ ...done, ok: true }, sender) }];
  };
  f.chrome.tabs.reload = async (id) => {
    f.calls.push(["tabs.reload", id]);
    log.reloads.push(id);
    await navigate(id);
  };
  return {
    open, navigate, local, log, pages,
    page: (id) => pages.get(id),
    advancePage: (ms) => { pageElapsed += ms; },
    // Focus a field and type into it the way a person does.
    type(id, selector, text) {
      const { win } = pages.get(id);
      const field = win.document.querySelector(selector);
      field.focus();
      field.dispatchEvent(new win.Event("focusin", { bubbles: true }));
      field.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: text.at(-1) }));
      field.value += text;
      field.dispatchEvent(new win.Event("input", { bubbles: true }));
      return field;
    },
  };
}

async function linked(options) {
  const f = await worker(enabled());
  const socket = await connect(f);
  return { f, socket, b: browser(f, options) };
}

function page(html, url = origin + "/") {
  const win = new Window({ url });
  win.document.body.innerHTML = html;
  const world = vm.createContext({ document: win.document, location: win.location, navigator: win.navigator, Date });
  const run = (expected = origin) =>
    structuredClone(vm.runInContext("(" + probe.toString() + ")", world)(expected, 15000));
  return { win, run, $: (s) => win.document.querySelector(s) };
}

test("the page probe allows only an idle document with untouched forms", async () => {
  assert.deepEqual(page("<p>Story</p><input name=q value=news><button>Go</button>").run(), { safe: true });
  assert.deepEqual(page("<p>Story</p>").run(other), { safe: false, reason: "navigated" });
  const cases = [
    ["<input id=f>", (p) => p.$("#f").focus(), "focused"],
    ["<textarea id=f></textarea>", (p) => p.$("#f").focus(), "focused"],
    ["<select id=f><option>a</option></select>", (p) => p.$("#f").focus(), "focused"],
    ["<div id=f contenteditable=true>Note</div>", (p) => p.$("#f").focus(), "focused"],
    ["<input id=f value=draft>", (p) => { p.$("#f").value = "draft!"; }, "edited"],
    ["<textarea id=f>a</textarea>", (p) => { p.$("#f").value = "ab"; }, "edited"],
    ["<input id=f type=checkbox>", (p) => { p.$("#f").checked = true; }, "edited"],
    ["<input id=f type=radio checked>", (p) => { p.$("#f").checked = false; }, "edited"],
    ["<select id=f><option>a</option><option>b</option></select>", (p) => { p.$("#f").selectedIndex = 1; }, "edited"],
  ];
  for (const [html, act, reason] of cases) {
    const p = page(html);
    assert.deepEqual(p.run(), { safe: true }, html);
    act(p);
    assert.deepEqual(p.run(), { safe: false, reason }, html);
  }
  // Buttons and hidden fields hold no user input.
  const p = page("<button id=b>Save</button><input id=h type=hidden value=a><input id=s type=submit>");
  p.$("#b").focus();
  p.$("#h").value = "b";
  assert.deepEqual(p.run(), { safe: true });
});

test("the page probe remembers typing even after the field looks unchanged, until a submit", async () => {
  const p = page("<form><input id=f value=a></form><button id=b>Other</button>");
  assert.deepEqual(p.run(), { safe: true });
  const field = p.$("#f");
  field.focus();
  field.dispatchEvent(new p.win.KeyboardEvent("keydown", { bubbles: true, key: "x" }));
  field.value = "ax";
  field.dispatchEvent(new p.win.Event("input", { bubbles: true }));
  field.value = "a";
  p.$("#b").focus();
  assert.deepEqual(p.run(), { safe: false, reason: "edited" });
  p.$("form").dispatchEvent(new p.win.Event("submit", { bubbles: true }));
  // A visible page that was just typed in still waits for the user to finish.
  assert.deepEqual(p.run(), { safe: false, reason: "recent" });
});

test("a clean tab applies a remote storage and cookie update with no popup click", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/inbox", { active: true });
  b.local(origin).theme = "local";
  await socket.receive(bundle());
  await f.tick();
  await answerOffer(socket);
  assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
  await f.tick();
  assert.deepEqual(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, [8]);
  assert.deepEqual(b.local(origin), { theme: "remote" });
  assert.deepEqual(f.cookies.map((c) => [c.name, c.value]), [["sid", "remote"]]);
  const state = await status(f);
  assert.deepEqual(state.pendingReloadOrigins, []);
  assert.equal(state.error, "");
  assert.notEqual(f.badge, "!");
  assert.equal(f.stored["recovery:personal"], undefined);
  // The reload is a new document and does not start another restore.
  await f.tick();
  assert.equal(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, [8]);
});

// The sync Chrome's alarm starts every minute. With `works` false, Chrome can't read cookies.
async function scheduledSync(f, works = true) {
  const { getAll } = f.chrome.cookies;
  const before = f.stored.lastSyncAt;
  let refused = false;
  if (!works) f.chrome.cookies.getAll = async () => {
    refused = true;
    throw Error("Cookie store unavailable");
  };
  f.advance(1000);
  f.emit("alarm", { name: "squishy-sync" });
  const finished = () => refused || f.stored.lastSyncAt !== before;
  for (const until = Date.now() + 10000; !finished() && Date.now() < until;) await settle();
  await settle();
  assert.equal(finished(), true, "the sync ran");
  assert.equal(refused, !works);
  f.chrome.cookies.getAll = getAll;
}

test("a sync error clears once syncing works again, even while a site waits for a reload", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/compose", { active: true, html: "<form><textarea id=draft></textarea></form>" });
  b.type(8, "#draft", "Hello");
  await socket.receive(bundle());
  await f.tick();
  await scheduledSync(f, false);
  await scheduledSync(f, false);
  let state = await status(f);
  assert.match(state.error, /Sync failed/, "a problem that still happens stays visible");
  assert.equal(f.badge, "!");

  await scheduledSync(f);
  state = await status(f);
  assert.equal(state.error, "");
  assert.notEqual(f.badge, "!");
  assert.deepEqual(state.pendingReloadOrigins, [origin], "the site still waits for its reload");
  assert.equal(b.page(8).win.document.querySelector("#draft").value, "Hello");
});

for (const [name, mode] of [["was undone", "rollback"], ["needs recovery", "interrupted"]]) {
  test("syncing never hides why a restore that " + name + " failed", async () => {
    const { f, socket, b } = await linked({ hydrate: mode });
    b.open(8, origin + "/", { active: true });
    b.local(origin).theme = "local";
    await socket.receive(bundle());
    await f.tick();
    await answerOffer(socket);
    await f.tick();
    const failed = (await status(f)).error;
    assert.match(failed, /locked|interrupted/i);
    await scheduledSync(f);
    assert.equal((await status(f)).error, failed);

    // A later, unrelated error ends on its own and leaves the restore's reason.
    await scheduledSync(f, false);
    assert.match((await status(f)).error, /Sync failed/);
    await scheduledSync(f);
    const state = await status(f);
    assert.equal(state.error, failed);
    assert.equal(f.badge, "!");
    assert.equal(state.recoveryOrigin, mode === "interrupted" ? origin : undefined);

    // Settling the site ends it. Excluding one also reconnects to sq.
    if (mode === "interrupted") {
      await f.message({ type: "excludeSite", host: siteKey, excluded: true });
      await connect(f);
      await scheduledSync(f);
    } else await f.message({ type: "dismissPending", origin });
    assert.equal((await status(f)).error, "");
  });
}

test("restoring one site never hides that another site's restore failed", async () => {
  let mode = "rollback";
  const { f, socket, b } = await linked({ hydrate: () => mode });
  const second = "https://app.second.test";
  b.open(8, origin + "/");
  b.open(9, second + "/", { active: true });
  await socket.receive(bundle());
  await f.tick();
  await socket.receive({
    ...bundle(), siteKey: "second.test", cookies: [],
    origins: [{ origin: second, localStorage: { theme: "remote" }, indexedDb: [], opfsComplete: true }],
  });
  await f.tick();
  assert.deepEqual(Object.keys((await status(f)).failedRestores).sort(), [origin, second].sort());

  mode = "ok";
  assert.equal((await f.message({ type: "applyPendingOrigin", origin: second })).ok, true);
  for (const check of [async () => {}, () => scheduledSync(f)]) {
    await check();
    const state = await status(f);
    assert.deepEqual(Object.keys(state.failedRestores), [origin]);
    assert.equal(state.error, state.failedRestores[origin]);
    assert.equal(f.badge, "!");
  }
});

test("a background tab of the origin is restored when it is the only open one", async () => {
  const { f, socket, b } = await linked();
  b.open(4, "https://news.test/", { active: true });
  b.open(8, origin + "/", { active: false });
  await socket.receive(bundle());
  await f.tick();
  assert.deepEqual(b.log.reloads, [8]);
  assert.deepEqual((await status(f)).pendingReloadOrigins, []);
});

for (const [name, act] of [
  ["focused", (b) => { b.page(8).win.document.querySelector("#draft").focus(); }],
  ["typed", (b) => { b.type(8, "#draft", "Hello"); }],
  ["edited", (b) => { b.page(8).win.document.querySelector("#draft").value = "Hello"; }],
]) {
  test("a tab with " + name + " input keeps the update pending, then applies on the next load", async () => {
    const { f, socket, b } = await linked();
    b.open(8, origin + "/compose", { active: true, html: "<form><textarea id=draft></textarea></form>" });
    act(b);
    const typed = b.page(8).win.document.querySelector("#draft").value;
    await socket.receive(bundle());
    await f.tick();
    assert.equal(b.log.hydrations, 0);
    assert.deepEqual(b.log.reloads, []);
    assert.ok(!named(f, "tabs.reload").length);
    assert.equal(b.page(8).win.document.querySelector("#draft").value, typed, "no keystroke is lost");
    const state = await status(f);
    assert.deepEqual(state.pendingReloadOrigins, [origin]);
    assert.equal(state.error, "");
    assert.deepEqual(state.failedRestores, {});
    assert.notEqual(f.badge, "!");
    // Switching back to the tab and the periodic check leave the work alone.
    f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
    f.emit("alarm", { name: "squishy-sync" });
    await f.tick();
    await f.tick();
    assert.equal(b.log.hydrations, 0);
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    // The user sends the message and the site loads its next page.
    await b.navigate(8);
    await f.tick();
    assert.equal(b.log.hydrations, 1);
    assert.deepEqual(b.log.reloads, [8]);
    assert.deepEqual(b.local(origin), { theme: "remote" });
    assert.deepEqual((await status(f)).pendingReloadOrigins, []);
  });
}

test("unsaved work in another tab of the site blocks the cookie swap", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/", { active: true });
  b.open(9, other + "/compose", { html: "<input id=to>" });
  b.page(9).win.document.querySelector("#to").value = "friend@example.org";
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 0);
  assert.deepEqual(f.cookies, []);
  assert.deepEqual(b.log.probes.map((p) => [p.tabId, p.safe]), [[8, true], [9, false]]);
  // Leaving the other page clears the way at the next load of the origin.
  await b.navigate(9);
  await b.navigate(8);
  await f.tick();
  assert.deepEqual(b.log.reloads, [8]);
});

test("typing that starts during the backup stops the restore before it changes anything", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/", { active: true, html: "<input id=q>" });
  const capture = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (options) => {
    const result = await capture(options);
    if (options.func?.name === "captureOriginStorage") b.type(8, "#q", "a");
    return result;
  };
  b.local(origin).theme = "local";
  await socket.receive(bundle());
  await f.tick();
  await answerOffer(socket);
  await f.tick();
  assert.equal(b.log.hydrations, 0);
  assert.deepEqual(b.local(origin), { theme: "local" });
  assert.deepEqual(f.cookies, []);
  const state = await status(f);
  assert.deepEqual(state.pendingReloadOrigins, [origin]);
  assert.equal(state.error, "");
  assert.deepEqual(state.failedRestores, {});
  assert.equal(f.stored["recovery:personal"], undefined);
});

test("a failed restore backs off, never loops, and retries on a later load", async () => {
  const { f, socket, b } = await linked({ hydrate: (n) => n === 1 ? "rollback" : "ok" });
  b.open(8, origin + "/", { active: true });
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, []);
  let state = await status(f);
  assert.deepEqual(state.pendingReloadOrigins, [origin]);
  assert.deepEqual(Object.keys(state.failedRestores), [origin]);
  // A tab switch, the periodic check and a quick reload inside the backoff do nothing.
  f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
  f.emit("alarm", { name: "squishy-sync" });
  await b.navigate(8);
  for (let n = 0; n < 4; n++) await f.tick(60000);
  assert.equal(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, []);
  // A load inside the backoff does not earn a later retry. The first load after it does.
  f.advance(31000);
  f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
  await f.tick(60000);
  await f.tick(60000);
  assert.equal(b.log.hydrations, 1);
  await b.navigate(8);
  await f.tick();
  assert.equal(b.log.hydrations, 2);
  assert.deepEqual(b.log.reloads, [8]);
  state = await status(f);
  assert.deepEqual(state.pendingReloadOrigins, []);
  assert.deepEqual(state.failedRestores, {});
  assert.equal(state.error, "");
});

test("a restore that keeps failing stops retrying after a bounded number of loads", async () => {
  const { f, socket, b } = await linked({ hydrate: "rollback" });
  b.open(8, origin + "/", { active: true });
  await socket.receive(bundle());
  await f.tick();
  for (let n = 0; n < 10; n++) {
    f.advance(31 * 60 * 1000);
    await b.navigate(8);
    await f.tick();
  }
  assert.equal(b.log.hydrations, 4);
  assert.deepEqual(b.log.reloads, []);
  assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
  // The update stays available for an explicit choice.
  assert.equal((await f.message({ type: "dismissPending", origin })).ok, true);
});

test("a failed restore applies automatically after a worker restart", async () => {
  const first = await linked({ hydrate: "rollback" });
  first.b.open(8, origin + "/", { active: true });
  await first.socket.receive(bundle());
  await first.f.tick();
  assert.equal(first.b.log.hydrations, 1);
  assert.deepEqual((await status(first.f)).pendingReloadOrigins, [origin]);
  // Chrome suspends the worker. The companion offers the same head again.
  const f = await worker(structuredClone(first.f.stored));
  const socket = await connect(f);
  const b = browser(f);
  b.open(8, origin + "/", { active: true });
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, [8]);
  assert.deepEqual(b.local(origin), { theme: "remote" });
  assert.deepEqual((await status(f)).pendingReloadOrigins, []);
});

test("an interrupted restore's recovery snapshot is never applied automatically", async () => {
  const { f, socket, b } = await linked({ hydrate: "interrupted" });
  b.open(8, origin + "/", { active: true });
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 1);
  const state = await status(f);
  assert.equal(state.recoveryOrigin, origin);
  assert.ok(f.stored["recovery:personal"]);
  for (let n = 0; n < 3; n++) {
    f.advance(31 * 60 * 1000);
    await b.navigate(8);
    f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
    f.emit("alarm", { name: "squishy-sync" });
    await f.tick();
  }
  assert.equal(b.log.hydrations, 1);
  assert.deepEqual(b.log.reloads, []);
  assert.equal((await status(f)).recoveryOrigin, origin);
  // A worker restart loads the saved snapshot as recovery, which also waits.
  const next = await worker(structuredClone(f.stored));
  const nextSocket = await connect(next);
  const nb = browser(next);
  nb.open(8, origin + "/", { active: true });
  await nextSocket.receive(bundle(3));
  await nb.navigate(8);
  await next.tick();
  assert.equal(nb.log.hydrations, 0);
  assert.equal((await status(next)).recoveryOrigin, origin);
});

test("Later in the popup holds the update until the site next loads", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/", { active: true, html: "<input id=q>" });
  b.page(8).win.document.querySelector("#q").focus();
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 0);
  assert.deepEqual(await f.message({ type: "deferPending", origin }), { ok: true });
  b.page(8).win.document.querySelector("#q").blur();
  b.advancePage(60000);
  f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
  f.emit("alarm", { name: "squishy-sync" });
  await f.tick();
  await f.tick();
  assert.equal(b.log.hydrations, 0);
  await b.navigate(8);
  await f.tick();
  assert.deepEqual(b.log.reloads, [8]);
});

test("switching to a tab that became idle applies the waiting update", async () => {
  const { f, socket, b } = await linked();
  b.open(8, origin + "/", { active: true, html: "<input id=q>" });
  b.page(8).win.document.querySelector("#q").focus();
  await socket.receive(bundle());
  await f.tick();
  assert.equal(b.log.hydrations, 0);
  b.page(8).win.document.querySelector("#q").blur();
  b.advancePage(60000);
  f.emit("tabs.onActivated", { tabId: 8, windowId: 1 });
  await f.tick();
  await f.tick();
  assert.deepEqual(b.log.reloads, [8]);
});

test("pause, missing capabilities and incomplete files keep the update for the user", async () => {
  // Paused: nothing is staged, probed or applied.
  {
    const { f, socket, b } = await linked();
    b.open(8, origin + "/", { active: true });
    await f.message({ type: "pause", paused: true });
    await socket.receive(bundle());
    await f.tick();
    assert.equal(b.log.probes.length + b.log.hydrations, 0);
  }
  // Streamed site files need a companion that serves file ranges.
  {
    const f = await worker(enabled());
    const socket = f.sockets[0];
    socket.open();
    await socket.receive({
      tag: "Welcome", protocolVersion: 1, nodeId: "node", deviceName: "PC", vaults: [{ vaultId }],
      acceptedCapabilities: socket.sent[0].capabilities.filter((c) => c !== "opfs-ranges"),
    });
    await f.tick();
    const b = browser(f);
    b.open(8, origin + "/", { active: true });
    const file = { origin, path: "db", size: 1, lastModified: 1, rootHash: "a".repeat(64) };
    const update = bundle();
    update.origins[0] = { ...update.origins[0], opfsFileCount: 1, opfsComplete: undefined };
    update.opfsManifests = [file];
    await socket.receive(update);
    await f.tick();
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    assert.equal(b.log.probes.length + b.log.hydrations, 0);
  }
  // An incomplete snapshot would fail before changing anything.
  {
    const { f, socket, b } = await linked();
    b.open(8, origin + "/", { active: true });
    const update = bundle();
    update.origins[0].opfsComplete = false;
    await socket.receive(update);
    await f.tick();
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    assert.equal(b.log.probes.length + b.log.hydrations, 0);
  }
});

test("a probe that cannot run or answers unexpectedly counts as busy", async () => {
  for (const reply of [
    async () => { throw Error("Cannot access contents of the page"); },
    async () => [],
    async () => captured({ origin, localStorage: {}, indexedDb: [], opfsComplete: true }),
    async () => [{ documentId: "doc1", result: { safe: "yes" } }],
  ]) {
    const { f, socket, b } = await linked();
    b.open(8, origin + "/", { active: true });
    const run = f.chrome.scripting.executeScript;
    f.chrome.scripting.executeScript = (options) =>
      options.func?.name === "isTabSafeForAutoRestore" ? reply() : run(options);
    await socket.receive(bundle());
    await f.tick();
    assert.equal(b.log.hydrations, 0);
    assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
    assert.equal((await status(f)).error, "");
  }
});

test("a fresh sign-in is offered to sq before a multi-origin restore changes the inbox", async () => {
  const { f, socket, b } = await linked();
  const inbox = "https://mail.google.com";
  const accounts = "https://accounts.google.com";
  b.open(8, inbox + "/mail/u/0/", { active: true });
  b.local(inbox).theme = "local";
  const update = bundle();
  update.siteKey = "google.com";
  update.cookies = [];
  update.origins[0].origin = inbox;
  update.origins.push({ origin: accounts, localStorage: {}, indexedDb: [], opfsComplete: true });
  await socket.receive(update);
  // Google finishes the login after staging but before the idle inbox is restored.
  f.cookies.push({ ...remoteCookie, domain: ".google.com", value: "just-signed-in", storeId: "0" });
  await b.navigate(8);
  await f.tick();
  assert.deepEqual(b.log.reloads, []);
  assert.equal(b.log.hydrations, 0);
  assert.deepEqual(b.local(inbox), { theme: "local" });
  assert.equal(f.cookies[0].value, "just-signed-in");
  const [offer] = socket.sent.filter((m) => m.tag === "SiteBundlePush");
  assert.equal(offer.cookies[0].value, "just-signed-in");
  assert.deepEqual(offer.origins.map((o) => o.origin), [inbox]);
  assert.equal(f.stored["recovery:personal"], undefined);
});

test("a later cookie expiry allows auto-restore, while a changed cookie value is offered to sq first", async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  // Benign sliding expiry extension (same value, newer expirationDate) succeeds.
  {
    const { f, socket, b } = await linked();
    f.cookies.push({
      domain: ".example.org", name: "sid", value: "v1", path: "/",
      secure: true, httpOnly: true, hostOnly: false, sameSite: "lax",
      session: false, expirationDate: future, storeId: "0",
    });
    b.open(8, origin + "/", { active: true, html: "<input id=q>" });
    b.page(8).win.document.querySelector("#q").focus();
    await socket.receive(bundle());
    await f.tick();
    assert.equal(b.log.hydrations, 0);
    await b.navigate(8);
    await f.tick();
    // Simulate a response extending the exact same cookie's expirationDate.
    f.cookies[0].expirationDate = future + 60;
    await answerOffer(socket);
    await f.tick();
    assert.equal(b.log.hydrations, 1);
    assert.deepEqual(b.log.reloads, [8]);
    assert.deepEqual(b.local(origin), { theme: "remote" });
    assert.deepEqual((await status(f)).pendingReloadOrigins, []);
  }
  // A new cookie value is somebody's session, however often it changes.
  {
    const { f, socket, b } = await linked();
    f.cookies.push({
      domain: ".example.org", name: "sid", value: "v1", path: "/",
      secure: true, httpOnly: true, hostOnly: false, sameSite: "lax",
      session: false, expirationDate: future, storeId: "0",
    });
    b.open(8, origin + "/", { active: true, html: "<input id=q>" });
    b.page(8).win.document.querySelector("#q").focus();
    await socket.receive(bundle());
    await b.navigate(8);
    await f.tick();
    f.cookies[0].value = "v2-local";
    await answerOffer(socket);
    await f.tick();
    assert.deepEqual(b.log.reloads, []);
    assert.equal(b.log.hydrations, 0);
    assert.equal(f.cookies.find((c) => c.name === "sid").value, "v2-local");
    assert.deepEqual(socket.sent.filter((m) => m.tag === "SiteBundlePush").map((m) => m.cookies[0].value), ["v1", "v2-local"]);
  }
});
