"use strict";

// The first sync of a site that another device has already synced. This browser
// has agreed on no version of it yet, so whatever it holds is its own. Cookies
// and page storage belong together: they are offered to sq as one version, and
// replaced in one step on every open page or not at all. A page that is closed
// at that moment follows when it is next opened.

const ANSWER_LIMIT = 15 * 1000;
const ANSWER_AGE = 5 * 60 * 1000;

// This browser has nothing in common with any saved version of the site.
function neverSynced(version) {
  if (!version) return true;
  const none = (states) => !Object.keys(states || {}).length;
  return version.first ?? Boolean(version.lost && none(version.common) && none(version.before));
}

function firstPending(s, site) {
  return [...s.pending.values()].find((item) => item.first && item.siteKey === site);
}

function queueFirstSync(s, site) {
  if (s !== current || !firstPending(s, site)) return;
  schedule(s, "first:" + site, AUTO_RESTORE_DELAY, () => {
    // One attempt at a time, like every other automatic restore.
    const run = (s.autoRestoring || Promise.resolve()).then(() => runFirstSync(s, site));
    s.autoRestoring = run.catch(() => {});
    return s.autoRestoring;
  });
}

function runFirstSync(s, site, user = false) {
  return siteTask(s, site, async () => {
    const waiting = firstPending(s, site);
    const result = waiting ? await firstSync(s, site, waiting.msg, user) : "gone";
    // A newer version can have arrived meanwhile.
    if (result !== "offered" && !s.sentBundles.has(site) && !firstPending(s, site)) await stageDeferred(s, site);
    return result;
  });
}

// From the popup. sq first has to keep what is here, so this can take two steps.
async function applyFirstSync(s, site) {
  s.offers.delete(site);
  // sq answers at once or the connection is lost. Nobody waits longer for it.
  const end = Date.now() + ANSWER_LIMIT;
  for (let i = 0; i <= OFFER_ATTEMPTS; i++) {
    if (s.restores.size || [...s.pending.values()].some((p) => p.recovery))
      throw new PublicError("Finish the previous restore first.");
    const result = await runFirstSync(s, site, true);
    if (result === "done") return { ok: true, reloaded: true };
    // Settled another way, as when sq preferred what is here, or not at all.
    if (result === "gone" && s.accepted && !s.deferredBundles.has(site)) {
      const version = s.versions.get(site);
      if (version && !version.receiving && !neverSynced(version)) return { ok: true, reloaded: true };
    }
    if (result === "cancelled") throw new PublicError("Restore cancelled.");
    if (result !== "offered") break;
    const waited = s.answers.get(site);
    if (waited) schedule(s, "answer:" + site, Math.max(0, end - Date.now()), () => waited.resolve("late"));
    if ((await waited?.promise) === "late") break;
    guard(s);
  }
  throw new PublicError("Could not save what is on this device yet. Try again.");
}

function answered(s, site) {
  s.answers.get(site)?.resolve();
  s.answers.delete(site);
}

// Waits for a page of the site. Runs inside the site's task.
async function stageFirst(s, bundle, local, tabs) {
  const { siteKey, origins, states } = bundle;
  if (s.sentBundles.has(siteKey) || s.failedSites.has(siteKey)) return holdBundle(s, bundle);
  for (const [origin, pending] of s.pending) {
    if (pending.siteKey !== siteKey) continue;
    if (pending.error && error === pending.error) error = "";
    s.pending.delete(origin);
  }
  const base = s.versions.get(siteKey);
  if (!s.firstVisits.has(siteKey)) {
    const before = cookieValues(local);
    s.firstVisits.set(siteKey, { empty: !base && !local.length, before, now: new Map(before), gone: new Map(), pages: new Map() });
    // Nobody knows what happened on a page that was open already, unless the site
    // has been watched since before the worker last stopped.
    const watched = s.touched.get(siteKey);
    if (watched === true) siteUsed(s, siteKey);
    else if (base || local.length) s.touched.set(siteKey, "known");
    else if (watched === undefined) s.touched.set(siteKey, false);
    for (const [origin, tabId] of tabs)
      if (watched === undefined || watched === true || (await visitBefore(s, { tabId }))?.started !== false) siteUsed(s, siteKey, origin, { stored: await storedOn(s, tabId), open: true });
  }
  const held = [];
  for (const data of origins) if (!(await sameState(states[data.origin]))) held.push(data);
  if (!tabs.size && !held.length) return firstSync(s, siteKey, bundle);
  if (base) await markAwaitingWinner(s, siteKey);
  await watchFirstVisit(siteKey);
  // A page can have opened just before that, and is not watched then.
  for (const tab of await visibleTabs(s))
    if (siteKeyForHost(new URL(tab.url).hostname) === siteKey) lookAtPage(s, siteKey, tab.id, true);
  saveState(s).catch(() => {});
  for (const data of held) s.pending.set(data.origin, { siteKey, msg: bundle, first: true, data: restoreData(data, bundle) });
  for (const origin of tabs.keys()) joinFirstSync(s, origin, bundle);
  queueFirstSync(s, siteKey);
  paint();
}

function emptyPage(origin) {
  return { origin, localStorage: {}, indexedDb: [], opfs: [], opfsComplete: true };
}

// A page that the update does not know takes part too.
function joinFirstSync(s, origin, msg) {
  if (s.pending.has(origin)) return;
  const siteKey = msg.siteKey, theirs = msg.origins.find((data) => data.origin === origin);
  s.pending.set(origin, {
    siteKey, msg, first: true,
    data: theirs ? restoreData(theirs, msg) : emptyPage(origin),
  });
}

// A cookie that can hold a session. Nothing tells how it got here, since a frame
// can sign in on its own.
function possibleSession({ name, value, httpOnly }) {
  return httpOnly || (!visitCookie(name, String(value ?? "")) && String(value ?? "").length >= 8);
}

function sessionStates(before, now) {
  return originChanges(before, now).any;
}

// Cookies as someone can have changed them. Saving the time is the site's doing.
function cookieValues(cookies) {
  return new Map(cookies.filter((c) => !visitCookie(c.name, String(c.value ?? ""))).map((c) => [cookieKey(c), c.value]));
}

// Follows a site's cookies while its first update waits. Chrome says which ran
// out and which were removed. One that comes back as it was changes nothing, but
// a guest after a sign-out does.
function noteCookie(first, key, cookie, { removed, cause }) {
  if (!first || visitCookie(cookie.name, String(cookie.value ?? ""))) return;
  if (!removed) {
    if (first.gone.get(key) === cookie.value) first.gone.delete(key);
    first.now.set(key, cookie.value);
    return;
  }
  first.now.delete(key);
  // What a site sets and removes before anyone touches it is its own affair.
  if ((first.used || first.before.has(key)) && !first.gone.has(key) && !["overwrite", "expired", "evicted"].includes(cause))
    first.gone.set(key, cookie.value);
}

// Someone clicks or types on the site while its first update waits. A sign-in
// can follow at once, so no cookie is read here. The page sends what it stores.
function siteUsed(s, site, origin, { stored, late, open } = {}) {
  const saving = s && origin ? noteTouched(s, site) : undefined;
  const first = s?.firstVisits.get(site);
  if (!first) return saving;
  first.used ??= new Map(late ? first.before : first.now);
  first.clicked ||= !open;
  if (origin && !first.pages.has(origin)) first.pages.set(origin, stored);
  return saving;
}

// The pages that opened since the first update came, while nobody is known to
// have used the site. They are saved, as the worker can stop at any time.
function openPages(s, site) {
  if (s?.touched.get(site) !== false || !neverSynced(s.versions.get(site))) return;
  if (!s.documents.has(site)) s.documents.set(site, new Map());
  return s.documents.get(site);
}

// What before.js says about its page.
function pageNote(s, message, { url, documentId }) {
  const { hostname, origin } = new URL(url), site = siteKeyForHost(hostname);
  if (message.type === "siteUsed" || message.late) return siteUsed(s, site, origin, message);
  const documents = openPages(s, site);
  if (!documents) return;
  documents.set(documentId, message.type === "siteOpened");
  return saveOwn(s).catch(() => {});
}

// A page that came back from Chrome's memory, or that opened just before the
// site was watched, says nothing by itself.
function lookAtPage(s, site, tabId, strict) {
  if (!openPages(s, site)) return;
  const look = chrome.scripting.executeScript({ target: { tabId }, func: storageBefore }).then(([{ documentId, result }]) => {
    const documents = openPages(s, site);
    if (!documents || documents.has(documentId)) return;
    if (result === null) return noteTouched(s, site);
    documents.set(documentId, true);
    return saveOwn(s);
  }).catch(() => { if (strict) return noteTouched(s, site); }).finally(() => s.looks.delete(look));
  s.looks.set(look, site);
}

// Is every page that was open since the update came still here, or closed after
// saying that nobody used it?
function allSeen(s, site, pages) {
  const documents = openPages(s, site), here = new Set(pages.flatMap((page) => page.documents));
  return Boolean(documents) && [...documents].every(([id, open]) => !open || here.has(id));
}

// From now on the site's pages tell when they are used. One that was open before
// tells nothing, so a sign-in there has to be expected.
async function watchLacking(s, site) {
  await watchFirstVisit(site);
  if (s.touched.has(site)) return;
  const used = await usedNow(s, site);
  // A click can have been noted meanwhile.
  if (!s.touched.has(site)) s.touched.set(site, used);
  await saveState(s);
}

// Has anyone used an open page of the site? One that Chrome put to sleep cannot say.
async function usedNow(s, site, except) {
  const tabs = (await visibleTabs(s)).filter((tab) => originOf(tab.url) !== except && siteKeyForHost(new URL(tab.url).hostname) === site);
  const visits = await Promise.all(tabs.map((tab) => visitBefore(s, { tabId: tab.id })));
  return visits.some((visit) => ![false, "own"].includes(visit?.started));
}

// One page can pass a sign-in on to another, and be closed again by the time that
// one gets its storage. So the note is for the whole site, and is saved.
function noteTouched(s, site) {
  if (s.touched.get(site)) return;
  s.touched.set(site, true);
  return saveOwn(s).catch(() => {});
}

async function storedOn(s, tabId) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func: readStored }).catch(() => null);
  guard(s);
  return results?.length === 1 ? results[0].result ?? undefined : undefined;
}

function readStored() {
  try {
    return { ...localStorage };
  } catch {
    return null;
  }
}

// Did the site's cookies change here while the update waited? Any change can be
// a sign-in or a sign-out, so nothing guesses what it looks like.
function changedHere({ before, gone }, cookies) {
  return gone.size > 0 || [...cookieValues(cookies)].some(([key, value]) => before.get(key) !== value);
}

// The same for what a page stores.
async function pageChanged({ used, clicked, pages }, page) {
  if (!used || page.empty || page.equal) return false;
  // Nobody knows when a database changed, or a page that sent nothing.
  const stored = pages.get(page.origin);
  if (!stored || clicked && page.original.indexedDb?.some((db) => db.stores?.some((store) => store.records?.length))) return true;
  const then = await originState({ origin: page.origin, localStorage: stored }, []);
  return originChanges({ ...then, rest: page.state.rest }, page.state).any;
}

// The answer holds for a while. sq has a copy by then, so a site may renew what it
// stores, but anything else that turns up can be another sign-in.
function confirmFirst(s, site, cookies, pages) {
  const first = s.firstVisits.get(site);
  const about = JSON.stringify([[...cookieValues(cookies).keys()].sort(),
    ...pages.map(({ origin, state, original }) => [origin, ...heldEntries(state, original)])]);
  if (first.asked?.about === about && Date.now() - first.asked.at < ANSWER_AGE) return;
  first.asked = { about, at: Date.now() };
  throw Object.assign(new PublicError("Something changed here since this update came, such as a sign-in. Restore again to replace it."), { confirm: true });
}

// Which entries a page has, whatever their values.
function heldEntries(state, data) {
  return [state.keys.filter(([, , matters]) => matters).map(([key]) => key).sort(), (data.opfs || []).map((file) => file.path).sort(),
    [...originContents({ indexedDb: data.indexedDb })].filter(([, count]) => count).map(([store]) => store).sort()];
}

// The page closed or moved on while it was read. The others go on without it.
class PageGone extends Error {}

// Its sign-in turned out to be tied to this device, so the site is left alone.
function requireShared(site) {
  if (policy.blocksHost(site)) throw new PublicError("Restore cancelled.");
}

// Storage that Chrome never hands out, as on a page without HTTPS. Such pages
// are not synced on any device, and must not hold up the site's cookies.
function unreadable({ retryable, code, subsystem }) {
  return !retryable && code !== "DOCUMENT_GONE" && subsystem !== "injection";
}

// Has the page opened empty in every tab, and has anyone used one of them since?
async function opened(s, page) {
  const targets = page.tabIds.map((tabId) => tabId === page.tabId && page.target || { tabId });
  const visits = await Promise.all(targets.map((target) => visitBefore(s, target)));
  const started = visits.map((visit) => visit?.started);
  page.documents = visits.map((visit) => visit?.documentId);
  page.visit = started.every((value) => value === false);
  page.used = started.some((value) => value !== false && value !== "own");
}

// What one page holds, with a backup that can undo its restore. False for a page
// that cannot be read and that the update leaves alone.
async function readFirstPage(s, page, pending, held) {
  const snapshot = await injectCapture(s, { tabId: page.tabId }, captureOriginStorage, [page.origin, false]).catch(async (e) => {
    if (!(e instanceof CaptureFailure)) throw e;
    // Chrome has many ways to say that a page is no longer there.
    const open = (await visibleTabs(s)).some((tab) => tab.id === page.tabId && originOf(tab.url) === page.origin && !tab.discarded);
    if (!open || e.issue.code === "DOCUMENT_GONE") throw new PageGone();
    if (unreadable(e.issue) && !pending.msg.origins.some((data) => data.origin === page.origin)) return null;
    throw new PublicError("Could not back up the site. Nothing changed.");
  });
  if (!snapshot) return false;
  const original = snapshot.value, target = { tabId: page.tabId, documentIds: [snapshot.documentId] };
  if (original?.origin !== page.origin || original.skippedRecords || original.skippedOpfs)
    throw new PublicError("Could not back up the site. Nothing changed.");
  const keepFiles = Boolean(pending.data.keepFiles);
  Object.assign(page, { target, original, keepFiles, chunks: [] });
  if (keepFiles) {
    delete original.opfsPending;
    Object.assign(original, { opfs: [], opfsComplete: true, keepFiles: true });
  } else await backupSiteFiles(s, target, original, page.chunks);
  if (original.opfsComplete !== true) throw new PublicError("Could not back up the site. Nothing changed.");
  const mine = { ...original, opfs: keepFiles ? held : knownFiles(original.opfs, held) };
  delete mine.keepFiles;
  page.state = await originState(mine, mine.opfs);
  return true;
}

// Runs inside the site's task. Returns "done", "offered", "waiting" or "cancelled".
async function firstSync(s, site, bundle, user = false) {
  const waiting = () => [...s.pending.values()].filter((item) => item.msg === bundle);
  if (s.restores.size || [...s.pending.values()].some((item) => item.recovery) || !s.accepted ||
      s.sentBundles.has(site) || s.failedSites.has(site) || policy.blocksHost(site)) return "waiting";
  if (!user && waiting().some((item) => restoreBlocked(item))) return "waiting";
  const tabs = (await visibleTabs(s)).filter((tab) => !tab.discarded && siteKeyForHost(new URL(tab.url).hostname) === site);
  // The end of a page load tries again.
  if (!user && tabs.some((tab) => (tab.status ?? "complete") !== "complete")) return "waiting";
  let pages = [];
  for (const tab of tabs.toSorted((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))) {
    const origin = originOf(tab.url);
    const page = pages.find((item) => item.origin === origin);
    if (page) page.tabIds.push(tab.id);
    else pages.push({ origin, tabId: tab.id, tabIds: [tab.id] });
  }
  if (!pages.length && waiting().length) return "waiting";
  const idle = async () => {
    if (user) return true;
    for (const tab of tabs) if (!(await tabIsSafe(s, { tabId: tab.id }, originOf(tab.url)))) return false;
    return true;
  };
  for (const { origin } of pages) joinFirstSync(s, origin, bundle);
  for (const { origin } of pages) {
    const { data } = s.pending.get(origin);
    if (restorable(s, { data })) continue;
    if (!user) return "waiting";
    throw new PublicError(data.opfsComplete !== true && !data.keepFiles
      ? "Site files snapshot is incomplete. Nothing changed."
      : "Update sq to restore site files.");
  }
  if (!(await idle())) return "waiting";
  const prior = s.versions.get(site);
  let started = false, restores = [];
  try {
    const local = await siteCookies(s, site), jar = await jarState(local);
    const theirs = await jarState(bundle.cookies.map(mapCookie));
    const unread = [];
    for (const page of pages)
      if (!(await readFirstPage(s, page, s.pending.get(page.origin), (prior?.files || []).filter((file) => file.origin === page.origin))))
        unread.push(page);
    pages = pages.filter((page) => !unread.includes(page));
    // Cookies that a stopped download left here are not this browser's own.
    const ownCookies = sessionChanged(theirs, jar) &&
      (prior?.receiving ? await changedCookies(s, prior, local) : sessionChanged(prior?.jar ?? [], jar));
    const first = s.firstVisits.get(site);
    for (const page of unread) await opened(s, page);
    for (const page of pages) {
      const offered = prior?.states?.[page.origin];
      await opened(s, page);
      page.equal = await sameState(page.state, bundle.states[page.origin]);
      page.empty = await sameState(page.state);
      page.known = page.equal || page.empty || Boolean(offered && !sessionStates(offered, page.state));
    }
    // Nobody has touched the site here, and it had nothing before. What is here now
    // comes from the site itself, and must not win against a session.
    // Unless its cookies changed and a page is missing that can have signed in.
    await Promise.all([...s.looks].filter(([, about]) => about === site).map(([look]) => look));
    const shown = await visibleTabs(s);
    const unused = () => first.empty && !first.used && !first.gone.size && [...pages, ...unread].every((page) => page.visit) &&
      (!changedHere(first, local) || allSeen(s, site, [...pages, ...unread]));
    const visit = unused();
    if (!visit && !user && !first.used && shown.some((tab) => !tab.discarded && siteKeyForHost(new URL(tab.url).hostname) === site &&
        ((tab.status ?? "complete") !== "complete" || !tabs.some(({ id }) => id === tab.id)))) return "waiting";
    if (!visit) {
      const unsaved = ownCookies || pages.some((page) => !page.known);
      const spent = (s.offers.get(site)?.tries || 0) >= OFFER_ATTEMPTS;
      if (unsaved && spent && !user) return "waiting";
      if (unsaved && !spent) {
        return await offerFirst(s, site, bundle, { cookies: local, jar, tabs: new Map(pages.map(({ origin, tabId }) => [origin, tabId])) });
      }
      // sq has a copy of what there is by now. Whether to replace it is for the user.
      // A page that never stands still is not saved as it is now, so that is a question too.
      let changed = unsaved || changedHere(first, local);
      for (const page of pages) changed ||= await pageChanged(first, page);
      // Without a common version, an update only replaces a page by itself if it
      // holds all that the page does.
      if (!user && pages.some((page) => {
        const theirs = bundle.origins.find((data) => data.origin === page.origin) ?? emptyPage(page.origin);
        return !page.equal && fullerOrigin(page.original, theirs) !== theirs;
      })) return "waiting";
      if (changed) {
        if (!user) return "waiting";
        confirmFirst(s, site, local, pages);
      }
    }
    // Page storage of its own can only stay beside cookies of the same session.
    const replaced = sessionChanged(theirs, jar) && [...local, ...bundle.cookies].some(possibleSession);
    const changing = pages.filter((page) => bundle.origins.some((data) => data.origin === page.origin) ||
      (replaced && !visit && !page.equal));
    const commit = Promise.withResolvers();
    commit.promise.catch(() => {});
    restores = changing.map((page, i) => ({
      tabId: page.tabId, id: crypto.randomUUID(), pending: s.pending.get(page.origin), chunks: page.chunks,
      recoveryKey: s.recoveryKey + (i ? ":" + crypto.randomUUID() : ""), original: page.original,
      document: page.target.documentIds[0], target: page.target, origin: page.origin,
      commit: commit.promise, ready: Promise.withResolvers(),
    }));
    for (const restore of restores) await savePrivate(s, restore.recoveryKey, restore.original);
    if (!(await idle())) return "waiting";
    if (sessionChanged(jar, await jarState(await siteCookies(s, site)))) throw new RestoreCookiesChanged("Cookies changed during restore. Local cookies were kept.");
    guard(s);
    requireShared(site);
    // Word of a click can arrive late.
    if (visit && !unused()) throw new RestoreCookiesChanged("Someone used the site during restore. Local cookies were kept.");
    for (const restore of restores) s.restores.set(restore.origin, restore);
    started = true;
    const runs = restores.map(async (restore) => {
      await chrome.scripting.executeScript({ target: restore.target, files: ["hydrate.js"] }).catch(() => {
        restore.error ??= "Site restore interrupted. The document closed or its context detached.";
      });
      if (!restore.complete) throw new PublicError(restore.error || "Site restore interrupted.");
    });
    try {
      // Every page holds the update now, and can still be put back.
      const ready = Promise.all(restores.map((restore) => restore.ready.promise));
      await Promise.race([ready, Promise.all(runs).then(() => ready)]);
      await commitFirst(s, site, bundle, prior, jar, restores);
      commit.resolve();
    } catch (e) {
      commit.reject(e);
      await Promise.allSettled(runs);
      throw e;
    }
    await Promise.allSettled(runs);
    guard(s);
    for (const restore of restores) {
      if (!user) s.autoReloading.add(restore.tabId);
      await chrome.tabs.reload(restore.tabId).catch(() => {});
    }
    return "done";
  } catch (reason) {
    const gone = reason instanceof PageGone, e = gone ? new PublicError("The page closed. Try again.") : reason;
    if (s !== current) throw e;
    if (policy.blocksHost(site)) return "cancelled";
    if (e.confirm) throw e;
    for (const restore of restores) {
      if (!restore.started || restore.rolledBack || restore.complete || restore.cancelled) continue;
      // The page closed halfway. Its original waits for the user.
      s.pending.set(restore.origin, { siteKey: site, data: restore.original, recovery: true, recoveryKey: restore.recoveryKey, error: publicReason(e) });
      holdBundle(s, bundle);
    }
    // Someone used the site meanwhile. Look at it again soon, but not without end.
    const retries = s.offers.get(site)?.retries || 0;
    if ((e instanceof RestoreCookiesChanged || gone || restores.some((restore) => restore.changed)) && retries < OFFER_ATTEMPTS) {
      s.offers.set(site, { ...s.offers.get(site), retries: retries + 1 });
      queueFirstSync(s, site);
      if (user) throw e;
      return "waiting";
    }
    for (const item of waiting()) {
      if (e instanceof PublicError) item.error = publicReason(e);
      noteRestoreFailure(item);
    }
    if (user || !(e instanceof PublicError)) throw e;
    report(s, e);
    return "waiting";
  } finally {
    for (const restore of restores) if (s.restores.get(restore.origin) === restore) s.restores.delete(restore.origin);
    // A backup is only needed for a restore that could not be undone.
    const unused = restores.filter((restore) => !restore.started).map((restore) => restore.recoveryKey);
    if (!started) unused.push(...pages.flatMap((page) => page.chunks || []));
    else for (const page of pages) if (!restores.some((restore) => restore.origin === page.origin && restore.started)) unused.push(...(page.chunks || []));
    if (unused.length) await chrome.storage.local.remove(unused);
    paint();
  }
}

// Offer everything here to sq as one version. It keeps the side it does not use.
async function offerFirst(s, site, bundle, data) {
  s.offers.set(site, { ...s.offers.get(site), tries: (s.offers.get(site)?.tries || 0) + 1 });
  for (const [key, item] of s.pending) if (item.msg === bundle) s.pending.delete(key);
  holdBundle(s, bundle);
  s.answers.set(site, Promise.withResolvers());
  try {
    await pushBundle(s, site, data, true, { first: true, offer: true, jar: data.jar });
  } finally {
    if (!s.sentBundles.has(site)) {
      answered(s, site);
      await stageDeferred(s, site);
    }
  }
  return s.sentBundles.has(site) ? "offered" : "waiting";
}

async function commitFirst(s, site, bundle, prior, jar, restores) {
  const now = await siteCookies(s, site), { epoch, nodeId } = bundle;
  if (sessionChanged(jar, await jarState(now))) throw new RestoreCookiesChanged("Cookies changed during restore. Local cookies were kept.");
  if (restores.some((restore) => restore.cancelled)) throw new PublicError("Restore cancelled.");
  requireShared(site);
  // The worker can stop between Chrome's first write and the end. Until then
  // both sides of the cookies belong to this download, never to a logout.
  const markers = await cookieMarkers(s, [...now, ...bundle.cookies.map(mapCookie)]);
  s.versions.set(site, { ...prior, epoch, nodeId, markers, receiving: true, first: true, common: {} });
  const written = new Set(restores.map((restore) => restore.origin)), undo = [];
  try {
    await saveState(s);
    requireShared(site);
    const { skipped, actual } = await replaceCookies(s, site, bundle.cookies, JSON.stringify(now), undo);
    requireShared(site);
    await agreeFirst(s, site, bundle, skipped, actual, restores, written);
  } catch (e) {
    // The pages go back to what they had, so the cookies do as well.
    for (const restore of restores) s.spent?.delete(restore.recoveryKey);
    for (const revert of undo.reverse()) await revert();
    if (prior) s.versions.set(site, prior);
    else s.versions.delete(site);
    if (s === current) await saveState(s);
    throw e;
  }
  for (const restore of restores) restore.complete = true;
  for (const [key, item] of s.pending) if (item.msg === bundle) s.pending.delete(key);
  await chrome.storage.local.remove(restores.flatMap((restore) => [restore.recoveryKey, ...restore.chunks])).catch(() => {});
  s.offers.delete(site);
  s.firstVisits.delete(site);
  s.documents.delete(site);
  clearError(s);
  if (!Object.keys(bundle.lacking).length) {
    s.touched.delete(site);
    await forgetFirstVisit(site);
  }
  schedule(s, "site:" + site, 900, () => flushSite(s, site, false));
}

// From here on this browser holds the saved version.
async function agreeFirst(s, site, bundle, skipped, actual, restores, written) {
  const { epoch, nodeId, states } = bundle;
  for (const restore of restores) {
    const times = new Map(restore.written);
    for (const file of bundle.opfsManifests) if (file.origin === restore.origin) file.lastModified = times.get(file.path);
  }
  // Pages that were closed still hold what they had, and get their storage later.
  bundle.lacking = {};
  for (const { origin } of bundle.origins) if (!written.has(origin)) bundle.lacking[origin] = {};
  s.versions.set(site, {
    epoch, nodeId, skipped, arrived: bundle.arrived, since: sessionSince(s.versions.get(site), await jarState(actual)), ...agreedStates(bundle), markers: await cookieMarkers(s, actual), jar: await jarState(actual), mark: nextMark(s),
    origins: bundle.origins.map((data) => data.origin),
    storageHash: bundle.origins.length ? await storageDigest(bundle.origins, [...bundle.opfsManifests, ...bundle.known]) : undefined,
    hash: bundle.origins.length ? undefined : await digest([actual, [], []]),
    files: [...bundle.opfsManifests.filter((file) => written.has(file.origin)), ...bundle.known],
  });
  for (const restore of restores) (s.spent ??= new Set()).add(restore.recoveryKey);
  await saveOwn(s);
}

// Look for such pages again once the site is no longer being sent or restored.
function queueLater(s, site) {
  if (s !== current || !s.versions.get(site)?.lacking) return;
  schedule(s, "later:" + site, AUTO_RESTORE_DELAY, () =>
    siteTask(s, site, async () => stageLater(s, site, groupSites([], await visibleTabs(s)).get(site)?.tabs || new Map())));
}

// A page that was closed or new when the site's cookies were applied. Those are
// the saved ones already, so only its storage follows.
async function stageLater(s, site, tabs, current) {
  const base = s.versions.get(site);
  const open = Object.keys(base?.lacking || {}).filter((origin) => tabs.has(origin) && !s.pending.has(origin));
  if (!open.length || s.sentBundles.has(site) || s.failedSites.has(site) || s.deferredBundles.has(site) ||
      [...s.pending.values()].some((item) => item.siteKey === site && !item.later)) return;
  const saved = current ?? await savedSite(s, site);
  if (!saved || !sameStamp(saved, base)) return;
  for (const origin of open) {
    // Emptied since then, like the page of someone who signed out elsewhere.
    const data = saved.origins.find((item) => item.origin === origin) ?? emptyPage(origin);
    const state = saved.states?.[origin] ?? await originState(data, saved.opfsManifests);
    const { common, whole } = base.lacking[origin];
    // Nobody knows what a page that was never synced holds before it is read.
    if (common && !whole && await sameState(state, common)) await settleLater(s, site, origin, state);
    else {
      s.pending.set(origin, { siteKey: site, msg: saved, later: true, state, ...base.lacking[origin], data: restoreData(data, saved) });
      queueAutoRestore(s, origin);
    }
  }
  paint();
}

// An update that waits for other pages of the site can be applied on this one
// just as well. The others then follow when they are opened.
function joinUpdate(s, site, origin) {
  // During a restore of that update it is too late to join. The page follows it.
  if (s.pending.has(origin) || [...s.restores.values()].some((restore) => restore.pending.siteKey === site)) return;
  const other = [...s.pending.values()].find((item) => item.siteKey === site && item.msg?.lacking?.[origin] && !item.first && !item.later);
  if (!other) return;
  const { msg, expectedCookies } = other, { [origin]: item, ...lacking } = msg.lacking;
  msg.lacking = lacking;
  const data = msg.origins.find((page) => page.origin === origin) ?? emptyPage(origin);
  s.pending.set(origin, { siteKey: site, msg, expectedCookies, ...item, data: restoreData(data, msg) });
}

// From here on the page is compared with the saved version like any other.
async function settleLater(s, site, origin, state, files = [], backup) {
  const base = s.versions.get(site);
  if (!base?.lacking?.[origin]) return;
  const { [origin]: done, ...lacking } = base.lacking, more = Object.keys(lacking).length > 0;
  const settled = {
    ...base, lacking: more ? lacking : undefined, common: { ...base.common, ...(state ? { [origin]: state } : {}) },
    files: [...(base.files || []).filter((file) => file.origin !== origin), ...files],
  };
  s.versions.set(site, settled);
  if (backup) (s.spent ??= new Set()).add(backup);
  try {
    await saveOwn(s);
  } catch (e) {
    // The page goes back to what it had, and still needs its backup for that.
    if (s.versions.get(site) === settled) s.versions.set(site, base);
    s.spent?.delete(backup);
    throw e;
  }
  if (more) return;
  s.touched.delete(site);
  await forgetFirstVisit(site);
}
