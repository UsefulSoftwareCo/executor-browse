"use strict";

const OPFS_CHUNK = 1024 * 1024;

// Treat the document as untrusted. Never forward exception text, document
// diagnostics or retry instructions across the worker's public boundary.
const CAPTURE_REASONS = {
  INJECTION_DENIED: ["injection", "execute", false, "Allow Executor Browse to access this site in Chrome."],
  INJECTION_POLICY: ["injection", "execute", false, "Browser policy prevents reading this page."],
  INJECTION_INTERRUPTED: ["injection", "execute", true, "Chrome interrupted the page read."],
  INJECTION_NO_RESULT: ["injection", "execute", true, "Chrome returned no site data."],
  INJECTION_INVALID_RESULT: ["injection", "execute", false, "Chrome returned an invalid snapshot."],
  DOCUMENT_GONE: ["document", "check", false, "The page closed or navigated."],
  LOCAL_STORAGE_DENIED: ["localStorage", "read", false, "Chrome blocked local storage access."],
  LOCAL_STORAGE_CHANGED: ["localStorage", "read", true, "Local storage changed while being read."],
  IDB_UNAVAILABLE: ["indexedDB", "enumerate", false, "This page cannot list its databases."],
  IDB_BLOCKED: ["indexedDB", "open", true, "Another connection blocked the database."],
  IDB_OPEN_TIMEOUT: ["indexedDB", "open", true, "The database took too long to open."],
  IDB_VERSION_CHANGED: ["indexedDB", "transaction", true, "The database changed version while being read."],
  IDB_TRANSACTION_CLOSED: ["indexedDB", "transaction", true, "The database closed during the read."],
  IDB_TRANSACTION_TIMEOUT: ["indexedDB", "transaction", true, "The database read timed out."],
  IDB_ABORTED: ["indexedDB", "transaction", true, "The database stopped the read."],
  IDB_NON_EXTRACTABLE_KEY: ["indexedDB", "encode", false, "The site uses a key that Chrome cannot export."],
  IDB_KEY_EXPORT_FAILED: ["indexedDB", "encode", false, "Chrome could not export a site key."],
  IDB_UNSUPPORTED_RECORD: ["indexedDB", "encode", false, "A database record has an unsupported format."],
  IDB_CYCLIC_RECORD: ["indexedDB", "encode", false, "A database record contains a circular reference."],
  IDB_ACCESS_DENIED: ["indexedDB", "enumerate", false, "Chrome blocked database access."],
  STORAGE_QUOTA: ["storage", "read", false, "The site reached its storage quota."],
  OPFS_UNAVAILABLE: ["opfs", "inventory", false, "Site file storage is unavailable on this page."],
  OPFS_BUSY: ["opfs", "read", true, "Another process is using the site files."],
  OPFS_NOT_READABLE: ["opfs", "read", true, "Chrome could not read the site files."],
  OPFS_CHANGED: ["opfs", "inventory", true, "Site files changed during sync."],
  OPFS_ACCESS_DENIED: ["opfs", "read", false, "Chrome blocked access to site files."],
  OPFS_SHORT_READ: ["opfs", "read", true, "Chrome returned incomplete site files."],
  OPFS_INVALID_RECEIPT: ["opfs", "upload", false, "The companion could not verify the file upload."],
  CAPTURE_UNKNOWN: ["capture", "read", true, "Chrome could not read this site’s storage."],
};

function captureIssue(origin, code, detail) {
  if (typeof code !== "string" || !Object.hasOwn(CAPTURE_REASONS, code)) code = "INJECTION_INVALID_RESULT";
  const [subsystem, fallback, retryable, reason] = CAPTURE_REASONS[code];
  const operation = ["inventory", "read", "open", "transaction", "enumerate", "encode"].includes(detail?.operation)
    ? detail.operation : fallback;
  const name = ["SecurityError", "NotAllowedError", "QuotaExceededError", "InvalidStateError",
    "NoModificationAllowedError", "NotFoundError", "NotReadableError", "TypeMismatchError",
    "TransactionInactiveError", "VersionError", "AbortError"].includes(detail?.name) ? detail.name : "Error";
  return { origin, subsystem, operation, name, code, reason, retryable };
}

class CaptureFailure extends Error {
  constructor(origin, code, detail) {
    const issue = captureIssue(origin, code, detail);
    super(issue.reason);
    this.issue = issue;
  }
}

function injectionCode(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (/policy|extensions gallery|chrome:\/\//i.test(message)) return "INJECTION_POLICY";
  if (/permission|cannot access|access denied/i.test(message)) return "INJECTION_DENIED";
  if (/no tab|no document|tab (was )?closed|navigated/i.test(message)) return "DOCUMENT_GONE";
  if (/frame|interrupt|context|detached|removed/i.test(message)) return "INJECTION_INTERRUPTED";
  return "CAPTURE_UNKNOWN";
}

function validInventory(files) {
  return Array.isArray(files) && files.every((f) =>
    typeof f?.path === "string" && f.path.split("/").every((p) => p && p !== "." && p !== "..") &&
    Number.isSafeInteger(f.size) && f.size >= 0 && Number.isSafeInteger(f.lastModified)) &&
    new Set(files.map((f) => f.path)).size === files.length;
}

async function injectCapture(s, target, func, args) {
  guard(s);
  const [origin, filesOnly] = args;
  let results;
  try {
    results = await chrome.scripting.executeScript({ target, func, args });
  } catch (e) {
    guard(s);
    throw new CaptureFailure(origin, injectionCode(e));
  }
  guard(s);
  if (!Array.isArray(results) || !results.length || results[0]?.result == null)
    throw new CaptureFailure(origin, "INJECTION_NO_RESULT");
  const [{ result, documentId }] = results;
  if (target.documentIds && documentId !== target.documentIds[0])
    throw new CaptureFailure(origin, "DOCUMENT_GONE");
  if (results.length === 1 && result.ok === false && result.issue?.origin === origin)
    throw new CaptureFailure(origin, result.issue.code, result.issue);
  const { value } = result;
  if (results.length !== 1 || result.ok !== true || typeof documentId !== "string" || !documentId)
    throw new CaptureFailure(origin, "INJECTION_INVALID_RESULT");
  if (func === readSiteFileChunk) {
    if (typeof value !== "string") throw new CaptureFailure(origin, "INJECTION_INVALID_RESULT");
  } else if (filesOnly) {
    if (!validInventory(value)) throw new CaptureFailure(origin, "INJECTION_INVALID_RESULT");
  } else {
    if (value?.skippedOpfs) throw new CaptureFailure(origin, "OPFS_SHORT_READ");
    if (value?.origin !== origin || value.skippedRecords || !value.localStorage ||
        typeof value.localStorage !== "object" || Array.isArray(value.localStorage) ||
        !Object.values(value.localStorage).every((v) => typeof v === "string") ||
        !Array.isArray(value.indexedDb) || !value.indexedDb.every((db) =>
          typeof db?.name === "string" && Array.isArray(db.stores) && db.stores.every((store) =>
            typeof store?.name === "string" && Array.isArray(store.records) &&
            store.records.every((record) => record && Object.hasOwn(record, "value")))) ||
        !Array.isArray(value.opfs) || !value.opfs.every((file) =>
          typeof file?.path === "string" && typeof file.b64 === "string") ||
        !validInventory(value.opfsPending) || (value.opfs.length && value.opfsPending.length) ||
        value.opfsComplete !== !value.opfsPending.length)
      throw new CaptureFailure(origin, "INJECTION_INVALID_RESULT");
  }
  return { documentId, value };
}

function decodeChunk(b64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function readChunk(s, target, origin, file, offset, length) {
  const { value } = await injectCapture(s, target, readSiteFileChunk, [origin, file, offset, length]);
  try {
    const bytes = decodeChunk(value);
    if (bytes.length === length) return { bytes, b64: value };
  } catch {
    throw new CaptureFailure(origin, "INJECTION_INVALID_RESULT");
  }
  throw new CaptureFailure(origin, "OPFS_SHORT_READ");
}

async function uploadFile(s, target, origin, file, check) {
  const { path, size, lastModified } = file;
  const query = new URLSearchParams({
    vaultId: config.vaultId, origin, path, total: size, lastModified, device: crypto.randomUUID(),
  });
  for (let offset = 0; ; offset += OPFS_CHUNK) {
    const length = Math.min(OPFS_CHUNK, size - offset);
    const { bytes } = await readChunk(s, target, origin, file, offset, length);
    check();
    query.set("offset", offset);
    let receipt;
    try {
      receipt = await companionRequest("/opfs/chunk?" + query, config, {
        method: "PUT", body: bytes, contentType: "application/octet-stream",
      });
    } catch (e) {
      if (e instanceof SyntaxError) throw new CaptureFailure(origin, "OPFS_INVALID_RECEIPT");
      throw e;
    }
    check();
    const end = offset + length;
    if (receipt?.origin !== origin || receipt.path !== path || receipt.size !== end || receipt.complete !== (end === size))
      throw new CaptureFailure(origin, "OPFS_INVALID_RECEIPT");
    if (receipt.complete) {
      if (typeof receipt.rootHash !== "string" || !/^[a-f0-9]{64}$/.test(receipt.rootHash))
        throw new CaptureFailure(origin, "OPFS_INVALID_RECEIPT");
      return { origin, path, size, lastModified, rootHash: receipt.rootHash };
    }
  }
}

async function finishInventory(s, target, data, transfer) {
  const files = data.opfsPending;
  delete data.opfsPending;
  if (!files?.length) return [];
  if (!target.documentIds[0]) throw new PublicError("Missing capture document.");
  const refs = [];
  for (const file of files) {
    guard(s);
    refs.push(await transfer(file));
  }
  // Detect replacements, additions and deletions during a long transfer before
  // publishing the manifest or allowing a restore to modify the original.
  guard(s);
  const check = await injectCapture(s, target, captureOriginStorage, [data.origin, true]);
  if (JSON.stringify(check.value) !== JSON.stringify(files))
    throw new CaptureFailure(data.origin, "OPFS_CHANGED");
  data.opfsComplete = true;
  return refs;
}

async function captureForSync(s, tabId, origin, previous, cycle) {
  function check() {
    guard(s);
    if (cycle.cancelled || cycle.socket !== s.socket) throw new CaptureFailure(origin, "DOCUMENT_GONE");
  }
  const known = cycle.uploads.get(origin) ??
    new Map(previous?.filter((f) => f.origin === origin).map((f) => [f.path, f]));
  cycle.uploads.set(origin, known);
  const priorDocument = cycle.documents.get(tabId);
  const target = priorDocument ? { tabId, documentIds: [priorDocument] } : { tabId };
  try {
    const { documentId, value: data } = await injectCapture(s, target, captureOriginStorage, [origin]);
    check();
    cycle.documents.set(tabId, documentId);
    const document = { tabId, documentIds: [documentId] };
    const files = await finishInventory(s, document, data, async (file) => {
      check();
      const prior = known.get(file.path);
      if (prior && prior.size === file.size && prior.lastModified === file.lastModified) return prior;
      const uploaded = await uploadFile(s, document, origin, file, check);
      known.set(file.path, uploaded);
      return uploaded;
    });
    return { ok: true, value: { data, files } };
  } catch (e) {
    if (!(e instanceof CaptureFailure)) throw e;
    return { ok: false, issue: e.issue };
  }
}

// Recovery must survive a worker restart and the companion garbage-collecting
// uncommitted uploads. Store encrypted chunks locally until the restore commits.
function backupPrefix(s) {
  return "opfs:" + JSON.stringify(s.stateKey) + ":";
}

function backupKeys(s, files) {
  const keys = [];
  for (const file of files || []) {
    if (!file.backupId) continue;
    for (let offset = 0; offset < file.size; offset += OPFS_CHUNK)
      keys.push(backupPrefix(s) + file.backupId + ":" + offset);
  }
  return keys;
}

async function backupSiteFiles(s, target, data, keys) {
  const files = await finishInventory(s, target, data, async (file) => {
    const backupId = crypto.randomUUID();
    for (let offset = 0; offset < file.size; offset += OPFS_CHUNK) {
      const length = Math.min(OPFS_CHUNK, file.size - offset);
      const { b64 } = await readChunk(s, target, data.origin, file, offset, length);
      const key = backupPrefix(s) + backupId + ":" + offset;
      keys.push(key);
      await savePrivate(s, key, b64);
    }
    return { ...file, backupId };
  });
  if (files.length) data.opfs = files;
}

async function readRestoreChunk(s, restore, { path, offset, original }) {
  const recovery = restore.pending.recovery;
  const files = original ? restore.original.opfs : restore.pending.data.opfs;
  const file = files?.find((entry) => entry.path === path);
  if (!file || typeof original !== "boolean" || !Number.isSafeInteger(offset) ||
      offset < 0 || offset >= file.size || offset % OPFS_CHUNK)
    throw new PublicError("Invalid restore request.");
  const length = Math.min(OPFS_CHUNK, file.size - offset);
  let b64;
  if (original || recovery) {
    if (!file.backupId) throw new PublicError("Missing backup.");
    b64 = await loadPrivate(s, backupPrefix(s) + file.backupId + ":" + offset);
    if (typeof b64 !== "string" || decodeChunk(b64).length !== length) throw new PublicError("Incomplete backup.");
  } else {
    const query = new URLSearchParams({ vaultId: config.vaultId, rootHash: file.rootHash, offset, length });
    b64 = await companionRequest("/opfs/file?" + query, config, {
      method: "GET",
      async read(res) {
        const range = "bytes " + offset + "-" + (offset + length - 1) + "/" + file.size;
        if (res.status !== 206 || res.headers.get("Content-Range") !== range) {
          await res.body?.cancel();
          throw new PublicError("Invalid site file range.");
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length !== length) throw new PublicError("Incomplete site file.");
        if (bytes.toBase64) return bytes.toBase64();
        let raw = "";
        for (let i = 0; i < length; i += 32768) raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
        return btoa(raw);
      },
    });
  }
  guard(s);
  if (s.restores.get(restore.pending.data.origin) !== restore || restore.complete)
    throw new PublicError("Restore cancelled.");
  return { ok: true, b64 };
}
