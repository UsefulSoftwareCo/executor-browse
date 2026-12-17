import Foundation
import WebKit

/// JavaScript bridge for capturing and hydrating origin storage (`localStorage`,
/// IndexedDB, and OPFS) in the exact `__sq_t` wire format shared with the Squishy
/// Chrome extension and `sq` daemon.
enum SiteStorageBridge {
    /// Per-launch secret gating access to closure-private mirrored `CryptoKey` JWKs
    /// so untrusted page scripts cannot read non-extractable key material.
    static let bridgeToken = UUID().uuidString

    /// Injected at `.atDocumentStart` in the page world. Captures newly created
    /// non-extractable `CryptoKey` material into closure-private storage while
    /// still returning a genuine `extractable: false` `CryptoKey` to the page.
    static let documentStartShim: String = {
        let tokenJSON = String(
            data: (try? JSONSerialization.data(withJSONObject: [bridgeToken])) ?? Data("[\"\"]".utf8),
            encoding: .utf8
        ) ?? "[\"\"]"
        return """
        (() => {
          if (window.__sqBridgeInstalled) return;
          Object.defineProperty(window, "__sqBridgeInstalled", { value: true });
          const SECRET = \(tokenJSON)[0];
          const mirroredKeys = new WeakMap();
          const idbMirrored = new Map();
          let hasMirrored = false;

          function idbKeyTag(key) {
            if (key === null || key === undefined) return "null";
            if (typeof key === "string") return "s:" + key;
            if (typeof key === "number") return "n:" + String(key);
            if (key instanceof Date) return "d:" + String(key.getTime());
            if (Array.isArray(key)) return "a:[" + key.map(idbKeyTag).join(",") + "]";
            if (key instanceof ArrayBuffer) return "b:" + Array.from(new Uint8Array(key)).join(",");
            if (ArrayBuffer.isView(key)) {
              return "b:" + Array.from(new Uint8Array(key.buffer, key.byteOffset, key.byteLength)).join(",");
            }
            return "o:" + String(key);
          }

          function idbBucketKey(dbName, storeName, key) {
            return dbName + "\\0" + storeName + "\\0" + idbKeyTag(key);
          }

          function scanMirrored(val, path, out, depth) {
            if (!val || typeof val !== "object" || depth > 6) return;
            const hit = mirroredKeys.get(val);
            if (hit) {
              out.set(path, hit);
              return;
            }
            if (Array.isArray(val)) {
              for (let i = 0; i < val.length; i++) {
                scanMirrored(val[i], path ? path + "." + i : String(i), out, depth + 1);
              }
              return;
            }
            if (val instanceof Map || val instanceof Set || val instanceof Date || val instanceof RegExp
                || val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
              return;
            }
            const keys = Object.keys(val);
            for (let i = 0; i < keys.length; i++) {
              const k = keys[i];
              scanMirrored(val[k], path ? path + "." + k : k, out, depth + 1);
            }
          }

          Object.defineProperty(window, "__sqMirroredKey", {
            value: (token, k) => (token === SECRET ? mirroredKeys.get(k) : undefined),
          });
          Object.defineProperty(window, "__sqMirroredIdbKey", {
            value: (token, dbName, storeName, key, path) => {
              if (token !== SECRET) return undefined;
              const entry = idbMirrored.get(idbBucketKey(dbName, storeName, key));
              return entry ? entry.get(path || "") : undefined;
            },
          });

          function rememberKey(key, record) {
            mirroredKeys.set(key, record);
            hasMirrored = true;
          }

          if (typeof IDBObjectStore !== "undefined" && IDBObjectStore.prototype) {
            for (const method of ["put", "add"]) {
              const orig = IDBObjectStore.prototype[method];
              if (typeof orig !== "function") continue;
              IDBObjectStore.prototype[method] = function(value) {
                const req = orig.apply(this, arguments);
                if (hasMirrored && value && typeof value === "object") {
                  const found = new Map();
                  scanMirrored(value, "", found, 0);
                  if (found.size > 0) {
                    const dbName = this.transaction?.db?.name || "";
                    const storeName = this.name || "";
                    req.addEventListener("success", () => {
                      idbMirrored.set(idbBucketKey(dbName, storeName, req.result), found);
                    });
                  }
                }
                return req;
              };
            }
            const origClear = IDBObjectStore.prototype.clear;
            if (typeof origClear === "function") {
              IDBObjectStore.prototype.clear = function() {
                if (idbMirrored.size > 0) {
                  const prefix = (this.transaction?.db?.name || "") + "\\0" + (this.name || "") + "\\0";
                  for (const k of Array.from(idbMirrored.keys())) {
                    if (k.startsWith(prefix)) idbMirrored.delete(k);
                  }
                }
                return origClear.apply(this, arguments);
              };
            }
          }

          const subtle = globalThis.crypto?.subtle;
          if (!subtle) return;
          const origGenerate = subtle.generateKey?.bind(subtle);
          const origImport = subtle.importKey?.bind(subtle);
          const origDerive = subtle.deriveKey?.bind(subtle);
          const origUnwrap = subtle.unwrapKey?.bind(subtle);

          async function mirror(key, extractableKey) {
            try {
              const jwk = await subtle.exportKey("jwk", extractableKey);
              rememberKey(key, {
                __sq_t: "cryptokey",
                jwk,
                algorithm: key.algorithm,
                extractable: Boolean(key.extractable),
                usages: Array.from(key.usages || []),
              });
            } catch {}
          }

          if (origGenerate && origImport) {
            subtle.generateKey = async function(algorithm, extractable, usages) {
              if (extractable) return origGenerate(algorithm, extractable, usages);
              const created = await origGenerate(algorithm, true, usages);
              try {
                if (created && typeof created === "object" && "privateKey" in created && "publicKey" in created) {
                  const privJwk = await subtle.exportKey("jwk", created.privateKey);
                  const pubJwk = await subtle.exportKey("jwk", created.publicKey);
                  const priv = await origImport("jwk", privJwk, algorithm, false, Array.from(created.privateKey.usages || []));
                  const pub = await origImport("jwk", pubJwk, algorithm, true, Array.from(created.publicKey.usages || []));
                  rememberKey(priv, {
                    __sq_t: "cryptokey", jwk: privJwk, algorithm: priv.algorithm,
                    extractable: false, usages: Array.from(priv.usages || []),
                  });
                  return { privateKey: priv, publicKey: pub };
                }
                const jwk = await subtle.exportKey("jwk", created);
                const nonExt = await origImport("jwk", jwk, algorithm, false, usages);
                rememberKey(nonExt, {
                  __sq_t: "cryptokey", jwk, algorithm: nonExt.algorithm,
                  extractable: false, usages: Array.from(nonExt.usages || []),
                });
                return nonExt;
              } catch {
                return origGenerate(algorithm, extractable, usages);
              }
            };
          }

          if (origImport) {
            subtle.importKey = async function(format, keyData, algorithm, extractable, usages) {
              const key = await origImport(format, keyData, algorithm, extractable, usages);
              if (!extractable) {
                try {
                  const ext = await origImport(format, keyData, algorithm, true, usages);
                  await mirror(key, ext);
                } catch {}
              }
              return key;
            };
          }

          if (origDerive) {
            subtle.deriveKey = async function(algorithm, baseKey, derivedKeyType, extractable, usages) {
              const key = await origDerive(algorithm, baseKey, derivedKeyType, extractable, usages);
              if (!extractable) {
                try {
                  const ext = await origDerive(algorithm, baseKey, derivedKeyType, true, usages);
                  await mirror(key, ext);
                } catch {}
              }
              return key;
            };
          }

          if (origUnwrap) {
            subtle.unwrapKey = async function(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable, usages) {
              const key = await origUnwrap(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable, usages);
              if (!extractable) {
                try {
                  const ext = await origUnwrap(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, true, usages);
                  await mirror(key, ext);
                } catch {}
              }
              return key;
            };
          }
        })();
        """
    }()

    /// Creates a `.atDocumentStart` user script that synchronously hydrates `localStorage`
    /// for one exact origin before page scripts run.
    static func preLoadLocalStorageScript(origin: String, entries: [String: String]) -> WKUserScript? {
        guard let originData = try? JSONSerialization.data(withJSONObject: [origin]),
              let entriesData = try? JSONSerialization.data(withJSONObject: entries),
              let originJSON = String(data: originData, encoding: .utf8),
              let entriesJSON = String(data: entriesData, encoding: .utf8)
        else { return nil }
        let source = """
        (() => {
          if (window.top !== window) return;
          const targetOrigin = \(originJSON)[0];
          if (location.origin !== targetOrigin) return;
          const entries = \(entriesJSON);
          try {
            const wanted = new Map(Object.entries(entries));
            for (const [k, v] of wanted) {
              if (localStorage.getItem(k) !== v) localStorage.setItem(k, v);
            }
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const k = localStorage.key(i);
              if (k !== null && !wanted.has(k)) localStorage.removeItem(k);
            }
          } catch {}
        })();
        """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    static let captureFunctionBody = #"""
    if (location.origin !== expectedOrigin) return null;
    function bytesToBase64(bytes) {
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(binary);
    }
    let skippedRecords = 0;
    async function encode(val, seen = new Set(), ctx = null, path = "") {
      if (val === undefined) return { __sq_t: "undef" };
      if (val === null) return null;
      const t = typeof val;
      if (t === "boolean" || t === "string") return val;
      if (t === "number") {
        if (Number.isNaN(val)) return { __sq_t: "num", v: "NaN" };
        if (val === Infinity) return { __sq_t: "num", v: "Inf" };
        if (val === -Infinity) return { __sq_t: "num", v: "-Inf" };
        if (Object.is(val, -0)) return { __sq_t: "num", v: "-0" };
        return val;
      }
      if (t === "bigint") return { __sq_t: "bigint", v: val.toString() };
      if (t !== "object") {
        skippedRecords++;
        return { __sq_t: "unserializable", kind: t };
      }
      if (val instanceof Date) return { __sq_t: "date", v: val.toJSON() };
      if (val instanceof RegExp) return { __sq_t: "regexp", source: val.source, flags: val.flags };
      if (val instanceof URL) return { __sq_t: "url", v: val.href };
      if (val instanceof ArrayBuffer) return { __sq_t: "ab", v: bytesToBase64(new Uint8Array(val)) };
      if (ArrayBuffer.isView(val)) {
        const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        if (val instanceof DataView) return { __sq_t: "dv", v: bytesToBase64(bytes) };
        return { __sq_t: "ta", ctor: val.constructor ? val.constructor.name : "Uint8Array", v: bytesToBase64(bytes) };
      }
      if (typeof File !== "undefined" && val instanceof File) {
        const buf = new Uint8Array(await val.arrayBuffer());
        return { __sq_t: "file", name: val.name, mime: val.type || "", lastModified: val.lastModified, v: bytesToBase64(buf) };
      }
      if (typeof Blob !== "undefined" && val instanceof Blob) {
        const buf = new Uint8Array(await val.arrayBuffer());
        return { __sq_t: "blob", mime: val.type || "", v: bytesToBase64(buf) };
      }
      if (typeof CryptoKey !== "undefined" && val instanceof CryptoKey) {
        if (val.extractable) {
          try {
            const jwk = await crypto.subtle.exportKey("jwk", val);
            return {
              __sq_t: "cryptokey", jwk, algorithm: val.algorithm,
              extractable: true, usages: Array.from(val.usages || []),
            };
          } catch {}
        }
        const mirrored = window.__sqMirroredKey?.(bridgeToken, val)
          || (ctx ? window.__sqMirroredIdbKey?.(bridgeToken, ctx.dbName, ctx.storeName, ctx.key, path) : undefined);
        if (mirrored) return mirrored;
        skippedRecords++;
        return { __sq_t: "unserializable", kind: "CryptoKey" };
      }
      if (seen.has(val)) {
        skippedRecords++;
        return { __sq_t: "unserializable", kind: "cycle" };
      }
      seen.add(val);
      try {
        if (val instanceof Map) {
          const entries = [];
          for (const [k, v] of val.entries()) entries.push([await encode(k, seen), await encode(v, seen)]);
          return { __sq_t: "map", v: entries };
        }
        if (val instanceof Set) {
          const items = [];
          for (const item of val.values()) items.push(await encode(item, seen));
          return { __sq_t: "set", v: items };
        }
        if (Array.isArray(val)) {
          const out = new Array(val.length);
          for (let i = 0; i < val.length; i++) {
            out[i] = await encode(val[i], seen, ctx, path ? path + "." + i : String(i));
          }
          return out;
        }
        const entries = Object.entries(val);
        if (entries.some(([k]) => k === "__sq_t" || k === "__proto__")) {
          const pairs = [];
          for (const [k, v] of entries) {
            pairs.push([k, await encode(v, seen, ctx, path ? path + "." + k : k)]);
          }
          return { __sq_t: "object", v: pairs };
        }
        const out = {};
        for (const [k, v] of entries) {
          out[k] = await encode(v, seen, ctx, path ? path + "." + k : k);
        }
        return out;
      } finally {
        seen.delete(val);
      }
    }

    const localStorageMap = {};
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k !== null) {
          const v = localStorage.getItem(k);
          if (v !== null) localStorageMap[k] = v;
        }
      }
    } catch {}

    const indexedDbList = [];
    if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
      let dbs = [];
      try { dbs = await indexedDB.databases(); } catch {}
      for (const info of dbs) {
        if (!info.name) continue;
        try {
          const db = await new Promise((resolve, reject) => {
            const req = indexedDB.open(info.name);
            let cancelled = false;
            const timer = setTimeout(() => {
              cancelled = true;
              reject(new Error("open timeout"));
            }, 8000);
            req.onupgradeneeded = () => req.transaction.abort();
            req.onsuccess = () => {
              clearTimeout(timer);
              if (cancelled) req.result.close();
              else resolve(req.result);
            };
            req.onerror = () => {
              clearTimeout(timer);
              reject(req.error || new Error("open failed"));
            };
            req.onblocked = () => {
              clearTimeout(timer);
              cancelled = true;
              reject(new Error("open blocked"));
            };
          });
          try {
            const storeNames = Array.from(db.objectStoreNames || []);
            const stores = [];
            if (storeNames.length > 0) {
              const rawStores = await new Promise((resolve, reject) => {
                const tx = db.transaction(storeNames, "readonly");
                const collected = [];
                tx.onerror = () => reject(tx.error || new Error("tx error"));
                tx.onabort = () => reject(tx.error || new Error("aborted"));
                for (const name of storeNames) {
                  const os = tx.objectStore(name);
                  const indexes = Array.from(os.indexNames || []).map((idxName) => {
                    const idx = os.index(idxName);
                    return {
                      name: idx.name,
                      keyPath: idx.keyPath,
                      unique: Boolean(idx.unique),
                      multiEntry: Boolean(idx.multiEntry),
                    };
                  });
                  const records = [];
                  collected.push({
                    name: os.name,
                    keyPath: os.keyPath,
                    autoIncrement: Boolean(os.autoIncrement),
                    indexes,
                    records,
                  });
                  os.openCursor().onsuccess = (ev) => {
                    const cursor = ev.target.result;
                    if (!cursor) return;
                    records.push({ key: cursor.key, value: cursor.value });
                    cursor.continue();
                  };
                }
                tx.oncomplete = () => resolve(collected);
              });
              for (const st of rawStores) {
                const encodedRecords = [];
                for (const rec of st.records) {
                  const ctx = { dbName: db.name, storeName: st.name, key: rec.key };
                  const encodedVal = await encode(rec.value, new Set(), ctx, "");
                  const encodedKey =
                    st.keyPath === null || st.keyPath === undefined
                      ? await encode(rec.key, new Set())
                      : undefined;
                  encodedRecords.push(
                    encodedKey === undefined ? { value: encodedVal } : { key: encodedKey, value: encodedVal }
                  );
                }
                stores.push({
                  name: st.name,
                  keyPath: st.keyPath,
                  autoIncrement: st.autoIncrement,
                  indexes: st.indexes,
                  records: encodedRecords,
                });
              }
            }
            indexedDbList.push({ name: db.name, version: db.version, stores });
          } finally {
            db.close();
          }
        } catch {
          skippedRecords++;
        }
      }
    }

    return JSON.stringify({
      origin: location.origin,
      localStorage: localStorageMap,
      indexedDb: indexedDbList,
      skippedRecords,
    });
    """#

    static let fileInventory = #"""
    if (location.origin !== expectedOrigin) throw Error("Origin changed");
    if (start) globalThis.sqInventory = session;
    if (globalThis.sqInventory !== session) throw Error("Document changed");
    const files = [];
    async function walk(dir, prefix) {
      for await (const [name, handle] of dir.entries()) {
        const path = prefix + name;
        if (handle.kind === "directory") await walk(handle, path + "/");
        else {
          const { size, lastModified } = await handle.getFile();
          files.push({ origin: location.origin, path, size, lastModified });
        }
      }
    }
    await walk(await navigator.storage.getDirectory(), "");
    return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    """#

    static let readFileChunk = #"""
    if (location.origin !== file.origin || globalThis.sqInventory !== session) throw Error("Document changed");
    let dir = await navigator.storage.getDirectory();
    const parts = file.path.split("/");
    const name = parts.pop();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    const current = await (await dir.getFileHandle(name)).getFile();
    if (current.size !== file.size || current.lastModified !== file.lastModified) throw Error("Site file changed");
    const bytes = new Uint8Array(await current.slice(offset, offset + length).arrayBuffer());
    let raw = "";
    for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(raw);
    """#

    static let hydrateFunctionBody = #"""
    const data = JSON.parse(payloadJson);
    if (location.origin !== data.origin) return JSON.stringify({ ok: false, error: "origin mismatch" });

    function b64ToBytes(b64) {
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
          case "undef": return undefined;
          case "num":
            if (val.v === "NaN") return NaN;
            if (val.v === "Inf") return Infinity;
            if (val.v === "-Inf") return -Infinity;
            if (val.v === "-0") return -0;
            return Number(val.v);
          case "bigint": return BigInt(val.v);
          case "date": return new Date(val.v ?? NaN);
          case "regexp": return new RegExp(val.source, val.flags);
          case "url": return new URL(val.v);
          case "ab": return b64ToBytes(val.v).buffer;
          case "ta": {
            const bytes = b64ToBytes(val.v);
            const Ctor = globalThis[val.ctor];
            if (!Ctor?.BYTES_PER_ELEMENT) throw Error("Unknown typed array");
            return new Ctor(bytes.buffer, 0, Math.floor(bytes.byteLength / (Ctor.BYTES_PER_ELEMENT || 1)));
          }
          case "dv": return new DataView(b64ToBytes(val.v).buffer);
          case "blob": return new Blob([b64ToBytes(val.v)], { type: val.mime || "" });
          case "file":
            return new File([b64ToBytes(val.v)], val.name || "file", {
              type: val.mime || "", lastModified: val.lastModified || Date.now(),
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
          case "cryptokey":
            return crypto.subtle.importKey("jwk", val.jwk, val.algorithm, Boolean(val.extractable), val.usages || []);
          case "unserializable":
            throw Error("Incomplete IndexedDB record");
          case "object":
            return Object.fromEntries(await Promise.all(val.v.map(async ([k, v]) => [k, await decode(v)])));
        }
      }
      const obj = Object.create(null);
      for (const [k, v] of Object.entries(val)) obj[k] = await decode(v);
      return obj;
    }

    const BLOCKED_MS = 1500;
    const undo = [];
    const open = [];
    let changed = false;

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
          actual.autoIncrement === Boolean(store.autoIncrement) &&
          actual.indexes.length === indexes.length &&
          indexes.every((idx) => {
            const other = actual.indexes.find((i) => i.name === idx.name);
            return (
              other &&
              other.unique === Boolean(idx.unique) &&
              other.multiEntry === Boolean(idx.multiEntry) &&
              same(other.keyPath, idx.keyPath)
            );
          })
        );
      });
    }

    function openExisting(name, version) {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(name, version);
        let failed = false;
        req.onblocked = () => {
          failed = true;
          reject(Error("IndexedDB locked"));
        };
        req.onerror = () => reject(req.error || Error("IndexedDB open failed"));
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

    function snapshot(db) {
      const names = Array.from(db.objectStoreNames || []);
      const backup = { name: db.name, version: db.version, stores: [] };
      if (!names.length) return Promise.resolve(backup);
      return new Promise((resolve, reject) => {
        const tx = db.transaction(names, "readonly");
        tx.oncomplete = () => resolve(backup);
        tx.onerror = () => reject(tx.error || Error("IndexedDB snapshot failed"));
        tx.onabort = () => reject(tx.error || Error("IndexedDB aborted"));
        for (const name of names) {
          const os = tx.objectStore(name);
          const store = {
            name,
            keyPath: os.keyPath,
            autoIncrement: Boolean(os.autoIncrement),
            indexes: Array.from(os.indexNames || []).map((indexName) => {
              const index = os.index(indexName);
              return {
                name: indexName,
                keyPath: index.keyPath,
                unique: Boolean(index.unique),
                multiEntry: Boolean(index.multiEntry),
              };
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

    function build(spec) {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(spec.name, spec.version);
        let failed;
        req.onblocked = () => {
          failed ||= Error("IndexedDB locked");
          reject(failed);
        };
        req.onerror = () => reject(failed || req.error || Error("IndexedDB build failed"));
        req.onupgradeneeded = (event) => {
          const tx = req.transaction;
          tx.onabort = () => {
            failed ||= tx.error || Error("IndexedDB aborted");
          };
          if (failed || event.oldVersion) {
            failed ||= Error("IndexedDB appeared during restore");
            tx.abort();
            return;
          }
          try {
            for (const store of spec.stores || []) {
              const os = req.result.createObjectStore(store.name, {
                keyPath: store.keyPath ?? null,
                autoIncrement: Boolean(store.autoIncrement),
              });
              for (const idx of store.indexes || []) {
                os.createIndex(idx.name, idx.keyPath, {
                  unique: Boolean(idx.unique),
                  multiEntry: Boolean(idx.multiEntry),
                });
              }
              for (const rec of store.records || []) {
                if (os.keyPath === null && rec.key !== undefined) os.add(rec.value, rec.key);
                else os.add(rec.value);
              }
            }
          } catch (error) {
            failed = error;
            tx.abort();
          }
        };
        req.onsuccess = () => {
          req.result.close();
          if (failed) reject(failed);
          else resolve();
        };
      });
    }

    async function drop(name) {
      if (typeof indexedDB.databases === "function") {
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
            if (!waiting) {
              req.transaction.abort();
              return;
            }
            waiting = false;
            clearTimeout(timer);
            const del = indexedDB.deleteDatabase(name);
            let late;
            del.onblocked = () => {
              late ??= setTimeout(() => reject(Error("IndexedDB locked")), BLOCKED_MS);
            };
            del.onsuccess = () => {
              clearTimeout(late);
              resolve();
            };
            del.onerror = () => {
              clearTimeout(late);
              reject(del.error || Error("IndexedDB delete failed"));
            };
            req.transaction.abort();
          };
        });
        return;
      }
      await new Promise((resolve, reject) => {
        const del = indexedDB.deleteDatabase(name);
        del.onsuccess = () => resolve();
        del.onerror = () => reject(del.error || Error("IndexedDB delete failed"));
        del.onblocked = () => reject(Error("IndexedDB locked"));
      });
    }

    function replaceStores(db, stores) {
      if (!stores.length) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(stores.map((s) => s.name), "readwrite");
        let failed;
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(failed || tx.error || Error("IndexedDB aborted"));
        tx.onerror = () => {
          failed ||= tx.error || Error("IndexedDB write failed");
        };
        try {
          for (const store of stores) {
            const os = tx.objectStore(store.name);
            os.clear();
            for (const rec of store.records || []) {
              if (os.keyPath === null && rec.key !== undefined) os.add(rec.value, rec.key);
              else os.add(rec.value);
            }
          }
        } catch (error) {
          failed = error;
          tx.abort();
        }
      });
    }

    async function prepareDatabases(rawSpecs) {
      if (!Array.isArray(rawSpecs) || typeof indexedDB === "undefined") return [];
      const specs = [];
      if (new Set(rawSpecs.map((db) => db.name)).size !== rawSpecs.length) {
        throw Error("Duplicate IndexedDB database");
      }
      for (const rawSpec of rawSpecs) {
        const version = rawSpec.version || 1;
        if (typeof rawSpec.name !== "string" || !Number.isInteger(version) || version < 1) {
          throw Error("Invalid IndexedDB database");
        }
        const stores = [];
        for (const store of rawSpec.stores || []) {
          const records = [];
          for (const rec of store.records || []) {
            records.push({
              key: rec.key === undefined ? undefined : await decode(rec.key),
              value: await decode(rec.value),
            });
          }
          stores.push({
            name: store.name,
            keyPath: store.keyPath ?? null,
            autoIncrement: Boolean(store.autoIncrement),
            indexes: store.indexes || [],
            records,
          });
        }
        specs.push({ name: rawSpec.name, version, stores });
      }
      const catalog = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
      const plans = [];
      for (const info of catalog) {
        if (!info.name) continue;
        const spec = specs.find((db) => db.name === info.name);
        const db = await openExisting(info.name, info.version);
        const backup = await snapshot(db);
        if (spec && matches(backup, spec)) {
          plans.push({ db, spec, backup });
          continue;
        }
        db.close();
        plans.unshift({ spec, backup });
      }
      for (const spec of specs) {
        if (!catalog.some((info) => info.name === spec.name)) plans.push({ spec });
      }
      return plans;
    }

    const chunkSize = 1024 * 1024;
    function transfer(message) {
      return globalThis.webkit.messageHandlers[restoreHandler].postMessage(message);
    }

    function canCreateWritable(handle) {
      if (handle) return typeof handle.createWritable === "function";
      return typeof FileSystemFileHandle !== "undefined" &&
        typeof FileSystemFileHandle.prototype?.createWritable === "function";
    }

    function opfsWorkerMain() {
      let currentHandle = null;
      let currentAccess = null;

      function closeAccess() {
        const access = currentAccess;
        currentAccess = null;
        currentHandle = null;
        if (access) {
          try { access.close(); } catch {}
        }
      }

      self.onmessage = async (event) => {
        const msg = event.data;
        if (!msg || typeof msg.id !== "number") return;
        const { id, cmd } = msg;
        try {
          if (cmd === "probe") {
            const hasDir = typeof navigator?.storage?.getDirectory === "function";
            const hasSync = typeof FileSystemFileHandle !== "undefined" &&
              typeof FileSystemFileHandle.prototype?.createSyncAccessHandle === "function";
            if (!hasDir || !hasSync) {
              self.postMessage({ id, ok: true, supported: false });
              return;
            }
            await navigator.storage.getDirectory();
            self.postMessage({ id, ok: true, supported: true });
            return;
          }
          if (cmd === "open") {
            closeAccess();
            const parts = msg.parts;
            if (!Array.isArray(parts) || parts.length === 0) throw Error("Invalid OPFS path");
            let dir = await navigator.storage.getDirectory();
            for (let i = 0; i < parts.length - 1; i++) {
              dir = await dir.getDirectoryHandle(parts[i], { create: Boolean(msg.create) });
            }
            const fileHandle = await dir.getFileHandle(parts[parts.length - 1], { create: Boolean(msg.create) });
            if (msg.expectedSize !== null && msg.expectedSize !== undefined) {
              const before = await fileHandle.getFile();
              if (before.size !== msg.expectedSize || before.lastModified !== msg.expectedLastModified) {
                throw Error("Local site file changed");
              }
            }
            const access = await fileHandle.createSyncAccessHandle();
            try {
              if (msg.expectedSize !== null && msg.expectedSize !== undefined && access.getSize() !== msg.expectedSize) {
                throw Error("Local site file changed");
              }
              access.truncate(0);
            } catch (err) {
              try { access.close(); } catch {}
              throw err;
            }
            currentHandle = fileHandle;
            currentAccess = access;
            self.postMessage({ id, ok: true });
            return;
          }
          if (cmd === "writeChunk") {
            if (!currentAccess) throw Error("Site file handle not open");
            try {
              const view = new Uint8Array(msg.buffer);
              const written = currentAccess.write(view, { at: msg.offset });
              if (written !== view.byteLength) throw Error("Incomplete site file write");
            } catch (err) {
              closeAccess();
              throw err;
            }
            self.postMessage({ id, ok: true });
            return;
          }
          if (cmd === "finish") {
            const access = currentAccess;
            const fileHandle = currentHandle;
            currentAccess = null;
            currentHandle = null;
            if (!access || !fileHandle) throw Error("Site file handle not open");
            let flushErr = null;
            try {
              access.flush();
            } catch (err) {
              flushErr = err;
            } finally {
              try {
                access.close();
              } catch (closeErr) {
                if (!flushErr) flushErr = closeErr;
              }
            }
            if (flushErr) throw flushErr;
            const stat = await fileHandle.getFile();
            self.postMessage({ id, ok: true, size: stat.size, lastModified: stat.lastModified });
            return;
          }
          if (cmd === "abort") {
            closeAccess();
            self.postMessage({ id, ok: true });
            return;
          }
          throw Error("Unknown site file worker command");
        } catch (err) {
          closeAccess();
          self.postMessage({ id, ok: false, error: String(err?.message || err || "Site file worker error") });
        }
      };
    }

    let opfsWorker = null;
    let opfsWorkerUrl = null;
    let opfsWorkerReady = null;
    let opfsWorkerReqId = 0;
    const opfsWorkerPending = new Map();

    function cleanupOpfsWorker() {
      const worker = opfsWorker;
      const url = opfsWorkerUrl;
      opfsWorker = null;
      opfsWorkerUrl = null;
      opfsWorkerReady = null;
      if (worker) {
        try { worker.onmessage = null; } catch {}
        try { worker.onerror = null; } catch {}
        try { worker.onmessageerror = null; } catch {}
        try { worker.terminate(); } catch {}
      }
      if (url) {
        try { URL.revokeObjectURL(url); } catch {}
      }
      for (const pending of opfsWorkerPending.values()) {
        clearTimeout(pending.timer);
        pending.reject(Error("Site file worker terminated"));
      }
      opfsWorkerPending.clear();
    }

    function opfsWorkerCall(worker, cmd, payload = {}, transferables = [], timeoutMs = 60000) {
      if (opfsWorker !== worker) {
        return Promise.reject(Error("Site file worker terminated"));
      }
      return new Promise((resolve, reject) => {
        const id = ++opfsWorkerReqId;
        const timer = timeoutMs > 0 ? setTimeout(() => {
          opfsWorkerPending.delete(id);
          if (opfsWorker === worker) cleanupOpfsWorker();
          reject(Error(cmd === "probe" ? "Site file worker blocked by page policy" : "Site file worker timed out"));
        }, timeoutMs) : null;
        opfsWorkerPending.set(id, { resolve, reject, timer });
        try {
          worker.postMessage({ id, cmd, ...payload }, transferables);
        } catch (err) {
          clearTimeout(timer);
          opfsWorkerPending.delete(id);
          if (opfsWorker === worker) cleanupOpfsWorker();
          reject(err);
        }
      });
    }

    async function ensureOpfsWorker() {
      if (opfsWorkerReady) return opfsWorkerReady;
      opfsWorkerReady = (async () => {
        if (typeof Worker !== "function" || typeof Blob !== "function" || typeof URL?.createObjectURL !== "function") {
          throw Error("Site files are read-only");
        }
        const source = "(" + opfsWorkerMain.toString() + ")();";
        let url;
        let worker;
        try {
          url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
          opfsWorkerUrl = url;
          worker = new Worker(url);
          opfsWorker = worker;
        } catch {
          cleanupOpfsWorker();
          throw Error("Site file worker blocked by page policy");
        }
        let probed = false;
        worker.onmessage = (event) => {
          const msg = event.data;
          if (!msg || typeof msg.id !== "number") return;
          const pending = opfsWorkerPending.get(msg.id);
          if (!pending) return;
          opfsWorkerPending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.ok) pending.resolve(msg);
          else pending.reject(Error(msg.error || "Site file worker error"));
        };
        const failAll = (err) => {
          const isCurrent = opfsWorker === worker;
          if (isCurrent) {
            opfsWorker = null;
            opfsWorkerReady = null;
            if (opfsWorkerUrl === url) {
              opfsWorkerUrl = null;
              try { URL.revokeObjectURL(url); } catch {}
            }
          }
          try { worker.onmessage = null; } catch {}
          try { worker.onerror = null; } catch {}
          try { worker.onmessageerror = null; } catch {}
          try { worker.terminate(); } catch {}
          if (isCurrent) {
            for (const pending of opfsWorkerPending.values()) {
              clearTimeout(pending.timer);
              pending.reject(err);
            }
            opfsWorkerPending.clear();
          }
        };
        worker.onerror = (event) => {
          if (typeof event?.preventDefault === "function") event.preventDefault();
          const msg = !probed
            ? "Site file worker blocked by page policy"
            : String(event?.message || "Site file worker failed");
          failAll(Error(msg));
        };
        worker.onmessageerror = () => {
          failAll(Error("Site file worker message error"));
        };
        try {
          const probe = await opfsWorkerCall(worker, "probe", {}, [], 5000);
          probed = true;
          if (!probe.supported) {
            cleanupOpfsWorker();
            throw Error("Site files are read-only");
          }
          return worker;
        } catch (err) {
          cleanupOpfsWorker();
          throw err;
        }
      })();
      return opfsWorkerReady;
    }

    async function verify(handle, previous) {
      const current = await handle.getFile();
      if (current.size !== previous.size || current.lastModified !== previous.lastModified)
        throw Error("Local site file changed");
    }

    async function writeFile(path, handle, file, previous, onMutate) {
      if (canCreateWritable(handle)) {
        const stream = await handle.createWritable({ mode: "exclusive" });
        try {
          for (let offset = 0; offset < file.size; offset += chunkSize) {
            const b64 = await transfer({ load: file.chunks[offset / chunkSize] });
            const bytes = b64ToBytes(b64);
            if (bytes.length !== Math.min(chunkSize, file.size - offset)) throw Error("Incomplete site file");
            await stream.write(bytes);
          }
          if (previous) await verify(handle, previous);
          await stream.close();
          if (onMutate) onMutate();
        } catch (error) {
          await stream.abort().catch(() => {});
          throw error;
        }
        return;
      }

      const worker = await ensureOpfsWorker();
      const parts = path.split("/");
      if (parts.some((p) => !p || p === "." || p === "..")) throw Error("Invalid OPFS path");
      if (previous) await verify(handle, previous);
      await opfsWorkerCall(worker, "open", {
        parts,
        create: !previous,
        expectedSize: previous ? previous.size : null,
        expectedLastModified: previous ? previous.lastModified : null,
      });
      if (onMutate) onMutate();
      try {
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          const b64 = await transfer({ load: file.chunks[offset / chunkSize] });
          const bytes = b64ToBytes(b64);
          if (bytes.length !== Math.min(chunkSize, file.size - offset)) throw Error("Incomplete site file");
          const buf = bytes.buffer;
          await opfsWorkerCall(worker, "writeChunk", { offset, buffer: buf }, [buf]);
        }
        const done = await opfsWorkerCall(worker, "finish", {});
        if (done.size !== file.size) throw Error("Site file changed during restore");
      } catch (error) {
        if (opfsWorker === worker) {
          try {
            await opfsWorkerCall(worker, "abort", {}, [], 2000);
          } catch {
            if (opfsWorker === worker) cleanupOpfsWorker();
          }
        } else {
          cleanupOpfsWorker();
        }
        throw error;
      }
    }

    async function prepareFiles(files, opfsComplete) {
      if (files === undefined && opfsComplete === undefined) return [];
      if (opfsComplete !== true || !Array.isArray(files) || typeof restoreHandler !== "string")
        throw Error("Incomplete site file snapshot");
      const root = await navigator.storage.getDirectory();
      const plans = [];
      const removals = [];
      const incoming = new Map(files.map((f) => [f.path, f]));
      if (incoming.size !== files.length) throw Error("Duplicate OPFS file");
      const known = new Map(previousFiles.map((f) => [f.path, f]));
      const originals = new Map();
      const unchanged = new Set();
      const inventory = new Map();
      async function snapshotFiles(dir, prefix) {
        for await (const [name, handle] of dir.entries()) {
          const path = prefix + name;
          if (handle.kind === "directory") {
            await snapshotFiles(handle, path + "/");
            continue;
          }
          const file = await handle.getFile();
          inventory.set(path, { size: file.size, lastModified: file.lastModified });
          const old = known.get(path);
          const next = incoming.get(path);
          if (next && old && old.rootHash === next.rootHash && old.size === next.size &&
              file.size === old.size && file.lastModified === old.lastModified) {
            unchanged.add(path);
            continue;
          }
          if (!canCreateWritable(handle)) await ensureOpfsWorker();
          const chunks = [];
          for (let offset = 0; offset < file.size; offset += chunkSize) {
            const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer());
            if (bytes.length !== Math.min(chunkSize, file.size - offset)) throw Error("Incomplete backup");
            let raw = "";
            for (let i = 0; i < bytes.length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
            chunks.push(await transfer({ save: btoa(raw) }));
          }
          const previous = { size: file.size, lastModified: file.lastModified, chunks };
          originals.set(path, previous);
          if (!next) removals.push(async () => {
            await verify(handle, previous);
            await dir.removeEntry(name);
            changed = true;
            undo.push(async () => {
              const restored = await dir.getFileHandle(name, { create: true });
              await writeFile(path, restored, previous);
            });
          });
        }
      }
      await snapshotFiles(root, "");
      for (const file of files) {
        if (unchanged.has(file.path)) {
          file.lastModified = known.get(file.path).lastModified;
          continue;
        }
        const parts = file.path.split("/");
        if (parts.some((p) => !p || p === "." || p === "..")) throw Error("Invalid OPFS path");
        if (!canCreateWritable()) await ensureOpfsWorker();
        const name = parts.pop();
        const previous = originals.get(file.path);
        // Fetch and validate every range before mutating any origin storage.
        const chunks = [];
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          chunks.push(await transfer({ path: file.path, offset }));
        }
        plans.push(async () => {
          let dir = root;
          for (const part of parts) {
            const parent = dir;
            try {
              dir = await parent.getDirectoryHandle(part);
            } catch (error) {
              if (error.name !== "NotFoundError") throw error;
              dir = await parent.getDirectoryHandle(part, { create: true });
              undo.push(() => parent.removeEntry(part));
            }
          }
          if (!previous) {
            try {
              await dir.getFileHandle(name);
              throw Error("Local site file appeared during restore");
            } catch (error) {
              if (error.name !== "NotFoundError") throw error;
            }
          }
          const handle = await dir.getFileHandle(name, { create: !previous });
          if (!previous) undo.push(() => dir.removeEntry(name));
          else await verify(handle, previous);
          let mutated = false;
          const markMutated = () => {
            if (mutated) return;
            mutated = true;
            changed = true;
            if (previous) undo.push(() => writeFile(file.path, handle, previous));
          };
          await writeFile(file.path, handle, { size: file.size, chunks }, previous, markMutated);
          const current = await handle.getFile();
          if (current.size !== file.size) throw Error("Site file changed during restore");
          file.lastModified = current.lastModified;
        });
      }
      async function checkInventory(dir, prefix) {
        for await (const [name, handle] of dir.entries()) {
          const path = prefix + name;
          if (handle.kind === "directory") await checkInventory(handle, path + "/");
          else {
            if (!inventory.has(path)) throw Error("Site file added during restore");
            await verify(handle, inventory.get(path));
            inventory.delete(path);
          }
        }
      }
      await checkInventory(root, "");
      if (inventory.size) throw Error("Site file removed during restore");
      return plans.concat(removals);
    }

    function replaceLocal(entries, rollback = false) {
      const wanted = new Map(entries);
      let diff = false;
      if (rollback) {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (key !== null && !wanted.has(key)) localStorage.removeItem(key);
        }
      }
      for (const [key, value] of wanted) {
        const str = String(value);
        if (localStorage.getItem(key) !== str) {
          localStorage.setItem(key, str);
          diff = true;
        }
      }
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key !== null && !wanted.has(key)) {
          localStorage.removeItem(key);
          diff = true;
        }
      }
      return diff;
    }

    try {
      const files = await prepareFiles(data.opfs, data.opfsComplete);
      const originalLocal = [];
      if (data.localStorage && typeof data.localStorage === "object") {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key !== null) originalLocal.push([key, localStorage.getItem(key)]);
        }
      }
      const databases = await prepareDatabases(data.indexedDb);

      for (const { db, spec, backup } of databases) {
        if (db) {
          await replaceStores(db, spec.stores);
          undo.push(() => replaceStores(db, backup.stores));
          changed = true;
          continue;
        }
        if (backup) {
          await drop(backup.name);
          undo.push(() => build(backup));
          changed = true;
        }
        if (spec) {
          undo.push(() => drop(spec.name));
          await build(spec);
          changed = true;
        }
      }

      if (data.localStorage && typeof data.localStorage === "object") {
        undo.push(() => replaceLocal(originalLocal, true));
        if (replaceLocal(Object.entries(data.localStorage))) changed = true;
      }

      for (const applyFile of files) {
        await applyFile();
      }

      return JSON.stringify({ ok: true, changed, files: data.opfs });
    } catch (error) {
      for (const rollback of undo.reverse()) {
        try { await rollback(); } catch {}
      }
      return JSON.stringify({ ok: false, error: String(error?.message || error || "Hydration failed") });
    } finally {
      cleanupOpfsWorker();
      for (const db of open) {
        try { db.close(); } catch {}
      }
    }
    """#
}
