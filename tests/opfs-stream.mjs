import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { answerOffer, connect, enabled, worker } from "./worker-fixture.mjs";

const origin = "https://fixture.invalid";
const tab = { id: 6, active: true, url: origin + "/" };
const sender = { tab, url: tab.url, frameId: 0, documentId: "first" };
const MiB = 1024 * 1024;
const large = { size: 5 * MiB + 17, lastModified: 10, fill: 57 };
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function attach(f, files) {
  const handle = (spec) => ({
    kind: "file",
    getFile: async () => ({
      size: spec.size,
      lastModified: spec.lastModified,
      slice(start, end) {
        assert.ok(end - start <= MiB);
        return new Blob([Buffer.alloc(end - start, spec.fill)]);
      },
    }),
  });
  const directory = {
    async *entries() {
      for (const [path, spec] of files) yield [path, handle(spec)];
    },
    getFileHandle: async (path) => handle(files.get(path)),
  };
  const page = vm.createContext({
    indexedDB: { databases: async () => [] }, setTimeout, clearTimeout,
    window: { localStorage: { length: 0 } },
    location: { origin },
    navigator: { storage: { getDirectory: async () => directory } },
    btoa, Blob, crypto,
  });
  f.tabs.push(tab);
  f.chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.equal(target.tabId, tab.id);
    if (target.documentIds) assert.deepEqual([...target.documentIds], ["first"]);
    const result = await vm.runInContext("(" + func.toString() + ")", page)(...args);
    return [{ documentId: "first", result: structuredClone(result) }];
  };
}

function companion() {
  let offset, hasher;
  const chunks = [];
  const routes = {
    "/v1/opfs/chunk": (url, { body, method }) => {
      const q = new URL(url).searchParams;
      assert.equal(method, "PUT");
      assert.equal(q.get("vaultId"), "personal");
      assert.equal(q.get("origin"), origin);
      assert.ok(body.byteLength <= MiB);
      if (q.get("offset") === "0") {
        offset = 0;
        hasher = createHash("sha256");
      }
      assert.equal(+q.get("offset"), offset);
      hasher.update(body);
      chunks.push([q.get("path"), offset, body.byteLength]);
      offset += body.byteLength;
      const complete = offset === +q.get("total");
      return Response.json({ origin, path: q.get("path"), size: offset, complete,
        rootHash: complete ? hasher.digest("hex") : undefined });
    },
  };
  return { chunks, routes };
}

test("an acknowledged site streams only changed files, including after worker restart", async () => {
  const { chunks, routes } = companion();
  const files = new Map([["big", { ...large }], ["empty", { size: 0, lastModified: 9 }]]);
  const f = await worker(enabled(), routes);
  const s = await connect(f);
  attach(f, files);
  assert.equal((await f.message({ type: "sync" })).error, "");
  const push = s.sent.find((m) => m.tag === "SiteBundlePush");
  assert.equal(chunks.length, 7);
  assert.equal(push.origins[0].opfsComplete, undefined);
  assert.equal(push.origins[0].opfsFileCount, 2);
  assert.deepEqual(push.origins[0].opfs, []);
  assert.equal(push.origins[0].opfsPending, undefined);
  assert.equal(push.opfsManifests[0].rootHash, hash(Buffer.alloc(large.size, large.fill)));
  assert.equal(push.opfsManifests[1].rootHash, hash(Buffer.alloc(0)));
  assert.ok(JSON.stringify(push).length < 1024);
  await s.receive({ tag: "SiteBundleApplied", siteKey: push.siteKey, vaultId: "personal",
    requestId: push.requestId, epoch: 1, nodeId: "self", applied: true });
  const next = await worker(f.stored, routes);
  attach(next, files);
  const socket = await connect(next);
  await next.message({ type: "sync" });
  assert.equal(chunks.length, 7);
  assert.equal(socket.sent.some((m) => m.tag === "SiteBundlePush"), false);
  files.set("empty", { size: 3, lastModified: 44, fill: 7 });
  await next.message({ type: "sync" });
  assert.deepEqual(chunks.slice(7), [["empty", 0, 3]]);
  assert.equal(socket.sent.find((m) => m.tag === "SiteBundlePush").opfsManifests.length, 2);
});

test("a file changing mid-transfer cannot publish a partial snapshot", async () => {
  const { routes } = companion();
  const file = { ...large };
  const upload = routes["/v1/opfs/chunk"];
  routes["/v1/opfs/chunk"] = (...args) => {
    file.lastModified++;
    return upload(...args);
  };
  const f = await worker(enabled(), routes);
  const s = await connect(f);
  attach(f, new Map([["changing", file]]));
  const result = await f.message({ type: "sync" });
  assert.equal(result.error, "");
  assert.equal(result.captureWarnings[0].code, "OPFS_CHANGED");
  assert.match(result.captureWarnings[0].reason, /changed/i);
  assert.equal(s.sent.some((m) => m.tag === "SiteBundlePush"), false);
});

const update = {
  tag: "SiteBundleUpdate", vaultId: "personal", siteKey: "fixture.invalid", nodeId: "peer", epoch: 1,
  cookies: [], origins: [{ origin, opfs: [], opfsFileCount: 1 }],
  opfsManifests: [{ origin, path: "remote", rootHash: "b".repeat(64), size: MiB + 3, lastModified: 1 }],
};

function onRestore(f, apply) {
  const capture = f.chrome.scripting.executeScript;
  f.chrome.scripting.executeScript = async (request) => {
    if (!request.files) return capture(request);
    assert.equal(request.target.documentIds[0], sender.documentId);
    const data = await f.message({ type: "getHydrationData", origin }, sender);
    assert.equal(data.ok, true);
    const send = (msg, from = sender) => f.message({ origin, restoreId: data.restoreId, ...msg }, from);
    const result = await apply(data, send);
    return [{ result }];
  };
}

test("only the active document can stream the selected file and wrong ranges are refused", async () => {
  const seen = [];
  const f = await worker(enabled(), {
    "/v1/opfs/file": (url) => {
      const params = new URL(url).searchParams;
      assert.equal(params.get("rootHash"), update.opfsManifests[0].rootHash);
      assert.equal(params.get("vaultId"), "personal");
      const start = +params.get("offset");
      const length = +params.get("length");
      seen.push([start, length]);
      return new Response(Buffer.alloc(length, 42), {
        status: 206, headers: { "Content-Range": "bytes 0-" + (length - 1) + "/" + (MiB + 3) },
      });
    },
  });
  const s = await connect(f);
  attach(f, new Map());
  await s.receive(update);
  onRestore(f, async (data, send) => {
    const request = { type: "readRestoreChunk", path: "remote", original: false, offset: 0 };
    assert.equal((await send(request, { ...sender, documentId: "another" })).ok, false);
    assert.equal((await send({ ...request, path: "unknown" })).ok, false);
    assert.equal((await send({ ...request, offset: -1 })).ok, false);
    const first = await send(request);
    assert.ok(Buffer.from(first.b64, "base64").equals(Buffer.alloc(MiB, 42)));
    const bad = await send({ ...request, offset: MiB });
    assert.match(bad.error, /range/);
    return send({ type: "hydrationComplete", ok: false, rolledBack: true, error: bad.error });
  });
  assert.match((await f.message({ type: "applyPendingOrigin", origin })).error, /range/);
  assert.deepEqual(seen, [[0, MiB], [MiB, 3]]);
});

test("encrypted file backups survive interruption and restart and are removed after recovery", async () => {
  const f = await worker(enabled(), companion().routes);
  const s = await connect(f);
  const original = { size: MiB + 11, fill: 9, lastModified: 10 };
  attach(f, new Map([["local-draft", original]]));
  await s.receive(update);
  const request = { type: "readRestoreChunk", path: "local-draft", offset: 0 };
  onRestore(f, async (data, send) => {
    assert.equal(data.originalOpfs[0].size, original.size);
    assert.equal(data.originalOpfs[0].b64, undefined);
    const first = await send({ ...request, original: true });
    assert.ok(Buffer.from(first.b64, "base64").equals(Buffer.alloc(MiB, 9)));
    throw Error("Document closed");
  });
  const apply = { type: "applyPendingOrigin", origin };
  // sq keeps this device's own files first.
  const applied = f.message(apply);
  for (let i = 0; i < 500 && !s.sent.some((m) => m.tag === "SiteBundlePush"); i++) await sleep(10);
  await answerOffer(s);
  // They came from this device, so replacing them takes a second click.
  assert.match((await applied).error, /changed here.*Restore again/);
  assert.equal(Object.keys(f.stored).some((k) => k.startsWith("recovery:")), false);
  assert.match((await f.message(apply)).error, /Site restore interrupted.*document closed/);
  const keys = () => Object.keys(f.stored).filter((k) => k.startsWith("opfs:"));
  assert.equal(keys().length, 2);
  assert.doesNotMatch(JSON.stringify(f.stored), /local-draft|CQkJCQkJCQkJ/);
  const abandoned = keys()[0] + "-abandoned";
  f.stored[abandoned] = f.stored[keys()[0]];
  const next = await worker(f.stored);
  assert.equal(f.stored[abandoned], undefined);
  await connect(next);
  attach(next, new Map([["partial", { size: 4, fill: 3, lastModified: 11 }]]));
  onRestore(next, async (data, send) => {
    assert.equal(data.opfs[0].path, "local-draft");
    assert.equal(data.originalOpfs[0].path, "partial");
    const end = await send({ ...request, offset: MiB, original: false });
    assert.ok(Buffer.from(end.b64, "base64").equals(Buffer.alloc(11, 9)));
    return send({ type: "hydrationComplete", ok: true });
  });
  assert.equal((await next.message(apply)).ok, true);
  assert.deepEqual(keys(), []);
  assert.equal(f.stored["recovery:personal"], undefined);
});

test("an edit during the first upload retries just the changed file", async () => {
  const { routes, chunks } = companion();
  const file = { size: 8, fill: 1, lastModified: 9 };
  const upload = routes["/v1/opfs/chunk"];
  routes["/v1/opfs/chunk"] = (...args) => {
    if (chunks.length === 6) {
      file.fill = 2;
      file.lastModified++;
    }
    return upload(...args);
  };
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  attach(f, new Map([["big", large], ["edited", file]]));
  assert.equal((await f.message({ type: "sync" })).error, "");
  assert.equal(socket.sent.some((m) => m.tag === "SiteBundlePush"), false);
  await f.tick(500);
  const pushes = socket.sent.filter((m) => m.tag === "SiteBundlePush");
  assert.equal(pushes.length, 1);
  assert.equal(chunks.length, 8);
  assert.equal(pushes[0].opfsManifests[1].rootHash, hash(Buffer.alloc(8, 2)));
});

test("a restored file's local timestamp never causes an upload back to the companion", async () => {
  const { routes, chunks } = companion();
  const f = await worker(enabled(), routes);
  const socket = await connect(f);
  const files = new Map();
  attach(f, files);
  await socket.receive(update);
  onRestore(f, async (data, send) => {
    const remote = data.opfs[0];
    files.set(remote.path, { size: remote.size, lastModified: 99, fill: 42 });
    return send({ type: "hydrationComplete", ok: true, written: [[remote.path, 99]] });
  });
  assert.equal((await f.message({ type: "applyPendingOrigin", origin })).ok, true);
  assert.equal((await f.message({ type: "sync" })).error, "");
  assert.deepEqual(chunks, []);
  assert.equal(socket.sent.some((m) => m.tag === "SiteBundlePush"), false);
});

test("an origin with a missing streamed file cannot trigger deletion", async () => {
  const f = await worker(enabled());
  const socket = await connect(f);
  attach(f, new Map());
  await socket.receive({ ...update, opfsManifests: [] });
  f.chrome.scripting.executeScript = () => assert.fail("Incomplete file list reached the tab");
  const result = await f.message({ type: "applyPendingOrigin", origin });
  assert.match(result.error, /snapshot is incomplete/);
});
