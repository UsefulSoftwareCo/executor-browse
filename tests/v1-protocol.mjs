import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { worker, enabled, connect, load, captured, answerOffer } from "./worker-fixture.mjs";

const vaultId = "personal";
const origin = "https://news.example.co.uk";
const siteKey = "example.co.uk";
const url = origin + "/story";
const remote = (tag, extra = {}) => ({ tag, vaultId, ...extra });
const capabilities = [
  "site-bundles",
  "flush",
  "apply-bundle",
  "bookmarks",
  "history",
  "opfs",
  "opfs-ranges",
  "tabs-sync",
  "cookie-snapshots",
  "session-cookie-preservation",
  "tab-commands",
];
const bundle = remote("SiteBundleUpdate", {
  siteKey,
  epoch: 2,
  nodeId: "other",
  cookies: [],
  origins: [{ origin, localStorage: { key: "value" }, indexedDb: [], opfsComplete: true }],
  opfsManifests: [],
});

test("a browser link stops at Identity deletion or replacement until explicitly linked", async () => {
  const old = "1".repeat(40), replacement = "2".repeat(40);
  const welcome = (instanceId) => ({
    tag: "Welcome", protocolVersion: 1, acceptedCapabilities: capabilities,
    vaults: [{ vaultId, instanceId, name: "Personal" }],
  });
  const first = await worker(enabled());
  first.sockets[0].open();
  await first.sockets[0].receive(welcome(old));
  await first.tick();
  const stored = structuredClone(first.stored);
  for (const event of [
    { tag: "Error", code: "vault_deleted", vaultId, fatal: true },
    { tag: "Error", code: "vault_replaced", fatal: true },
    welcome(replacement),
  ]) {
    const f = await worker(structuredClone(stored));
    const socket = f.sockets[0];
    socket.open();
    assert.equal(socket.sent[0].vaultBindings[0].instanceId, old);
    if (event.code === "vault_deleted") await socket.receive(welcome(old));
    await socket.receive(event);
    await socket.receive(bundle);
    await f.tick(30000);
    const state = await f.message({ type: "status" });
    assert.equal(state.paused, true);
    assert.match(state.error, /deleted|replaced/);
    assert.equal(f.sockets.length, 1);
    assert.deepEqual(socket.sent.map((msg) => msg.tag), ["Hello"]);
    assert.deepEqual(state.pendingReloadOrigins, []);
    const restarted = await worker(f.stored, {
      "/v1/vaults": [{ vaultId, instanceId: replacement, name: "Replacement" }],
    });
    assert.equal(restarted.sockets.length, 0);
    assert.match((await restarted.message({ type: "status" })).error, /deleted|replaced/);
    assert.equal((await restarted.message({ type: "pause", paused: false })).ok, false);
    assert.equal(restarted.sockets.length, 0);
    const original = structuredClone(restarted.stored["sync:personal"]);
    await restarted.message({ type: "decline" });
    const linked = await restarted.message({ type: "enable", daemonToken: enabled().daemonToken, vaultId });
    assert.equal(linked.consented, true);
    assert.deepEqual(restarted.stored["sync:personal"], original);
    const next = restarted.sockets[0];
    next.open();
    assert.equal(next.sent[0].vaultBindings[0].instanceId, replacement);
    await next.receive(welcome(replacement));
    await restarted.tick();
    assert.equal((await restarted.message({ type: "status" })).paused, false);
  }
});

test("authenticated v1 handshake and hosting controls keep the token out of popup responses", async () => {
  const f = await worker(enabled(), {
    "/v1/status": {
      p2p: {
        nodeId: "self",
        name: "Laptop",
        online: true,
        peers: [
          { nodeId: "d", name: "minisforum", connected: true, address: "192.0.2.17:37411" },
          { nodeId: "e", name: "Desktop", connected: false, lastSeenAt: 123 },
          { nodeId: "f", name: "Removed", connected: true, revoked: true },
          { nodeId: "g", name: "192.0.2.17:36178", connected: false },
        ],
      },
      sync: [
        {
          vaultId,
          cookies: { count: 42 },
          origins: { count: 3, localStorageKeys: 12, indexedDbDbs: 1, opfsFiles: 0 },
          tabs: { count: 5 },
          bookmarks: { count: 18 },
          history: { count: 900 },
        },
      ],
    },
    "/v1/hosting/status": { pairingRevision: "r" },
    "/v1/hosting/pair": { code: "sq-pair:demo" },
    "/v1/hosting/revoke": {},
    "/v1/hosting/connect": {},
  });
  const s = await connect(f);
  assert.equal(s.url, "ws://127.0.0.1:7543/v1/client/ws?token=t%2B%2F%3D");
  assert.deepEqual(s.sent[0], {
    tag: "Hello",
    protocolVersion: 1,
    clientId: "test",
    clientKind: "extension",
    deviceName: "Chrome",
    capabilities: [...capabilities, "sync-progress"],
    vaultBindings: [{ contextId: "chrome-profile", vaultId }],
  });
  const state = await f.message({ type: "status" });
  assert.deepEqual(f.requests.map((r) => new URL(r.url).pathname), ["/v1/takeover/pending", "/v1/status", "/v1/conflicts"]);
  assert.equal(state.summary.p2p.name, "Laptop");
  assert.equal(state.summary.cookies.count, 42);
  assert.equal(state.summary.origins.localStorageKeys, 12);
  assert.equal(state.summary.history.count, 900);
  assert.deepEqual(state.summary.p2p.peers.map((p) => [p.nodeId, p.name, p.connected]), [
    ["d", "minisforum", true],
    ["e", "Desktop", false],
    ["g", "Unnamed device", false],
  ]);
  assert.equal(state.summary.p2p.peers[1].lastSeenAt, 123);
  assert.doesNotMatch(JSON.stringify(state), /192\.0\.2\.17/);
  assert.equal(JSON.stringify(state).includes(enabled().daemonToken), false);
  assert.equal((await f.message({ type: "p2pPair" })).ticket, "sq-pair:demo");
  assert.deepEqual(JSON.parse(f.requests.at(-1).body), { vaultIds: [vaultId] });
  await f.message({ type: "p2pJoin", ticket: "sq-pair:demo" });
  assert.deepEqual(JSON.parse(f.requests.at(-1).body), { code: "sq-pair:demo" });
  await f.message({ type: "p2pRevoke", nodeId: "d" });
  assert.deepEqual(JSON.parse(f.requests.at(-1).body), { deviceId: "d", pairingRevision: "r" });
  for (const req of f.requests) {
    assert.match(req.url, /^http:\/\/127\.0\.0\.1:7543\/v1\/(status|peers|hosting|conflicts|takeover\/pending\?vaultId=personal$)/);
    assert.equal(req.headers.Authorization, "Bearer t+/=");
  }
});

test("pairing shares the linked Identity by default or only chosen Identities this token can reach", async () => {
  const f = await worker(enabled(), {
    "/v1/hosting/pair": { code: "sq-pair:two", vaultIds: ["personal", "team"] },
  });
  const s = f.sockets.at(-1);
  s.open();
  await s.receive({
    tag: "Welcome",
    protocolVersion: 1,
    nodeId: "node",
    deviceName: "PC",
    vaults: [{ vaultId: "personal" }, { vaultId: "team", name: "Team" }],
    acceptedCapabilities: capabilities,
  });
  await f.tick();
  const pairs = () => f.requests.filter((r) => r.url.endsWith("/v1/hosting/pair"));
  const setupPage = { url: "chrome-extension://fixture/onboarding.html", tab: { id: 3 } };
  const reply = await f.message({ type: "p2pPair", vaultIds: ["personal", "team"] }, setupPage);
  assert.deepEqual(reply, { ok: true, ticket: "sq-pair:two", vaultIds: ["personal", "team"] });
  assert.deepEqual(JSON.parse(pairs().at(-1).body), { vaultIds: ["personal", "team"] });
  await f.message({ type: "p2pPair", vaultIds: ["team"] });
  assert.deepEqual(JSON.parse(pairs().at(-1).body), { vaultIds: ["team"] });
  await f.message({ type: "p2pPair" });
  assert.deepEqual(JSON.parse(pairs().at(-1).body), { vaultIds: [vaultId] });
  for (const vaultIds of [[], ["other"], ["team", "team"], "team", [1], null]) {
    const result = await f.message({ type: "p2pPair", vaultIds });
    assert.deepEqual(result, { ok: false, error: "Choose which Identities to share." }, JSON.stringify(vaultIds));
  }
  assert.equal(pairs().length, 3);
  for (const req of pairs()) assert.equal(req.headers.Authorization, "Bearer t+/=");
});

test("empty item pages on reconnect leave encrypted state and browser data untouched", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  await socket.receive(remote("HistorySync", { items: [{ url, title: "Article", lastVisitTime: 10 }] }));
  const saved = structuredClone(f.stored["sync:personal"]);
  assert.ok(saved?.data);
  const before = f.calls.length;
  for (const tag of ["BookmarksSync", "HistorySync"]) {
    await socket.receive(remote(tag, { full: true, cursor: 0, items: [], deletes: [] }));
  }
  assert.deepEqual(f.stored["sync:personal"], saved);
  assert.deepEqual(f.calls.slice(before).filter(([name]) => /^(history|bookmarks)\./.test(name)), []);
  await socket.receive(remote("HistorySync", { items: [], deletes: [{ url }] }));
  assert.equal(f.visits.length, 0);
  assert.notDeepEqual(f.stored["sync:personal"], saved);
});

test("native changes emit scoped deltas and deletes while remote writes and delayed notifications never echo", async () => {
  const f = await worker(enabled());
  const s = await connect(f);
  const deltas = () => s.sent.filter((x) => x.tag.endsWith("Delta"));
  const item = { url, title: "Article", id: "remote" };
  await s.receive(remote("BookmarksSync", { items: [item] }));
  await s.receive(remote("HistorySync", { items: [item] }));
  assert.equal(f.folder.children[0].url, url);
  assert.equal(f.visits[0].url, url);
  await f.tick();
  assert.deepEqual(deltas(), []);
  await s.receive(remote("BookmarksSync", { items: [{ ...item, title: "Changed" }] }));
  assert.equal(f.folder.children[0].title, "Changed");
  await s.receive(remote("BookmarksSync", { items: [], deletes: [{ id: item.id }] }));
  await s.receive(remote("HistorySync", { items: [], deletes: [{ url }] }));
  assert.equal(f.folder.children.length, 0);
  assert.equal(f.visits.length, 0);
  f.emit("history.onVisitRemoved", { urls: [url] });
  f.emit("bookmarks.onChanged", "11", { title: "Changed" });
  await f.tick();
  assert.deepEqual(deltas(), []);
  const created = await f.chrome.bookmarks.create({ title: "Local", url });
  await f.chrome.history.addUrl({ url });
  await f.tick();
  assert.deepEqual(
    deltas().map((x) => x.tag),
    ["BookmarksDelta", "HistoryDelta"],
  );
  for (const msg of deltas()) {
    assert.equal(msg.vaultId, vaultId);
    assert.equal(msg.upserts[0].url, url);
    assert.ok(msg.upserts[0].hlc);
  }
  await f.chrome.bookmarks.update(created.id, { title: "Edited" });
  await f.tick();
  assert.equal(deltas()[2].upserts[0].title, "Edited");
  await f.chrome.bookmarks.remove(created.id);
  await f.chrome.history.deleteUrl({ url });
  await f.tick();
  for (const [i, msg] of deltas().slice(3).entries()) {
    assert.deepEqual(msg.upserts, []);
    assert.equal(msg.deletes[0].id, i === 0 ? deltas()[i].upserts[0].id : url);
    assert.ok(msg.deletes[0].deletedAt);
  }
  assert.equal(deltas().length, 5);
});

test("remote bookmark root folder names match case-insensitively and by alias across platforms", async () => {
  const f = await worker(enabled());
  f.folder.title = "Bookmarks Bar";
  const s = await connect(f);
  await s.receive(
    remote("BookmarksSync", {
      items: [
        { id: "b1", url, title: "Top", folder: "Bookmarks bar" },
        { id: "b2", url: "https://sub.example.co.uk/", title: "Nested", folder: "bookmark_bar / Work" },
      ],
    }),
  );
  assert.deepEqual(
    f.folder.children.map((n) => ({ title: n.title, url: n.url, parentId: n.parentId })),
    [
      { title: "Top", url, parentId: f.folder.id },
      { title: "Work", url: undefined, parentId: f.folder.id },
      { title: "Nested", url: "https://sub.example.co.uk/", parentId: f.folder.children[1].id },
    ],
  );
});

test("FlushRequest groups cookies and open origins, persists the applied base and never crosses vaults", async () => {
  const f = await worker(enabled());
  const s = await connect(f);
  f.tabs.push({ id: 8, url, active: true }, { id: 9, url: "https://other.co.uk/" });
  const cookie = { domain: ".example.co.uk", name: "fixture", value: "ok", storeId: "0" };
  f.cookies.push(cookie, { ...cookie, domain: "other.co.uk" });
  f.chrome.scripting.executeScript = async ({ target, args }) => {
    assert.equal(target.tabId, 8);
    assert.deepEqual(Array.from(args), [origin]);
    return captured({
      origin,
      opfsComplete: true,
      localStorage: { k: "v" },
      indexedDb: [{ name: "demo", stores: [] }],
      opfs: [{ path: "a", size: 1, b64: "YQ==" }],
    });
  };
  const request = remote("FlushRequest", { requestId: "8", siteKey });
  await s.receive(request);
  const push = s.sent.at(-2);
  assert.equal(push.tag, "SiteBundlePush");
  assert.equal(push.baseEpoch, 0);
  assert.equal(push.cookies.length, 1);
  assert.equal(push.cookies[0].domain, cookie.domain);
  assert.equal(push.origins[0].indexedDb[0].name, "demo");
  assert.deepEqual(push.origins[0].localStorage, { k: "v" });
  assert.deepEqual(push.origins[0].opfs, [{ path: "a", size: 1, b64: "YQ==" }]);
  assert.deepEqual(push.opfsManifests, []);
  assert.deepEqual(s.sent.at(-1), { ...request, tag: "FlushAck", flushed: true });
  await s.receive(remote("SiteBundleApplied", { siteKey, epoch: 5, nodeId: "peer", requestId: push.requestId }));
  await s.receive(request);
  assert.equal(s.sent.at(-2).baseEpoch, 5);
  assert.equal(s.sent.at(-2).baseNodeId, "peer");
  const count = s.sent.length;
  for (const msg of [
    request,
    bundle,
    remote("BookmarksSync", { items: [{ url }] }),
    remote("CommandRequest", { method: "browser_open_tab", params: { url } }),
  ]) {
    await s.receive({ ...msg, vaultId: "work" });
  }
  assert.equal(s.sent.length, count);
  assert.equal(f.tabs.length, 2);
  assert.equal(f.folder.children.length, 0);
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

test("a staged origin is restricted to its target document and restore errors reach badge and popup", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const s = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  const sender = { tab: { id: 8 }, frameId: 0, documentId: "doc", url };
  let called = false;
  f.chrome.scripting.executeScript = async ({ files, func }) => {
    if (func?.name === "readStored") return [{ result: { a: "original" } }];
    if (!files)
      return captured({ origin, localStorage: { a: "original" }, indexedDb: [], opfs: [], opfsComplete: true }, "doc");
    assert.deepEqual([...files], ["hydrate.js"]);
    called = true;
    const fetch = { type: "getHydrationData", origin };
    assert.equal((await f.message(fetch, { ...sender, frameId: 1 })).ok, false);
    assert.equal((await f.message(fetch, { ...sender, url: "https://other.co.uk" })).ok, false);
    const data = await f.message(fetch, sender);
    assert.deepEqual(data.localStorage, { key: "value" });
    const complete = {
      type: "hydrationComplete",
      origin,
      restoreId: data.restoreId,
      ok: false,
      error: "quota",
    };
    assert.equal((await f.message(complete, sender)).ok, false);
    return [{ result: { ok: false } }];
  };
  await s.receive(bundle);
  const response = await f.message({ type: "applyPendingOrigin", origin });
  assert.equal(called, true);
  assert.equal(response.ok, false);
  assert.match((await f.message({ type: "status" })).error, /quota/);
  assert.equal(f.badge, "!");
  assert.ok(!f.calls.some(([name]) => name === "tabs.reload"));
});

test("conflicts are scoped to the bound vault with authenticated Restore and Dismiss", async () => {
  const f = await worker(enabled(), {
    "/v1/conflicts": [
      { vaultId, conflictId: "saved", siteKey },
      { vaultId: "work", conflictId: "hidden", siteKey },
    ],
    "/v1/conflicts/saved/restore": {},
    "/v1/conflicts/new/dismiss": {},
  });
  const s = await connect(f);
  await s.receive(remote("SiteConflictDetected", { conflictId: "new", siteKey }));
  const state = await f.message({ type: "status" });
  assert.deepEqual(
    state.conflicts.map((c) => c.conflictId),
    ["saved", "new"],
  );
  for (const [conflictId, action] of [
    ["saved", "restore"],
    ["new", "dismiss"],
  ]) {
    assert.equal((await f.message({ type: "conflict", conflictId, action })).ok, true);
    assert.ok(f.requests.at(-1).url.endsWith("/" + conflictId + "/" + action));
    assert.equal(f.requests.at(-1).headers.Authorization, "Bearer t+/=");
  }
  assert.deepEqual((await f.message({ type: "status" })).conflicts, []);
});

test("saved and live conflicts identify the saved version without exposing site contents", async () => {
  const f = await worker(enabled(), {
    "/v1/conflicts": { conflicts: [
      { vaultId, conflictId: "one", siteKey, nodeId: "desk", epoch: 2, summary: { cookieNames: ["private"] } },
    ] },
  });
  const socket = await connect(f);
  await socket.receive(remote("SiteConflictDetected", {
    conflictId: "two", siteKey, winnerNodeId: "winner", loserNodeId: "laptop", loserEpoch: 3,
  }));
  const { conflicts } = await f.message({ type: "status" });
  assert.deepEqual(conflicts.map((c) => [c.loserNodeId, c.loserEpoch]), [["desk", 2], ["laptop", 3]]);
  assert.ok(conflicts.every((c) => !("summary" in c)));
});

test("a refresh removes conflicts resolved on another profile and preserves newer decisions", async () => {
  const saved = { vaultId, conflictId: "saved", siteKey };
  const routes = { "/v1/conflicts": { conflicts: [saved] }, "/v1/conflicts/new/dismiss": {} };
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  const read = async (refresh = false) =>
    (await f.message({ type: "status", refresh })).conflicts.map((item) => item.conflictId);
  assert.deepEqual(await read(), ["saved"]);
  routes["/v1/conflicts"] = { conflicts: [] };
  assert.deepEqual(await read(true), []);

  const delayed = Promise.withResolvers();
  routes["/v1/conflicts"] = delayed.promise;
  const refreshing = read(true);
  await f.tick();
  const newer = { vaultId, conflictId: "new", siteKey };
  await socket.receive(remote("SiteConflictDetected", newer));
  delayed.resolve({ conflicts: [] });
  assert.deepEqual(await refreshing, ["new"]);

  const stale = Promise.withResolvers();
  routes["/v1/conflicts"] = stale.promise;
  const again = read(true);
  await f.tick();
  assert.equal((await f.message({ type: "conflict", conflictId: "new", action: "dismiss" })).ok, true);
  stale.resolve({ conflicts: [newer] });
  assert.deepEqual(await again, []);
});

test("opening a tab reports the requested URL while Chrome is still navigating", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  for (const committed of [undefined, "", url]) {
    f.chrome.tabs.create = async () => ({ id: 77, url: committed, pendingUrl: "https://other.test/" });
    await socket.receive(
      remote("CommandRequest", { requestId: "open", method: "browser_open_tab", params: { url } }),
    );
    const reply = socket.sent.at(-1);
    assert.equal(reply.ok, true);
    assert.equal(reply.result.tabId, 77);
    assert.equal(reply.result.url, url);
  }
});

test("live tab commands honor negotiated permissions and exclude incognito and blocked URLs", async () => {
  const f = await worker({ ...enabled(), excludedSites: ["blocked.test"] });
  const s = await connect(f);
  f.tabs.push({ id: 5, url, incognito: true }, { id: 6, url: "https://blocked.test" });
  async function command(method, params) {
    await s.receive(remote("CommandRequest", { method: "browser_" + method, params, requestId: "q" }));
    const response = s.sent.at(-1);
    assert.equal(response.tag, "CommandResponse");
    assert.equal(response.requestId, "q");
    return response;
  }
  assert.equal((await command("open_tab", { url: "https://blocked.test" })).ok, false);
  assert.equal((await command("open_tab", { url })).result.tabId, 77);
  assert.equal((await command("list_tabs")).result.tabs.length, 1);
  f.chrome.scripting.executeScript = async ({ func, args }) => {
    const result = vm.runInNewContext("(" + func.toString() + ")(...args)", {
      args,
      location: new URL(url),
      document: { title: "Page", body: { innerText: "Test" } },
    });
    return [{ result }];
  };
  assert.equal((await command("snapshot", { tabId: 77 })).result.text, "Test");
  assert.equal((await command("eval", { tabId: 77, expression: "document.title" })).result.value, "Page");
  assert.equal((await command("eval", { tabId: 77, expression: "alert(1)" })).ok, false);
  assert.equal((await command("close_tab", { tabId: 77 })).ok, true);
  assert.equal(f.tabs.length, 2);
  const other = await worker(enabled());
  const ws = other.sockets[0];
  ws.open();
  await ws.receive({
    tag: "Welcome",
    protocolVersion: 1,
    vaults: [],
    acceptedCapabilities: capabilities.slice(0, -1),
  });
  await ws.receive(
    remote("CommandRequest", { requestId: "no", method: "browser_open_tab", params: { url } }),
  );
  assert.equal(ws.sent.at(-1).ok, false);
  assert.equal(other.tabs.length, 0);
  other.tabs.push({ id: 8, active: true, url });
  await ws.receive(remote("CommandRequest", {
    requestId: "no-action", method: "browser_action", params: { action: "navigate", url },
  }));
  assert.equal(ws.sent.at(-1).error, "Tab commands are disabled.");
  assert.equal(other.calls.some(([name]) => name === "tabs.update"), false);
});

test("the extension never requests network rule permissions", () => {
  const { permissions, optional_permissions = [] } = JSON.parse(load("manifest.json"));
  for (const permission of [...permissions, ...optional_permissions])
    assert.doesNotMatch(permission, /^declarativeNetRequest/);
});

test("store manifest resolves bundled scripts and actual PNG dimensions", () => {
  const manifest = JSON.parse(load("manifest.json"));
  assert.ok(manifest.description.length <= 132);
  assert.doesNotMatch(manifest.description, /everything|lossless/i);
  assert.equal(manifest.version, "0.10.11");
  assert.equal(manifest.name, "Executor Browse");
  assert.equal(manifest.action.default_title, manifest.name);
  assert.equal(manifest.homepage_url, "https://executor.sh/browse");
  assert.ok(manifest.permissions.includes("nativeMessaging"));
  assert.equal(manifest.action.default_popup, undefined);
  const html = load("popup.html");
  assert.doesNotMatch(html + load("popup.js"), /agent-host-la|minisforum|rhyss-macbook/i);
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    for (const [size, path] of Object.entries(icons)) {
      const buf = readFileSync(new URL("../extension/" + path, import.meta.url));
      assert.equal(buf.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(buf.readUInt32BE(16), Number(size));
      assert.equal(buf.readUInt32BE(20), Number(size));
    }
  }
  assert.deepEqual(Object.keys(manifest.icons), ["16", "32", "48", "128"]);
  const worker = manifest.background.service_worker;
  const scripts = [
    worker,
    "hydrate.js",
    ...Array.from(load(worker).matchAll(/importScripts\("([^"]+)"\)/g), (m) => m[1]),
    ...Array.from(html.matchAll(/<script src="([^"]+)"/g), (m) => m[1]),
  ];
  for (const file of scripts) new vm.Script(load(file), { filename: file });
});

test("excluding a site neither publishes tombstones nor accepts updates from the former connection", async () => {
  const f = await worker(enabled());
  f.folder.children.push({ id: "7", title: "Example", url });
  f.visits.push({ url, title: "Example", lastVisitTime: 55 });
  const first = await connect(f);
  assert.equal(first.sent.filter((m) => m.tag.endsWith("Delta")).length, 2);
  assert.doesNotMatch(JSON.stringify(f.stored), /example.co.uk/);
  await f.message({ type: "excludeSite", host: "example.co.uk", excluded: true });
  assert.equal(first.readyState, 3);
  const next = await connect(f);
  assert.deepEqual(
    next.sent.filter((m) => m.tag.endsWith("Delta")),
    [],
  );
  await first.receive(remote("HistorySync", { items: [], tombstones: [{ url }] }));
  await next.receive(remote("HistorySync", { items: [], tombstones: [{ url }] }));
  await next.receive(remote("BookmarksSync", { items: [], tombstones: [{ id: "test:7" }] }));
  assert.equal(f.folder.children.length, 1);
  assert.equal(f.visits.length, 1);
});

test("an existing Identity is required unless the user explicitly chooses to create one", async () => {
  const f = await worker();
  const request = { type: "enable", daemonToken: "sample", vaultId: "work", name: "Work" };
  assert.equal((await f.message(request)).ok, false);
  assert.equal(f.stored.consented, false);
  assert.equal(f.sockets.length, 0);
  const result = await f.message({ ...request, create: true });
  assert.equal(result.vaultId, "work");
  assert.equal(f.requests.at(-1).method, "POST");
  assert.deepEqual(JSON.parse(f.requests.at(-1).body), { vaultId: "work", name: "Work" });
  f.sockets[0].open();
  assert.equal(f.sockets[0].sent[0].vaultBindings[0].vaultId, "work");
});

test("cookie-only updates replace the bound site but never an unrelated or excluded cookie", async () => {
  const f = await worker({ ...enabled(), excludedSites: ["private.example.co.uk"] });
  const s = await connect(f);
  const previous = { domain: "news.example.co.uk", name: "old", path: "/", value: "old", storeId: "0" };
  f.cookies.push(
    previous,
    { ...previous, domain: "private.example.co.uk" },
    { ...previous, domain: "another.example" },
  );
  const incoming = { ...previous, name: "new", value: "remote", secure: true, httpOnly: true };
  const removed = [];
  f.chrome.cookies.remove = async (details) => {
    removed.push(details);
    f.cookies.splice(f.cookies.indexOf(previous), 1);
    return details;
  };
  const msg = { ...bundle, origins: [], cookies: [incoming] };
  await s.receive(msg);
  assert.equal(removed.length, 0);
  assert.deepEqual((await answerOffer(s)).cookies.map((c) => c.domain), ["news.example.co.uk"]);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].url, "http://news.example.co.uk/");
  assert.equal(f.cookies.at(-1).value, "remote");
  await s.receive({ ...msg, epoch: 3, cookies: [{ ...incoming, domain: "other.test" }] });
  assert.equal(removed.length, 1);
  assert.equal(f.calls.filter(([name]) => name === "cookies.set").length, 1);
  assert.match((await f.message({ type: "status" })).error, /unrelated/);
});

test("daemon errors surface even before Welcome and ignore unrelated Identities", async () => {
  const f = await worker(enabled());
  const socket = f.sockets[0];
  socket.open();
  await socket.receive({ tag: "Error", message: "Invalid binding." });
  assert.equal((await f.message({ type: "status" })).error, "Invalid binding.");
  const s = await connect(f);
  await s.receive({ tag: "Error", message: "Could not save bookmarks." });
  await s.receive({ tag: "Error", message: "Other error", vaultId: "other" });
  assert.equal((await f.message({ type: "status", refresh: true })).error, "Could not save bookmarks.");
  assert.equal(f.badge, "!");
});

test("a brief interruption preserves peers, a failed retry goes offline, and Welcome resets the count", async () => {
  const f = await worker(enabled(), {
    "/v1/status": { p2p: { peers: [{ nodeId: "d", name: "Laptop", connected: true }] }, sync: [] },
  });
  const status = () => f.message({ type: "status" });
  assert.equal(f.badge, "…");
  assert.equal((await status()).connecting, true);
  const first = await connect(f);
  const before = await status();
  first.close();
  assert.equal((await status()).reconnecting, true);
  assert.deepEqual((await status()).summary, before.summary);
  assert.equal(f.badge, "…");
  await f.tick(3000);
  const second = await connect(f);
  assert.equal((await status()).reconnecting, false);
  assert.equal(f.badge, "✓");
  second.close();
  assert.equal(f.badge, "…");
  await f.tick(3000);
  f.sockets.at(-1).close();
  assert.equal((await status()).reconnecting, false);
  assert.equal((await status()).summary, null);
  assert.equal(f.badge, "×");
  await f.tick(3000);
  await connect(f);
  assert.equal(f.badge, "✓");
});

test("repeated offline retries let Chrome suspend the worker without losing alarm recovery", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const updates = [];
  for (const method of ["setBadgeText", "setTitle", "setBadgeBackgroundColor"]) {
    const write = f.chrome.action[method];
    f.chrome.action[method] = (value) => {
      updates.push(method);
      return write(value);
    };
  }
  socket.close();
  assert.equal(f.badge, "…");
  await f.tick(3000);
  f.sockets.at(-1).close();
  assert.equal(f.badge, "×");
  updates.length = 0;
  for (let i = 0; i < 12; i++) {
    const count = f.sockets.length;
    await f.tick(3000);
    assert.equal(f.sockets.length, count + 1);
    f.sockets.at(-1).close();
  }
  assert.deepEqual(updates, [], "each redundant toolbar API call resets Chrome's idle timer");
  const g = await worker(f.stored, {}, f.session, (emit) => emit("alarm", { name: "squishy-sync" }));
  g.visits.push({ url, lastVisitTime: 1234, visitCount: 1 });
  const next = await connect(g);
  assert.equal(g.sockets.length, 1);
  assert.equal(next.sent.filter((m) => m.tag === "Hello").length, 1);
  assert.deepEqual(next.sent.find((m) => m.tag === "HistoryDelta").upserts.map((visit) => visit.url), [url]);
  assert.equal((await g.message({ type: "status" })).error, "");
});

test("reconnecting clears the offline warning even when an incoming site needs a reload", async () => {
  const f = await worker(enabled(), {
    "/v1/status": { p2p: { peers: [{ nodeId: "other", connected: true }] } },
  });
  const first = await connect(f);
  first.close();
  const visit = { url, lastVisitTime: 1234, visitCount: 1 };
  f.visits.push(visit);
  f.emit("history.onVisited", visit);
  await f.tick(300);
  assert.equal((await f.message({ type: "status" })).error, "Waiting for sq.");
  assert.equal(f.badge, "!");

  await f.tick(3000);
  const next = f.sockets.at(-1);
  next.open();
  await next.receive({ tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities: capabilities });
  await next.receive(bundle);
  await f.tick();
  const state = await f.message({ type: "status", refresh: true });
  assert.deepEqual(state.pendingReloadOrigins, [origin]);
  assert.equal(state.error, "");
  assert.equal(f.badge, "1");
  assert.equal(next.sent.filter((m) => m.tag === "HistoryDelta").length, 1);
});

test("a successful status refresh clears an unreachable companion warning and keeps the pending site", async () => {
  const routes = {};
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  await socket.receive(bundle);
  const refresh = () => f.message({ type: "status", refresh: true });
  routes["/v1/status"] = new TypeError("Failed to fetch");
  assert.match((await refresh()).error, /Can’t reach sq/);
  delete routes["/v1/status"];
  const state = await refresh();
  assert.equal(state.error, "");
  assert.deepEqual(state.pendingReloadOrigins, [origin]);
});

test("late connection failures cannot replace a newer successful refresh or hide a sync error", async () => {
  const routes = {};
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  await socket.receive(bundle);
  const refresh = () => f.message({ type: "status", refresh: true });
  const delayed = Promise.withResolvers();
  routes["/v1/status"] = delayed.promise;
  const earlier = refresh();
  await f.tick(0);
  delete routes["/v1/status"];
  assert.equal((await refresh()).error, "");
  delayed.reject(new TypeError("Failed to fetch"));
  assert.equal((await earlier).error, "");
  await socket.receive(remote("Error", { message: "Could not save bookmarks." }));
  routes["/v1/status"] = new TypeError("Failed to fetch");
  await refresh();
  delete routes["/v1/status"];
  assert.equal((await refresh()).error, "Could not save bookmarks.");
  assert.equal(f.badge, "!");
});

test("large history deltas chunk into batches and gzip-compress persisted state", async () => {
  const f = await worker(enabled());
  for (let i = 0; i < 650; i++) {
    f.visits.push({
      url: `https://example.org/page-${i}`,
      title: `Page ${i}`,
      lastVisitTime: 1000 + i,
      visitCount: 1,
    });
  }
  const s = await connect(f);
  await f.message({ type: "sync" });
  const deltas = s.sent.filter((m) => m.tag === "HistoryDelta");
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].upserts.length, 500);
  assert.equal(deltas[1].upserts.length, 150);
  const saved = f.stored[`sync:${vaultId}`];
  assert.equal(saved.enc, "gzip");
  assert.ok(saved.data.length < 6000, `expected gzipped state to be compact, got ${saved.data.length}`);
  const reloaded = await worker(structuredClone(f.stored));
  reloaded.visits.push(...f.visits);
  const s2 = await connect(reloaded);
  await reloaded.message({ type: "sync" });
  assert.equal(s2.sent.filter((m) => m.tag === "HistoryDelta").length, 0);
});

test("an expired incoming cookie clears a longer-lived local copy with the same key", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const cookie = { name: "session", domain: "news.example.co.uk", path: "/", storeId: "0", session: false };
  f.cookies.push({ ...cookie, value: "local", expirationDate: Date.now() / 1000 + 3600 });
  const removed = [];
  f.chrome.cookies.remove = async (details) => {
    removed.push(details.name);
    return details;
  };
  await socket.receive({ ...bundle, origins: [], cookies: [{ ...cookie, value: "stale", expirationDate: 1 }] });
  await answerOffer(socket);
  assert.deepEqual(removed, ["session"]);
  assert.equal(f.calls.some(([method]) => method === "cookies.set"), false);
});

test("mixed site updates keep excluded subdomains out of restores without blocking siblings", async () => {
  const f = await worker({ ...enabled(), excludedSites: ["private.example.co.uk"] });
  const socket = await connect(f);
  const blocked = { origin: "https://private.example.co.uk", localStorage: { marker: "excluded" } };
  const cookie = { name: "sibling", domain: "news.example.co.uk", value: "allowed", path: "/" };
  const msg = { ...bundle, origins: [blocked], opfsManifests: [{ origin: blocked.origin }] };
  await socket.receive({ ...msg, cookies: [cookie, { ...cookie, domain: ".example.co.uk" }] });
  const status = () => f.message({ type: "status" });
  assert.equal((await status()).error, "");
  assert.deepEqual((await status()).pendingReloadOrigins, []);
  assert.deepEqual(f.cookies.map((c) => c.domain), ["news.example.co.uk"]);
  await socket.receive({ ...msg, epoch: 3 });
  assert.equal(f.calls.some(([method]) => method === "cookies.remove"), false);
  assert.equal((await status()).error, "");
  await socket.receive({ ...msg, epoch: 3, origins: [blocked, ...bundle.origins] });
  assert.deepEqual((await status()).pendingReloadOrigins, [origin]);
  await socket.receive({ ...msg, epoch: 4, origins: [blocked, { origin: "https://unrelated.test" }] });
  assert.match((await status()).error, /unrelated/);
  assert.deepEqual((await status()).pendingReloadOrigins, [origin]);
});

test("unsynced cookies and logouts are submitted on their original base before remote replacement", async () => {
  const cookie = { domain: ".example.co.uk", name: "session", value: "base", storeId: "0", session: false, expirationDate: Date.now() / 1000 + 600 };
  for (const logout of [false, true]) {
    const f = await worker(enabled());
    f.cookies.push(cookie);
    const first = await connect(f);
    assert.equal(first.sent.some((m) => m.tag === "SiteBundlePush"), true);
    await first.receive(remote("SiteBundleApplied", { siteKey, epoch: 1, nodeId: "old", requestId: first.sent.find((m) => m.tag === "SiteBundlePush").requestId }));
    await f.message({ type: "pause", paused: true });
    f.cookies.length = 0;
    if (!logout) f.cookies.push({ ...cookie, value: "local" });
    await f.message({ type: "pause", paused: false });
    const socket = f.sockets.at(-1);
    socket.open();
    await socket.receive({ tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities: capabilities });
    const update = { ...bundle, epoch: 5, origins: [], cookies: [{ ...cookie, value: "remote" }] };
    await socket.receive(update);
    const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
    assert.equal(pushes().length, 1);
    assert.equal(pushes()[0].baseEpoch, 1);
    assert.equal(pushes()[0].baseNodeId, "old");
    assert.deepEqual(pushes()[0].cookies.map((c) => c.value), logout ? [] : ["local"]);
    assert.equal(f.calls.some(([method]) => method === "cookies.set"), false);
    await socket.receive(update);
    assert.equal(pushes().length, 1);
    await socket.receive(remote("SiteBundleApplied", { siteKey, epoch: 2, nodeId: "local", applied: false, conflictId: "saved", requestId: pushes()[0].requestId }));
    await socket.receive(update);
    assert.equal(f.cookies.at(-1).value, "remote");
    assert.equal(pushes().length, 1);
  }
});

test("a newer accepted local version wins over the queued remote copy", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const cookie = { domain: ".example.co.uk", name: "session", value: "first", session: true };
  await socket.receive({ ...bundle, origins: [], cookies: [cookie] });
  await f.message({ type: "sync" });
  const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
  assert.equal(pushes().length, 0, "the browser-normalized version must not echo back");
  f.cookies[0].value = "offline";
  await socket.receive({ ...bundle, epoch: 3, origins: [], cookies: [{ ...cookie, value: "remote" }] });
  assert.equal(pushes().length, 1);
  assert.equal(pushes()[0].cookies[0].value, "offline");
  await socket.receive(remote("SiteBundleApplied", { siteKey, epoch: 4, nodeId: "local", applied: true, requestId: pushes()[0].requestId }));
  assert.equal(f.cookies.at(-1).value, "offline");
  await socket.receive({ ...bundle, epoch: 5, origins: [], cookies: [{ ...cookie, value: "later" }] });
  assert.equal(f.cookies.at(-1).value, "later");
  assert.equal(pushes().length, 1);
});

test("session expiry and a newly excluded parent cookie do not publish an offline logout", async () => {
  for (const session of [true, false]) {
    const f = await worker(enabled());
    f.cookies.push({
      domain: ".example.co.uk", name: "old", value: "one", session,
      ...(session ? {} : { expirationDate: Date.now() / 1000 + 600 }),
    });
    const first = await connect(f);
    const push = first.sent.find((m) => m.tag === "SiteBundlePush");
    await first.receive(remote("SiteBundleApplied", {
      siteKey, requestId: push.requestId, epoch: 1, nodeId: "old", applied: true,
    }));
    const next = await worker({ ...f.stored, excludedSites: session ? [] : ["private.example.co.uk"] });
    if (!session) next.cookies.push(...f.cookies);
    const socket = await connect(next);
    await socket.receive({
      ...bundle, origins: [], cookies: [{ name: "new", domain: "news.example.co.uk", value: "two" }],
    });
    assert.equal(socket.sent.some((m) => m.tag === "SiteBundlePush"), false);
    assert.equal(next.cookies.at(-1).value, "two");
  }
});

test("rejected site pushes retry without letting a failed or unrelated ack overwrite local changes", async () => {
  for (const tag of ["Error", "SiteBundleApplied"]) {
    const f = await worker(enabled());
    const socket = await connect(f);
    const cookie = { domain: ".example.co.uk", name: "sid", value: "base", session: true };
    await socket.receive({ ...bundle, origins: [], cookies: [cookie] });
    f.cookies[0].value = "offline";
    const update = { ...bundle, epoch: 3, origins: [], cookies: [{ ...cookie, value: "remote" }] };
    await socket.receive(update);
    const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
    const rejected = pushes()[0];
    assert.ok(rejected.requestId);
    await socket.receive(remote(tag, {
      siteKey, requestId: rejected.requestId, message: "Rejected", epoch: 3, nodeId: "local", applied: false,
    }));
    await socket.receive(update);
    assert.equal(f.cookies.at(-1).value, "offline");
    const retry = await f.message({ type: "sync" });
    assert.ok(retry.error);
    assert.equal(pushes().length, 2);
    assert.equal(pushes()[1].baseEpoch, 2);
    assert.notEqual(pushes()[1].requestId, rejected.requestId);
    const ack = remote("SiteBundleApplied", { siteKey, epoch: 4, nodeId: "local", applied: true });
    await socket.receive({ ...ack, requestId: rejected.requestId, epoch: 99 });
    await socket.receive({ ...ack, requestId: pushes()[1].requestId });
    assert.equal(f.cookies.at(-1).value, "offline");
    await socket.receive({ ...update, epoch: 5 });
    assert.equal(f.cookies.at(-1).value, "remote");
  }
});

test("a local cookie set during an incoming update is not silently removed", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const cookie = { domain: ".example.co.uk", name: "sid", value: "base", session: true };
  await socket.receive({ ...bundle, origins: [], cookies: [cookie] });
  let reads = 0;
  f.chrome.cookies.getAll = async () => {
    if (++reads === 3) f.cookies[0].value = "just-edited";
    return f.cookies;
  };
  await socket.receive({ ...bundle, epoch: 3, origins: [], cookies: [{ ...cookie, value: "remote" }] });
  assert.equal(f.cookies.at(-1).value, "just-edited");
  assert.match((await f.message({ type: "status" })).error, /changed during restore/);
  await f.message({ type: "sync" });
  const retry = socket.sent.find((m) => m.tag === "SiteBundlePush");
  assert.equal(retry.baseEpoch, 2);
  assert.equal(retry.cookies[0].value, "just-edited");
});

test("a sign-in during the first origin's restore requests rollback before reload", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const socket = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  const sibling = { ...bundle.origins[0], origin: "https://login.example.co.uk" };
  await socket.receive({ ...bundle, origins: [...bundle.origins, sibling] });
  const sender = { tab: { id: 8 }, frameId: 0, documentId: "doc", url };
  let completion;
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files) return captured(bundle.origins[0]);
    const { restoreId } = await f.message({ type: "getHydrationData", origin }, sender);
    f.cookies.push({ domain: ".example.co.uk", name: "sid", value: "local", session: true });
    const done = { type: "hydrationComplete", origin, restoreId };
    completion = await f.message({ ...done, ok: true }, sender);
    if (!completion.ok)
      await f.message({ ...done, ok: false, error: completion.error, rolledBack: true }, sender);
    return [{ result: completion }];
  };
  await f.message({ type: "applyPendingOrigin", origin });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /Cookies changed/);
  assert.ok(!f.calls.some(([name]) => ["cookies.remove", "cookies.set", "tabs.reload"].includes(name)));
  assert.equal(f.stored["recovery:personal"], undefined);
});

test("a restored file timestamp does not echo, but a later offline storage edit is saved", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const socket = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  const file = { path: "test", size: 1, b64: "YQ==", lastModified: 10 };
  const data = { ...bundle.origins[0], opfs: [file] };
  await socket.receive({ ...bundle, origins: [data] });
  const sender = { tab: { id: 8 }, frameId: 0, documentId: "doc", url };
  let stored = { ...data, localStorage: {}, opfs: [] };
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files) return captured(stored, "doc");
    const { restoreId } = await f.message({ type: "getHydrationData", origin }, sender);
    stored = { ...data, opfs: [{ ...file, lastModified: 20 }] };
    const result = await f.message({ type: "hydrationComplete", origin, restoreId, ok: true }, sender);
    return [{ result }];
  };
  assert.equal((await f.message({ type: "applyPendingOrigin", origin })).ok, true);
  await f.message({ type: "sync" });
  const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
  assert.equal(pushes().length, 0);
  stored.localStorage = { draft: "offline" };
  // The update leaves this storage alone, so the edit is sent on top of it.
  const update = { ...bundle, origins: [data], epoch: 3 };
  f.routes["/v1/sites/" + update.siteKey] = { ...update, opfsManifests: [] };
  await socket.receive(update);
  assert.equal(pushes().length, 0);
  await f.tick();
  assert.equal(pushes().length, 1);
  assert.equal(pushes()[0].baseEpoch, 3);
  assert.deepEqual(pushes()[0].origins[0].localStorage, { draft: "offline" });
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, []);
});

test("a closed tab or unreadable storage cannot block cookie rotation or clear remote storage", async () => {
  for (const mode of ["closed", "unreadable", "older companion"]) {
    const f = await worker(enabled());
    const socket = f.sockets[0];
    socket.open();
    const acceptedCapabilities = mode === "older companion"
      ? capabilities.filter((c) => c !== "cookie-snapshots")
      : socket.sent[0].capabilities;
    await socket.receive({ tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities });
    f.cookies.push({ domain: ".example.co.uk", name: "sid", value: "before", session: true });
    f.tabs.push({ id: 8, url, active: true });
    f.chrome.scripting.executeScript = async () => captured(bundle.origins[0]);
    const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
    await f.message({ type: "sync" });
    assert.equal(pushes()[0].origins.length, 1);
    await socket.receive(remote("SiteBundleApplied", {
      siteKey, requestId: pushes()[0].requestId, epoch: 7, nodeId: "base", applied: true,
    }));
    if (mode === "unreadable") f.chrome.scripting.executeScript = async () => [{ result: null }];
    else f.tabs.length = 0;
    f.cookies[0].value = "rotated";
    await f.message({ type: "sync" });
    if (mode === "older companion") {
      assert.equal(pushes().length, 1, "an older companion would discard saved origins");
      continue;
    }
    assert.equal(pushes().length, 2, mode);
    const update = pushes()[1];
    assert.equal(update.preserveOrigins, true);
    assert.equal(update.baseEpoch, 7);
    assert.deepEqual(update.origins, []);
    assert.deepEqual(update.opfsManifests, []);
    assert.equal(update.cookies[0].value, "rotated");
    await socket.receive(remote("SiteBundleApplied", {
      siteKey, requestId: update.requestId, epoch: 8, nodeId: "base", applied: true,
    }));
    await f.message({ type: "sync" });
    assert.equal(pushes().length, 2, "a cookie-only update must not loop");
  }
});

test("a tab that disappears during capture preserves storage without reporting a read failure", async () => {
  for (const mode of ["closed", "navigated", "discarded"]) {
    const f = await worker(enabled());
    const socket = await connect(f);
    const tab = { id: 8, url };
    f.tabs.push(tab);
    f.cookies.push({ domain: siteKey, name: "sid", value: "before", session: true });
    f.chrome.scripting.executeScript = async () => captured(bundle.origins[0]);
    const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
    await f.message({ type: "sync" });
    assert.equal(pushes()[0].origins.length, 1);
    await socket.receive(remote("SiteBundleApplied", {
      siteKey, requestId: pushes()[0].requestId, epoch: 7, nodeId: "base", applied: true,
    }));
    f.chrome.scripting.executeScript = async () => {
      if (mode === "closed") f.tabs.length = 0;
      if (mode === "navigated") tab.url = "https://elsewhere.test/";
      if (mode === "discarded") tab.discarded = true;
      throw Error("Frame removed");
    };
    f.cookies[0].value = "rotated";
    const reply = await f.message({ type: "sync" });
    assert.equal(pushes().length, 2);
    const update = pushes()[1];
    assert.equal(update.preserveOrigins, true);
    assert.equal(update.baseEpoch, 7);
    assert.deepEqual(update.origins, []);
    assert.equal(update.cookies[0].value, "rotated");
    assert.equal(reply.error, "", mode);
    assert.equal((await f.message({ type: "status" })).error, "", mode);
  }
});

test("a first login can sync cookies even when the site's database cannot be captured", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  f.cookies.push({ domain: ".example.co.uk", name: "login", value: "new", session: true });
  f.chrome.scripting.executeScript = async () => [{ result: null }];
  await f.message({ type: "sync" });
  const push = socket.sent.find((m) => m.tag === "SiteBundlePush");
  assert.equal(push.preserveOrigins, true);
  assert.equal(push.cookies[0].value, "new");
  assert.equal(push.baseEpoch, 0);
  assert.deepEqual(push.origins, []);
  const state = await f.message({ type: "status" });
  assert.equal(state.error, "");
  assert.deepEqual(state.captureWarnings.map((w) => [w.origin, w.code]), [[origin, "INJECTION_NO_RESULT"]]);
});

test("a host-only session and a same-name Domain cookie travel separately", async () => {
  const f = await worker(enabled());
  const cookie = { domain: siteKey, path: "/", name: "sid", value: "host", hostOnly: true, session: true };
  f.cookies.push(cookie, { ...cookie, domain: "." + siteKey, hostOnly: false, value: "domain" });
  const socket = await connect(f);
  const push = socket.sent.find((m) => m.tag === "SiteBundlePush");
  assert.deepEqual(push.cookies.map((c) => [c.hostOnly, c.value]), [[true, "host"], [false, "domain"]]);
});

test("deleting a child cookie cannot remove a same-name excluded parent cookie", async () => {
  const f = await worker({ ...enabled(), excludedSites: ["private.example.co.uk"] });
  const socket = await connect(f);
  const child = { domain: "news.example.co.uk", hostOnly: true, name: "sid", path: "/", value: "child" };
  const parent = { ...child, domain: ".example.co.uk", hostOnly: false, value: "parent" };
  f.cookies.push(parent, child);
  const writes = [];
  f.chrome.cookies.set = async (details) => {
    writes.push(details);
    f.cookies.splice(f.cookies.indexOf(child), 1);
    return null;
  };
  await socket.receive({ ...bundle, origins: [] });
  await answerOffer(socket);
  assert.deepEqual(f.cookies, [parent]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, "https://news.example.co.uk/");
  assert.equal(writes[0].domain, undefined);
  assert.equal(writes[0].expirationDate, 1);
  assert.equal(f.calls.some(([method]) => method === "cookies.remove"), false);
  assert.equal((await f.message({ type: "status" })).error, "");
});

test("an incomplete file transfer cannot replace the last complete storage snapshot", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  f.cookies.push({ domain: ".example.co.uk", name: "sid", value: "old", session: true });
  const data = { ...bundle.origins[0], opfs: [{ path: "draft", size: 1, b64: "YQ==" }] };
  f.chrome.scripting.executeScript = async () => captured(data);
  const pushes = () => socket.sent.filter((m) => m.tag === "SiteBundlePush");
  await f.message({ type: "sync" });
  await socket.receive(remote("SiteBundleApplied", {
    siteKey, requestId: pushes()[0].requestId, epoch: 3, nodeId: "base", applied: true,
  }));
  f.cookies[0].value = "rotated";
  f.chrome.scripting.executeScript = async () => captured({ ...data, opfs: [], skippedOpfs: 1, opfsComplete: false });
  await f.message({ type: "sync" });
  assert.equal(pushes().length, 2);
  const update = pushes()[1];
  assert.equal(update.preserveOrigins, true);
  assert.deepEqual(update.origins, []);
  assert.equal(update.cookies[0].value, "rotated");
  const state = await f.message({ type: "status" });
  assert.equal(state.error, "");
  assert.equal(state.captureWarnings[0].code, "OPFS_SHORT_READ");
  assert.match(state.captureWarnings[0].reason, /incomplete site files/i);
  assert.deepEqual(update.opfsManifests, []);
  await socket.receive(remote("SiteBundleApplied", {
    siteKey, requestId: update.requestId, epoch: 4, nodeId: "base", applied: true,
  }));
  f.chrome.scripting.executeScript = async () => captured({ ...data, localStorage: { doc: "new" } });
  assert.deepEqual((await f.message({ type: "status" })).captureWarnings, state.captureWarnings);
  await f.tick(500);
  assert.equal(pushes()[2].baseEpoch, 4);
  assert.equal(pushes()[2].origins[0].localStorage.doc, "new");
  assert.deepEqual(pushes()[2].origins[0].opfs, data.opfs);
});

test("pause immediately after the first cookie write does not lose later offline edits", async () => {
  const first = await worker(enabled());
  const socket = await connect(first);
  const cookie = { domain: ".example.co.uk", path: "/", name: "sid", value: "base", session: true };
  first.chrome.cookies.set = async () => {
    first.cookies.push(cookie);
    await first.message({ type: "pause", paused: true });
    return cookie;
  };
  await socket.receive({ ...bundle, origins: [], cookies: [cookie] });
  assert.equal(first.stored.paused, true);
  const f = await worker(structuredClone(first.stored));
  f.cookies.push({ ...cookie, value: "offline" }, { ...cookie, name: "cart", value: "retained" });
  await f.message({ type: "pause", paused: false });
  const next = f.sockets.at(-1);
  next.open();
  await next.receive({ tag: "Welcome", protocolVersion: 1, vaults: [], acceptedCapabilities: capabilities });
  await next.receive({ ...bundle, epoch: 3, origins: [], cookies: [{ ...cookie, value: "remote" }] });
  const push = next.sent.find((m) => m.tag === "SiteBundlePush");
  assert.equal(push?.baseEpoch, bundle.epoch);
  assert.equal(push.baseNodeId, bundle.nodeId);
  assert.deepEqual(push.cookies.map((c) => c.value), ["offline", "retained"]);
  assert.equal(f.calls.some(([method]) => method === "cookies.remove" || method === "cookies.set"), false);
});

test("a failed deletion check rolls back the expired cookie without touching the other scope", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const host = { domain: siteKey, name: "sid", value: "old", hostOnly: true, path: "/", session: true };
  const domain = { ...host, domain: "." + siteKey, hostOnly: false, value: "other" };
  f.cookies.push(host, domain);
  let verify = false;
  f.chrome.cookies.set = async (details) => {
    assert.equal(details.domain, undefined);
    if (details.expirationDate === 1) {
      f.cookies.shift();
      verify = true;
      return null;
    }
    f.cookies.unshift(host);
    return host;
  };
  f.chrome.cookies.getAll = async () => {
    if (verify) {
      verify = false;
      throw Error("Read failed");
    }
    return f.cookies;
  };
  await socket.receive({ ...bundle, origins: [], cookies: [domain] });
  await answerOffer(socket);
  const { error } = await f.message({ type: "status" });
  assert.match(error, /Sync failed/);
  assert.doesNotMatch(error, /Read failed/);
  assert.deepEqual(f.cookies, [host, domain]);
});

test("an interrupted first download retries the same version without publishing a partial jar", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  const cookie = { domain: ".example.co.uk", path: "/", name: "sid", value: "base", session: true };
  const msg = { ...bundle, origins: [], cookies: [cookie, { ...cookie, name: "second" }] };
  f.chrome.cookies.set = async () => {
    await f.message({ type: "pause", paused: true });
    return cookie;
  };
  await socket.receive(msg);
  const after = await worker(structuredClone(f.stored));
  after.cookies.push(cookie);
  await after.message({ type: "pause", paused: false });
  const resumed = await connect(after);
  assert.equal(resumed.sent.some((m) => m.tag === "SiteBundlePush"), false);
  await resumed.receive({ ...msg, epoch: 1, cookies: [] });
  assert.equal(after.calls.some(([method]) => method === "cookies.remove"), false);
  await resumed.receive(msg);
  assert.deepEqual(after.cookies.map((c) => c.name), ["sid", "second"]);
  assert.equal(resumed.sent.some((m) => m.tag === "SiteBundlePush"), false);
});

test("a restore that fails and rolls back can be dismissed, and a newer version replaces it", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const s = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  const sender = { tab: { id: 8 }, frameId: 0, documentId: "doc", url };
  const failure = "A database uniqueness constraint prevented the restore.";
  const raw = "Unable to add key to index 'email': at least one key does not satisfy the uniqueness requirements.";
  let restores = 0;
  f.chrome.scripting.executeScript = async ({ files, func }) => {
    if (func?.name === "readStored") return [{ result: { a: "original" } }];
    if (!files)
      return captured({ origin, localStorage: { a: "original" }, indexedDb: [], opfs: [], opfsComplete: true }, "doc");
    restores++;
    const data = await f.message({ type: "getHydrationData", origin }, sender);
    const done = { type: "hydrationComplete", origin, restoreId: data.restoreId };
    if (data.localStorage.key === "fixed") {
      await f.message({ ...done, ok: true }, sender);
      return [{ result: { ok: true } }];
    }
    await f.message({ ...done, ok: false, error: raw, rolledBack: true }, sender);
    return [{ result: { ok: false, error: raw } }];
  };
  const status = () => f.message({ type: "status" });
  const apply = () => f.message({ type: "applyPendingOrigin", origin });
  const pushes = () => s.sent.filter((m) => m.tag === "SiteBundlePush");

  await s.receive(bundle);
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await apply()).error, failure);
    const state = await status();
    assert.deepEqual(state.pendingReloadOrigins, [origin]);
    assert.deepEqual(state.failedRestores, { [origin]: failure });
    assert.equal(state.error, failure);
    assert.equal(state.recoveryOrigin, undefined);
    assert.equal(f.stored["recovery:personal"], undefined);
  }
  assert.equal(restores, 2);
  // While the update waits, this device does not publish its own copy.
  await f.message({ type: "sync" });
  assert.equal(pushes().length, 0);

  assert.deepEqual(await f.message({ type: "dismissPending", origin }), { ok: true });
  let state = await status();
  assert.deepEqual(state.pendingReloadOrigins, []);
  assert.deepEqual(state.failedRestores, {});
  assert.equal(state.error, "");
  // The same version arriving again, for example after a reconnect, stays dismissed.
  await s.receive(bundle);
  assert.deepEqual((await status()).pendingReloadOrigins, []);
  assert.ok(!f.calls.some(([name]) => name === "tabs.reload"));

  // A newer version is offered again and replaces a failed one with its error.
  await s.receive({ ...bundle, epoch: 3 });
  assert.equal((await apply()).error, failure);
  assert.deepEqual((await status()).failedRestores, { [origin]: failure });
  const fixed = { ...bundle, epoch: 4, origins: [{ ...bundle.origins[0], localStorage: { key: "fixed" } }] };
  await s.receive(fixed);
  state = await status();
  assert.deepEqual(state.pendingReloadOrigins, [origin]);
  assert.deepEqual(state.failedRestores, {});
  assert.equal(state.error, "");
  assert.equal((await apply()).ok, true);
  assert.deepEqual((await status()).pendingReloadOrigins, []);
  assert.equal(f.calls.at(-1)[0], "tabs.reload");
});

test("an interrupted restore keeps its recovery copy and cannot be dismissed", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const s = await connect(f);
  f.tabs.push({ id: 8, url, active: true });
  const sender = { tab: { id: 8 }, frameId: 0, documentId: "doc", url };
  f.chrome.scripting.executeScript = async ({ files, func }) => {
    if (func?.name === "readStored") return [{ result: { a: "original" } }];
    if (!files)
      return captured({ origin, localStorage: { a: "original" }, indexedDb: [], opfs: [], opfsComplete: true }, "doc");
    const data = await f.message({ type: "getHydrationData", origin }, sender);
    const error = "Rollback incomplete. Recover the saved original from Executor Browse.";
    await f.message(
      { type: "hydrationComplete", origin, restoreId: data.restoreId, ok: false, error, rolledBack: false },
      sender,
    );
    return [{ result: { ok: false, error } }];
  };
  await s.receive(bundle);
  assert.equal((await f.message({ type: "applyPendingOrigin", origin })).ok, false);
  const backup = structuredClone(f.stored["recovery:personal"]);
  assert.ok(backup);
  const state = await f.message({ type: "status" });
  assert.equal(state.recoveryOrigin, origin);
  assert.deepEqual(state.failedRestores, {});
  assert.match((await f.message({ type: "dismissPending", origin })).error, /Recover/);
  assert.equal((await f.message({ type: "status" })).recoveryOrigin, origin);
  assert.deepEqual(f.stored["recovery:personal"], backup);
});

test("capture warnings identify every affected site without blocking cookie sync", async () => {
  const f = await worker(enabled());
  const s = await connect(f);
  const other = "https://shop.example.org";
  f.tabs.push({ id: 8, url, active: true }, { id: 9, url: other + "/", active: false });
  f.cookies.push(
    { domain: ".example.co.uk", name: "sid", value: "a", session: true },
    { domain: ".example.org", name: "sid", value: "b", session: true },
  );
  f.chrome.scripting.executeScript = async ({ target, args }) => {
    if (target.tabId === 9) throw Error("non-extractable key");
    return captured({ origin: args[0], localStorage: {}, indexedDb: [], opfs: [], opfsComplete: false, skippedOpfs: 1 });
  };
  const synced = await f.message({ type: "sync" });
  const { error, captureWarnings } = await f.message({ type: "status" });
  assert.equal(synced.error, "");
  assert.equal(error, "");
  assert.deepEqual(synced.captureWarnings, captureWarnings);
  assert.deepEqual(captureWarnings.map((w) => [w.origin, w.code]), [
    [origin, "OPFS_SHORT_READ"], [other, "CAPTURE_UNKNOWN"],
  ]);
  // Cookies still sync, and the saved files are kept rather than replaced by a partial copy.
  const pushes = s.sent.filter((m) => m.tag === "SiteBundlePush");
  assert.ok(pushes.every((push) => push.preserveOrigins === true && !push.origins.length));
  assert.deepEqual(pushes.map((push) => push.siteKey).sort(), ["example.co.uk", "example.org"]);
});
