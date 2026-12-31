import assert from "node:assert/strict";
import test from "node:test";
import { webkit } from "playwright";
import { load } from "./worker-fixture.mjs";

const MiB = 1024 * 1024;

async function restore(t, scenario) {
  // WebKit only provides OPFS in a persistent context. Playwright removes this profile on close.
  const context = await webkit.launchPersistentContext("");
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route("**/*", (route) => route.fulfill({ body: "<!doctype html>", contentType: "text/html" }));
  await page.goto("https://fixture.invalid/");
  return page.evaluate(async ({ scenario, MiB, hydrate }) => {
    const root = await navigator.storage.getDirectory();
    const bytes = (size, seed) => Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 20) + seed) % 256);
    const originals = new Map([
      ["saved", bytes(MiB + 23, 7)],
      ["obsolete", bytes(13, 9)],
    ]);
    const incoming = new Map([
      ["saved", bytes(2 * MiB + 19, 3)],
      ["nested/empty", new Uint8Array()],
      ["new", bytes(MiB + 42, 5)],
    ]);
    const originalOpfs = [];
    for (const [path, data] of originals) {
      const handle = await root.getFileHandle(path, { create: true });
      const stream = await handle.createWritable();
      await stream.write(data);
      await stream.close();
      const { size, lastModified } = await handle.getFile();
      originalOpfs.push({ path, size, lastModified, backupId: "original" });
    }
    if (scenario === "edited") originalOpfs[0].lastModified--;
    if (scenario === "added") originalOpfs.pop();
    if (scenario === "missing") originalOpfs.push({ ...originalOpfs[0], path: "gone" });
    localStorage.setItem("key", "original");

    const events = [];
    const reports = [];
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = () => { throw Error("Unexpected whole-file read"); };
    const proto = FileSystemWritableFileStream.prototype;
    for (const name of ["write", "close", "abort"]) {
      const method = proto[name];
      proto[name] = function (...args) {
        events.push(name === "write" ? args[0].byteLength : name);
        return method.apply(this, args);
      };
    }
    let cancel;
    window.chrome = {
      runtime: {
        onMessage: { addListener: (fn) => (cancel = fn), removeListener() {} },
        sendMessage: async (msg) => {
          if (msg.type === "getHydrationData") return {
            ok: true,
            restoreId: "r",
            localStorage: { key: "incoming" },
            ...(scenario === "kept" ? { opfsComplete: false, keepFiles: true, opfs: [] } : {
              opfsComplete: true,
              originalOpfs,
              opfs: [...incoming].map(([path, data]) => ({
                path, size: data.length, lastModified: 10,
                ...(scenario === "cancel" ? { backupId: "recovery" } : { rootHash: "root" }),
              })),
            }),
          };
          if (msg.type === "hydrationComplete") reports.push(msg);
          if (msg.type !== "readRestoreChunk") return { ok: true };
          const { path, offset, original } = msg;
          if (msg.restoreId !== "r" || msg.origin !== location.origin || typeof original !== "boolean")
            throw Error("Invalid chunk request");
          events.push([path, offset, original]);
          if (scenario === "failed undo" && path === "obsolete") return { ok: false };
          if (path === "new" && offset === MiB) {
            if (scenario === "cancel") cancel({ type: "cancelRestore", restoreId: "r" });
            if (scenario === "interrupt" || scenario === "failed undo") return { ok: false, error: "Interrupted" };
            if (scenario === "empty") return { ok: true, b64: "" };
            if (scenario === "overrun") return { ok: true, b64: new Uint8Array(43).toBase64() };
          }
          const data = (original ? originals : incoming).get(path);
          return { ok: true, b64: data.subarray(offset, offset + MiB).toBase64() };
        },
      },
    };
    const result = await eval(hydrate);
    File.prototype.arrayBuffer = read;
    const expected = scenario === "success" ? incoming : originals;
    if (scenario === "failed undo") expected.delete("obsolete");
    const paths = [];
    for await (const [name] of root.entries()) paths.push(name);
    for (const [path, data] of expected) {
      const parts = path.split("/");
      const dir = parts.length === 2 ? await root.getDirectoryHandle(parts[0]) : root;
      const file = await (await dir.getFileHandle(parts.at(-1))).getFile();
      const actual = new Uint8Array(await file.arrayBuffer());
      if (actual.length !== data.length || !actual.every((byte, i) => byte === data[i]))
        throw Error("Wrong file contents for " + path);
    }
    return { result, reports, events, paths: paths.sort(), key: localStorage.getItem("key") };
  }, { scenario, MiB, hydrate: load("hydrate.js") });
}

test("OPFS restore writes each chunk before requesting the next and skips reads for empty files", async (t) => {
  const { result, reports, events, paths, key } = await restore(t, "success");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(reports.map((msg) => msg.ok), [true]);
  assert.deepEqual(reports[0].written.map(([path]) => path), ["saved", "nested/empty", "new"]);
  assert.ok(reports[0].written.every(([, time]) => Number.isSafeInteger(time)));
  assert.deepEqual(paths, ["nested", "new", "saved"]);
  assert.equal(key, "incoming");
  assert.deepEqual(events, [
    ["saved", 0, false], MiB, ["saved", MiB, false], MiB, ["saved", 2 * MiB, false], 19, "close",
    "close",
    ["new", 0, false], MiB, ["new", MiB, false], 42, "close",
  ]);
});

for (const scenario of ["interrupt", "cancel", "empty", "overrun"]) {
  test(`OPFS restore aborts the open file and streams originals back on ${scenario}`, async (t) => {
    const { result, reports, events, paths, key } = await restore(t, scenario);
    assert.equal(result.ok, false);
    assert.deepEqual(reports.map((msg) => [msg.ok, msg.rolledBack]), [[false, true]]);
    assert.deepEqual(paths, ["obsolete", "saved"]);
    assert.equal(key, "original");
    assert.deepEqual(events.slice(-12), [
      ["new", 0, false], MiB, ["new", MiB, false], "abort",
      ["saved", 0, true], MiB, ["saved", MiB, true], 23, "close",
      ["obsolete", 0, true], 13, "close",
    ]);
  });
}

test("an interrupted rollback reports recovery needed and removes the empty placeholder", async (t) => {
  const { result, reports, events, paths, key } = await restore(t, "failed undo");
  assert.equal(result.ok, false);
  assert.match(result.error, /Rollback incomplete/);
  assert.deepEqual(reports.map((msg) => [msg.ok, msg.rolledBack]), [[false, false]]);
  assert.deepEqual(events.slice(-2), [["obsolete", 0, true], "abort"]);
  assert.deepEqual(paths, ["saved"]);
  assert.equal(key, "original");
});

for (const scenario of ["edited", "added", "missing"]) {
  test(`OPFS restore stops before changes if a local file was ${scenario} after backup`, async (t) => {
    const { result, events, paths, key } = await restore(t, scenario);
    assert.equal(result.ok, false);
    assert.match(result.error, /changed/i);
    assert.deepEqual(events, []);
    assert.deepEqual(paths, ["obsolete", "saved"]);
    assert.equal(key, "original");
  });
}

test("a restore that keeps this browser's files applies the rest without touching them", async (t) => {
  const { result, reports, events, paths, key } = await restore(t, "kept");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(reports.map((msg) => msg.ok), [true]);
  assert.deepEqual(events, []);
  assert.deepEqual(paths, ["obsolete", "saved"]);
  assert.equal(key, "incoming");
});
