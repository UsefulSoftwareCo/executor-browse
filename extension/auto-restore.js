"use strict";

// A remote update to a site's storage takes effect when its tab reloads. Apply
// it without a click once every open tab of the site shows no sign of the
// user's work, and otherwise wait for the next page load, tab switch or worker
// start. A failed attempt backs off and waits for a fresh page load, so a
// broken update never reloads a tab over and over.
const AUTO_RESTORE_DELAY = 300;
const AUTO_RETRY_BASE = 30 * 1000;
const AUTO_RETRY_MAX = 30 * 60 * 1000;
const AUTO_RESTORE_ATTEMPTS = 4;
const AUTO_RECENT_EDIT = 15 * 1000;
// Pages that save something on every load would otherwise make two devices
// reload each other forever. A few updates in a row apply at once, later ones
// wait longer and longer. Loading the page starts over.
const AUTO_BURST = 3;
// A page that keeps changing what was offered waits for the user after this.
const OFFER_ATTEMPTS = 3;
const AUTO_BURST_MAX = 10 * 60 * 1000;
const AUTO_BURST_WINDOW = 60 * 60 * 1000;

// The page probe found unsaved work, or the tab changed before the restore
// began. Nothing changed, so this is never reported as a failure.
class AutoRestoreBusy extends Error {}

// Runs in the page's isolated world and must stay self-contained. It reads
// form state only, never values, and reports nothing but a coarse reason.
function isTabSafeForAutoRestore(expected, recentMs) {
  const busy = (reason) => ({ safe: false, reason });
  try {
    if (location.origin !== expected) return busy("navigated");
    const skipped = new Set(["button", "submit", "reset", "image", "hidden"]);
    const editable = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.isContentEditable) return true;
      const tag = String(el.localName || el.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "select") return true;
      return tag === "input" && !skipped.has(String(el.type || "text").toLowerCase());
    };
    // Stay in this document's isolated world, so later probes see edits made
    // after the first one, including edits whose value now looks unchanged.
    const key = Symbol.for("executor-browse.auto-restore");
    let watch = globalThis[key];
    if (!watch) {
      watch = globalThis[key] = { dirty: false, lastEdit: 0 };
      const mark = (event) => {
        if (!editable(event.composedPath?.()[0] || event.target)) return;
        watch.lastEdit = Date.now();
        if (event.type !== "focusin") watch.dirty = true;
      };
      for (const type of ["keydown", "input", "change", "paste", "cut", "drop", "compositionstart", "focusin"])
        document.addEventListener(type, mark, { capture: true, passive: true });
      // A submitted or reset form no longer holds unsaved input.
      const clean = () => { watch.dirty = false; };
      document.addEventListener("submit", clean, { capture: true, passive: true });
      document.addEventListener("reset", clean, { capture: true, passive: true });
    }
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (editable(active)) return busy("focused");
    // Focus inside an embedded frame can be an editor this probe cannot read.
    const activeTag = String(active?.localName || "").toLowerCase();
    if ((activeTag === "iframe" || activeTag === "frame") && document.hasFocus?.()) return busy("focused");
    if (watch.dirty) return busy("edited");
    const checkFormFields = (root) => {
      for (const el of root.querySelectorAll("input, textarea, select")) {
        const tag = String(el.localName || el.tagName || "").toLowerCase();
        const type = String(el.type || "text").toLowerCase();
        let changed = false;
        if (tag === "select") {
          const options = Array.from(el.options || []);
          if (el.multiple) changed = options.some((o) => Boolean(o.selected) !== Boolean(o.defaultSelected));
          else {
            let initial = -1;
            options.forEach((o, i) => { if (o.defaultSelected) initial = i; });
            if (initial < 0 && !(el.size > 1)) initial = options.findIndex((o) => !o.disabled);
            changed = el.selectedIndex !== initial;
          }
        } else if (tag === "textarea") changed = el.value !== el.defaultValue;
        else if (skipped.has(type)) continue;
        else if (type === "checkbox" || type === "radio") changed = el.checked !== el.defaultChecked;
        else if (type === "file") changed = el.files?.length > 0;
        else changed = el.value !== el.defaultValue;
        if (changed) return true;
      }
      for (const host of root.querySelectorAll("*")) {
        if (host.shadowRoot && checkFormFields(host.shadowRoot)) return true;
      }
      return false;
    };
    if (checkFormFields(document)) return busy("edited");
    if (document.visibilityState === "visible") {
      if (watch.lastEdit && Date.now() - watch.lastEdit < recentMs) return busy("recent");
      if (navigator.userActivation?.isActive) return busy("recent");
    }
    return { safe: true };
  } catch {
    return busy("unknown");
  }
}

// Anything but an explicit answer from the expected document counts as busy.
async function tabIsSafe(s, target, origin) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target, func: isTabSafeForAutoRestore, args: [origin, AUTO_RECENT_EDIT],
    });
  } catch {
    results = null;
  }
  guard(s);
  if (!Array.isArray(results) || results.length !== 1) return false;
  const [{ result, documentId }] = results;
  if (target.documentIds && documentId !== target.documentIds[0]) return false;
  return result?.safe === true;
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function autoRestoreAllowed(s, origin, pending) {
  if (s !== current || !enabled() || !s.accepted || !pending || s.pending.get(origin) !== pending) return false;
  if (pending.recovery || restoreBlocked(pending) || !allowed(origin)) return false;
  if (s.restores.size || [...s.pending.values()].some((p) => p.recovery)) return false;
  if (s.sentBundles.has(pending.siteKey) || s.failedSites.has(pending.siteKey)) return false;
  return restorable(s, pending);
}

// Restores that would fail before changing anything are left for the user.
function restorable(s, { data }) {
  if (data.opfsComplete !== true && !data.keepFiles) return false;
  return !data.opfs?.some((file) => file.rootHash) || s.accepted.has("opfs-ranges");
}

// Put off by the user, or waiting for a fresh page load after a failure.
function restoreBlocked(pending) {
  if (pending.deferAutoRestore) return true;
  if (!pending.error && !pending.autoFailures) return false;
  return !pending.autoRetryReady || (pending.autoFailures || 0) >= AUTO_RESTORE_ATTEMPTS ||
    Date.now() < (pending.autoRetryAfter || 0);
}

function noteRestoreFailure(pending) {
  pending.autoFailures = (pending.autoFailures || 0) + 1;
  pending.autoRetryAfter = Date.now() + Math.min(AUTO_RETRY_MAX, AUTO_RETRY_BASE * 2 ** (pending.autoFailures - 1));
  pending.autoRetryReady = false;
}

async function firstVisitId(site) {
  return "sq-before-" + (await digest(site)).slice(0, 24);
}

// Learn from the next load of a site's pages whether they had data of their own.
async function watchFirstVisit(site) {
  const { hostname } = new URL("https://" + site);
  const host = /^[\d.]+$|^\[|^localhost$/.test(hostname) ? hostname : "*." + hostname;
  try {
    await chrome.scripting.registerContentScripts([{
      id: await firstVisitId(site), js: ["before.js"],
      matches: ["*://" + host + "/*"], runAt: "document_start", persistAcrossSessions: false,
    }]);
  } catch {
    // Already watched, or Chrome refused. Not knowing means asking sq first.
  }
}

async function forgetFirstVisit(site) {
  await chrome.scripting.unregisterContentScripts({ ids: [await firstVisitId(site)] }).catch(() => {});
}

async function storageBefore() {
  const note = globalThis[Symbol.for("executor-browse.before")];
  if (!note) return null;
  const databases = await note.databases;
  // Someone who clicked or typed here can have signed in since the page loaded.
  const active = navigator.userActivation?.hasBeenActive !== false;
  return note.own || databases ? active || "own" : active && "used";
}

function loadedAt() {
  return performance.timeOrigin;
}

// How a page started: false if empty, "used" if someone clicked or typed there
// since, "own" if it had data and nobody did, true otherwise. `after` says whether
// it was loaded after that moment, and is false when the moment is not known. A
// page from before can have signed itself in with what the site had then.
async function visitBefore(s, target, moment) {
  const run = (func) => chrome.scripting.executeScript({ target, func }).then((results) => results?.length === 1 ? results[0] : null, () => null);
  const [note, load] = [await run(storageBefore), await run(loadedAt)];
  guard(s);
  if (![false, "used", "own", true].includes(note?.result) || note.documentId !== (target.documentIds?.[0] ?? load?.documentId)) return null;
  const empty = [false, "used"].includes(note.result);
  return { started: note.result, documentId: note.documentId, empty, used: note.result === "used", after: empty && load?.documentId === note.documentId && load.result > (moment ?? Infinity) };
}

function autoRestoreWait(s, origin) {
  const now = Date.now();
  const times = (s.autoRestored.get(origin) || []).filter((time) => now - time < AUTO_BURST_WINDOW);
  s.autoRestored.set(origin, times);
  if (times.length < AUTO_BURST) return 0;
  const pause = Math.min(AUTO_BURST_MAX, AUTO_RETRY_BASE * 2 ** (times.length - AUTO_BURST));
  return Math.max(0, times.at(-1) + pause - now);
}

// One attempt at a time, so two sites never race for the single restore slot.
function queueAutoRestore(s, origin) {
  if (s !== current || !s.pending.has(origin)) return;
  if (s.pending.get(origin).first) return queueFirstSync(s, s.pending.get(origin).siteKey);
  schedule(s, "auto:" + origin, Math.max(AUTO_RESTORE_DELAY, autoRestoreWait(s, origin)), () => {
    const run = (s.autoRestoring || Promise.resolve()).then(() => autoRestore(s, origin));
    s.autoRestoring = run.catch(() => {});
    return run;
  });
}

async function autoRestore(s, origin) {
  const pending = s.pending.get(origin);
  if (!autoRestoreAllowed(s, origin, pending)) return;
  const tabs = (await visibleTabs(s)).filter((tab) => {
    const url = originOf(tab.url);
    return url && siteKeyForHost(new URL(url).hostname) === pending.siteKey;
  });
  // Prefer the tab in view. Its reload is the one the user would make.
  const target = tabs
    .filter((tab) => originOf(tab.url) === origin && !tab.discarded && (tab.status ?? "complete") === "complete")
    .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))[0];
  if (!target) return;
  // The restore replaces cookies for the whole site, so every live tab of the
  // site must be idle. A discarded tab has no page to interrupt.
  for (const tab of tabs) {
    if (tab.discarded) continue;
    if (!autoRestoreAllowed(s, origin, pending)) return;
    if (!(await tabIsSafe(s, { tabId: tab.id }, originOf(tab.url)))) return;
  }
  if (!autoRestoreAllowed(s, origin, pending)) return;
  // applyPending records a failure and its backoff on the pending update.
  await applyPending(s, origin, { tabId: target.id }).catch(() => {});
}

function watchAutoRestore(s) {
  // A completed load is a new document, which is the next safe chance after a
  // deferral or a failed attempt.
  listen(s, chrome.tabs.onUpdated, (tabId, change, tab) => {
    if ((change.status || change.url) && !tab?.incognito && allowed(tab?.url))
      lookAtPage(s, siteKeyForHost(new URL(tab.url).hostname), tabId);
    if (change.status !== "complete" || tab?.incognito || !allowed(tab?.url)) return;
    const origin = originOf(tab.url), site = siteKeyForHost(new URL(tab.url).hostname);
    const again = s.autoReloading.delete(tabId);
    if (firstPending(s, site)) {
      // Any page of the site can take the step that all of them wait for.
      joinFirstSync(s, origin, firstPending(s, site).msg);
      if (!again) for (const item of s.pending.values()) if (item.first && item.siteKey === site) {
        item.deferAutoRestore = false;
        if (Date.now() >= (item.autoRetryAfter || 0)) item.autoRetryReady = true;
      }
      return queueFirstSync(s, site);
    }
    joinUpdate(s, site, origin);
    queueLater(s, site);
    if (again) return queueAutoRestore(s, origin);
    s.autoRestored.delete(origin);
    const pending = s.pending.get(origin);
    if (!pending || pending.recovery) return;
    pending.deferAutoRestore = false;
    // Only a load after the backoff earns a failed update another attempt.
    if (Date.now() >= (pending.autoRetryAfter || 0)) pending.autoRetryReady = true;
    queueAutoRestore(s, origin);
  });
  listen(s, chrome.tabs.onActivated, ({ tabId }) => {
    if (s !== current || !s.pending.size) return;
    chrome.tabs.get(tabId).then((tab) => {
      if (s !== current || tab?.incognito || !allowed(tab?.url)) return;
      const origin = originOf(tab.url);
      if (s.pending.has(origin)) queueAutoRestore(s, origin);
    }, () => {});
  });
}

// Recheck updates that waited for a tab to become idle.
function retryWaitingRestores(s) {
  for (const [origin, pending] of s.pending)
    if (!pending.error && !pending.autoFailures) queueAutoRestore(s, origin);
}

// The user chose Later. Keep the update until the site next loads.
function deferPending(s, origin) {
  const pending = s?.pending.get(origin);
  if (pending && !pending.recovery) pending.deferAutoRestore = true;
  return { ok: true };
}
