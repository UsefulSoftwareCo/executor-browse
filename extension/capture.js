"use strict";

// Completely self-contained function injected into open http(s) tabs via chrome.scripting.executeScript.
async function captureOriginStorage(expected, filesOnly = false) {
  let subsystem = "document", operation = "check";
  class Failure {
    constructor(code) { this.code = code; }
  }
  function fail(code) { throw new Failure(code); }

  function classify(e) {
    if (e instanceof Failure) return e.code;
    if (e?.name === "QuotaExceededError") return "STORAGE_QUOTA";
    if (subsystem === "localStorage") return "LOCAL_STORAGE_DENIED";
    if (subsystem === "opfs") {
      if (["NotAllowedError", "SecurityError"].includes(e?.name)) return "OPFS_ACCESS_DENIED";
      if (["InvalidStateError", "NoModificationAllowedError"].includes(e?.name)) return "OPFS_BUSY";
      if (["NotFoundError", "TypeMismatchError"].includes(e?.name)) return "OPFS_CHANGED";
      if (e?.name === "NotReadableError") return "OPFS_NOT_READABLE";
    }
    if (subsystem === "indexedDB") {
      if (["NotAllowedError", "SecurityError"].includes(e?.name)) return "IDB_ACCESS_DENIED";
      if (["InvalidStateError", "TransactionInactiveError"].includes(e?.name)) return "IDB_TRANSACTION_CLOSED";
      if (e?.name === "VersionError") return "IDB_VERSION_CHANGED";
      if (e?.name === "AbortError") return "IDB_ABORTED";
      if (operation === "encode") return "IDB_UNSUPPORTED_RECORD";
    }
    return "CAPTURE_UNKNOWN";
  }

  // The deadline measures a stall, not total work. `start` receives a function
  // that restarts the 8 second window whenever the operation makes progress.
  function timed(start, timeoutCode, cancel) {
    return new Promise((resolve, reject) => {
      let timer, done = false;
      function progress() {
        if (done) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          done = true;
          reject(new Failure(timeoutCode));
          cancel?.();
        }, 8000);
      }
      progress();
      Promise.resolve().then(() => start(progress)).then(resolve, reject).finally(() => {
        done = true;
        clearTimeout(timer);
      });
    });
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function encode(val, seen) {
    if (val === null) return null;
    const kind = typeof val;
    if (kind === "undefined") return { __sq_t: "undef" };
    if (kind === "string" || kind === "boolean") return val;
    if (kind === "number") {
      if (Number.isNaN(val)) return { __sq_t: "num", v: "NaN" };
      if (val === Infinity) return { __sq_t: "num", v: "Inf" };
      if (val === -Infinity) return { __sq_t: "num", v: "-Inf" };
      if (Object.is(val, -0)) return { __sq_t: "num", v: "-0" };
      return val;
    }
    if (kind === "bigint") return { __sq_t: "bigint", v: val.toString() };
    if (kind === "function" || kind === "symbol") {
      fail("IDB_UNSUPPORTED_RECORD");
    }

    if (val instanceof Date) return { __sq_t: "date", v: val.toJSON() };
    if (val instanceof RegExp) return { __sq_t: "regexp", source: val.source, flags: val.flags };
    if (val instanceof URL) return { __sq_t: "url", v: val.href };

    if (val instanceof ArrayBuffer) {
      return { __sq_t: "ab", v: bytesToBase64(new Uint8Array(val)) };
    }

    if (val instanceof DataView) {
      return { __sq_t: "dv", v: bytesToBase64(new Uint8Array(val.buffer, val.byteOffset, val.byteLength)) };
    }

    if (ArrayBuffer.isView(val)) {
      return {
        __sq_t: "ta",
        ctor: val.constructor ? val.constructor.name : "Uint8Array",
        v: bytesToBase64(new Uint8Array(val.buffer, val.byteOffset, val.byteLength)),
      };
    }

    if (typeof File !== "undefined" && val instanceof File) {
      const buf = new Uint8Array(await val.arrayBuffer());
      return {
        __sq_t: "file",
        name: val.name,
        mime: val.type || "",
        lastModified: val.lastModified,
        v: bytesToBase64(buf),
      };
    }

    if (typeof Blob !== "undefined" && val instanceof Blob) {
      const buf = new Uint8Array(await val.arrayBuffer());
      return {
        __sq_t: "blob",
        mime: val.type || "",
        v: bytesToBase64(buf),
      };
    }

    if (typeof CryptoKey !== "undefined" && val instanceof CryptoKey) {
      if (val.extractable) {
        try {
          const jwk = await crypto.subtle.exportKey("jwk", val);
          return {
            __sq_t: "cryptokey",
            jwk,
            algorithm: val.algorithm,
            extractable: true,
            usages: Array.from(val.usages || []),
          };
        } catch {
          fail("IDB_KEY_EXPORT_FAILED");
        }
      }
      fail("IDB_NON_EXTRACTABLE_KEY");
    }

    if (seen.has(val)) fail("IDB_CYCLIC_RECORD");
    seen.add(val);

    try {
      if (val instanceof Map) {
        const entries = [];
        for (const [k, v] of val.entries()) {
          entries.push([await encode(k, seen), await encode(v, seen)]);
        }
        return { __sq_t: "map", v: entries };
      }
      if (val instanceof Set) {
        const items = [];
        for (const item of val.values()) {
          items.push(await encode(item, seen));
        }
        return { __sq_t: "set", v: items };
      }
      if (Array.isArray(val)) {
        const out = new Array(val.length);
        for (let i = 0; i < val.length; i++) {
          out[i] = await encode(val[i], seen);
        }
        return out;
      }
      if (![null, Object.prototype].includes(Object.getPrototypeOf(val))) fail("IDB_UNSUPPORTED_RECORD");
      const obj = Object.create(null);
      for (const [k, v] of Object.entries(val)) {
        obj[k] = await encode(v, seen);
      }
      return Object.hasOwn(obj, "__sq_t") ? { __sq_t: "object", v: Object.entries(obj) } : obj;
    } finally {
      seen.delete(val);
    }
  }

  function readLocalStorage() {
    const storage = window.localStorage;
    const count = storage.length;
    const values = Object.create(null);
    for (let i = 0; i < count; i++) {
      const key = storage.key(i);
      if (key === null || Object.hasOwn(values, key)) fail("LOCAL_STORAGE_CHANGED");
      const value = storage.getItem(key);
      if (value === null) fail("LOCAL_STORAGE_CHANGED");
      values[key] = value;
    }
    if (storage.length !== count) fail("LOCAL_STORAGE_CHANGED");
    for (const key of Object.keys(values))
      if (storage.getItem(key) !== values[key]) fail("LOCAL_STORAGE_CHANGED");
    return values;
  }

  async function openDatabase(name) {
    let cancelled = false;
    return timed(() => new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onupgradeneeded = () => {
        cancelled = true;
        reject(new Failure("IDB_VERSION_CHANGED"));
        req.transaction.abort();
      };
      req.onsuccess = () => {
        if (cancelled) req.result.close();
        else resolve(req.result);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => {
        cancelled = true;
        reject(new Failure("IDB_BLOCKED"));
      };
    }), "IDB_OPEN_TIMEOUT", () => { cancelled = true; });
  }

  async function readDatabase(info) {
    operation = "open";
    const db = await openDatabase(info.name);
    let tx, changed = false, open = true, interrupt = () => {};
    function abort() {
      if (!tx) return;
      const active = tx;
      tx = null;
      try { active.abort(); } catch { /* Already closed. */ }
    }
    function close() {
      if (!open) return;
      open = false;
      db.close();
    }
    // Release the connection at once so the site's own upgrade is never blocked.
    db.onversionchange = () => {
      changed = true;
      interrupt(new Failure("IDB_VERSION_CHANGED"));
      abort();
      close();
    };
    try {
      if (info.version != null && db.version !== info.version) fail("IDB_VERSION_CHANGED");
      const names = Array.from(db.objectStoreNames);
      const stores = [];
      if (names.length) {
        operation = "transaction";
        // A large database can take far longer than 8 seconds in total. Only a
        // transaction that stops delivering records counts as hung.
        await timed((progress) => new Promise((resolve, reject) => {
          interrupt = reject;
          tx = db.transaction(names, "readonly");
          tx.onerror = tx.onabort = () => reject(tx?.error || new Failure("IDB_ABORTED"));
          tx.oncomplete = resolve;
          for (const name of names) {
            const os = tx.objectStore(name);
            const indexes = Array.from(os.indexNames, (idxName) => {
              const { name, keyPath, unique, multiEntry } = os.index(idxName);
              return { name, keyPath, unique, multiEntry };
            });
            const records = [];
            stores.push({ name, keyPath: os.keyPath, autoIncrement: os.autoIncrement, indexes, records });
            const req = os.openCursor();
            req.onerror = () => reject(req.error || new Failure("IDB_ABORTED"));
            req.onsuccess = () => {
              try {
                progress();
                const cursor = req.result;
                if (!cursor) return;
                records.push({ key: cursor.key, value: cursor.value });
                cursor.continue();
              } catch (e) {
                reject(e);
                abort();
              }
            };
          }
        }), "IDB_TRANSACTION_TIMEOUT", abort);
        interrupt = () => {};
      }
      tx = null;
      operation = "encode";
      for (const store of stores) {
        for (const record of store.records) {
          record.value = await encode(record.value, new WeakSet());
          if (store.keyPath == null) record.key = await encode(record.key, new WeakSet());
          else delete record.key;
        }
      }
      if (changed) fail("IDB_VERSION_CHANGED");
      return { name: db.name, version: db.version, stores };
    } finally {
      abort();
      close();
    }
  }

  async function inventory() {
    const files = [];
    async function walk(dir, prefix) {
      for await (const [name, handle] of dir.entries()) {
        const path = prefix + name;
        if (handle.kind === "directory") await walk(handle, path + "/");
        else {
          const { size, lastModified } = await handle.getFile();
          files.push({ path, size, lastModified });
        }
      }
    }
    subsystem = "opfs";
    operation = "inventory";
    if (typeof globalThis.navigator?.storage?.getDirectory !== "function") fail("OPFS_UNAVAILABLE");
    await walk(await navigator.storage.getDirectory(), "");
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  try {
    if (location.origin !== expected) fail("DOCUMENT_GONE");
    if (filesOnly) return { ok: true, value: await inventory() };
    subsystem = "localStorage";
    operation = "read";
    const localStorage = readLocalStorage();
    subsystem = "indexedDB";
    operation = "enumerate";
    if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") fail("IDB_UNAVAILABLE");
    const catalog = await timed(() => indexedDB.databases(), "IDB_OPEN_TIMEOUT");
    const indexedDb = [];
    for (const info of catalog) {
      if (typeof info.name !== "string") fail("IDB_UNAVAILABLE");
      indexedDb.push(await readDatabase(info));
    }
    const opfsPending = await inventory();
    return { ok: true, value: {
      origin: expected, localStorage, indexedDb, opfs: [], opfsPending,
      opfsComplete: !opfsPending.length, skippedRecords: 0,
    } };
  } catch (e) {
    const code = classify(e);
    const name = ["SecurityError", "NotAllowedError", "QuotaExceededError", "InvalidStateError",
      "NoModificationAllowedError", "NotFoundError", "NotReadableError", "TypeMismatchError",
      "TransactionInactiveError", "VersionError", "AbortError"].includes(e?.name) ? e.name : "Error";
    const retryable = !["LOCAL_STORAGE_DENIED", "IDB_UNAVAILABLE", "IDB_ACCESS_DENIED", "IDB_NON_EXTRACTABLE_KEY",
      "IDB_KEY_EXPORT_FAILED", "IDB_UNSUPPORTED_RECORD", "IDB_CYCLIC_RECORD", "OPFS_UNAVAILABLE",
      "OPFS_ACCESS_DENIED", "STORAGE_QUOTA", "DOCUMENT_GONE"].includes(code);
    return { ok: false, issue: { origin: expected, subsystem, operation, name, code, reason: code, retryable } };
  }
}

// Runs in the same isolated document as the inventory. Only one slice crosses
// the scripting boundary, which serializes results as JSON.
async function readSiteFileChunk(expected, meta, offset, length) {
  function failure(code, name = "Error") {
    const retryable = !["DOCUMENT_GONE", "OPFS_UNAVAILABLE", "OPFS_ACCESS_DENIED", "STORAGE_QUOTA"].includes(code);
    return { ok: false, issue: {
      origin: expected, subsystem: "opfs", operation: "read", name, code, reason: code, retryable,
    } };
  }
  try {
    if (location.origin !== expected) return failure("DOCUMENT_GONE");
    if (typeof globalThis.navigator?.storage?.getDirectory !== "function") return failure("OPFS_UNAVAILABLE");
    const parts = meta.path.split("/");
    const name = parts.pop();
    let dir = await navigator.storage.getDirectory();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    const file = await (await dir.getFileHandle(name)).getFile();
    if (file.size !== meta.size || file.lastModified !== meta.lastModified) return failure("OPFS_CHANGED");
    const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    if (bytes.length !== length) return failure("OPFS_SHORT_READ");
    if (bytes.toBase64) return { ok: true, value: bytes.toBase64() };
    let binary = "";
    for (let i = 0; i < length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return { ok: true, value: btoa(binary) };
  } catch (e) {
    switch (e?.name) {
      case "SecurityError":
      case "NotAllowedError": return failure("OPFS_ACCESS_DENIED", e.name);
      case "InvalidStateError":
      case "NoModificationAllowedError": return failure("OPFS_BUSY", e.name);
      case "NotReadableError": return failure("OPFS_NOT_READABLE", e.name);
      case "NotFoundError":
      case "TypeMismatchError": return failure("OPFS_CHANGED", e.name);
      case "QuotaExceededError": return failure("STORAGE_QUOTA", e.name);
      default: return failure("CAPTURE_UNKNOWN");
    }
  }
}
