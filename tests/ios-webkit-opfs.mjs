import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { webkit } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const bridgePath = path.join(repoRoot, "browser/ios/App/SiteStorageBridge.swift");

const MiB = 1024 * 1024;

function extractHydrateFunctionBody() {
  const swift = fs.readFileSync(bridgePath, "utf8");
  const startMarker = 'static let hydrateFunctionBody = #"""\n';
  const startIdx = swift.indexOf(startMarker);
  assert.notEqual(startIdx, -1, "Could not find hydrateFunctionBody start marker");
  const bodyStart = startIdx + startMarker.length;
  const endMarker = '\n    """#';
  const endIdx = swift.indexOf(endMarker, bodyStart);
  assert.notEqual(endIdx, -1, "Could not find hydrateFunctionBody end marker");
  return swift.slice(bodyStart, endIdx);
}

const hydrateBody = extractHydrateFunctionBody();

async function withOriginPage(t, origin, headers = {}) {
  // WebKit only provides OPFS in a persistent context. Playwright deletes the temp profile on close.
  const context = await webkit.launchPersistentContext("");
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route(`${origin}/**`, (route) =>
    route.fulfill({
      body: "<!doctype html><title>iOS OPFS Test</title>",
      contentType: "text/html",
      headers,
    })
  );
  await page.goto(`${origin}/`);
  return page;
}

// Helper injected inside page.evaluate to run SiteStorageBridge.hydrateFunctionBody with a mock WKScriptMessageHandler.
const harnessSource = `
(function makeHarness({ hydrateBody, disableCreateWritable }) {
  if (disableCreateWritable) {
    delete FileSystemFileHandle.prototype.createWritable;
  }

  const telemetry = {
    workersCreated: 0,
    workersTerminated: 0,
    blobUrlsCreated: [],
    blobUrlsRevoked: [],
    transferableWrites: 0,
  };

  const OrigWorker = globalThis.Worker;
  globalThis.Worker = class TrackedWorker extends OrigWorker {
    constructor(url, options) {
      telemetry.workersCreated++;
      super(url, options);
      const origPost = this.postMessage.bind(this);
      this.postMessage = (msg, transfer) => {
        if (msg && msg.cmd === "writeChunk" && Array.isArray(transfer) && transfer.some((x) => x instanceof ArrayBuffer)) {
          telemetry.transferableWrites++;
        }
        return origPost(msg, transfer);
      };
      const origTerm = this.terminate.bind(this);
      this.terminate = () => {
        telemetry.workersTerminated++;
        return origTerm();
      };
    }
  };

  const origCreateObj = URL.createObjectURL.bind(URL);
  const origRevokeObj = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const u = origCreateObj(blob);
    telemetry.blobUrlsCreated.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    telemetry.blobUrlsRevoked.push(u);
    return origRevokeObj(u);
  };

  const MiB = 1024 * 1024;
  function bytesToB64(bytes) {
    let raw = "";
    for (let i = 0; i < bytes.length; i += 32768) {
      raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return btoa(raw);
  }
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function makePattern(size, seed) {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = (i * 31 + (i >> 16) + seed) & 255;
    return out;
  }
  async function seedFileViaWorker(filePath, data) {
    const parts = filePath.split("/");
    const code = \`
      self.onmessage = async (e) => {
        try {
          let dir = await navigator.storage.getDirectory();
          for (let i = 0; i < e.data.parts.length - 1; i++) {
            dir = await dir.getDirectoryHandle(e.data.parts[i], { create: true });
          }
          const fh = await dir.getFileHandle(e.data.parts.at(-1), { create: true });
          const access = await fh.createSyncAccessHandle();
          try {
            access.truncate(0);
            const view = new Uint8Array(e.data.buf);
            if (view.byteLength > 0) access.write(view, { at: 0 });
            access.flush();
          } finally {
            access.close();
          }
          self.postMessage({ ok: true });
        } catch (err) {
          self.postMessage({ ok: false, error: String(err) });
        }
      };
    \`;
    const url = origCreateObj(new Blob([code], { type: "text/javascript" }));
    const w = new OrigWorker(url);
    const copy = new Uint8Array(data).buffer;
    try {
      const reply = await new Promise((resolve, reject) => {
        w.onmessage = (ev) => resolve(ev.data);
        w.onerror = () => reject(Error("seed worker error"));
        w.postMessage({ parts, buf: copy }, [copy]);
      });
      if (!reply.ok) throw Error(reply.error);
    } finally {
      w.terminate();
      origRevokeObj(url);
    }
  }
  async function readAllFiles() {
    const root = await navigator.storage.getDirectory();
    const out = {};
    async function walk(dir, prefix) {
      for await (const [name, handle] of dir.entries()) {
        const p = prefix + name;
        if (handle.kind === "directory") {
          await walk(handle, p + "/");
        } else {
          const f = await handle.getFile();
          const bytes = new Uint8Array(await f.arrayBuffer());
          out[p] = { size: f.size, lastModified: f.lastModified, bytes };
        }
      }
    }
    await walk(root, "");
    return out;
  }
  async function runHydrate(payload, incomingFiles, { previousFiles = [], failOnLoad } = {}) {
    const staged = new Map();
    let seq = 0;
    const handlerName = "sqTestHandler";
    globalThis.webkit = {
      messageHandlers: {
        [handlerName]: {
          postMessage: async (msg) => {
            if (typeof msg.save === "string") {
              const id = "save-" + (++seq);
              staged.set(id, msg.save);
              return id;
            }
            if (typeof msg.load === "string") {
              if (failOnLoad && failOnLoad(msg.load)) {
                throw Error("Injected chunk load failure");
              }
              const val = staged.get(msg.load);
              if (val === undefined) throw Error("Missing staged chunk " + msg.load);
              return val;
            }
            if (typeof msg.path === "string" && typeof msg.offset === "number") {
              const data = incomingFiles.get(msg.path);
              if (!data) throw Error("Unknown incoming file " + msg.path);
              const slice = data.subarray(msg.offset, msg.offset + MiB);
              const id = "chunk-" + msg.path + "-" + msg.offset + "-" + (++seq);
              staged.set(id, bytesToB64(slice));
              return id;
            }
            throw Error("Unexpected message");
          },
        },
      },
    };
    const fn = new Function(
      "payloadJson",
      "restoreHandler",
      "previousFiles",
      "return (async () => {\\n" + hydrateBody + "\\n})();"
    );
    const raw = await fn(JSON.stringify(payload), handlerName, previousFiles);
    return JSON.parse(raw);
  }
  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return { telemetry, makePattern, seedFileViaWorker, readAllFiles, runHydrate, bytesEqual, MiB };
})
`;

test("iOS WebKit worker OPFS hydration writes multi-chunk nested, 0-byte, and shrunk files byte-for-byte with zero leaked handles", async (t) => {
  const origin = "https://ios-opfs-write.invalid";
  const page = await withOriginPage(t, origin);

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: true });
      const hasCreateWritable = typeof FileSystemFileHandle.prototype.createWritable;

      // Seed existing files: a large file to be shrunk (testing truncate(0)) and an obsolete file to be removed.
      const oldShrink = h.makePattern(Math.floor(1.5 * h.MiB) + 77, 11);
      const oldObsolete = h.makePattern(31, 13);
      await h.seedFileViaWorker("shrink.bin", oldShrink);
      await h.seedFileViaWorker("obsolete.bin", oldObsolete);

      // Incoming files: > 2.5 MiB nested multi-chunk, 0-byte file, and shrunk overwrite.
      const multiData = h.makePattern(Math.floor(2.5 * h.MiB) + 37, 29);
      const emptyData = new Uint8Array(0);
      const shrunkData = h.makePattern(43, 47);

      const incoming = new Map([
        ["a/b/multi.bin", multiData],
        ["empty.bin", emptyData],
        ["shrink.bin", shrunkData],
      ]);

      const payload = {
        origin,
        localStorage: { hydrated: "yes" },
        opfsComplete: true,
        opfs: [...incoming].map(([filePath, data]) => ({
          origin,
          path: filePath,
          size: data.length,
          lastModified: 1,
          rootHash: "a".repeat(64),
        })),
      };

      const res1 = await h.runHydrate(payload, incoming);
      const files1 = await h.readAllFiles();
      const firstTelemetry = {
        workersCreated: h.telemetry.workersCreated,
        workersTerminated: h.telemetry.workersTerminated,
        blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
        blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        transferableWrites: h.telemetry.transferableWrites,
      };

      const checks1 = {
        paths: Object.keys(files1).sort(),
        multiExact: h.bytesEqual(files1["a/b/multi.bin"].bytes, multiData),
        emptyExact: files1["empty.bin"].size === 0,
        shrinkExact: h.bytesEqual(files1["shrink.bin"].bytes, shrunkData),
        ls: localStorage.getItem("hydrated"),
      };

      // Immediately perform a second hydration overwriting a/b/multi.bin and adding followup.bin
      // to prove zero leaked exclusive SyncAccessHandles!
      const multiData2 = h.makePattern(1024, 91);
      const followupData = h.makePattern(h.MiB + 5, 97);
      const incoming2 = new Map([
        ["a/b/multi.bin", multiData2],
        ["empty.bin", emptyData],
        ["shrink.bin", shrunkData],
        ["followup.bin", followupData],
      ]);
      const payload2 = {
        origin,
        localStorage: { hydrated: "second" },
        opfsComplete: true,
        opfs: [...incoming2].map(([filePath, data]) => ({
          origin,
          path: filePath,
          size: data.length,
          lastModified: 2,
          rootHash: "b".repeat(64),
        })),
      };
      const res2 = await h.runHydrate(payload2, incoming2);
      const files2 = await h.readAllFiles();
      const checks2 = {
        paths: Object.keys(files2).sort(),
        multiShrunkExact: h.bytesEqual(files2["a/b/multi.bin"].bytes, multiData2),
        followupExact: h.bytesEqual(files2["followup.bin"].bytes, followupData),
        ls: localStorage.getItem("hydrated"),
      };

      return {
        hasCreateWritable,
        res1,
        res2,
        firstTelemetry,
        finalTelemetry: {
          workersCreated: h.telemetry.workersCreated,
          workersTerminated: h.telemetry.workersTerminated,
          blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
          blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        },
        checks1,
        checks2,
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.hasCreateWritable, "undefined");
  assert.equal(summary.res1.ok, true, `Hydrate 1 failed: ${summary.res1.error}`);
  assert.equal(summary.res1.changed, true);
  assert.deepEqual(summary.checks1, {
    paths: ["a/b/multi.bin", "empty.bin", "shrink.bin"],
    multiExact: true,
    emptyExact: true,
    shrinkExact: true,
    ls: "yes",
  });
  // Exactly 1 worker spawned, 1 terminated, 1 blob URL created and revoked, and transferable ArrayBuffers used (3 chunks for 2.5 MiB + 1 chunk for shrink.bin = 4).
  assert.equal(summary.firstTelemetry.workersCreated, 1);
  assert.equal(summary.firstTelemetry.workersTerminated, 1);
  assert.equal(summary.firstTelemetry.blobUrlsCreated, 1);
  assert.equal(summary.firstTelemetry.blobUrlsRevoked, 1);
  assert.equal(summary.firstTelemetry.transferableWrites, 4);

  // Second hydration succeeded immediately with zero handle lock leaks.
  assert.equal(summary.res2.ok, true, `Hydrate 2 failed: ${summary.res2.error}`);
  assert.deepEqual(summary.checks2, {
    paths: ["a/b/multi.bin", "empty.bin", "followup.bin", "shrink.bin"],
    multiShrunkExact: true,
    followupExact: true,
    ls: "second",
  });
  assert.equal(summary.finalTelemetry.workersCreated, 2);
  assert.equal(summary.finalTelemetry.workersTerminated, 2);
  assert.equal(summary.finalTelemetry.blobUrlsCreated, 2);
  assert.equal(summary.finalTelemetry.blobUrlsRevoked, 2);
});

test("iOS WebKit worker OPFS hydration rolls back overwritten and newly created files on later failure", async (t) => {
  const origin = "https://ios-opfs-rollback.invalid";
  const page = await withOriginPage(t, origin);

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: true });

      const root = await navigator.storage.getDirectory();
      await root.getDirectoryHandle("occupied", { create: true });
      const origShrink = h.makePattern(Math.floor(1.5 * h.MiB) + 55, 7);
      const origObsolete = h.makePattern(64, 19);
      await h.seedFileViaWorker("shrink.bin", origShrink);
      await h.seedFileViaWorker("obsolete.bin", origObsolete);
      localStorage.setItem("k", "before");

      // 1. Directory collision after overwriting shrink.bin and creating a/b/new.bin
      const incoming = new Map([
        ["shrink.bin", h.makePattern(17, 33)],
        ["a/b/new.bin", h.makePattern(h.MiB + 9, 41)],
        ["occupied", h.makePattern(5, 51)],
      ]);
      const payload = {
        origin,
        localStorage: { k: "mutated" },
        opfsComplete: true,
        opfs: [...incoming].map(([filePath, data]) => ({
          origin,
          path: filePath,
          size: data.length,
          lastModified: 1,
          rootHash: "c".repeat(64),
        })),
      };

      const res1 = await h.runHydrate(payload, incoming);
      const afterCollision = await h.readAllFiles();
      const lsAfterCollision = localStorage.getItem("k");
      const topEntriesAfterCollision = [];
      for await (const [name] of root.entries()) topEntriesAfterCollision.push(name);

      // 2. Mid-chunk failure while overwriting shrink.bin in-place (after truncate(0) + chunk 0!)
      const incoming2 = new Map([["shrink.bin", h.makePattern(Math.floor(2.2 * h.MiB) + 13, 61)]]);
      const payload2 = {
        origin,
        localStorage: { k: "mutated-2" },
        opfsComplete: true,
        opfs: [
          {
            origin,
            path: "shrink.bin",
            size: incoming2.get("shrink.bin").length,
            lastModified: 2,
            rootHash: "d".repeat(64),
          },
        ],
      };
      const res2 = await h.runHydrate(payload2, incoming2, {
        failOnLoad: (id) => id.includes("chunk-shrink.bin-" + h.MiB + "-"),
      });
      const afterMidChunk = await h.readAllFiles();
      const lsAfterMidChunk = localStorage.getItem("k");

      // 3. Verify subsequent clean write works immediately (no locked handles left behind!)
      const finalData = h.makePattern(99, 73);
      const res3 = await h.runHydrate(
        {
          origin,
          localStorage: { k: "after-recovery" },
          opfsComplete: true,
          opfs: [
            {
              origin,
              path: "shrink.bin",
              size: finalData.length,
              lastModified: 3,
              rootHash: "e".repeat(64),
            },
          ],
        },
        new Map([["shrink.bin", finalData]])
      );
      const afterRecovery = await h.readAllFiles();
      const lsAfterRecovery = localStorage.getItem("k");

      return {
        res1,
        collisionChecks: {
          topEntries: topEntriesAfterCollision.sort(),
          shrinkRestored: h.bytesEqual(afterCollision["shrink.bin"].bytes, origShrink),
          obsoleteRestored: h.bytesEqual(afterCollision["obsolete.bin"].bytes, origObsolete),
          ls: lsAfterCollision,
        },
        res2,
        midChunkChecks: {
          shrinkRestored: h.bytesEqual(afterMidChunk["shrink.bin"].bytes, origShrink),
          obsoleteRestored: h.bytesEqual(afterMidChunk["obsolete.bin"].bytes, origObsolete),
          ls: lsAfterMidChunk,
        },
        res3,
        recoveryChecks: {
          shrinkUpdated: h.bytesEqual(afterRecovery["shrink.bin"].bytes, finalData),
          ls: lsAfterRecovery,
        },
        telemetry: {
          workersCreated: h.telemetry.workersCreated,
          workersTerminated: h.telemetry.workersTerminated,
          blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
          blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        },
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.res1.ok, false);
  assert.deepEqual(summary.collisionChecks, {
    topEntries: ["obsolete.bin", "occupied", "shrink.bin"],
    shrinkRestored: true,
    obsoleteRestored: true,
    ls: "before",
  });

  assert.equal(summary.res2.ok, false);
  assert.match(summary.res2.error, /Injected chunk load failure/);
  assert.deepEqual(summary.midChunkChecks, {
    shrinkRestored: true,
    obsoleteRestored: true,
    ls: "before",
  });

  assert.equal(summary.res3.ok, true, `Recovery hydrate failed: ${summary.res3.error}`);
  assert.deepEqual(summary.recoveryChecks, {
    shrinkUpdated: true,
    ls: "after-recovery",
  });
  assert.equal(summary.telemetry.workersCreated, summary.telemetry.workersTerminated);
  assert.equal(summary.telemetry.blobUrlsCreated, summary.telemetry.blobUrlsRevoked);
});

test("iOS WebKit worker fails cleanly without hanging when page CSP blocks blob: workers", async (t) => {
  const origin = "https://ios-opfs-csp.invalid";
  const page = await withOriginPage(t, origin, {
    "Content-Security-Policy": "default-src 'self'; worker-src 'none'",
  });

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: true });
      localStorage.setItem("keep", "intact");
      const incoming = new Map([["file.bin", h.makePattern(16, 1)]]);
      const payload = {
        origin,
        localStorage: { keep: "changed" },
        opfsComplete: true,
        opfs: [
          {
            origin,
            path: "file.bin",
            size: 16,
            lastModified: 1,
            rootHash: "f".repeat(64),
          },
        ],
      };
      const started = performance.now();
      const res = await h.runHydrate(payload, incoming);
      const elapsedMs = performance.now() - started;
      return {
        res,
        elapsedMs,
        ls: localStorage.getItem("keep"),
        telemetry: {
          workersCreated: h.telemetry.workersCreated,
          workersTerminated: h.telemetry.workersTerminated,
          blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
          blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        },
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.res.ok, false);
  assert.match(summary.res.error, /blocked by page policy/i);
  assert.ok(summary.elapsedMs < 4000, `Expected fast CSP error, took ${summary.elapsedMs}ms`);
  assert.equal(summary.ls, "intact");
  assert.equal(summary.telemetry.workersCreated, summary.telemetry.workersTerminated);
  assert.equal(summary.telemetry.blobUrlsCreated, summary.telemetry.blobUrlsRevoked);
});

test("createWritable fast path and empty OPFS hydration spawn zero workers", async (t) => {
  const origin = "https://ios-opfs-fastpath.invalid";
  const page = await withOriginPage(t, origin);

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: false });
      const data = h.makePattern(128, 5);
      const resFast = await h.runHydrate(
        {
          origin,
          localStorage: { mode: "fast" },
          opfsComplete: true,
          opfs: [
            {
              origin,
              path: "fast.bin",
              size: data.length,
              lastModified: 1,
              rootHash: "1".repeat(64),
            },
          ],
        },
        new Map([["fast.bin", data]])
      );
      const files = await h.readAllFiles();
      const fastWorkers = h.telemetry.workersCreated;

      // Also verify empty OPFS with createWritable disabled spawns zero workers
      delete FileSystemFileHandle.prototype.createWritable;
      const root = await navigator.storage.getDirectory();
      await root.removeEntry("fast.bin");
      const resEmpty = await h.runHydrate(
        {
          origin,
          localStorage: { mode: "empty" },
          opfsComplete: true,
          opfs: [],
        },
        new Map()
      );
      return {
        resFast,
        fastExact: h.bytesEqual(files["fast.bin"].bytes, data),
        fastWorkers,
        resEmpty,
        totalWorkers: h.telemetry.workersCreated,
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.resFast.ok, true);
  assert.equal(summary.fastExact, true);
  assert.equal(summary.fastWorkers, 0);
  assert.equal(summary.resEmpty.ok, true);
  assert.equal(summary.totalWorkers, 0);
});

test("iOS WebKit worker OPFS hydration rolls back a removed file if a subsequent removal fails", async (t) => {
  const origin = "https://ios-opfs-remove-rollback.invalid";
  const page = await withOriginPage(t, origin);

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: true });
      const dataA = h.makePattern(Math.floor(1.1 * h.MiB) + 7, 83);
      const dataB = h.makePattern(512, 89);
      await h.seedFileViaWorker("nested/a.bin", dataA);
      await h.seedFileViaWorker("nested/b.bin", dataB);

      // Intercept removeEntry on FileSystemDirectoryHandle so the 2nd removal throws after the 1st succeeded!
      const origRemove = FileSystemDirectoryHandle.prototype.removeEntry;
      let removeCount = 0;
      FileSystemDirectoryHandle.prototype.removeEntry = async function (name, opts) {
        removeCount++;
        if (removeCount === 2) throw Error("Simulated remove failure");
        return origRemove.call(this, name, opts);
      };
      let res;
      try {
        res = await h.runHydrate(
          { origin, localStorage: {}, opfsComplete: true, opfs: [] },
          new Map()
        );
      } finally {
        FileSystemDirectoryHandle.prototype.removeEntry = origRemove;
      }

      const files = await h.readAllFiles();
      return {
        res,
        removeCount,
        aRestored: Boolean(files["nested/a.bin"]) && h.bytesEqual(files["nested/a.bin"].bytes, dataA),
        bRestored: Boolean(files["nested/b.bin"]) && h.bytesEqual(files["nested/b.bin"].bytes, dataB),
        telemetry: {
          workersCreated: h.telemetry.workersCreated,
          workersTerminated: h.telemetry.workersTerminated,
          blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
          blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        },
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.res.ok, false);
  assert.match(summary.res.error, /Simulated remove failure/);
  assert.equal(summary.removeCount, 2);
  assert.equal(summary.aRestored, true);
  assert.equal(summary.bRestored, true);
  assert.equal(summary.telemetry.workersCreated, 1);
  assert.equal(summary.telemetry.workersTerminated, 1);
  assert.equal(summary.telemetry.blobUrlsCreated, 1);
  assert.equal(summary.telemetry.blobUrlsRevoked, 1);
});

test("iOS WebKit worker OPFS hydration rolls back promptly (< 5s) when worker crashes mid-write", async (t) => {
  const origin = "https://ios-opfs-worker-crash.invalid";
  const page = await withOriginPage(t, origin);

  const summary = await page.evaluate(
    async ({ hydrateBody, harnessSource, origin }) => {
      const h = eval(harnessSource)({ hydrateBody, disableCreateWritable: true });
      const origVictim = h.makePattern(Math.floor(1.5 * h.MiB) + 37, 43);
      await h.seedFileViaWorker("victim.bin", origVictim);
      localStorage.setItem("k", "before");

      // Crash the first worker on its 2nd writeChunk (after open + truncate(0) + chunk 0 mutated victim.bin).
      const PrevWorker = globalThis.Worker;
      let writeChunksSeen = 0;
      let crashed = false;
      globalThis.Worker = class CrashableWorker extends PrevWorker {
        constructor(url, options) {
          super(url, options);
          const prevPost = this.postMessage.bind(this);
          this.postMessage = (msg, transfer) => {
            if (!crashed && msg && msg.cmd === "writeChunk") {
              writeChunksSeen++;
              if (writeChunksSeen === 2) {
                crashed = true;
                queueMicrotask(() => {
                  const err = new ErrorEvent("error", { message: "Simulated mid-write worker crash" });
                  if (typeof this.onerror === "function") this.onerror(err);
                });
                return;
              }
            }
            return prevPost(msg, transfer);
          };
        }
      };

      const incomingData = h.makePattern(Math.floor(2.2 * h.MiB) + 19, 67);
      const started = performance.now();
      let res;
      try {
        res = await h.runHydrate(
          {
            origin,
            localStorage: { k: "mutated" },
            opfsComplete: true,
            opfs: [
              {
                origin,
                path: "victim.bin",
                size: incomingData.length,
                lastModified: 2,
                rootHash: "a".repeat(64),
              },
            ],
          },
          new Map([["victim.bin", incomingData]])
        );
      } finally {
        globalThis.Worker = PrevWorker;
      }
      const elapsedMs = performance.now() - started;
      const files = await h.readAllFiles();
      return {
        res,
        elapsedMs,
        writeChunksSeen,
        victimRestored: Boolean(files["victim.bin"]) && h.bytesEqual(files["victim.bin"].bytes, origVictim),
        ls: localStorage.getItem("k"),
        telemetry: {
          workersCreated: h.telemetry.workersCreated,
          workersTerminated: h.telemetry.workersTerminated,
          blobUrlsCreated: h.telemetry.blobUrlsCreated.length,
          blobUrlsRevoked: h.telemetry.blobUrlsRevoked.length,
        },
      };
    },
    { hydrateBody, harnessSource, origin }
  );

  assert.equal(summary.res.ok, false);
  assert.match(summary.res.error, /Simulated mid-write worker crash/);
  assert.equal(summary.writeChunksSeen, 2);
  assert.ok(summary.elapsedMs < 5000, `Expected prompt rollback (< 5s), took ${summary.elapsedMs}ms`);
  assert.equal(summary.victimRestored, true);
  assert.equal(summary.ls, "before");
  assert.equal(summary.telemetry.workersCreated, 2);
  assert.equal(summary.telemetry.workersTerminated, 2);
  assert.equal(summary.telemetry.blobUrlsCreated, 2);
  assert.equal(summary.telemetry.blobUrlsRevoked, 2);
});
