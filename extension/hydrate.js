"use strict";

(async () => {
  if (window.top !== window) return;
  const origin = location.origin;
  function b64ToBytes(b64) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function decode(val) {
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) {
      const out = new Array(val.length);
      for (let i = 0; i < val.length; i++) out[i] = await decode(val[i]);
      return out;
    }
    const t = val.__sq_t;
    if (t) {
      switch (t) {
        case "undef":
          return undefined;
        case "num":
          if (val.v === "NaN") return NaN;
          if (val.v === "Inf") return Infinity;
          if (val.v === "-Inf") return -Infinity;
          if (val.v === "-0") return -0;
          return Number(val.v);
        case "bigint":
          return BigInt(val.v);
        case "date":
          return new Date(val.v ?? NaN);
        case "regexp":
          return new RegExp(val.source, val.flags);
        case "url":
          return new URL(val.v);
        case "ab":
          return b64ToBytes(val.v).buffer;
        case "ta": {
          const bytes = b64ToBytes(val.v);
          const Ctor = globalThis[val.ctor];
          if (!Ctor?.BYTES_PER_ELEMENT) throw Error("Unknown typed array");
          return new Ctor(bytes.buffer, 0, Math.floor(bytes.byteLength / (Ctor.BYTES_PER_ELEMENT || 1)));
        }
        case "dv":
          return new DataView(b64ToBytes(val.v).buffer);
        case "blob":
          return new Blob([b64ToBytes(val.v)], { type: val.mime || "" });
        case "file":
          return new File([b64ToBytes(val.v)], val.name || "file", {
            type: val.mime || "",
            lastModified: val.lastModified || Date.now(),
          });
        case "map": {
          const m = new Map();
          for (const [k, v] of val.v || []) m.set(await decode(k), await decode(v));
          return m;
        }
        case "set": {
          const s = new Set();
          for (const item of val.v || []) s.add(await decode(item));
          return s;
        }
        case "cryptokey": {
          return crypto.subtle.importKey(
            "jwk",
            val.jwk,
            val.algorithm,
            Boolean(val.extractable),
            val.usages || [],
          );
        }
        case "unserializable":
          throw Error("Incomplete IndexedDB record");
        case "object":
          return Object.fromEntries(await Promise.all(val.v.map(async ([k, v]) => [k, await decode(v)])));
      }
    }
    const obj = Object.create(null);
    for (const [k, v] of Object.entries(val)) {
      obj[k] = await decode(v);
    }
    return obj;
  }

  const request = (type, extra = {}) => chrome.runtime.sendMessage({ type, origin, restoreId, ...extra });
  let restoreId;
  const undo = [];
  const open = [];
  let cancelled = false;
  let activeTransaction;
  function cancel(message) {
    if (message.type !== "cancelRestore" || message.restoreId !== restoreId) return;
    cancelled = true;
    activeTransaction?.abort();
  }
  function check() {
    if (cancelled) throw Error("Restore cancelled");
  }
  async function checkpoint() {
    check();
    if (!(await request("continueRestore"))?.ok) throw Error("Restore cancelled");
    check();
  }

  // Waiting longer than this for other tabs to close a database counts as locked.
  const BLOCKED_MS = 1500;
  // A queued delete can still run after we stop waiting for it. If that happens,
  // the saved recovery copy is the only safe source for the original data.
  let lingering = false;

  function same(a, b) {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  }

  function matches(local, spec) {
    if (local.version !== spec.version || local.stores.length !== spec.stores.length) return false;
    return spec.stores.every((store) => {
      const actual = local.stores.find((s) => s.name === store.name);
      const indexes = store.indexes || [];
      return (
        actual &&
        same(actual.keyPath, store.keyPath) &&
        actual.autoIncrement === !!store.autoIncrement &&
        actual.indexes.length === indexes.length &&
        indexes.every((idx) => {
          const other = actual.indexes.find((i) => i.name === idx.name);
          return (
            other &&
            other.unique === !!idx.unique &&
            other.multiEntry === !!idx.multiEntry &&
            same(other.keyPath, idx.keyPath)
          );
        })
      );
    });
  }

  // Open a database at its current version, so the open can never change it.
  function openExisting(name, version) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name, version);
      let failed = false;
      req.onblocked = () => {
        failed = true;
        reject(Error("IndexedDB locked"));
      };
      req.onerror = () => reject(req.error);
      req.onupgradeneeded = () => {
        failed = true;
        reject(Error("Local databases changed during restore"));
        req.transaction.abort();
      };
      req.onsuccess = () => {
        const db = req.result;
        if (failed) return db.close();
        open.push(db);
        resolve(db);
      };
    });
  }

  // The complete schema and records of an open database.
  function snapshot(db) {
    const names = [...db.objectStoreNames];
    const backup = { name: db.name, version: db.version, stores: [] };
    if (!names.length) return Promise.resolve(backup);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, "readonly");
      tx.oncomplete = () => resolve(backup);
      tx.onabort = () => reject(tx.error || Error("IndexedDB aborted"));
      for (const name of names) {
        const os = tx.objectStore(name);
        const store = {
          name,
          keyPath: os.keyPath,
          autoIncrement: os.autoIncrement,
          indexes: [...os.indexNames].map((indexName) => {
            const index = os.index(indexName);
            return { name: indexName, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
          }),
          records: [],
        };
        backup.stores.push(store);
        os.openCursor().onsuccess = (event) => {
          const cursor = event.target.result;
          if (!cursor) return;
          store.records.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        };
      }
    });
  }

  // Create a missing database with its schema and records in one upgrade
  // transaction. Any failure aborts it and leaves no new database behind.
  // A rollback runs after cancellation, so only a restore step can be cancelled.
  function build(spec, rollback = false) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(spec.name, spec.version);
      let failed;
      req.onblocked = () => {
        failed ||= Error("IndexedDB locked");
        reject(failed);
      };
      req.onerror = () => reject(failed || req.error);
      req.onupgradeneeded = (event) => {
        const tx = req.transaction;
        const stop = cancelled && !rollback;
        tx.onabort = () => {
          if (!rollback) activeTransaction = null;
          failed ||= tx.error || Error(cancelled && !rollback ? "Restore cancelled" : "IndexedDB aborted");
        };
        if (failed || stop || event.oldVersion) {
          failed ||= Error(stop ? "Restore cancelled" : "IndexedDB appeared during restore");
          tx.abort();
          return;
        }
        if (!rollback) activeTransaction = tx;
        try {
          for (const store of spec.stores) {
            const os = req.result.createObjectStore(store.name, {
              keyPath: store.keyPath ?? null,
              autoIncrement: !!store.autoIncrement,
            });
            for (const index of store.indexes || [])
              os.createIndex(index.name, index.keyPath, { unique: !!index.unique, multiEntry: !!index.multiEntry });
            for (const record of store.records) {
              if (os.keyPath === null) os.add(record.value, record.key);
              else os.add(record.value);
            }
          }
        } catch (error) {
          failed = error;
          tx.abort();
        }
      };
      req.onsuccess = () => {
        if (!rollback) activeTransaction = null;
        req.result.close();
        if (failed) reject(failed);
        else resolve();
      };
    });
  }

  // A delete blocked by another connection stays queued and can run long after
  // we stop waiting, erasing data a rollback kept. First take the database with
  // an upgrade that can always be aborted, then queue the delete right behind it.
  async function drop(name, rollback = false) {
    const info = (await indexedDB.databases()).find((db) => db.name === name);
    if (!info) return;
    await new Promise((resolve, reject) => {
      const req = indexedDB.open(name, info.version + 1);
      let waiting = true;
      let timer;
      const fail = (error) => {
        if (!waiting) return;
        waiting = false;
        clearTimeout(timer);
        reject(error);
      };
      req.onblocked = () => {
        timer ??= setTimeout(() => fail(Error("IndexedDB locked")), BLOCKED_MS);
      };
      req.onerror = () => fail(req.error || Error("IndexedDB unavailable"));
      req.onsuccess = () => {
        req.result.close();
        fail(Error("Local databases changed during restore"));
      };
      req.onupgradeneeded = () => {
        if (!waiting || (cancelled && !rollback)) {
          fail(Error("Restore cancelled"));
          req.transaction.abort();
          return;
        }
        waiting = false;
        clearTimeout(timer);
        const del = indexedDB.deleteDatabase(name);
        let late;
        del.onblocked = () => {
          late ??= setTimeout(() => {
            lingering = true;
            reject(Error("IndexedDB locked"));
          }, BLOCKED_MS);
        };
        del.onsuccess = () => {
          clearTimeout(late);
          resolve();
        };
        del.onerror = () => {
          clearTimeout(late);
          reject(del.error);
        };
        req.transaction.abort();
      };
    });
  }

  function transaction(db, stores, rollback = false) {
    if (!stores.length) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        stores.map((s) => s.name),
        "readwrite",
      );
      if (!rollback) activeTransaction = tx;
      let failed;
      tx.oncomplete = () => {
        activeTransaction = null;
        resolve();
      };
      tx.onabort = () => {
        activeTransaction = null;
        reject(failed || tx.error || Error("IndexedDB aborted"));
      };
      try {
        for (const store of stores) {
          const os = tx.objectStore(store.name);
          os.clear();
          for (const record of store.records) {
            if (os.keyPath === null) os.add(record.value, record.key);
            else os.add(record.value);
          }
        }
      } catch (error) {
        failed = error;
        tx.abort();
      }
    });
  }

  // Every local database is backed up before anything changes. One with the same
  // version and schema keeps its handle and has its records replaced. Others are
  // deleted, then recreated from the incoming copy when it has one.
  async function prepareDatabases(specs) {
    if (!specs) return [];
    if (new Set(specs.map((db) => db.name)).size !== specs.length) throw Error("Duplicate IndexedDB database");
    for (const spec of specs) {
      if (typeof spec.name !== "string" || !Number.isInteger(spec.version) || spec.version < 1)
        throw Error("Invalid IndexedDB database");
      for (const store of spec.stores) {
        store.records = await Promise.all(
          store.records.map(async (record) => ({
            key: await decode(record.key),
            value: await decode(record.value),
          })),
        );
      }
    }
    const catalog = await indexedDB.databases();
    const plans = [];
    for (const info of catalog) {
      if (typeof info.name !== "string") throw Error("Missing database name");
      const spec = specs.find((db) => db.name === info.name);
      const db = await openExisting(info.name, info.version);
      const backup = await snapshot(db);
      if (spec && matches(backup, spec)) {
        plans.push({ db, spec, backup });
        continue;
      }
      // Our own handle must not block the delete.
      db.close();
      plans.unshift({ spec, backup });
    }
    for (const spec of specs) if (!catalog.some((info) => info.name === spec.name)) plans.push({ spec });
    return plans;
  }

  const CHUNK_BYTES = 1024 * 1024;
  const written = [];

  async function writeFile(handle, file, original = false) {
    const stream = await handle.createWritable({ mode: "exclusive" });
    try {
      if (!original) check();
      if (file.bytes) {
        await stream.write(file.bytes);
      } else {
        for (let offset = 0; offset < file.size; ) {
          const chunk = await request("readRestoreChunk", { path: file.path, offset, original });
          if (!original) check();
          if (!chunk?.ok) throw Error(chunk?.error || "Incomplete OPFS file");
          const limit = Math.min(CHUNK_BYTES, file.size - offset);
          if (typeof chunk.b64 !== "string" || chunk.b64.length > 4 * Math.ceil(limit / 3))
            throw Error("Invalid OPFS chunk");
          const bytes = b64ToBytes(chunk.b64);
          if (!bytes.length || bytes.length > limit) throw Error("Invalid OPFS chunk");
          await stream.write(bytes);
          if (!original) check();
          offset += bytes.length;
        }
      }
      if (!original) await checkpoint();
      await stream.close();
    } catch (error) {
      await stream.abort().catch(() => {});
      throw error;
    }
  }

  async function prepareFiles(files, opfsComplete, originalOpfs) {
    if (opfsComplete !== true) throw Error("Site files snapshot is incomplete. Nothing changed.");
    if (!files || (!files.length && !originalOpfs?.length && !navigator.storage?.getDirectory)) return [];
    const root = await navigator.storage.getDirectory();
    const plans = [];
    const incoming = new Set(files.map((f) => f.path));
    if (incoming.size !== files.length) throw Error("Duplicate OPFS file");
    const originals = originalOpfs === undefined ? null : new Map(originalOpfs.map((f) => [f.path, f]));
    if (originals && originals.size !== originalOpfs.length) throw Error("Duplicate OPFS backup");

    // Validate the whole backup before touching any storage, then recheck each
    // path before replacing it. Streaming earlier files can take a while.
    async function verify(handle, saved) {
      const file = await handle.getFile();
      if (!saved?.backupId || saved.size !== file.size || saved.lastModified !== file.lastModified)
        throw Error("Local site files changed during restore");
    }

    async function backup(path, handle) {
      if (!originals) return { bytes: await (await handle.getFile()).arrayBuffer() };
      const saved = originals.get(path);
      await verify(handle, saved);
      originals.delete(path);
      return saved;
    }

    async function createFile(dir, name) {
      if (originals) {
        const existing = await dir.getFileHandle(name).catch((error) => {
          if (error.name !== "NotFoundError") throw error;
        });
        if (existing) throw Error("Local site files changed during restore");
      }
      return dir.getFileHandle(name, { create: true });
    }

    async function snapshotObsolete(dir, prefix) {
      for await (const [name, handle] of dir.entries()) {
        const path = prefix + name;
        if (handle.kind === "directory") {
          await snapshotObsolete(handle, path + "/");
        } else if (!incoming.has(path)) {
          const previous = await backup(path, handle);
          plans.push(async () => {
            if (originals) await verify(handle, previous);
            check();
            await dir.removeEntry(name);
            undo.push(async () => {
              const restored = await createFile(dir, name);
              try {
                await writeFile(restored, previous, true);
              } catch (error) {
                await dir.removeEntry(name);
                throw error;
              }
            });
          });
        }
      }
    }
    await snapshotObsolete(root, "");
    for (const file of files) {
      const parts = file.path.split("/");
      if (parts.some((p) => !p || p === "." || p === "..")) throw Error("Invalid OPFS path");
      const name = parts.pop();
      if (!Number.isSafeInteger(file.size) || file.size < 0) throw Error("Invalid OPFS size");
      let source;
      if (typeof file.b64 === "string") {
        const bytes = b64ToBytes(file.b64);
        if (bytes.length !== file.size) throw Error("Incomplete OPFS file");
        source = { bytes };
      } else {
        if (!file.rootHash && !file.backupId) throw Error("Missing OPFS source");
        source = { path: file.path, size: file.size };
      }
      let previous;
      try {
        let dir = root;
        for (const part of parts) dir = await dir.getDirectoryHandle(part);
        previous = await backup(file.path, await dir.getFileHandle(name));
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
      }
      plans.push(async () => {
        let dir = root;
        for (const part of parts) {
          const parent = dir;
          try {
            dir = await parent.getDirectoryHandle(part);
          } catch (error) {
            if (error.name !== "NotFoundError") throw error;
            check();
            dir = await parent.getDirectoryHandle(part, { create: true });
            undo.push(() => parent.removeEntry(part));
          }
        }
        check();
        const handle = previous ? await dir.getFileHandle(name) : await createFile(dir, name);
        if (!previous) undo.push(() => dir.removeEntry(name));
        else if (originals) await verify(handle, previous);
        await writeFile(handle, source);
        if (previous) undo.push(() => writeFile(handle, previous, true));
        if (file.rootHash) {
          const local = await handle.getFile();
          if (local.size !== file.size) throw Error("Site file changed during restore");
          written.push([file.path, local.lastModified]);
        }
      });
    }
    if (originals?.size) throw Error("Local site files changed during restore");
    return plans;
  }

  function replaceLocal(entries) {
    const wanted = new Map(entries);
    for (const [key, value] of wanted) {
      if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (!wanted.has(key)) localStorage.removeItem(key);
    }
  }

  function readLocal() {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).map((key) => [key, localStorage.getItem(key)]);
  }

  // Saving the time is no sign that someone used the page.
  const isDate = (value) => value === undefined || /^\d{10}$|^\d{13}$|^"?\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)"?$/.test(value);
  function untouched(before, now) {
    const a = new Map(before), b = new Map(now);
    return [...new Set([...a.keys(), ...b.keys()])].every((key) =>
      a.get(key) === b.get(key) || (isDate(a.get(key)) && isDate(b.get(key))));
  }

  // Undo only what this restore wrote. The page can have saved something since.
  function undoLocal(before, wrote) {
    const old = new Map(before), ours = new Map(wrote);
    const keys = [...new Set([...old.keys(), ...ours.keys()])]
      .filter((key) => localStorage.getItem(key) === (ours.get(key) ?? null));
    for (const key of keys) if (!old.has(key)) localStorage.removeItem(key);
    for (const key of keys) if (old.has(key) && localStorage.getItem(key) !== old.get(key)) localStorage.setItem(key, old.get(key));
  }

  chrome.runtime.onMessage?.addListener(cancel);
  try {
    const data = await request("getHydrationData");
    if (!data?.ok) throw Error(data?.error || "Restore unavailable");
    restoreId = data.restoreId;
    const databases = await prepareDatabases(data.indexedDb);
    const files = data.keepFiles ? [] : await prepareFiles(data.opfs, data.opfsComplete, data.originalOpfs);
    await checkpoint();
    // Deleting a database is the step most likely to be locked. Do it first.
    for (const { db, spec, backup } of databases) {
      check();
      if (db) {
        await transaction(db, spec.stores);
        undo.push(() => transaction(db, backup.stores, true));
        continue;
      }
      if (backup) {
        await drop(backup.name);
        undo.push(() => build(backup, true));
        check();
      }
      if (spec) {
        undo.push(() => drop(spec.name, true));
        await build(spec);
      }
    }
    for (const write of files) {
      await checkpoint();
      await write();
    }
    await checkpoint();
    // Last, so that the page is used with it for as short as possible.
    if (data.localStorage) {
      const now = readLocal(), wanted = Object.entries(data.localStorage);
      if (data.originalLocal && !untouched(Object.entries(data.originalLocal), now)) throw Error("Site data changed during restore");
      undo.push(() => undoLocal(now, wanted));
      replaceLocal(wanted);
    }
    if (!(await request("hydrationComplete", { ok: true, written }))?.ok) throw Error("Restore cancelled");
    return { ok: true };
  } catch (error) {
    let failed = false;
    for (const rollback of undo.reverse()) {
      try {
        await rollback();
      } catch {
        failed = true;
      }
    }
    failed ||= lingering;
    const reason = failed ? "Rollback incomplete. Recover the saved original from Executor Browse." : error.message;
    await request("hydrationComplete", { ok: false, error: reason, rolledBack: !failed });
    return { ok: false, error: reason };
  } finally {
    chrome.runtime.onMessage?.removeListener(cancel);
    for (const db of open) db.close();
  }
})();
