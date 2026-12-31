"use strict";

const encoder = new TextEncoder();

async function digest(value) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Keep private URLs and recovery snapshots out of plain-text extension preferences.
// Bind each ciphertext to the vault and record name. The local token stays in trusted storage.
async function stateKey(token, vaultId) {
  const source = await crypto.subtle.importKey("raw", encoder.encode(token), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(vaultId),
      info: encoder.encode("squishy-extension-state-v1"),
    },
    source,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function pack(bytes) {
  if (typeof CompressionStream !== "function" || typeof Blob !== "function" || typeof Response !== "function")
    return { bytes };
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), enc: "gzip" };
}

async function unpack(bytes, enc) {
  if (enc !== "gzip") return new Uint8Array(bytes);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function encryptPrivate(s, key, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await pack(encoder.encode(JSON.stringify(value)));
  const bytes = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(key) },
      s.key,
      packed.bytes,
    ),
  );
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  const record = { iv: [...iv], data: btoa(binary) };
  if (packed.enc) record.enc = packed.enc;
  return record;
}

async function savePrivate(s, key, value, others = {}) {
  const record = await encryptPrivate(s, key, value);
  guard(s);
  await chrome.storage.local.set({ ...others, [key]: record });
}

async function loadPrivate(s, key) {
  const entry = (await chrome.storage.local.get(key))[key];
  if (entry) return openPrivate(s, key, entry);
}

async function openPrivate(s, key, entry) {
  const bytes = Uint8Array.from(atob(entry.data), (c) => c.charCodeAt(0));
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(entry.iv), additionalData: encoder.encode(key) },
    s.key,
    bytes,
  );
  const plain = await unpack(decrypted, entry.enc);
  return JSON.parse(new TextDecoder().decode(plain));
}

// What is known about the use of open pages. If the disk refuses it, Chrome's
// memory keeps it for the next worker, since a page says it only once. The count
// tells which of the two is newer.
function pageNotes(s) {
  s.noted = (s.noted || 0) + 1;
  return {
    noted: s.noted,
    touched: [...s.touched],
    documents: [...s.documents].map(([site, ids]) => [site, [...ids].filter(([, open]) => open).map(([id]) => id)]),
  };
}

async function keepNotes(s) {
  const key = "notes:" + s.stateKey, record = await encryptPrivate(s, key, pageNotes(s));
  guard(s);
  await chrome.storage.session.set({ [key]: record });
}

async function readSavedState(token, vaultId, instanceId) {
  const state = {
    stateKey: "sync:" + vaultId,
    recoveryKey: "recovery:" + vaultId,
    key: await stateKey(token, vaultId),
  };
  let saved = (await loadPrivate(state, state.stateKey)) || {};
  // A deliberate link to a replacement Identity starts with independent
  // cursors and backups. Leave the previous Identity's ciphertext untouched.
  if (instanceId && saved.instanceId && instanceId !== saved.instanceId) {
    state.stateKey += "@" + instanceId;
    state.recoveryKey += "@" + instanceId;
    saved = (await loadPrivate(state, state.stateKey)) || {};
  }
  state.instanceId = saved.instanceId || instanceId;
  return { state, saved };
}

async function readState(token, vaultId, instanceId) {
  const { state, saved } = await readSavedState(token, vaultId, instanceId);
  state.identityName = saved.identityName;
  state.bookmarks = new Map(saved.bookmarks);
  state.history = new Map(saved.history);
  state.versions = new Map(saved.versions);
  state.captureWarnings = new Map(saved.captureWarnings);
  const notesKey = "notes:" + state.stateKey, entry = (await chrome.storage.session.get(notesKey))[notesKey];
  // Notes from before this browser was linked again have another key.
  const kept = entry && await openPrivate(state, notesKey, entry).catch(() => {});
  const notes = kept && kept.noted > (saved.noted || 0) ? kept : saved;
  state.keptNotes = Boolean(entry);
  state.noted = notes.noted;
  state.touched = new Map(notes.touched);
  state.documents = new Map((notes.documents || []).map(([site, ids]) => [site, new Map(ids.map((id) => [id, true]))]));
  const keys = chrome.storage.local.getKeys
    ? await chrome.storage.local.getKeys()
    : Object.keys(await chrome.storage.local.get(null));
  const backups = new Map();
  for (const key of keys) {
    if (key !== state.recoveryKey && !key.startsWith(state.recoveryKey + ":")) continue;
    const backup = await loadPrivate(state, key);
    if (backup) backups.set(key, backup);
    else await chrome.storage.local.remove(key);
  }
  const retained = new Set([...backups.values()].flatMap((data) => backupKeys(state, data.opfs)));
  const abandoned = keys.filter((key) => key.startsWith(backupPrefix(state)) && !retained.has(key));
  if (abandoned.length) await chrome.storage.local.remove(abandoned);
  return { state, saved, backups };
}

// DBSC binds a session to this Chrome profile's cookie jar, not to the linked
// Identity. Keep the protected sites in one profile-wide record so unlinking,
// relinking or a replaced Identity never syncs a bound cookie. Signals count
// only after consent, and the record's key is created with the first protected
// site, so neither an unlinked profile nor an ordinary start writes anything.
const BOUND_KEY = "bound:profile";
let boundSites = [];
let boundRecord;

async function boundKey(record, create) {
  if (record.key) return true;
  let { profileSecret } = await chrome.storage.local.get("profileSecret");
  if (!profileSecret) {
    // Fail closed if an encrypted bound-sites record exists without its profile secret.
    if (!create) {
      const existing = (await chrome.storage.local.get(BOUND_KEY))[BOUND_KEY];
      if (existing !== undefined) throw new PublicError("Unable to unlock protected sites.");
      return false;
    }
    profileSecret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    await chrome.storage.local.set({ profileSecret });
  }
  record.key = await stateKey(profileSecret, CONTEXT);
  return true;
}

function openBoundSites() {
  if (boundRecord) return boundRecord.loading;
  const record = (boundRecord = {});
  record.loading = (async () => {
    const saved = (await boundKey(record, false)) ? (await loadPrivate(record, BOUND_KEY)) || [] : [];
    // Keep signals received while the record was loading.
    const known = new Map(saved.map((item) => [item.siteKey, item]));
    const count = known.size;
    for (const item of boundSites) if (!known.has(item.siteKey)) known.set(item.siteKey, item);
    boundSites = [...known.values()];
    policy = sitePolicy(policy.hosts, boundSites);
    return known.size !== count;
  })().then(
    (added) => {
      if (added) saveBoundSites().catch(reportBoundSites);
    },
    (e) => {
      // Retry on the next open. Sync stays stopped until the record is readable.
      if (boundRecord === record) boundRecord = undefined;
      throw e;
    },
  );
  record.loading.catch(() => {});
  return record.loading;
}

// One writer, so a removal and a new signal never overwrite each other.
function saveBoundSites() {
  openBoundSites();
  const record = boundRecord;
  record.dirty = true;
  record.saving ??= (async () => {
    try {
      await record.loading;
      await boundKey(record, true);
      while (record.dirty && record === boundRecord) {
        record.dirty = false;
        const encrypted = await encryptPrivate(record, BOUND_KEY, boundSites);
        if (record !== boundRecord) return;
        await chrome.storage.local.set({ [BOUND_KEY]: encrypted });
      }
      record.saveFailed = false;
    } catch (e) {
      record.dirty = true;
      record.saveFailed = true;
      throw e;
    } finally {
      record.saving = null;
    }
  })();
  return record.saving;
}

async function loadState(s, prepared) {
  const { state, backups } = prepared ?? (await readState(config.daemonToken, config.vaultId, config.instanceId));
  guard(s);
  await openBoundSites();
  guard(s);
  Object.assign(s, state);
  if (!vaults.length && s.identityName) vaults = [{ vaultId: config.vaultId, name: s.identityName }];
  // Keep excluded backups encrypted in their original slots. A new restore must
  // never overwrite one or reveal an origin in its storage key.
  if (backups.has(s.recoveryKey)) s.recoveryKey += ":" + crypto.randomUUID();
  for (const [recoveryKey, backup] of backups) {
    if (!allowed(backup.origin)) continue;
    s.pending.set(backup.origin, {
      siteKey: siteKeyForHost(new URL(backup.origin).hostname),
      data: backup,
      recovery: true,
      recoveryKey,
    });
  }
}

// A busy connection may acknowledge hundreds of sites while a write is in progress.
// Persist the most recent state once for that batch.
function saveState(s) {
  s.dirty = true;
  s.revision = (s.revision || 0) + 1;
  if (!s.saving) s.saving = persistChanges(s);
  return s.saving;
}

// Other changes share a save. When only one of theirs failed, this one is saved.
async function saveOwn(s) {
  const saving = saveState(s), mine = s.revision;
  await saving.catch((e) => {
    if (!(s.written >= mine)) throw e;
  });
}

async function persistChanges(s) {
  try {
    while (s.dirty) {
      guard(s);
      s.dirty = false;
      // Backups of finished restores end in the same write as the new state, so
      // that a restart never offers to recover one of them.
      const spent = [...(s.spent || [])], revision = s.revision;
      await savePrivate(s, s.stateKey, {
        instanceId: s.instanceId,
        identityName: s.identityName,
        bookmarks: [...s.bookmarks],
        history: [...s.history],
        versions: [...s.versions],
        captureWarnings: [...s.captureWarnings],
        ...pageNotes(s),
      }, Object.fromEntries(spent.map((key) => [key, null])));
      s.written = revision;
      for (const key of spent) s.spent.delete(key);
      if (s.keptNotes) await chrome.storage.session.set({ ["notes:" + s.stateKey]: null }).then(() => { s.keptNotes = false; }, () => {});
    }
  } catch (e) {
    s.keptNotes = true;
    // Whoever changes them meanwhile hears of this failure too.
    do {
      s.dirty = false;
      await keepNotes(s).catch(() => {});
    } while (s.dirty);
    throw e;
  } finally {
    s.saving = null;
  }
}
