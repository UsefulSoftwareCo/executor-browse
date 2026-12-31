import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { captured, connect, enabled, load, settle, worker, answerOffer } from "./worker-fixture.mjs";

const sitePolicy = vm.runInNewContext(load("public-suffixes.js") + "\n" + load("site-policy.js") + "\nsitePolicy", { URL });
const siteKey = "example.org";
const origin = "https://login.example.org";
const cookie = { domain: ".example.org", name: "sid", value: "local", session: true, storeId: "0" };
const update = {
  tag: "SiteBundleUpdate", vaultId: "personal", siteKey, nodeId: "peer", epoch: 1,
  cookies: [{ ...cookie, value: "remote" }], origins: [],
};
const status = (f) => f.message({ type: "status" });
const pushes = (socket) => socket.sent.filter((msg) => msg.tag === "SiteBundlePush");
const FILTER = {
  filter: {
    urls: ["https://*/*"],
    types: ["main_frame", "sub_frame", "xmlhttprequest", "other", "script", "image", "stylesheet", "font", "media", "ping"],
  },
  extra: ["responseHeaders"],
};
const signal = (url = origin, name = "Secure-Session-Challenge") => (emit) =>
  emit("webRequest.onHeadersReceived", { url, responseHeaders: [{ name }] });

// Resolve once the profile-wide record holds the latest signal.
function boundWrite(f) {
  return new Promise((resolve) => {
    const set = f.chrome.storage.local.set;
    f.chrome.storage.local.set = async (values) => {
      await set(values);
      if (values["bound:profile"]) {
        f.chrome.storage.local.set = set;
        resolve();
      }
    };
  });
}

// The fixture's Welcome names no instance. A replaced Identity needs one.
async function join(f, vaults) {
  const socket = f.sockets.at(-1);
  socket.open();
  await socket.receive({
    tag: "Welcome", protocolVersion: 1, nodeId: "node", deviceName: "PC", vaults,
    acceptedCapabilities: socket.sent[0].capabilities,
  });
  await f.tick();
  return socket;
}

test("bound sites protect shared cookies and partitions without changing explicit exclusions", () => {
  const rule = sitePolicy(["Private.Example.org", "other.test"], ["Team.github.io", { siteKey }, ".EXAMPLE.org."]);
  assert.deepEqual([...rule.hosts], ["other.test", "private.example.org"]);
  assert.deepEqual([...rule.bound], [siteKey, "team.github.io"]);
  assert.equal(rule.reason("private.example.org"), "excluded");
  assert.equal(rule.reason("LOGIN.Example.org."), "bound");
  assert.equal(rule.reason("notexample.org"), null);
  assert.ok(rule.blocksHost(".example.org"));
  assert.ok(rule.blocksUrl(origin));
  assert.ok(!rule.blocksUrl("https://another.github.io"));
  assert.ok(rule.blocksSharedData(cookie));
  assert.ok(rule.blocksSharedData({ domain: "cdn.test", partitionKey: { topLevelSite: "https://app.team.github.io" } }));
  assert.ok(!rule.blocksSharedData({ domain: "cdn.test" }));
});

// The listener exists before consent, but an unlinked profile drops every signal.
async function fixture(os = "mac", startPaused = false, routes = {}) {
  const f = await worker({}, routes);
  let platformReads = 0;
  f.chrome.runtime.getPlatformInfo = async () => { platformReads++; return { os }; };
  f.headers = (name, url = origin) => f.emit("webRequest.onHeadersReceived", {
    url, responseHeaders: [{ name, get value() { assert.fail("read a header value"); } }],
  });
  assert.deepEqual(f.headerFilters, [FILTER]);
  const before = structuredClone(f.stored);
  f.headers("Secure-Session-Registration");
  await settle();
  assert.deepEqual((await status(f)).boundSites, []);
  assert.deepEqual([platformReads, f.calls, f.requests, f.sockets, f.stored], [0, [], [], [], before]);
  const link = await f.message({
    type: "enableWithPreferences", daemonToken: "token", vaultId: "personal", excludedSites: [], startPaused,
  });
  assert.equal(link.consented, true);
  assert.deepEqual(link.boundSites, [], "a signal before consent is never kept");
  assert.equal(platformReads, 1);
  assert.deepEqual(f.headerFilters, [FILTER]);
  return { f };
}

for (const [header, os, binding] of [
  ["Secure-Session-Registration", "mac", "likely"],
  ["Secure-Session-Challenge", "linux", "unsupported"],
  ["sEc-SeSsIon-Challenge", "cros", "unknown"],
  ["Sec-Session-Registration", "win", "likely"],
]) {
  test(header + " beats an earlier cookie change and protects both sync directions", async () => {
    const { f } = await fixture(os);
    const socket = await connect(f);
    f.cookies.push(cookie);
    f.emit("cookies.onChanged", { cookie, cause: "explicit", removed: false });
    await settle();
    f.advance(100);
    const pending = () => [...f.timers.values()].some(({ ms }) => ms === 400);
    assert.ok(pending());
    f.headers(header + "-other");
    assert.ok(pending());
    f.headers(header, origin + "/sensitive-path");
    assert.ok(!pending(), "listener must cancel the debounce before yielding");
    await f.tick();
    const state = await status(f);
    assert.deepEqual(state.boundSites, [{ siteKey, source: "dbsc", localBinding: binding, seenAt: state.boundSites[0].seenAt }]);
    assert.ok(Number.isFinite(state.boundSites[0].seenAt));
    assert.deepEqual(state.excludedSites, []);
    assert.notEqual(f.badge, "!");
    await socket.receive(update);
    await socket.receive({ ...update, epoch: 2, cookies: [] });
    assert.deepEqual(f.cookies, [cookie]);
    assert.ok(!f.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name)));
    f.cookies.push({ ...cookie, domain: "cdn.test", partitionKey: { topLevelSite: origin } });
    f.cookies.push({ ...cookie, domain: "unrelated.test" });
    await f.message({ type: "sync" });
    assert.deepEqual(pushes(socket).map((msg) => msg.siteKey), ["unrelated.test"]);
    assert.doesNotMatch(JSON.stringify(f.stored), /example\.org|sensitive-path/);
  });
}

for (const header of ["Sec-Session-Google-Registration-List", "sEc-SeSsIoN-gOoGlE-Challenge"]) {
  test(header + " protects a fresh Google login from a signed-out snapshot", async () => {
    const { f } = await fixture();
    const socket = await connect(f);
    const google = { ...cookie, domain: ".google.com", secure: true, httpOnly: true };
    f.cookies.push(google);
    f.emit("cookies.onChanged", { cookie: google, cause: "explicit", removed: false });
    await settle();
    f.headers(header, "https://accounts.google.com/CheckCookie");
    // The companion's previous signed-out snapshot arrives before the cookie debounce.
    await socket.receive({ ...update, siteKey: "google.com", cookies: [] });
    assert.deepEqual(f.calls.filter(([name]) => ["cookies.remove", "cookies.set"].includes(name)), []);
    assert.deepEqual((await status(f)).boundSites.map((entry) => entry.siteKey), ["google.com"]);
    assert.ok(socket.sent.some((m) => m.tag === "ProtectedSites" && m.sites.includes("google.com")));
    f.cookies.push({ ...cookie, domain: "mail.google.com" }, { ...cookie, domain: "notgoogle.com" });
    await f.tick();
    await f.message({ type: "sync" });
    assert.deepEqual(pushes(socket).map((msg) => msg.siteKey), ["notgoogle.com"]);
  });
}

test("Google binding detection is restricted to exact response signals on Google HTTPS sites", async () => {
  const { f } = await fixture();
  const header = "Sec-Session-Google-Registration-List";
  f.headers(header, "https://notgoogle.com");
  f.headers(header, "https://google.com.example.org");
  f.headers(header, "http://accounts.google.com");
  f.headers(header + "-other", "https://accounts.google.com");
  f.headers("Sec-Session-Google-Response", "https://accounts.google.com");
  assert.deepEqual((await status(f)).boundSites, []);
});

test("a detection while a cookie-only upload awaits access blocks publication", async () => {
  const { f } = await fixture();
  const socket = await connect(f);
  f.cookies.push(cookie);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.chrome.permissions.contains = () => { started.resolve(); return finish.promise; };
  const sync = f.message({ type: "sync" });
  await started.promise;
  f.headers("Secure-Session-Challenge");
  finish.resolve(true);
  await sync;
  assert.deepEqual(pushes(socket), []);
});

test("detection retires a staged update and cancels a running restore", async () => {
  const { f } = await fixture();
  const socket = await connect(f);
  f.tabs.push({ id: 12, url: origin, active: true });
  await socket.receive({ ...update, origins: [{ origin, opfsComplete: true }] });
  assert.deepEqual((await status(f)).pendingReloadOrigins, [origin]);
  const active = Promise.withResolvers(), finish = Promise.withResolvers();
  const sender = { url: origin, documentId: "doc", tab: { id: 12 }, frameId: 0 };
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files) return captured({ origin, localStorage: {}, indexedDb: [], opfsComplete: true });
    active.resolve(await f.message({ type: "getHydrationData", origin }, sender));
    await finish.promise;
    return [{ result: { ok: false } }];
  };
  const applying = f.message({ type: "applyPendingOrigin", origin });
  const { restoreId } = await active.promise;
  assert.ok(restoreId);
  f.headers("Secure-Session-Registration");
  assert.ok(f.calls.some(([name, , msg]) => name === "tabs.sendMessage" && msg.restoreId === restoreId));
  assert.equal((await f.message({ type: "hydrationComplete", origin, restoreId, ok: true }, sender)).ok, false);
  finish.resolve();
  assert.equal((await applying).ok, false);
  assert.deepEqual((await status(f)).pendingReloadOrigins, []);
  assert.notEqual(f.badge, "!");
});

for (const startPaused of [true, false]) {
  test("encrypted protection survives pause and restart, startPaused=" + startPaused, async () => {
    const { f } = await fixture("mac", startPaused);
    if (!startPaused) {
      await connect(f);
      const first = boundWrite(f);
      f.headers("Secure-Session-Registration", "https://first.test");
      await first;
      await f.message({ type: "pause", paused: true });
    }
    const saved = boundWrite(f);
    f.headers("Secure-Session-Challenge");
    await saved;
    assert.doesNotMatch(JSON.stringify(f.stored), /first\.test|example\.org/);
    const next = await worker(structuredClone(f.stored));
    const state = await status(next);
    assert.deepEqual(state.boundSites.map((item) => item.siteKey).sort(), startPaused ? [siteKey] : [siteKey, "first.test"]);
    assert.equal(state.vaults[0].name, "Personal");
    assert.equal(next.sockets.length, 0);
    next.cookies.push(cookie);
    await next.message({ type: "pause", paused: false });
    assert.deepEqual(pushes(await connect(next)), []);
    await f.message({ type: "decline" });
    assert.deepEqual(f.headerFilters, [FILTER]);
    assert.deepEqual((await status(f)).boundSites, [], "an unlinked profile reports nothing");
  });
}

test("a new signal during a remote cookie read prevents a write and a staged restore", async () => {
  const { f } = await fixture();
  const socket = await connect(f);
  f.cookies.push(cookie);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const read = f.chrome.cookies.getAll;
  f.chrome.cookies.getAll = async (options) => {
    started.resolve();
    await finish.promise;
    return read(options);
  };
  const applying = socket.receive({ ...update, origins: [{ origin, opfsComplete: true }] });
  await started.promise;
  f.headers("Secure-Session-Challenge");
  finish.resolve();
  await applying;
  assert.deepEqual((await status(f)).pendingReloadOrigins, []);
  assert.deepEqual(f.cookies, [cookie]);
  assert.ok(!f.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name)));
});

test("only a trusted page can remove protection, and the next signal restores it", async () => {
  const { f } = await fixture();
  f.headers("Secure-Session-Registration");
  f.headers("Sec-Session-Challenge");
  const allow = { type: "allowBoundSite", siteKey };
  assert.equal((await f.message(allow, { url: origin })).ok, false);
  assert.equal((await status(f)).boundSites.length, 1);
  await f.message({ type: "excludeSite", host: "other.test", excluded: true });
  assert.equal((await status(f)).boundSites.length, 1);
  assert.deepEqual((await f.message(allow)).boundSites, []);
  assert.deepEqual((await status(await worker(structuredClone(f.stored)))).boundSites, []);
  f.cookies.push(cookie);
  const socket = await connect(f);
  assert.deepEqual(pushes(socket).map((msg) => msg.siteKey), [siteKey]);
  f.headers("Sec-Session-Challenge");
  assert.equal((await status(f)).boundSites.length, 1);
  assert.deepEqual((await status(f)).excludedSites, ["other.test"]);
});

test("the listener is registered at top level and a cold-wake signal waits for consent", async () => {
  // Unlinked: the signal that woke the worker is dropped with no writes, requests or reads.
  const control = await worker();
  const fresh = await worker({}, {}, {}, signal());
  assert.deepEqual(fresh.headerFilters, [FILTER]);
  assert.deepEqual(fresh.stored, control.stored);
  assert.deepEqual([fresh.calls, fresh.requests, fresh.sockets], [[], [], []]);
  assert.deepEqual((await status(fresh)).boundSites, []);
  await fresh.message({
    type: "enableWithPreferences", daemonToken: "token", vaultId: "personal", excludedSites: [], startPaused: true,
  });
  assert.deepEqual((await status(fresh)).boundSites, []);

  for (const startPaused of [true, false]) {
    const { f } = await fixture("linux", startPaused);
    // Linked: the header arrives before the worker has read consent, then applies.
    const next = await worker(structuredClone(f.stored), {}, {}, signal(origin + "/sensitive-path"));
    const saved = next.stored["bound:profile"] ? undefined : boundWrite(next);
    assert.deepEqual(next.headerFilters, [FILTER]);
    const state = await status(next);
    assert.deepEqual(state.boundSites.map((item) => item.siteKey), [siteKey]);
    assert.equal(state.paused, startPaused);
    await saved;
    assert.doesNotMatch(JSON.stringify(next.stored), /example\.org|sensitive-path/);
    assert.deepEqual((await status(await worker(structuredClone(next.stored)))).boundSites.map((item) => item.siteKey), [siteKey]);
    if (startPaused) continue;
    next.cookies.push(cookie, { ...cookie, domain: "unrelated.test" });
    const socket = await connect(next);
    await next.message({ type: "sync" });
    assert.deepEqual(pushes(socket).map((msg) => msg.siteKey), ["unrelated.test"]);
  }
});

test("protection survives unlinking and relinking to a different Identity", async () => {
  const routes = { "/v1/vaults": [{ vaultId: "personal", name: "Personal" }, { vaultId: "work", name: "Work" }] };
  const { f } = await fixture("mac", false, routes);
  await connect(f);
  const saved = boundWrite(f);
  f.headers("Secure-Session-Registration");
  await saved;
  await f.message({ type: "decline" });
  // Unlinked, a signal is dropped instead of being kept for a later link.
  f.headers("Secure-Session-Registration", "https://later.test");
  await settle();
  // Relinking usually happens after Chrome suspended the worker.
  const next = await worker(structuredClone(f.stored), routes);
  next.cookies.push(cookie, { ...cookie, domain: "cdn.test", partitionKey: { topLevelSite: origin } });
  next.cookies.push({ ...cookie, domain: "unrelated.test" });
  const linked = await next.message({ type: "enable", daemonToken: "token", vaultId: "work" });
  assert.equal(linked.vaultId, "work");
  assert.deepEqual(linked.boundSites.map((item) => item.siteKey), [siteKey]);
  const socket = await connect(next);
  await next.message({ type: "sync" });
  assert.deepEqual(pushes(socket).map((msg) => [msg.vaultId, msg.siteKey]), [["work", "unrelated.test"]]);
  await socket.receive({ ...update, vaultId: "work" });
  assert.ok(!next.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name)));
  assert.doesNotMatch(JSON.stringify(next.stored), /example\.org|later\.test/);
});

test("protection survives a replaced Identity and its relink", async () => {
  const before = { "/v1/vaults": [{ vaultId: "personal", name: "Personal", instanceId: "one" }] };
  const after = { "/v1/vaults": [{ vaultId: "personal", name: "Personal", instanceId: "two" }] };
  const { f } = await fixture("mac", false, before);
  const socket = await join(f, [{ vaultId: "personal", instanceId: "one" }]);
  const saved = boundWrite(f);
  f.headers("Sec-Session-Challenge");
  await saved;
  await socket.receive({ tag: "Error", vaultId: "personal", code: "vault_replaced" });
  assert.equal((await status(f)).paused, true);
  await f.message({ type: "decline" });
  // Relink in the same worker this time, so in-memory state must carry over too.
  const vaults = after["/v1/vaults"];
  before["/v1/vaults"] = vaults;
  f.cookies.push(cookie, { ...cookie, domain: "unrelated.test" });
  const linked = await f.message({ type: "enable", daemonToken: "token", vaultId: "personal" });
  assert.deepEqual(linked.boundSites.map((item) => item.siteKey), [siteKey]);
  const replaced = await join(f, [{ vaultId: "personal", instanceId: "two" }]);
  await f.message({ type: "sync" });
  assert.equal((await status(f)).error, "");
  assert.deepEqual(pushes(replaced).map((msg) => msg.siteKey), ["unrelated.test"]);
  assert.ok(f.stored["sync:personal@two"], "the replacement keeps its own Identity record");
  const restarted = await worker(structuredClone(f.stored), after);
  assert.deepEqual((await status(restarted)).boundSites.map((item) => item.siteKey), [siteKey]);
});

test("local takeover live views never reach tab, command, bookmark or history sync", async () => {
  const { f } = await fixture();
  const live = [
    "http://127.0.0.1:7543/v1/takeover/abc?token=secret",
    "http://localhost:7543/v1/takeover/abc/finish",
    "http://[::1]:7543/v1/Takeover/abc",
    // Relayed from another device, with the one-time token in the fragment.
    "http://127.0.0.1:7543/v1/remote-takeover/abc#secret",
    "http://localhost.:7543/v1/Remote-Takeover/abc#secret",
    "http://[::1]:7543/v1/remote-takeover",
  ];
  const kept = "https://news.test/";
  f.tabs.push(...live.map((url, i) => ({ id: i + 1, url, title: "Sign in", active: i === 0 })));
  f.tabs.push({ id: 9, url: kept, title: "News" });
  f.visits.push(...live.map((url) => ({ url, lastVisitTime: 1 })), { url: kept, lastVisitTime: 2 });
  f.folder.children.push({ id: "20", title: "Sign in", url: live[0] });
  const socket = await connect(f);
  await f.message({ type: "sync" });
  f.emit("history.onVisited", { url: live[0], lastVisitTime: 3 });
  await f.tick();
  const reply = async (method, params) => {
    const requestId = method + socket.sent.length;
    await socket.receive({ tag: "CommandRequest", vaultId: "personal", requestId, method, params });
    return socket.sent.find((msg) => msg.requestId === requestId);
  };
  const snapshots = socket.sent.filter((msg) => msg.tag === "TabsSnapshot");
  assert.ok(snapshots.length);
  for (const { tabs } of snapshots) assert.deepEqual(tabs.map((tab) => tab.url), [kept]);
  const listed = await reply("browser_list_tabs");
  assert.deepEqual(listed.result.tabs.map((tab) => tab.url), [kept]);
  assert.equal((await reply("browser_snapshot", { tabId: 1 })).ok, false);
  assert.equal((await reply("browser_open_tab", { url: live[0] })).ok, false);
  const history = socket.sent.filter((msg) => msg.tag === "HistoryDelta").flatMap((msg) => msg.upserts);
  assert.deepEqual(history.map((item) => item.url), [kept]);
  const bookmarks = socket.sent.filter((msg) => msg.tag === "BookmarksDelta").flatMap((msg) => msg.upserts);
  assert.deepEqual(bookmarks, []);
  assert.deepEqual(pushes(socket), []);
  assert.doesNotMatch(JSON.stringify(socket.sent), /takeover|secret/i);
  assert.ok(!f.calls.some(([name]) => name === "tabs.create"));
});

test("detection between the remote comparison and Chrome's first write keeps the local cookie", async () => {
  // Whichever look at the cookies it falls into, up to the last one before the first write.
  let last = 0;
  for (let at = 1; ; at++) {
    const { f } = await fixture();
    const socket = await connect(f);
    f.cookies.push(cookie);
    await socket.receive(update);
    const read = f.chrome.cookies.getAll;
    let snapshots = 0;
    f.chrome.cookies.getAll = async (options) => {
      const cookies = await read(options);
      const written = f.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name));
      if (options.partitionKey && !written && ++snapshots === at) f.headers("Secure-Session-Registration");
      return cookies;
    };
    await answerOffer(socket);
    await f.tick();
    if (snapshots < at) break;
    last = at;
    assert.deepEqual(f.cookies, [cookie], "look " + at);
    assert.ok(!f.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name)), "look " + at);
    assert.equal((await status(f)).error, "");
  }
  assert.ok(last >= 2);
});

test("the manifest requests observation only", () => {
  const { permissions } = JSON.parse(load("manifest.json"));
  assert.ok(permissions.includes("webRequest"));
  for (const permission of ["extraHeaders", "debugger", "webRequestBlocking"])
    assert.ok(!permissions.includes(permission));
});

test("the popup explains a bound site calmly and asks before allowing sync", async () => {
  const { webkit } = await import("playwright");
  const browser = await webkit.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 346, height: 600 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.model = {
        consented: true, paused: false, vaultId: "personal", vaults: [{ vaultId: "personal", name: "Personal" }],
        lastSyncAt: Date.now() - 60000, pendingReloadOrigins: ["https://login.example.org"], excludedSites: ["other.test"],
        boundSites: [{ siteKey: "example.org", source: "dbsc", localBinding: "likely", seenAt: 1 }],
        summary: { p2p: { nodeId: "self", name: "PC", peers: [{ name: "Mac", nodeId: "peer", connected: true }] } },
        conflicts: [], captureWarnings: [], failedRestores: {}, error: "",
      };
      window.messages = [];
      window.confirmed = [];
      window.confirm = (text) => { window.confirmed.push(text); return window.confirmed.length > 1; };
      window.chrome = {
        tabs: { query: async () => [{ url: "https://login.example.org/account" }], create: async () => ({}) },
        runtime: {
          getManifest: () => ({ version: "0.10.5" }),
          getURL: (path) => "chrome-extension://fixture/" + path.replace(/^\//, ""),
          sendMessage: async (msg) => {
            window.messages.push(msg);
            if (msg.type === "status") return structuredClone(window.model);
            if (msg.type === "allowBoundSite") {
              window.model.boundSites = [];
              return structuredClone(window.model);
            }
            throw Error(msg.type);
          },
        },
      };
    });
    const files = ["popup.html", "health.js", "installer.js", "popup.js", "popup.css", "setup.js", "shared.css",
      "icons/mark.svg", "devices.svg"];
    await page.route("**/*", (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      return files.includes(name) ? route.fulfill({ path: "extension/" + name }) : route.abort();
    });
    await page.goto("https://fixture.invalid/popup.html");
    page.setDefaultTimeout(3000);
    await page.waitForSelector("#site");
    // A protected site is never offered a reload, and its row leads to the list.
    assert.equal(await page.isVisible("#reload"), false);
    assert.equal(await page.innerText("#siteHint"), "Kept on this device · sign-in is bound to this computer");
    assert.equal(await page.getAttribute("#site", "role"), "button");
    assert.equal(await page.innerText("#exclusionCount"), "2");
    await page.click("#site");
    assert.equal(await page.isVisible("#boundSection"), true);
    assert.deepEqual(await page.locator("#boundSites .grow").allInnerTexts(), ["example.org"]);
    assert.deepEqual(await page.locator("#exclusions .grow").allInnerTexts(), ["other.test"]);
    const allowed = () => page.evaluate(() => window.messages.filter((m) => m.type === "allowBoundSite"));
    await page.click("#boundSites button");
    assert.deepEqual(await allowed(), [], "a declined confirmation changes nothing");
    await page.click("#boundSites button");
    assert.deepEqual(await allowed(), [{ type: "allowBoundSite", siteKey: "example.org" }]);
    assert.match((await page.evaluate(() => window.confirmed))[0], /example\.org.*replace your local sign-in/);
    await page.waitForFunction(() => document.querySelector("#boundSection").hidden);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

const LIVE = "http://127.0.0.1:7543/v1/remote-takeover/t1#tok-secret";
const asked = (extra = {}) => ({
  tag: "TakeoverRequested", takeoverId: "t1", vaultId: "personal", siteKey, url: origin + "/login",
  reason: "Session expired", deviceName: "Desk", nodeId: "peer", remote: true, expiresAt: Date.now() + 60000,
  ...extra,
});

// Record what the worker paints, since the badge is the only signal outside the popup.
function toolbar(f) {
  const paint = {};
  f.chrome.action.setTitle = ({ title }) => { paint.title = title; };
  f.chrome.action.setBadgeBackgroundColor = ({ color }) => { paint.color = color; };
  return paint;
}

test("a sign-in request from another device reaches the badge and popup but never its token", async () => {
  const opens = [];
  const f = await worker(enabled(), {
    "/v1/takeover/open": (url, init) => {
      opens.push({ body: JSON.parse(init.body), method: init.method, auth: init.headers.Authorization });
      return Response.json({ liveUrl: LIVE, token: "tok-secret" });
    },
  });
  const paint = toolbar(f);
  const socket = await connect(f);
  assert.equal(f.badge, "+");
  assert.deepEqual((await status(f)).pendingTakeovers, []);
  // Neither another Identity's request nor an expired one is shown.
  await socket.receive(asked({ takeoverId: "other", vaultId: "work" }));
  await socket.receive(asked({ takeoverId: "old", expiresAt: Date.now() - 1 }));
  assert.deepEqual((await status(f)).pendingTakeovers.map((item) => item.takeoverId), []);
  await socket.receive(asked({ token: "tok-secret", liveUrl: LIVE }));
  const state = await status(f);
  assert.deepEqual(state.pendingTakeovers, [{
    takeoverId: "t1", vaultId: "personal", siteKey, url: origin + "/login", reason: "Session expired",
    deviceName: "Desk", nodeId: "peer", remote: true, expiresAt: state.pendingTakeovers[0].expiresAt,
  }]);
  assert.doesNotMatch(JSON.stringify(state), /tok-secret|liveUrl|remote-takeover/);
  assert.equal(f.badge, "!");
  assert.equal(paint.color, "#2563EB");
  assert.equal(paint.title, "Executor Browse · Sign-in requested for example.org on Desk");

  // Only Executor Browse's own pages may open the live view.
  assert.equal((await f.message({ type: "openTakeover", takeoverId: "t1" }, { url: origin })).ok, false);
  assert.deepEqual(opens, []);
  const reply = await f.message({ type: "openTakeover", takeoverId: "t1" });
  assert.deepEqual(reply, { ok: true, takeoverId: "t1" });
  assert.deepEqual(opens, [{ body: { takeoverId: "t1" }, method: "POST", auth: "Bearer t+/=" }]);
  assert.deepEqual(structuredClone(f.calls.filter(([name]) => name === "tabs.create")),
    [["tabs.create", { url: LIVE, active: true }]]);
  // The open live view is never synced or listed.
  await f.message({ type: "sync" });
  assert.doesNotMatch(JSON.stringify(socket.sent), /remote-takeover|tok-secret/);
  assert.doesNotMatch(JSON.stringify(f.stored), /tok-secret|Session expired|Desk/);

  await socket.receive({ tag: "TakeoverEnded", takeoverId: "t1", vaultId: "work", siteKey, reason: "done" });
  assert.equal((await status(f)).pendingTakeovers.length, 1, "another Identity cannot end this request");
  await socket.receive({ tag: "TakeoverEnded", takeoverId: "t1", vaultId: "personal", siteKey, reason: "done" });
  assert.deepEqual((await status(f)).pendingTakeovers, []);
  assert.equal(f.badge, "+");
  assert.doesNotMatch(paint.title, /Sign-in/);
});

test("several requests sort by expiry and a paused or failing sync keeps its own badge", async () => {
  const f = await worker(enabled());
  const paint = toolbar(f);
  const socket = await connect(f);
  await socket.receive(asked({ takeoverId: "later", expiresAt: Date.now() + 90000, deviceName: "" }));
  await socket.receive(asked({ takeoverId: "sooner", siteKey: "other.test" }));
  await socket.receive(asked({ takeoverId: "open-ended", expiresAt: undefined }));
  const state = await status(f);
  assert.deepEqual(state.pendingTakeovers.map((item) => item.takeoverId), ["sooner", "later", "open-ended"]);
  assert.equal(state.pendingTakeovers[1].deviceName, "");
  assert.equal(f.badge, "3");
  assert.equal(paint.title, "Executor Browse · Sign-in requested for other.test on Desk · 2 more");
  await f.message({ type: "pause", paused: true });
  assert.equal(f.badge, "Ⅱ");
  assert.deepEqual((await status(f)).pendingTakeovers, [], "stopping sync forgets every request");
});

test("Welcome restores pending requests, and older companions without the endpoint report none", async () => {
  const pending = {
    takeovers: [
      asked({ tag: undefined }),
      asked({ takeoverId: "other", vaultId: "work" }),
      asked({ takeoverId: "old", expiresAt: Date.now() - 1 }),
    ],
  };
  const f = await worker(enabled(), { "/v1/takeover/pending": pending });
  const socket = await connect(f);
  const url = f.requests.find((r) => new URL(r.url).pathname === "/v1/takeover/pending").url;
  assert.equal(new URL(url).search, "?vaultId=personal");
  assert.deepEqual((await status(f)).pendingTakeovers.map((item) => item.takeoverId), ["t1"]);
  // A reconnect replaces the list with what sq still has open.
  pending.takeovers = [];
  socket.close();
  await f.tick(3000);
  await connect(f);
  assert.deepEqual((await status(f)).pendingTakeovers, []);

  const old = await worker(enabled());
  await connect(old);
  const state = await status(old);
  assert.deepEqual(state.pendingTakeovers, []);
  assert.equal(state.error, "");
});

test("a request that ends while the list loads stays ended, and one pushed meanwhile is kept", async () => {
  const gate = Promise.withResolvers();
  const f = await worker(enabled(), {
    "/v1/takeover/pending": async () => {
      await gate.promise;
      return Response.json({ takeovers: [asked(), asked({ takeoverId: "t2" })] });
    },
  });
  const socket = await connect(f);
  await socket.receive({ tag: "TakeoverEnded", takeoverId: "t1", vaultId: "personal", siteKey, reason: "done" });
  await socket.receive(asked({ takeoverId: "t3" }));
  gate.resolve();
  await settle();
  assert.deepEqual((await status(f)).pendingTakeovers.map((item) => item.takeoverId).sort(), ["t2", "t3"]);
});

for (const [label, liveUrl] of [
  ["a remote host", "https://evil.test/v1/remote-takeover/t1#tok-secret"],
  ["plain http elsewhere", "http://evil.test:7543/v1/remote-takeover/t1#tok-secret"],
  ["a loopback page that is not a live view", "http://127.0.0.1:7543/v1/status"],
  ["no link", undefined],
]) {
  test("a live sign-in link to " + label + " is never opened", async () => {
    const f = await worker(enabled(), { "/v1/takeover/open": { liveUrl } });
    const socket = await connect(f);
    await socket.receive(asked());
    const reply = await f.message({ type: "openTakeover", takeoverId: "t1" });
    assert.equal(reply.ok, false);
    assert.match(reply.error, /invalid sign-in link/);
    assert.doesNotMatch(JSON.stringify(reply), /evil|tok-secret/);
    assert.ok(!f.calls.some(([name]) => name === "tabs.create"));
  });
}

test("an expired request explains itself and leaves the list", async () => {
  const f = await worker(enabled(), { "/v1/takeover/open": () => Response.json({}, { status: 404 }) });
  const socket = await connect(f);
  await socket.receive(asked());
  const reply = await f.message({ type: "openTakeover", takeoverId: "t1" });
  assert.deepEqual(reply, { ok: false, error: "This sign-in request has ended or expired." });
  assert.deepEqual((await status(f)).pendingTakeovers, []);
  assert.ok(!f.calls.some(([name]) => name === "tabs.create"));
  await f.message({ type: "pause", paused: true });
  assert.equal((await f.message({ type: "openTakeover", takeoverId: "t1" })).ok, false, "paused sync opens nothing");
});

test("protected sites reach sq, including ones the user keeps separate by hand", async () => {
  const { f } = await fixture();
  const protectedSites = (socket) => socket.sent.filter((msg) => msg.tag === "ProtectedSites");
  let socket = await connect(f);
  assert.deepEqual(protectedSites(socket), [], "nothing to report yet");
  f.headers("Secure-Session-Registration");
  assert.deepEqual(protectedSites(socket), [{ tag: "ProtectedSites", vaultId: "personal", sites: [siteKey] }]);
  // A protected site again changes nothing.
  f.headers("Sec-Session-Challenge");
  const manual = await f.message({ type: "protectSite", siteKey: "other.test" });
  assert.deepEqual(manual.boundSites.map(({ siteKey, source }) => [siteKey, source]),
    [[siteKey, "dbsc"], ["other.test", "manual"]]);
  assert.deepEqual(protectedSites(socket).at(-1), { tag: "ProtectedSites", vaultId: "personal", sites: [siteKey, "other.test"] });
  for (const bad of ["https://other.test", "login.other.test", "", 7, "other.test/path"])
    assert.equal((await f.message({ type: "protectSite", siteKey: bad })).ok, false, String(bad));
  assert.equal((await f.message({ type: "protectSite", siteKey: "third.test" }, { url: origin })).ok, false);
  assert.equal((await status(f)).boundSites.length, 2);
  // Data for a site kept separate by hand is neither published nor applied.
  f.cookies.push({ ...cookie, domain: ".other.test" }, { ...cookie, domain: "unrelated.test" });
  await f.message({ type: "sync" });
  assert.deepEqual(pushes(socket).map((msg) => msg.siteKey), ["unrelated.test"]);
  await socket.receive({ ...update, siteKey: "other.test", cookies: [{ ...cookie, domain: ".other.test", value: "remote" }] });
  assert.ok(!f.calls.some(([name]) => ["cookies.set", "cookies.remove"].includes(name)));

  // An older sq rejects the report. Local protection still holds, so nothing is wrong.
  await socket.receive({ tag: "Error", code: "unknown_message", message: "Unknown message tag 'ProtectedSites'" });
  assert.equal((await status(f)).error, "");

  // Each new connection hears the full list, including that the last site was allowed.
  await f.message({ type: "allowBoundSite", siteKey });
  socket = await connect(f);
  assert.deepEqual(protectedSites(socket), [{ tag: "ProtectedSites", vaultId: "personal", sites: ["other.test"] }]);
  await f.message({ type: "allowBoundSite", siteKey: "other.test" });
  socket = await connect(f);
  assert.deepEqual(protectedSites(socket), [{ tag: "ProtectedSites", vaultId: "personal", sites: [] }]);
  await f.message({ type: "pause", paused: true });
  await f.message({ type: "pause", paused: false });
  socket = await connect(f);
  assert.deepEqual(protectedSites(socket), [], "an empty list is reported once");
});

test("protection loaded at startup is reported once the connection is accepted", async () => {
  const { f } = await fixture();
  await connect(f);
  const saved = boundWrite(f);
  await f.message({ type: "protectSite", siteKey: "other.test" });
  await saved;
  assert.doesNotMatch(JSON.stringify(f.stored), /other\.test/);
  const next = await worker(structuredClone(f.stored));
  const socket = await connect(next);
  assert.deepEqual(socket.sent.filter((msg) => msg.tag === "ProtectedSites"),
    [{ tag: "ProtectedSites", vaultId: "personal", sites: ["other.test"] }]);
});
