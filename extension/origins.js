"use strict";

// What a site's origins held when this device and the saved version last
// agreed. Every update is compared with it, one origin at a time: a change made
// here is kept and sent, a change made elsewhere is restored, and neither is
// mistaken for the other because another subdomain is closed.
// Only short digests are kept, inside the encrypted sync record.
async function originState(origin, files) {
  // Without files of its own, an origin is the same with or without the mark
  // that its list of files is complete.
  const data = { ...origin, opfsComplete: origin.opfsComplete ?? true };
  const short = async (value) => (await digest(value)).slice(0, 12);
  const keys = await Promise.all(Object.entries(data.localStorage || {}).map(async ([key, value]) =>
    [await short(key), await short([key, value]), recentDate(value) ? 0 : 1]));
  return {
    all: await storageDigest([data], files),
    rest: await storageDigest([{ ...data, localStorage: {} }], files),
    keys,
  };
}

async function originStates(origins, files) {
  const states = {};
  for (const data of origins) states[data.origin] = await originState(data, files);
  return states;
}

// A browser that does not sync a site's files sends neither files nor a mark.
// Its updates say nothing about them, so the ones on this device stay.
function withoutFiles(data) {
  return data.opfsComplete === undefined && data.opfsFileCount === undefined && !data.opfs?.length;
}

// An origin without storage and an origin nobody has seen yet are the same.
let noStorage;
async function sameState(a, b) {
  noStorage ??= await storageDigest([]);
  return (a?.all ?? noStorage) === (b?.all ?? noStorage);
}

// The version sq holds for a site. Undefined when it cannot be read.
async function savedSite(s, site) {
  const query = new URLSearchParams({ vaultId: config.vaultId });
  const saved = await api("/sites/" + encodeURIComponent(site) + "?" + query).catch(() => undefined);
  guard(s);
  if (!Array.isArray(saved?.origins) || saved.siteKey !== site) return;
  return { ...saved, cookies: saved.cookies || [], opfsManifests: saved.opfsManifests || [] };
}

function sameStamp(a, b) {
  return a?.epoch === b?.epoch && a?.nodeId === b?.nodeId;
}

// Versions saved by earlier releases have one digest for the whole site. Learn
// the rest while sq still holds that same version.
async function learnStates(s, site, base) {
  if (!base?.origins?.length || base.common || base.receiving) return;
  const saved = await savedSite(s, site);
  if (!saved || !sameStamp(saved, base)) return;
  const known = saved.origins.filter((data) => base.origins.includes(data.origin));
  base.common = {
    ...await originStates(base.origins.map((origin) => ({ origin })), []),
    ...await originStates(known, saved.opfsManifests),
  };
  await saveState(s);
}

// A page can save the time on every visit. Everything else can belong to a
// session, however short it is: a token, a user or whether someone is signed in.
function recentDate(value) {
  let time = NaN;
  if (/^\d{10}$/.test(value)) time = value * 1000;
  else if (/^\d{13}$/.test(value)) time = Number(value);
  else if (/^"?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)"?$/.test(value)) time = Date.parse(value.replaceAll('"', ""));
  return Math.abs(time - Date.now()) < 366 * 24 * 60 * 60 * 1000;
}

// How much an origin holds, by entry and by database store.
function originContents(data) {
  const contents = new Map();
  for (const [key, value] of Object.entries(data.localStorage || {})) if (value.length > 5 && !recentDate(value)) contents.set("key " + key, 1);
  for (const db of data.indexedDb || [])
    for (const store of db.stores || []) contents.set("store " + JSON.stringify([db.name, store.name]), store.records?.length || 0);
  return contents;
}

// Both sides used this origin before they ever synced it. The copy that holds
// everything the other one does is the one in use. Two different ones are not
// mixed: the user chooses.
function fullerOrigin(mine, theirs) {
  const here = originContents(mine), there = originContents(theirs);
  const within = (a, b) => [...a].every(([entry, count]) => count <= (b.get(entry) ?? -1));
  if (within(here, there)) return theirs;
  if (within(there, here)) return mine;
}

// Does a database here have a record that the update lacks? No page learns what
// another tab writes there, so it can be a sign-in even on a page nobody touched.
function ownRecords(mine, theirs) {
  const records = (data) => (data.indexedDb || []).flatMap((db) => (db.stores || []).flatMap((store) =>
    (store.records || []).map((record) => JSON.stringify([db.name, store.name, record.key ?? record.value]))));
  const there = new Set(records(theirs));
  return records(mine).some((record) => !there.has(record));
}

// Nothing here, apart from the time of a visit.
async function onlyDates(mine) {
  const { keys, rest } = await originState(mine, mine.opfs || []);
  return keys.every(([, , matters]) => !matters) && rest === (await originState({ origin: mine.origin }, [])).rest;
}

// Does `there` have every entry of `here`, with the same value?
function holdsAll(there, here) {
  const saved = new Map(there.keys.map(([id, hash]) => [id, hash]));
  return here.rest === there.rest && here.keys.every(([id, hash, matters]) => !matters || saved.get(id) === hash);
}

// The cookies of a site in the same form, without their expiry.
async function jarState(cookies) {
  const short = async (value) => (await digest(value)).slice(0, 12);
  return Promise.all(cookies.map(async (c) => {
    const key = cookieKey(c), value = String(c.value ?? "");
    return [await short(key), await short([key, value]), visitCookie(c.name, value) ? 0 : 1];
  }));
}

// Cookies that only count or date visits.
function visitCookie(name, value) {
  return recentDate(value) || (name.startsWith("_ga") && /^G[AS]\d\./.test(value));
}

// Session cookies that a browser restart dropped did not change.
function keptJar(jar, markers) {
  const ids = new Set((markers || []).map((m) => m.scopeHash?.slice(0, 12)));
  return (jar || []).filter(([id]) => ids.has(id));
}

// When this browser last took a session from another device.
function sessionSince(base, jar) {
  return base?.since !== undefined && !sessionChanged(base.jar, jar) ? base.since : Date.now();
}

// Did cookies change that can belong to a session?
function sessionChanged(before, now) {
  return !before || originChanges({ keys: before }, { keys: now }).any;
}

// What one side did since the last agreed state, apart from saving the time.
function originChanges(common, state) {
  const before = new Map(common.keys.map(([id, hash, matters]) => [id, { hash, matters }]));
  const now = new Map(state.keys.map(([id, hash, matters]) => [id, { hash, matters }]));
  const rest = state.rest !== common.rest;
  const written = [...now].filter(([id, { hash, matters }]) => matters && before.get(id)?.hash !== hash).map(([id]) => id);
  const removed = [...before].filter(([id]) => !now.has(id)).map(([id]) => id);
  const held = [...now].filter(([, { matters }]) => matters).map(([id]) => id);
  return { rest, written, removed, held, any: rest || written.length > 0 || removed.length > 0, clears: !rest && !written.length && removed.length > 0 };
}

// Choose between an update and what this device holds now. The entries of an
// origin belong together, so one side is always used as a whole. `common` is
// what both had before. Returns the data to `use`. A `clash` means that sq has
// to keep a copy of the other side first, which `offered` confirms for what is
// here now. Without either, only the user can tell.
async function chooseOrigin(common, mine, theirs, theirFiles, offered) {
  const here = await originState(mine, mine.opfs), there = await originState(theirs, theirFiles);
  if (here.all === there.all || here.all === common?.all) return { use: theirs };
  const none = await originState({ origin: mine.origin }, []);
  // Files on this device would have to be kept by reference.
  const files = mine.opfs?.length || theirs.opfs?.length || theirFiles?.length;
  const keep = theirs.keepFiles ? { use: { ...mine, opfs: [], keepFiles: true } } : files ? {} : { use: mine };
  if (!common) {
    if (here.all === none.all) return { use: theirs };
    if (there.all === none.all) return keep;
    const fuller = fullerOrigin(mine, theirs);
    return fuller === mine ? keep : fuller ? { use: theirs } : {};
  }
  const ours = originChanges(common, here), other = originChanges(common, there);
  if (!ours.any) return { use: theirs };
  if (!other.any) return keep;
  if (ours.clears && other.clears) {
    if (ours.held.every((id) => other.held.includes(id))) return keep;
    if (other.held.every((id) => ours.held.includes(id))) return { use: theirs };
    return {};
  }
  if (ours.clears || other.clears) {
    const [clears, writes] = ours.clears ? [ours, other] : [other, ours];
    // The side that removed everything the other one renewed comes last.
    const renewed = writes.written.filter((id) => common.keys.some(([known]) => known === id));
    const wins = !writes.rest && (renewed.length ? renewed.every((id) => clears.removed.includes(id)) : !clears.held.length);
    if (!wins) return {};
    return ours.clears ? keep : { use: theirs };
  }
  return offered === here.all ? { use: theirs } : { clash: true };
}

// A file that has not been written since the last sync is the one saved then.
// `saved` holds the files of the same page.
function knownFiles(files, saved) {
  return (files || []).map((file) => saved?.find((prior) => prior.path === file.path && prior.size === file.size && prior.lastModified === file.lastModified) ?? file);
}
