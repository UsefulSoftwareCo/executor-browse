import assert from "node:assert/strict";
import test from "node:test";
import { webkit } from "playwright";
import { worker, enabled, connect, load, captured } from "./worker-fixture.mjs";

test("fresh, declined and legacy installs stay private across wakes", async () => {
  for (const stored of [{}, { paused: false, deviceId: "legacy" }]) {
    for (let n = 0; n < 2; n++) {
      const f = await worker(stored);
      f.emit("startup");
      f.emit("install");
      f.emit("alarm", { name: "squishy-sync" });
      await f.tick();
      const state = await f.message({ type: "status" });
      assert.equal(state.consented, false);
      assert.equal(stored.paused, true);
      assert.equal(stored.daemonToken, "");
      assert.equal(stored.vaultId, "");
      for (const type of ["sync", "getHydrationData", "applyPendingOrigin", "p2pPair", "pause"])
        assert.equal((await f.message({ type, paused: false, origin: "https://test.org" })).ok, false);
      await f.message({ type: "decline" });
      assert.deepEqual([f.calls, f.requests, f.sockets], [[], [], []]);
    }
  }
});
test("only explicit popup actions can check health or enable a bound profile", async () => {
  const f = await worker();
  const request = { type: "enable", daemonToken: "t+/=", vaultId: "personal" };
  assert.equal((await f.message(request, { url: "https://example.org" })).ok, false);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.message({ type: "checkCompanion" })).ok, true);
  assert.match(f.requests[0].url, /\/v1\/health$/);
  assert.equal(f.requests[0].headers?.Authorization, undefined);
  assert.deepEqual(structuredClone(f.calls), [
    ["runtime.sendNativeMessage", "software.squishy.sq", { type: "getToken" }],
  ]);
  const state = await f.message(request);
  assert.equal(state.consented, true);
  assert.equal(state.daemonToken, undefined);
  assert.equal(f.requests[1].headers.Authorization, "Bearer t+/=");
  assert.equal(f.sockets.length, 1);
});
test("install opens only the local setup page, which shares the popup's consent gate", async () => {
  const f = await worker();
  const setupPage = "chrome-extension://fixture/onboarding.html";
  f.emit("install", { reason: "update" });
  f.emit("install", { reason: "install" });
  await f.tick();
  assert.deepEqual(structuredClone(f.calls), [["tabs.create", { url: setupPage }]]);
  assert.deepEqual([f.requests, f.sockets], [[], []]);
  const page = { url: setupPage, tab: { id: 77 } };
  const state = await f.message({ type: "status", refresh: true }, page);
  assert.equal(state.consented, false);
  assert.deepEqual([f.requests, f.sockets], [[], []]);
  const request = { type: "enable", daemonToken: "t+/=", vaultId: "personal" };
  for (const url of [
    "chrome-extension://other/onboarding.html",
    "chrome-extension://fixture/hydrate.js",
    "https://example.org/onboarding.html",
    "not a url",
    undefined,
  ])
    assert.equal((await f.message(request, { url })).ok, false, String(url));
  assert.deepEqual([f.requests, f.sockets], [[], []]);
  assert.equal((await f.message(request, page)).consented, true);
  assert.equal(f.requests[0].headers.Authorization, "Bearer t+/=");
  assert.equal(f.sockets.length, 1);
});

test("a repeated unpacked install does not reopen setup after the first run", async () => {
  const install = (emit) => emit("install", { reason: "install" });
  const fresh = await worker({}, {}, {}, install);
  assert.deepEqual(fresh.tabs.map((t) => t.url), [fresh.chrome.runtime.getURL("onboarding.html")]);
  await fresh.message({ type: "decline" });
  for (const stored of [fresh.stored, enabled(), { ...enabled(), paused: true }]) {
    const f = await worker(stored, {}, {}, install);
    assert.deepEqual(f.tabs, []);
    assert.equal(f.sockets.length, stored.paused ? 0 : 1);
    if (!stored.consented) {
      f.emit("click");
      await f.tick();
      assert.deepEqual(f.tabs.map((t) => t.url), [f.chrome.runtime.getURL("onboarding.html")]);
      assert.deepEqual(f.requests, []);
    }
  }
});

const link = {
  type: "enableWithPreferences",
  daemonToken: "t+/=",
  startPaused: false,
  excludedSites: ["EX.test.", "ex.test", "bücher.example"],
};

test("setup applies all exclusions before the first cookie, tab, history or bookmark upload", async () => {
  const f = await worker({ excludedSites: ["already.test"] });
  for (const domain of ["already.test", "ex.test", "sub.ex.test", "xn--bcher-kva.example", "ok.test"]) {
    const url = "https://" + domain + "/";
    f.cookies.push({ domain, name: "sid", value: domain, session: true });
    f.tabs.push({ id: f.tabs.length + 1, url, active: true });
    f.visits.push({ url, lastVisitTime: Date.now() });
    f.folder.children.push({ url, id: String(10 + f.folder.children.length), title: domain });
  }
  const result = await f.message(link);
  assert.equal(result.consented, true);
  assert.equal(result.paused, false);
  assert.deepEqual(result.excludedSites, ["already.test", "ex.test", "xn--bcher-kva.example"]);
  assert.deepEqual(f.stored.excludedSites, result.excludedSites);
  const socket = await connect(f);
  for (const tag of ["TabsSnapshot", "BookmarksDelta", "HistoryDelta"]) {
    const message = socket.sent.find((m) => m.tag === tag);
    assert.deepEqual((message.tabs || message.upserts).map((item) => item.url), ["https://ok.test/"]);
  }
  assert.deepEqual(socket.sent.filter((m) => m.tag === "SiteBundlePush").map((m) => m.siteKey), ["ok.test"]);
  assert.doesNotMatch(JSON.stringify(socket.sent), /already\.test|ex\.test|xn--bcher-kva\.example/);
  assert.equal(f.cookies.length, 5);
});

test("first sync keeps third-party cookies for an excluded top-level partition local", async () => {
  const f = await worker();
  for (const top of ["example.org", "other.test"]) {
    f.cookies.push({
      name: "sid", value: top, domain: "cdn.test", session: true, secure: true,
      partitionKey: { topLevelSite: "https://" + top, hasCrossSiteAncestor: true },
    });
  }
  await f.message({ ...link, excludedSites: ["private.example.org"] });
  const socket = await connect(f);
  const push = socket.sent.find((m) => m.tag === "SiteBundlePush");
  assert.deepEqual(push.cookies.map((c) => c.value), ["other.test"]);
  assert.equal(f.cookies.length, 2);
});

test("starting paused survives worker restart and publishes only allowed sites on resume", async () => {
  const f = await worker();
  const result = await f.message({ ...link, startPaused: true });
  assert.equal(result.consented, true);
  assert.equal(result.paused, true);
  assert.deepEqual([f.calls, f.sockets], [[], []]);
  const next = await worker(f.stored);
  assert.equal((await next.message({ type: "status" })).paused, true);
  assert.deepEqual([next.requests, next.calls, next.sockets], [[], [], []]);
  for (const domain of ["ex.test", "ok.test"])
    next.cookies.push({ domain, name: "sid", value: domain, session: true });
  await next.message({ type: "pause", paused: false });
  const socket = await connect(next);
  assert.deepEqual(socket.sent.filter((m) => m.tag === "SiteBundlePush").map((m) => m.siteKey), ["ok.test"]);
  assert.doesNotMatch(JSON.stringify(socket.sent), /ex\.test/);
});

test("malformed setup preferences fail before linking, creating an Identity or contacting sq", async () => {
  const f = await worker({ excludedSites: ["already.test"] });
  for (const excludedSites of [
    null, "ex.test", [false], ["ok.test", ""], ["com"], ["co.uk"], ["b.ck"], ["test"], ["*.ex.test"],
    ["https://ex.test"], ["user@ex.test"], ["ex.test:443"], ["ex.test/path"], ["ex..test"], ["ex.test ok.test"],
  ]) {
    const result = await f.message({ ...link, vaultId: "team", create: true, excludedSites });
    assert.equal(result.code, "invalid-exclusion", JSON.stringify(excludedSites));
  }
  assert.equal((await f.message({ ...link, startPaused: "yes" })).ok, false);
  assert.equal(f.stored.consented, false);
  assert.deepEqual(f.stored.excludedSites, ["already.test"]);
  assert.deepEqual([f.requests, f.calls, f.sockets], [[], [], []]);
});

test("a failed save during setup leaves the worker unlinked and disconnected", async () => {
  const f = await worker();
  const save = f.chrome.storage.local.set;
  f.chrome.storage.local.set = async () => {
    throw Error("disk full");
  };
  assert.match((await f.message(link)).error, /disk full/);
  assert.equal((await f.message({ type: "status" })).consented, false);
  assert.equal(f.stored.consented, false);
  assert.deepEqual([f.calls, f.sockets], [[], []]);
  f.chrome.storage.local.set = save;
  assert.equal((await f.message(link)).consented, true);
  assert.deepEqual(f.stored.excludedSites, ["ex.test", "xn--bcher-kva.example"]);
});

test("a second setup page cannot connect while a paused link is being saved", async () => {
  const f = await worker();
  const save = f.chrome.storage.local.set;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.chrome.storage.local.set = async (values) => {
    if (values.consented && values.paused) {
      entered.resolve();
      await release.promise;
    }
    await save(values);
  };
  const first = f.message({ ...link, startPaused: true });
  await entered.promise;
  const other = await f.message(
    { type: "enable", daemonToken: link.daemonToken },
    { url: f.chrome.runtime.getURL("onboarding.html") },
  );
  release.resolve();
  const saved = await first;
  assert.equal(other.code, "setup-busy");
  assert.equal(saved.paused, true);
  assert.deepEqual(saved.excludedSites, ["ex.test", "xn--bcher-kva.example"]);
  assert.deepEqual(f.stored.excludedSites, saved.excludedSites);
  assert.equal(f.stored.paused, true);
  assert.deepEqual([f.calls, f.sockets], [[], []]);
});

test("an exclusion change during setup cannot replace the pending exclusions after restart", async () => {
  const f = await worker();
  const save = f.chrome.storage.local.set;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.chrome.storage.local.set = async (values) => {
    await save(values);
    if (values.consented) {
      entered.resolve();
      await release.promise;
    }
  };
  const first = f.message(link);
  await entered.promise;
  const other = await f.message({ type: "excludeSite", host: "another.test", excluded: true });
  release.resolve();
  const saved = await first;
  const next = await worker(f.stored);
  next.cookies.push({ name: "sid", domain: "ex.test", value: "private", session: true });
  const socket = await connect(next);
  assert.doesNotMatch(JSON.stringify(socket.sent), /ex\.test/);
  assert.equal(other.code, "setup-busy");
  assert.equal(saved.consented, true);
  assert.deepEqual(saved.excludedSites, ["ex.test", "xn--bcher-kva.example"]);
  assert.deepEqual(f.stored.excludedSites, saved.excludedSites);
});

test("pause cancels queued work, disconnects and refuses staged writes after restart", async () => {
  const f = await worker(enabled());
  const s = await connect(f);
  f.tabs.push({ id: 1, url: "https://example.org", active: true });
  await s.receive({
    tag: "SiteBundleUpdate",
    vaultId: "personal",
    siteKey: "example.org",
    epoch: 2,
    nodeId: "peer",
    cookies: [],
    origins: [{ origin: "https://example.org", localStorage: { a: "remote" }, indexedDb: [] }],
    opfsManifests: [],
  });
  assert.deepEqual((await f.message({ type: "status" })).pendingReloadOrigins, ["https://example.org"]);
  f.emit("history.onVisited", { url: "https://test.org" });
  const state = await f.message({ type: "pause", paused: true });
  assert.deepEqual(state.pendingReloadOrigins, []);
  assert.equal(s.readyState, 3);
  assert.equal(f.stored.paused, true);
  assert.equal(f.timers.size, 0);
  const count = f.calls.length;
  await s.receive({ tag: "HistorySync", vaultId: "personal", items: [{ url: "https://test.org" }] });
  f.emit("alarm", { name: "squishy-sync" });
  await f.tick();
  assert.equal((await f.message({ type: "getHydrationData", origin: "https://example.org" })).ok, false);
  assert.equal(f.calls.length, count);
  const restarted = await worker(f.stored);
  assert.deepEqual([restarted.sockets, restarted.calls, restarted.requests], [[], [], []]);
});

test("failed writes leave the original localStorage and IndexedDB and signal failure", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  for (const failure of ["quota", "idb", "locked", "disk", "cancel", "success"]) {
    const page = await browser.newPage();
    await page.route("**/*", (r) => r.fulfill({ body: "<!doctype html>", contentType: "text/html" }));
    await page.goto("https://fixture.invalid/");
    await page.evaluate(async (failure) => {
      localStorage.setItem("original", "safe");
      await new Promise((resolve, reject) => {
        const req = indexedDB.open("items", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("docs").put("safe", 1);
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error);
      });
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "remote" && failure === "quota") throw new Error("quota");
        return set.call(this, key, value);
      };
      if (failure === "locked") {
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.open = (name, version) => {
          if (!version) return open(name);
          const request = {};
          queueMicrotask(() => request.onblocked());
          return request;
        };
      }
      window.files = new Map([
        ["one", "a"],
        ["two", "b"],
        ["old", "original"],
      ]);
      const directory = {
        async *entries() {
          for (const name of files.keys()) yield [name, await directory.getFileHandle(name)];
        },
        removeEntry: async (name) => files.delete(name),
        getFileHandle: async (name) => ({
          kind: "file",
          getFile: async () => new Blob([files.get(name)]),
          createWritable: async () => {
            let data;
            return {
              write: async (bytes) => {
                data = new TextDecoder().decode(bytes);
                if (failure === "disk" && name === "two") throw Error("disk");
              },
              close: async () => files.set(name, data),
              abort: async () => {},
            };
          },
        }),
      };
      StorageManager.prototype.getDirectory = async () => directory;
      window.reports = [];
      window.chrome = {
        runtime: {
          sendMessage: async (msg) => {
            if (msg.type === "getHydrationData")
              return {
                ok: true,
                restoreId: "1",
                localStorage: { remote: "new" },
                indexedDb: [
                  {
                    name: "items",
                    version: 1,
                    stores: [
                      {
                        name: "docs",
                        keyPath: null,
                        indexes: [],
                        records: [{ key: failure === "idb" ? null : 1, value: "new" }],
                      },
                    ],
                  },
                ],
                opfs: [
                  { path: "one", size: 1, b64: "eA==" },
                  { path: "two", size: 1, b64: "eQ==" },
                ],
                opfsComplete: true,
              };
            if (msg.type === "hydrationComplete") reports.push(msg);
            return { ok: failure !== "cancel" || files.get("two") !== "y" };
          },
        },
      };
    }, failure);
    await page.evaluate(load("hydrate.js"));
    const result = await page.evaluate(async () => ({
      reports,
      files: [...files.values()],
      ls: { ...localStorage },
      db: await new Promise((resolve) => {
        const r = indexedDB.open("items");
        r.onsuccess = () => {
          const read = r.result.transaction("docs").objectStore("docs").get(1);
          read.onsuccess = () => resolve(read.result);
        };
      }),
    }));
    const success = failure === "success";
    assert.equal(result.reports.length, 1);
    assert.equal(result.reports[0].ok, success, failure + ": " + JSON.stringify(result.reports[0]));
    assert.deepEqual(result.ls, success ? { remote: "new" } : { original: "safe" }, failure);
    assert.equal(result.db, success ? "new" : "safe", failure);
    assert.deepEqual(result.files, success ? ["x", "y"] : ["a", "b", "original"], failure);
    await page.close();
  }
});

// An open page tells what it stores when the site's first update arrives.
function stores(f, values) {
  const { executeScript } = f.chrome.scripting;
  f.chrome.scripting.executeScript = async (script) =>
    script.func?.name === "readStored" ? [{ documentId: "d", result: values() }] : executeScript(script);
}

test("interrupted restore is recoverable after worker restart without publishing the partial state", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const s = await connect(f);
  const origin = "https://fixture.invalid";
  const sender = { url: origin, documentId: "d", tab: { id: 12 }, frameId: 0 };
  f.tabs.push({ id: 12, url: origin, active: true });
  stores(f, () => ({ local: "private value" }));
  await s.receive({
    tag: "SiteBundleUpdate",
    vaultId: "personal",
    siteKey: "fixture.invalid",
    epoch: 5,
    nodeId: "peer",
    cookies: [],
    origins: [{ origin, localStorage: { remote: "new" }, opfsComplete: true }],
    opfsManifests: [],
  });
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files)
      return captured({ origin, localStorage: { local: "private value" }, indexedDb: [], opfs: [], opfsComplete: true }, "d");
    const data = await f.message({ type: "getHydrationData", origin }, sender);
    assert.deepEqual(data.localStorage, { remote: "new" });
    throw Error("context detached");
  };
  const request = { type: "applyPendingOrigin", origin };
  const failed = await f.message(request);
  assert.match(failed.error, /context detached/);
  assert.deepEqual(f.keepOffers().map((m) => m.origins[0].localStorage), [{ local: "private value" }]);
  assert.doesNotMatch(JSON.stringify(f.stored), /private value/);
  const restarted = await worker(f.stored);
  restarted.keepOffers();
  restarted.tabs.push(...f.tabs);
  const socket = await connect(restarted);
  assert.equal(
    socket.sent.some((frame) => frame.tag === "SiteBundlePush"),
    false,
  );
  assert.equal((await restarted.message({ type: "status" })).recoveryOrigin, origin);
  // The restore stopped before it wrote anything.
  stores(restarted, () => ({ local: "private value" }));
  for (const epoch of [6, 8, 7]) {
    await socket.receive({
      tag: "SiteBundleUpdate",
      vaultId: "personal",
      siteKey: "fixture.invalid",
      epoch,
      nodeId: "peer",
      cookies: [],
      origins: [{ origin, localStorage: { remote: String(epoch) }, opfsComplete: true }],
      opfsManifests: [],
    });
  }
  assert.equal((await restarted.message({ type: "status" })).recoveryOrigin, origin);
  restarted.chrome.scripting.executeScript = async ({ files, args }) => {
    if (!files && args[1]) return captured([], "d");
    assert.equal(files[0], "hydrate.js");
    const data = await restarted.message({ type: "getHydrationData", origin }, sender);
    assert.deepEqual(data.localStorage, { local: "private value" });
    const result = await restarted.message(
      { type: "hydrationComplete", origin, restoreId: data.restoreId, ok: true },
      sender,
    );
    return [{ result }];
  };
  stores(restarted, () => ({ local: "private value" }));
  assert.equal((await restarted.message(request)).ok, true);
  assert.equal(restarted.stored["recovery:personal"], undefined);
  assert.equal(restarted.calls.at(-1)[0], "tabs.reload");
  const recovered = await restarted.message({ type: "status" });
  assert.equal(recovered.recoveryOrigin, undefined);
  assert.deepEqual([...recovered.pendingReloadOrigins], [origin]);
  await restarted.message({ type: "sync" });
  assert.equal(socket.sent.some((frame) => frame.tag === "SiteBundlePush"), false);
  restarted.chrome.scripting.executeScript = async ({ files }) => {
    if (!files)
      return captured({ origin, localStorage: { local: "private value" }, indexedDb: [], opfs: [], opfsComplete: true }, "d");
    const data = await restarted.message({ type: "getHydrationData", origin }, sender);
    assert.deepEqual(data.localStorage, { remote: "8" });
    const result = await restarted.message(
      { type: "hydrationComplete", origin, restoreId: data.restoreId, ok: true },
      sender,
    );
    return [{ result }];
  };
  assert.equal((await restarted.message(request)).ok, true);
  assert.deepEqual([...(await restarted.message({ type: "status" })).pendingReloadOrigins], []);
});

test("excluding a recovery leaves its encrypted backup intact while other sites restore", async () => {
  const first = "https://draft.test", second = "https://other.test";
  const request = (origin) => ({ type: "applyPendingOrigin", origin });
  const exclude = (excluded) => ({ type: "excludeSite", host: "draft.test", excluded });
  const f = await worker(enabled());
  f.keepOffers();
  const stage = async (socket, origin) => {
    f.tabs.splice(0, f.tabs.length, { id: 12, url: origin, active: true });
    stores(f, () => ({ draft: origin }));
    await socket.receive({
      tag: "SiteBundleUpdate", vaultId: "personal", siteKey: new URL(origin).hostname,
      epoch: 5, nodeId: "peer", cookies: [], opfsManifests: [],
      origins: [{ origin, localStorage: { remote: "new" }, opfsComplete: true }],
    });
  };
  function hydrate(worker, origin, interrupt) {
    const sender = { url: origin, documentId: "d", tab: { id: 12 }, frameId: 0 };
    worker.chrome.scripting.executeScript = async ({ files, args }) => {
      if (!files && args[1]) return captured([], "d");
      if (!files)
        return captured({ origin, localStorage: { draft: origin }, indexedDb: [], opfs: [], opfsComplete: true }, "d");
      const data = await worker.message({ type: "getHydrationData", origin }, sender);
      if (interrupt) {
        assert.deepEqual(data.localStorage, { remote: "new" });
        throw Error("context detached");
      }
      assert.deepEqual(data.localStorage, { draft: origin });
      const result = await worker.message(
        { type: "hydrationComplete", origin, restoreId: data.restoreId, ok: true },
        sender,
      );
      return [{ result }];
    };
  }
  const socket = await connect(f);
  await stage(socket, first);
  hydrate(f, first, true);
  assert.match((await f.message(request(first))).error, /context detached/);
  const original = structuredClone(f.stored["recovery:personal"]);
  assert.ok(original);
  await stage(socket, second);
  assert.match((await f.message(request(second))).error, /Finish the previous restore/);
  await f.message(exclude(true));
  const hidden = await f.message({ type: "status" });
  assert.equal(hidden.recoveryOrigin, undefined);
  assert.deepEqual(hidden.pendingReloadOrigins, []);
  assert.doesNotMatch(hidden.error, /Restore interrupted/);
  assert.match((await f.message(request(first))).error, /excluded/);

  await stage(await connect(f), second);
  hydrate(f, second, true);
  assert.match((await f.message(request(second))).error, /context detached/);
  assert.deepEqual(f.stored["recovery:personal"], original);
  assert.doesNotMatch(JSON.stringify(f.stored), /other\.test/);
  const restarted = await worker(f.stored);
  await connect(restarted);
  assert.equal((await restarted.message({ type: "status" })).recoveryOrigin, second);
  restarted.tabs.push({ id: 12, url: second, active: true });
  hydrate(restarted, second, false);
  assert.equal((await restarted.message(request(second))).ok, true);
  assert.deepEqual(restarted.stored["recovery:personal"], original);
  assert.deepEqual(Object.keys(restarted.stored).filter((k) => k.startsWith("recovery:")), ["recovery:personal"]);

  await restarted.message(exclude(false));
  await connect(restarted);
  assert.equal((await restarted.message({ type: "status" })).recoveryOrigin, first);
  restarted.tabs[0].url = first;
  hydrate(restarted, first, false);
  assert.equal((await restarted.message(request(first))).ok, true);
  assert.equal(restarted.stored["recovery:personal"], undefined);
});

test("pause during execution cancels the live restore and rejects stale completion", async () => {
  const f = await worker(enabled());
  f.keepOffers();
  const s = await connect(f);
  const origin = "https://fixture.invalid";
  const sender = { url: origin, documentId: "d", tab: { id: 12 }, frameId: 0 };
  f.tabs.push({ id: 12, url: origin, active: true });
  await s.receive({
    tag: "SiteBundleUpdate",
    vaultId: "personal",
    siteKey: "fixture.invalid",
    epoch: 5,
    nodeId: "peer",
    cookies: [],
    origins: [{ origin, localStorage: { remote: "new" }, opfsComplete: true }],
    opfsManifests: [],
  });
  const active = Promise.withResolvers(),
    finish = Promise.withResolvers();
  f.chrome.scripting.executeScript = async ({ files }) => {
    if (!files)
      return captured({ origin, localStorage: {}, indexedDb: [], opfs: [], opfsComplete: true }, "d");
    const data = await f.message({ type: "getHydrationData", origin }, sender);
    active.resolve(data.restoreId);
    await finish.promise;
    return [{ result: { ok: true } }];
  };
  const applying = f.message({ type: "applyPendingOrigin", origin });
  const restoreId = await active.promise;
  await f.message({ type: "pause", paused: true });
  assert.ok(
    f.calls.some(
      ([name, id, msg]) =>
        name === "tabs.sendMessage" &&
        id === 12 &&
        msg.type === "cancelRestore" &&
        msg.restoreId === restoreId,
    ),
  );
  const result = await f.message({ type: "hydrationComplete", origin, restoreId, ok: true }, sender);
  assert.equal(result.ok, false);
  finish.resolve();
  assert.equal((await applying).ok, false);
  assert.equal(
    f.calls.some(([name]) => name === "tabs.reload"),
    false,
  );
  assert.equal(f.timers.size, 0);
});

test("the bundled capture and restore scripts round trip native records and binary site files", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", (r) => r.fulfill({ body: "<!doctype html>", contentType: "text/html" }));
  await page.goto("https://fixture.invalid/");
  await page.evaluate(async () => {
    localStorage.setItem("__proto__", "initial");
    await new Promise((resolve, reject) => {
      const req = indexedDB.open("collection", 2);
      req.onupgradeneeded = () => {
        const store = req.result.createObjectStore("store", { keyPath: "id" });
        store.createIndex("index", "date");
        store.add({
          id: 1,
          date: new Date(1234),
          invalidDate: new Date(NaN),
          bytes: new Uint8Array([0, 128, 255]),
          nested: new Map([["a", 99n]]),
          __sq_t: "custom",
        });
      };
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    window.fileBytes = new Uint8Array([0, 255, 64]);
    const handle = {
      kind: "file",
      getFile: async () => new File([fileBytes], "fixture.bin", { lastModified: 1 }),
      createWritable: async () => ({
        write: async (value) => (window.fileBytes = new Uint8Array(value)),
        close: async () => {},
      }),
    };
    // WebKit can replace navigator.storage at any time, and what was set on it is
    // gone then.
    StorageManager.prototype.getDirectory = async () => ({
      async *entries() {
        yield ["fixture.bin", handle];
      },
      getFileHandle: async () => handle,
    });
  });
  const capture = () => page.evaluate(load("capture.js") + `
    (async () => {
      const { value: snapshot } = await captureOriginStorage(location.origin);
      const [file] = snapshot.opfsPending;
      const { value: b64 } = await readSiteFileChunk(location.origin, file, 0, file.size);
      return { ...snapshot, opfs: [{ ...file, b64 }], opfsComplete: true };
    })()`);
  const snapshot = await capture();
  assert.equal(snapshot.opfs[0].b64, "AP9A");
  await page.evaluate(async (snapshot) => {
    window.chrome = {
      runtime: {
        sendMessage: async (msg) =>
          msg.type === "getHydrationData" ? { ...snapshot, restoreId: "1", ok: true } : { ok: true },
      },
    };
    localStorage.clear();
    window.fileBytes = new Uint8Array([0]);
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase("collection");
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  }, snapshot);
  assert.deepEqual(await page.evaluate(load("hydrate.js")), { ok: true });
  const restored = await capture();
  assert.deepEqual(restored.indexedDb, snapshot.indexedDb);
  assert.deepEqual(restored.localStorage, snapshot.localStorage);
  assert.equal(restored.opfs[0].b64, snapshot.opfs[0].b64);
  assert.equal(snapshot.opfsComplete, true);
  assert.equal(snapshot.opfsPending.length, 1);
});

test("OPFS capture boundaries and incomplete/unknown snapshots never delete site files on restore", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const runCase = async (spec) => {
    const page = await browser.newPage();
    try {
      await page.route("**/*", (r) => r.fulfill({ body: "<!doctype html>", contentType: "text/html" }));
      await page.goto("https://fixture.invalid/");
      return await page.evaluate(
        async ({ filesSpec, captureSrc, hydrateSrc, omitCompleteness, interrupted }) => {
          const files = new Map();
          for (const [name, size, fill] of filesSpec) {
            const buf = new Uint8Array(size);
            buf.fill(fill);
            files.set(name, buf);
          }
          const directory = {
            async *entries() {
              for (const name of files.keys()) yield [name, await directory.getFileHandle(name)];
            },
            removeEntry: async (name) => files.delete(name),
            getFileHandle: async (name) => ({
              kind: "file",
              getFile: async () => {
                const buf = files.get(name);
                return {
                  size: buf.byteLength,
                  lastModified: 0,
                  slice: (start, end) => ({ arrayBuffer: async () => buf.slice(start, end).buffer }),
                  arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
                };
              },
              createWritable: async () => {
                const parts = [];
                return {
                  write: async (bytes) => parts.push(bytes),
                  close: async () => {
                    const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
                    let at = 0;
                    for (const part of parts) {
                      bytes.set(part, at);
                      at += part.length;
                    }
                    files.set(name, bytes);
                  },
                  abort: async () => {},
                };
              },
            }),
          };
          Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => directory } });
          localStorage.clear();
          localStorage.setItem("keep", "local");
          const { value: snapshot } = await eval(`${captureSrc}\ncaptureOriginStorage(location.origin)`);
          const read = eval(`${captureSrc}\nreadSiteFileChunk`);
          if (snapshot.opfsComplete || snapshot.opfs.length) throw Error("Published before transferring files");
          if (!interrupted) {
            snapshot.opfs = snapshot.opfsPending.map((file) => ({ ...file, rootHash: "test" }));
            snapshot.opfsComplete = true;
          }
          const incoming = omitCompleteness
            ? { origin: snapshot.origin, localStorage: { keep: "remote" }, indexedDb: [], opfs: [] }
            : { ...snapshot, localStorage: { keep: "remote" } };
          const reports = [];
          window.chrome = {
            runtime: {
              sendMessage: async (msg) => {
                if (msg.type === "getHydrationData") return { ...incoming, restoreId: "r1", ok: true };
                if (msg.type === "readRestoreChunk") {
                  const file = snapshot.opfsPending.find((entry) => entry.path === msg.path);
                  const length = Math.min(1024 * 1024, file.size - msg.offset);
                  return { ok: true, b64: (await read(location.origin, file, msg.offset, length)).value };
                }
                if (msg.type === "hydrationComplete") reports.push(msg);
                return { ok: true };
              },
            },
          };
          const hydrateResult = await eval(hydrateSrc);
          return {
            opfsComplete: snapshot.opfsComplete,
            pendingCount: snapshot.opfsPending.length,
            capturedCount: snapshot.opfs.length,
            hydrateResult,
            reports,
            surviving: [...files.entries()].map(([n, b]) => [n, b.length]),
            lsKeep: localStorage.getItem("keep"),
          };
        },
        { ...spec, captureSrc: load("capture.js"), hydrateSrc: load("hydrate.js") },
      );
    } finally {
      await page.close();
    }
  };

  const MIB = 1024 * 1024;

  // Exact 1 MiB file survives capture + restore intact.
  const exactOne = await runCase({ filesSpec: [["exact.bin", MIB, 7]] });
  assert.equal(exactOne.opfsComplete, true);
  assert.equal(exactOne.capturedCount, 1);
  assert.equal(exactOne.hydrateResult.ok, true, JSON.stringify(exactOne.hydrateResult));
  assert.deepEqual(exactOne.surviving, [["exact.bin", MIB]]);
  assert.equal(exactOne.lsKeep, "remote");

  // The former thresholds are ordinary files. A transfer interrupted before
  // publication still cannot delete data, even when every path is known.
  const oneSpec = [["big.bin", MIB + 1, 9]];
  const completeOne = await runCase({ filesSpec: oneSpec });
  assert.equal(completeOne.hydrateResult.ok, true);
  assert.deepEqual(completeOne.surviving, [["big.bin", MIB + 1]]);
  const overOne = await runCase({ filesSpec: oneSpec, interrupted: true });
  assert.equal(overOne.opfsComplete, false);
  assert.equal(overOne.pendingCount, 1);
  assert.equal(overOne.capturedCount, 0);
  assert.equal(overOne.hydrateResult.ok, false);
  assert.match(overOne.hydrateResult.error, /incomplete/i);
  assert.deepEqual(overOne.surviving, [["big.bin", MIB + 1]]);
  assert.equal(overOne.lsKeep, "local");

  // Exact 4 MiB across 4 x 1 MiB files survives capture + restore intact.
  const exactFour = await runCase({
    filesSpec: [
      ["a.bin", MIB, 1],
      ["b.bin", MIB, 2],
      ["c.bin", MIB, 3],
      ["d.bin", MIB, 4],
    ],
  });
  assert.equal(exactFour.opfsComplete, true);
  assert.equal(exactFour.capturedCount, 4);
  assert.equal(exactFour.hydrateResult.ok, true, JSON.stringify(exactFour.hydrateResult));
  assert.equal(exactFour.surviving.length, 4);

  const fiveSpec = [
    ["a.bin", MIB, 1],
    ["b.bin", MIB, 2],
    ["c.bin", MIB, 3],
    ["d.bin", MIB, 4],
    ["extra.bin", 1, 5],
  ];
  const completeFive = await runCase({ filesSpec: fiveSpec });
  assert.equal(completeFive.hydrateResult.ok, true, JSON.stringify(completeFive.hydrateResult));
  assert.deepEqual(completeFive.surviving, fiveSpec.map(([name, size]) => [name, size]));
  const overFour = await runCase({ filesSpec: fiveSpec, interrupted: true });
  assert.equal(overFour.opfsComplete, false);
  assert.equal(overFour.pendingCount, 5);
  assert.equal(overFour.capturedCount, 0);
  assert.equal(overFour.hydrateResult.ok, false);
  assert.equal(overFour.surviving.length, 5);
  assert.deepEqual(overFour.surviving.at(-1), ["extra.bin", 1]);
  assert.equal(overFour.lsKeep, "local");

  // Older snapshot without opfsComplete metadata is refused without touching existing files.
  const legacySnapshot = await runCase({ filesSpec: [["keep.bin", 16, 3]], omitCompleteness: true });
  assert.equal(legacySnapshot.hydrateResult.ok, false);
  assert.match(legacySnapshot.hydrateResult.error, /incomplete/i);
  assert.deepEqual(legacySnapshot.surviving, [["keep.bin", 16]]);
  assert.equal(legacySnapshot.lsKeep, "local");
});

// Page helpers for IndexedDB restore cases. Each database is
// { name, version, stores: [{ name, keyPath, autoIncrement, indexes, records: [{ key?, value }] }] }.
async function idbPage(browser) {
  const page = await browser.newPage();
  await page.route("**/*", (r) => r.fulfill({ body: "<!doctype html>", contentType: "text/html" }));
  await page.goto("https://fixture.invalid/");
  await page.evaluate(
    ({ captureSrc, hydrateSrc }) => {
      // WebKit can collect the wrapper during a long wait and drop this override.
      window.storageManager = navigator.storage;
      storageManager.getDirectory = async () => ({ async *entries() {} });
      const done = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      window.wipe = async () => {
        for (const { name } of await indexedDB.databases()) await done(indexedDB.deleteDatabase(name));
        localStorage.clear();
      };
      window.makeDbs = async (dbs) => {
        for (const spec of dbs) {
          const req = indexedDB.open(spec.name, spec.version);
          req.onupgradeneeded = () => {
            for (const store of spec.stores) {
              const os = req.result.createObjectStore(store.name, {
                keyPath: store.keyPath ?? null,
                autoIncrement: !!store.autoIncrement,
              });
              for (const index of store.indexes || []) os.createIndex(index.name, index.keyPath, index);
              for (const record of store.records || []) os.add(record.value, record.key);
            }
          };
          (await done(req)).close();
        }
      };
      window.capture = async () => {
        const { value: snapshot } = await eval(`${captureSrc}\ncaptureOriginStorage(location.origin)`);
        snapshot.indexedDb.sort((a, b) => (a.name < b.name ? -1 : 1));
        return snapshot;
      };
      window.hydrate = async (incoming, { failLocalStorage, cancelAtEnd } = {}) => {
        window.reports = [];
        let checkpoints = 0;
        let cancel;
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (failLocalStorage && key === failLocalStorage) throw Error("quota");
          return set.call(this, key, value);
        };
        window.chrome = {
          runtime: {
            onMessage: { addListener: (fn) => (cancel = fn), removeListener() {} },
            sendMessage: async (msg) => {
              if (msg.type === "getHydrationData")
                return { ...structuredClone(incoming), restoreId: "r", ok: true };
              if (msg.type === "hydrationComplete") reports.push(msg);
              // Pausing sync cancels the restore after every database changed.
              if (msg.type === "continueRestore" && ++checkpoints === 2 && cancelAtEnd)
                cancel({ type: "cancelRestore", restoreId: "r" });
              return { ok: true };
            },
          },
        };
        try {
          return { result: await eval(hydrateSrc), reports };
        } finally {
          Storage.prototype.setItem = set;
        }
      };
      window.openHandle = (name) => done(indexedDB.open(name)).then((db) => (window.held = db));
    },
    { captureSrc: load("capture.js"), hydrateSrc: load("hydrate.js") },
  );
  return page;
}

// Capture `source` as the incoming copy, then restore it over `local`.
async function idbRestore(page, { source, local, edit, holdOpen, failLocalStorage, cancelAtEnd }) {
  return page.evaluate(
    async ({ source, local, edit, holdOpen, failLocalStorage, cancelAtEnd }) => {
      await wipe();
      await makeDbs(source);
      localStorage.setItem("doc", "remote");
      const incoming = await capture();
      if (edit) new Function("incoming", edit)(incoming);
      await wipe();
      await makeDbs(local);
      localStorage.setItem("doc", "local");
      const before = await capture();
      if (holdOpen) await openHandle(holdOpen);
      const { result, reports } = await hydrate(incoming, { failLocalStorage, cancelAtEnd });
      const heldVersion = window.held?.version;
      window.held?.close();
      window.held = null;
      // A blocked upgrade or delete left queued by the restore runs once the handle closes.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const after = await capture();
      const catalog = (await indexedDB.databases()).map(({ name, version }) => [name, version]).sort();
      return { result, reports, before, after, incoming, catalog, heldVersion };
    },
    { source, local, edit, holdOpen, failLocalStorage, cancelAtEnd },
  );
}

const keep = (value) => ({
  name: "keep",
  version: 1,
  stores: [{ name: "docs", records: [{ key: 1, value }] }],
});
const legacy = {
  name: "gone",
  version: 3,
  stores: [
    {
      name: "items",
      keyPath: "id",
      autoIncrement: true,
      indexes: [
        { name: "by-email", keyPath: "email", unique: true },
        { name: "by-tag", keyPath: "tags", multiEntry: true },
        { name: "by-pair", keyPath: ["email", "id"] },
      ],
      records: [
        { value: { id: 4, email: "a@x", tags: ["one", "two"], when: new Date(5).toJSON() } },
        { value: { id: 9, email: "b@x", tags: [] } },
      ],
    },
    { name: "raw", records: [{ key: "k", value: { nested: [1, 2] } }] },
  ],
};
const empty = { name: "empty", version: 2, stores: [] };

test("restore deletes a whole IndexedDB database and rollback recreates its exact schema and records", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await idbPage(browser);
  const local = [keep("old"), legacy, empty];

  const removed = await idbRestore(page, { source: [keep("new")], local });
  assert.deepEqual(removed.result, { ok: true }, JSON.stringify(removed.reports));
  assert.deepEqual(removed.catalog, [["keep", 1]]);
  assert.deepEqual(removed.after.indexedDb, removed.incoming.indexedDb);
  assert.deepEqual(removed.after.localStorage, { doc: "remote" });

  // A database without stores or records is also a database the source deleted.
  const fresh = { name: "fresh", version: 4, stores: [] };
  const replacedEmpty = await idbRestore(page, { source: [fresh], local: [empty] });
  assert.deepEqual(replacedEmpty.result, { ok: true }, JSON.stringify(replacedEmpty.reports));
  assert.deepEqual(replacedEmpty.catalog, [["fresh", 4]]);

  // A later step fails after the delete. Every database returns exactly as it was.
  const failed = await idbRestore(page, { source: [keep("new")], local, failLocalStorage: "doc" });
  assert.equal(failed.result.ok, false);
  assert.equal(failed.reports[0].rolledBack, true, failed.reports[0].error);
  assert.match(failed.reports[0].error, /quota/);
  assert.deepEqual(failed.catalog, [["empty", 2], ["gone", 3], ["keep", 1]]);
  assert.deepEqual(failed.after, failed.before);

  // Cancelling stops the restore but never its rollback.
  const cancelled = await idbRestore(page, { source: [keep("new")], local, cancelAtEnd: true });
  assert.equal(cancelled.result.error, "Restore cancelled");
  assert.equal(cancelled.reports[0].rolledBack, true);
  assert.deepEqual(cancelled.after, cancelled.before);

  // Another connection that ignores versionchange blocks the delete. Nothing
  // changes, and the abandoned request cannot delete the database later.
  const locked = await idbRestore(page, { source: [keep("new")], local, holdOpen: "gone" });
  assert.equal(locked.result.ok, false);
  assert.equal(locked.result.error, "IndexedDB locked");
  assert.equal(locked.reports[0].rolledBack, true);
  assert.equal(locked.heldVersion, 3);
  assert.deepEqual(locked.catalog, [["empty", 2], ["gone", 3], ["keep", 1]]);
  assert.deepEqual(locked.after, locked.before);
});

test("restore upgrades or replaces an IndexedDB schema and rollback restores the exact original version", async (t) => {
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await idbPage(browser);
  const v1 = {
    name: "app",
    version: 1,
    stores: [
      {
        name: "users",
        keyPath: "id",
        indexes: [{ name: "email", keyPath: "email", unique: true }],
        records: [{ value: { id: 1, email: "a@x", name: "Ada" } }],
      },
      { name: "drafts", records: [{ key: 7, value: "local draft" }] },
    ],
  };
  const v2 = {
    name: "app",
    version: 2,
    stores: [
      {
        name: "users",
        keyPath: "id",
        indexes: [
          { name: "email", keyPath: "email", unique: true },
          { name: "name", keyPath: "name" },
        ],
        records: [
          { value: { id: 1, email: "a@x", name: "Ada" } },
          { value: { id: 2, email: "b@x", name: "Bo" } },
        ],
      },
      { name: "settings", keyPath: ["scope", "key"], records: [{ value: { scope: "ui", key: "theme" } }] },
    ],
  };

  const upgraded = await idbRestore(page, { source: [v2], local: [v1] });
  assert.deepEqual(upgraded.result, { ok: true }, JSON.stringify(upgraded.reports));
  assert.deepEqual(upgraded.catalog, [["app", 2]]);
  assert.deepEqual(upgraded.after.indexedDb, upgraded.incoming.indexedDb);

  // The source can also change a store's key or go back to an older version.
  const downgraded = await idbRestore(page, { source: [v1], local: [v2] });
  assert.deepEqual(downgraded.result, { ok: true }, JSON.stringify(downgraded.reports));
  assert.deepEqual(downgraded.after.indexedDb, downgraded.incoming.indexedDb);
  const rekeyed = { ...v1, stores: [{ ...v1.stores[1], autoIncrement: true }] };
  const sameVersion = await idbRestore(page, { source: [rekeyed], local: [v1] });
  assert.deepEqual(sameVersion.result, { ok: true }, JSON.stringify(sameVersion.reports));
  assert.deepEqual(sameVersion.after.indexedDb, sameVersion.incoming.indexedDb);

  // Incoming records that violate the new unique index fail inside the upgrade.
  const duplicate = await idbRestore(page, {
    source: [v2],
    local: [v1],
    edit: "incoming.indexedDb[0].stores.find((s) => s.name === 'users').records[1].value.email = 'a@x'",
  });
  assert.equal(duplicate.result.ok, false);
  assert.equal(duplicate.reports[0].rolledBack, true, duplicate.reports[0].error);
  assert.match(duplicate.result.error, /uniqueness|constraint/i);
  assert.deepEqual(duplicate.catalog, [["app", 1]]);
  assert.deepEqual(duplicate.after, duplicate.before);

  // A failure after the upgrade committed puts version 1 back as it was.
  const later = await idbRestore(page, { source: [v2], local: [v1], failLocalStorage: "doc" });
  assert.equal(later.result.ok, false);
  assert.equal(later.reports[0].rolledBack, true, later.reports[0].error);
  assert.deepEqual(later.catalog, [["app", 1]]);
  assert.deepEqual(later.after, later.before);
  const cancelled = await idbRestore(page, { source: [v2], local: [v1], cancelAtEnd: true });
  assert.equal(cancelled.result.error, "Restore cancelled");
  assert.equal(cancelled.reports[0].rolledBack, true);
  assert.deepEqual(cancelled.after, cancelled.before);

  // A tab holding version 1 open blocks the upgrade. It keeps working on v1.
  const locked = await idbRestore(page, { source: [v2], local: [v1], holdOpen: "app" });
  assert.equal(locked.result.error, "IndexedDB locked");
  assert.equal(locked.reports[0].rolledBack, true);
  assert.deepEqual(locked.catalog, [["app", 1]]);
  assert.deepEqual(locked.after, locked.before);
});

test("applyPendingOrigin refuses incomplete incoming, local backup, and saved recovery snapshots", async () => {
  const origin = "https://fixture.invalid";
  const tab = { id: 12, url: origin, active: true };

  // 1) An incoming bundle whose files are incomplete, or listed without a mark, stops before capture or hydrate.
  const file = { path: "a.bin", b64: "AA==", size: 1, lastModified: 1 };
  for (const part of [{ opfs: [], opfsComplete: false }, { opfs: [file] }]) {
    const f1 = await worker(enabled());
    const s1 = await connect(f1);
    f1.tabs.push(tab);
    let ranScript = false;
    f1.chrome.scripting.executeScript = async ({ func }) => {
      // Noting what a page stores when an update comes is neither.
      if (func?.name === "readStored") return [{ documentId: "d", result: {} }];
      ranScript = true;
      return [];
    };
    await s1.receive({
      tag: "SiteBundleUpdate",
      vaultId: "personal",
      siteKey: "fixture.invalid",
      epoch: 5,
      nodeId: "peer",
      cookies: [],
      origins: [{ origin, localStorage: { remote: "new" }, indexedDb: [], ...part }],
      opfsManifests: [],
    });
    const res1 = await f1.message({ type: "applyPendingOrigin", origin });
    assert.equal(res1.ok, false);
    assert.match(res1.error, /incomplete/i);
    assert.equal(ranScript, false);
  }

  // 2) Complete incoming bundle, but local pre-restore backup skipped OPFS files -> stops before hydrate or saving recovery.
  const f2 = await worker(enabled());
  const s2 = await connect(f2);
  f2.tabs.push(tab);
  let hydrated = false;
  f2.chrome.scripting.executeScript = async ({ files }) => {
    if (!files)
      return captured({ origin, localStorage: {}, indexedDb: [], opfs: [], opfsComplete: false, skippedOpfs: 1 }, "d");
    hydrated = true;
    return [{ result: { ok: true } }];
  };
  await s2.receive({
    tag: "SiteBundleUpdate",
    vaultId: "personal",
    siteKey: "fixture.invalid",
    epoch: 6,
    nodeId: "peer",
    cookies: [],
    origins: [{ origin, localStorage: { remote: "new" }, indexedDb: [], opfs: [], opfsComplete: true }],
    opfsManifests: [],
  });
  const res2 = await f2.message({ type: "applyPendingOrigin", origin });
  assert.equal(res2.ok, false);
  assert.match(res2.error, /back up/i);
  assert.equal(hydrated, false);
  assert.equal(f2.stored["recovery:personal"], undefined);

  // 3) Saved recovery snapshot lacking opfsComplete (e.g. from interrupted older build) refuses before modifying anything.
  const f3 = await worker(enabled());
  f3.keepOffers();
  f3.tabs.push(tab);
  const s3 = await connect(f3);
  await s3.receive({
    tag: "SiteBundleUpdate",
    vaultId: "personal",
    siteKey: "fixture.invalid",
    epoch: 7,
    nodeId: "peer",
    cookies: [],
    origins: [{ origin, localStorage: { remote: "new" }, indexedDb: [], opfs: [], opfsComplete: true }],
    opfsManifests: [],
  });
  f3.chrome.scripting.executeScript = async ({ files }) => {
    if (!files)
      return captured({ origin, localStorage: { local: "safe" }, indexedDb: [], opfs: [], opfsComplete: true }, "d");
    await f3.message({ type: "getHydrationData", origin }, { url: origin, documentId: "d", tab: { id: 12 }, frameId: 0 });
    throw Error("tab closed mid-restore");
  };
  await f3.message({ type: "applyPendingOrigin", origin });
  // Simulate an older saved recovery entry without opfsComplete by re-encrypting via helper-free restart on a modified state:
  const f4 = await worker(enabled());
  f4.tabs.push(tab);
  // Seed a legacy recovery backup missing opfsComplete using the same HKDF/AES-GCM scheme as state.js.
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(enabled().daemonToken), "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("personal"), info: enc.encode("squishy-extension-state-v1") },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode("recovery:personal") },
      aesKey,
      enc.encode(JSON.stringify({ origin, localStorage: { local: "safe" }, indexedDb: [], opfs: [] })),
    ),
  );
  f4.stored["recovery:personal"] = { iv: [...iv], data: btoa(String.fromCharCode(...ct)) };
  const f5 = await worker(f4.stored);
  f5.tabs.push(tab);
  let recoveryHydrated = false;
  f5.chrome.scripting.executeScript = async () => {
    recoveryHydrated = true;
    return [{ result: { ok: true } }];
  };
  await connect(f5);
  const res5 = await f5.message({ type: "applyPendingOrigin", origin });
  assert.equal(res5.ok, false);
  assert.match(res5.error, /recovery snapshot is incomplete/i);
  assert.equal(recoveryHydrated, false);
});

test("checking an access token lists Identities without linking, storing the token or reading the browser", async () => {
  const vaults = [{ vaultId: "team", name: "Team", extra: "private" }];
  const f = await worker({}, { "/v1/vaults": { vaults } });
  const request = { type: "checkCompanion", daemonToken: "  sample  " };
  assert.equal((await f.message(request, { url: "https://example.org" })).ok, false);
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await f.message(request), { ok: true, vaults: [{ vaultId: "team", name: "Team" }] });
  assert.deepEqual(
    f.requests.map((r) => [new URL(r.url).pathname, r.method, r.headers.Authorization]),
    [
      ["/v1/health", "GET", undefined],
      ["/v1/vaults", "GET", "Bearer sample"],
    ],
  );
  const status = await f.message({ type: "status", refresh: true });
  assert.equal(status.consented, false);
  assert.deepEqual(status.vaults, []);
  assert.equal(f.stored.daemonToken, "");
  assert.deepEqual([f.calls, f.sockets], [[], []]);
  assert.equal(f.requests.length, 2);
});

test("a replacement token cannot overwrite a working link or strand an unlinked profile", async () => {
  const f = await worker(enabled());
  f.cookies.push({ name: "marker", domain: "fixture.invalid", value: "base", session: true });
  const socket = await connect(f);
  const push = socket.sent.find((m) => m.tag === "SiteBundlePush");
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: "personal", siteKey: "fixture.invalid",
    epoch: 7, nodeId: "peer", requestId: push.requestId,
  });
  assert.ok(f.stored["sync:personal"]);
  const before = structuredClone(f.stored);
  const replacement = { type: "enable", daemonToken: "replacement", vaultId: "personal" };
  const rejected = await f.message(replacement);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /saved data.*different Identity/i);
  assert.doesNotMatch(rejected.error, /replacement/);
  assert.deepEqual(f.stored, before);
  assert.equal(socket.readyState, 1);
  assert.equal(f.sockets.length, 1);

  await f.message({ type: "decline" });
  const unlinked = structuredClone(f.stored);
  const retry = await f.message(replacement);
  assert.equal(retry.ok, false);
  assert.deepEqual(f.stored, unlinked);
  const restarted = await worker(f.stored);
  assert.equal((await restarted.message({ type: "status" })).consented, false);
  assert.equal(restarted.sockets.length, 0);
  const linked = await restarted.message({ ...replacement, daemonToken: enabled().daemonToken });
  assert.equal(linked.consented, true);
  assert.equal(linked.paused, false);
  assert.equal(restarted.sockets.length, 1);
});

test("an unreadable recovery snapshot blocks linking before creating an Identity", async () => {
  const backup = { iv: Array(12).fill(0), data: btoa("unreadable") };
  const f = await worker({ "recovery:work": backup });
  const response = await f.message({ type: "enable", daemonToken: "other", vaultId: "work", create: true });
  assert.equal(response.ok, false);
  assert.match(response.error, /saved data/i);
  assert.deepEqual(f.stored["recovery:work"], backup);
  assert.equal(f.stored.consented, false);
  assert.equal(f.requests.some((r) => r.method === "POST"), false);
  assert.equal(f.sockets.length, 0);
});

test("New Identity never links a colliding ID to an existing session", async () => {
  const f = await worker();
  const response = await f.message({
    type: "enable",
    daemonToken: "sample",
    vaultId: "personal",
    name: "Personal",
    create: true,
  });
  assert.equal(response.ok, false);
  assert.match(response.error, /already exists/);
  assert.equal(response.code, "identity-exists");
  assert.equal(f.stored.consented, false);
  assert.equal(f.sockets.length, 0);
});

test("unlinked toolbar clicks open or focus setup without contacting sq, including after disconnect", async () => {
  const f = await worker();
  assert.equal(f.popup, "");
  f.tabs.push({ id: 9, url: "https://example.org" });
  f.emit("click");
  await f.tick();
  assert.equal(f.tabs.length, 2);
  assert.equal(f.tabs[1].url, "chrome-extension://fixture/onboarding.html");
  f.tabs[1].windowId = 42;
  f.emit("click");
  await f.tick();
  assert.equal(f.tabs.length, 2);
  assert.equal(f.tabs[1].active, true);
  assert.deepEqual(structuredClone(f.calls.at(-1)), ["windows.update", 42, { focused: true }]);
  assert.deepEqual([f.requests, f.sockets], [[], []]);
  assert.ok(f.calls.every(([key]) => key.startsWith("tabs.") || key === "windows.update"));
  await f.message({ type: "enable", daemonToken: "sample", vaultId: "personal" });
  assert.equal(f.popup, "popup.html");
  await f.message({ type: "pause", paused: true });
  assert.equal(f.popup, "popup.html");
  f.emit("click");
  await f.tick();
  assert.deepEqual(f.calls.at(-1), ["action.openPopup"]);
  await f.message({ type: "decline" });
  assert.equal(f.popup, "");
});

test("native check and one-click enable keep credentials inside the worker and honor the default Identity", async () => {
  const f = await worker();
  const native = [];
  f.chrome.runtime.sendNativeMessage = async (host, request) => {
    native.push([host, structuredClone(request)]);
    return {
      ok: true, port: 7654, token: " sq_local_demo⏎ ",
      identities: [{ id: "home", name: "Home" }, { id: "office", name: "Office", isDefault: true }],
    };
  };
  const page = { url: "chrome-extension://fixture/onboarding.html" };
  f.emit("install", { reason: "install" });
  await f.message({ type: "status", refresh: true }, page);
  await f.message({ type: "checkCompanion" }, { url: "https://example.org" });
  assert.deepEqual([native, f.requests, f.sockets], [[], [], []]);
  const check = await f.message({ type: "checkCompanion" }, page);
  assert.deepEqual(check.vaults, [{ vaultId: "home", name: "Home" }, { vaultId: "office", name: "Office" }]);
  assert.equal(check.defaultId, "office");
  assert.equal(f.stored.daemonToken, "");
  assert.equal(f.sockets.length, 0);
  const result = await f.message({ type: "enable", daemonToken: "" }, page);
  assert.deepEqual(native, Array(2).fill(["software.squishy.sq", { type: "getToken" }]));
  assert.equal(result.consented, true);
  assert.equal(result.vaultId, "office");
  assert.doesNotMatch(JSON.stringify([check, result]), /sq_local_demo/);
  assert.equal(f.stored.daemonToken, "sq_local_demo");
  assert.equal(f.popup, "popup.html");
  assert.equal(f.sockets[0].url, "ws://127.0.0.1:7654/v1/client/ws?token=sq_local_demo");
  const restart = await worker(f.stored);
  assert.equal(restart.popup, "popup.html");
  await connect(restart);
  assert.ok(restart.requests.every((r) => new URL(r.url).port === "7654"));
});

test("missing native host offers manual setup, validates plain tokens and never contacts the host for manual entry", async () => {
  const f = await worker();
  let sends = 0;
  f.chrome.runtime.sendNativeMessage = async () => {
    sends++;
    throw Error("Native host not found");
  };
  const failure = await f.message({ type: "enable", vaultId: "personal" });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /manually/i);
  assert.equal(f.stored.consented, false);
  assert.deepEqual([f.requests, f.sockets], [[], []]);
  for (const daemonToken of ["a b", "ñ", "foo\nbar"]) {
    const response = await f.message({ type: "enable", daemonToken, vaultId: "personal" });
    assert.match(response.error, /Invalid access token/);
  }
  const result = await f.message({ type: "enable", daemonToken: "  sample⏎\n", vaultId: "personal" });
  assert.equal(result.consented, true);
  assert.equal(f.stored.daemonToken, "sample");
  assert.equal(sends, 1);
});

test("a native token without identities uses the companion port for vault discovery", async () => {
  const f = await worker({}, {
    "/v1/vaults": { vaults: [{ vaultId: "team", name: "Team", isDefault: true }] },
  });
  f.chrome.runtime.sendNativeMessage = async () => ({ ok: true, port: 7654, token: "sq_local_demo" });
  const check = await f.message({ type: "checkCompanion" });
  assert.deepEqual(check, { ok: true, defaultId: "team", vaults: [{ vaultId: "team", name: "Team" }] });
  assert.equal(f.stored.daemonToken, "");
  const result = await f.message({ type: "enable", vaultId: "team" });
  assert.equal(result.vaultId, "team");
  assert.deepEqual(f.requests.map(({ url, headers }) => [url, headers.Authorization]), [
    ["http://127.0.0.1:7654/v1/health", undefined],
    ["http://127.0.0.1:7654/v1/vaults", "Bearer sq_local_demo"],
    ["http://127.0.0.1:7654/v1/vaults", "Bearer sq_local_demo"],
  ]);
});

test("switching Identity while paused requires an explicit resume, even after restart", async () => {
  const routes = { "/v1/vaults": [{ vaultId: "work", name: "Work" }] };
  const f = await worker(enabled(), routes);
  const old = await connect(f);
  await f.message({ type: "pause", paused: true });
  const switched = await f.message({ type: "enable", vaultId: "work" });
  assert.equal(switched.vaultId, "work");
  assert.equal(switched.paused, true);
  assert.equal(old.readyState, 3);
  assert.equal(f.sockets.length, 1);
  const next = await worker(f.stored, routes);
  next.emit("alarm", { name: "squishy-sync" });
  await next.tick();
  assert.deepEqual([next.calls, next.requests, next.sockets], [[], [], []]);
  assert.equal((await next.message({ type: "status" })).paused, true);
  await next.message({ type: "pause", paused: false });
  const socket = await connect(next);
  assert.equal(socket.sent[0].vaultBindings[0].vaultId, "work");
});

test("status refresh updates Identity choices and keeps only the linked name for offline use", async () => {
  const personal = { vaultId: "personal", name: "Studio Lab" };
  const vaults = [personal, { vaultId: "ops", name: "Ops", extra: "private" }];
  const f = await worker(enabled(), { "/v1/status": { vaults, p2p: { peers: [] } } });
  await connect(f);
  const state = await f.message({ type: "status", refresh: true });
  assert.deepEqual(state.vaults, [personal, { vaultId: "ops", name: "Ops" }]);
  assert.doesNotMatch(JSON.stringify(f.stored), /Studio Lab|Ops/);
  const restarted = await worker(f.stored);
  assert.deepEqual((await restarted.message({ type: "status" })).vaults, [personal]);
  await restarted.message({ type: "decline" });
  assert.deepEqual((await restarted.message({ type: "status" })).vaults, []);
});

test("a paused restart shows only the linked name without connecting or reading the browser", async () => {
  const personal = { vaultId: "personal", name: "Studio Lab" };
  const vaults = [personal, { vaultId: "work", name: "Work Account" }];
  const f = await worker(enabled(), { "/v1/status": { vaults, p2p: { peers: [] } } });
  await connect(f);
  await f.message({ type: "pause", paused: true });
  const before = structuredClone(f.stored);
  const next = await worker(f.stored);
  const state = await next.message({ type: "status", refresh: true });
  assert.equal(state.paused, true);
  assert.deepEqual(state.vaults, [personal]);
  assert.deepEqual([next.calls, next.requests, next.sockets, next.session], [[], [], [], {}]);
  assert.deepEqual(next.stored, before);
  assert.doesNotMatch(JSON.stringify(before), /Studio Lab|Work Account/);
});

test("choosing a new Identity while paused stores an encrypted label and never starts sync", async () => {
  const team = { vaultId: "team", name: "Shared Desk" };
  const f = await worker({ ...enabled(), paused: true }, { "/v1/vaults": [team] });
  const result = await f.message({ type: "enable", vaultId: "team" });
  assert.equal(result.paused, true);
  assert.deepEqual([f.sockets, f.calls, f.session], [[], [], {}]);
  assert.doesNotMatch(JSON.stringify(f.stored), /Shared Desk/);
  const next = await worker(f.stored);
  assert.deepEqual((await next.message({ type: "status" })).vaults, [team]);
  assert.deepEqual([next.calls, next.sockets, next.requests], [[], [], []]);
  await next.message({ type: "decline" });
  assert.deepEqual((await next.message({ type: "status" })).vaults, []);
});

test("paused startup with unreadable data explains the problem and preserves both encrypted records", async () => {
  const entry = { iv: Array(12).fill(0), data: btoa("unreadable") };
  const stored = { ...enabled(), paused: true, "sync:personal": entry, "recovery:personal": entry };
  const before = structuredClone(stored);
  const f = await worker(stored);
  const status = await f.message({ type: "status", refresh: true });
  assert.equal(status.paused, true);
  assert.match(status.error, /saved data/i);
  assert.deepEqual(status.vaults, []);
  assert.deepEqual([f.calls, f.requests, f.sockets, f.session], [[], [], [], {}]);
  assert.deepEqual(stored, before);
});

test("pausing before the initial connection keeps the chosen name across a restart", async () => {
  const team = { vaultId: "team", name: "Shared Desk" };
  const f = await worker({}, { "/v1/vaults": [team] });
  await f.message({ type: "enable", vaultId: "team", daemonToken: "sample" });
  await f.message({ type: "pause", paused: true });
  const g = await worker(f.stored);
  assert.deepEqual((await g.message({ type: "status" })).vaults, [team]);
  assert.deepEqual([g.requests, g.sockets, g.calls], [[], [], []]);
  assert.doesNotMatch(JSON.stringify(g.stored), /Shared Desk/);
});

test("a paused switch that updates a name preserves the saved site version", async () => {
  const vaults = [{ vaultId: "personal", name: "New Name" }, { vaultId: "team", name: "Shared Desk" }];
  const f = await worker(enabled(), { "/v1/vaults": vaults });
  const cookie = { name: "sid", domain: "fixture.invalid", value: "base", session: true };
  f.cookies.push(cookie);
  const socket = await connect(f);
  const { requestId } = socket.sent.find((m) => m.tag === "SiteBundlePush");
  await socket.receive({
    tag: "SiteBundleApplied", vaultId: "personal", siteKey: "fixture.invalid", epoch: 7, nodeId: "peer", requestId,
  });
  await f.message({ type: "pause", paused: true });
  for (const vaultId of ["team", "personal"]) {
    const switched = await f.message({ type: "enable", vaultId });
    assert.equal(switched.paused, true);
    assert.equal(switched.vaultId, vaultId);
  }
  const g = await worker(f.stored);
  assert.deepEqual((await g.message({ type: "status" })).vaults, [vaults[0]]);
  g.cookies.push({ ...cookie, value: "edit" });
  await g.message({ type: "pause", paused: false });
  const next = await connect(g);
  const push = next.sent.find((m) => m.tag === "SiteBundlePush");
  assert.equal(push.baseEpoch, 7);
  assert.equal(push.baseNodeId, "peer");
});
