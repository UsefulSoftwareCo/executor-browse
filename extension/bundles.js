"use strict";

function mapCookie(c) {
  const out = {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || "/",
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    hostOnly: Boolean(c.hostOnly),
    sameSite: c.sameSite || "unspecified",
    session: Boolean(c.session),
    storeId: c.storeId || "0",
  };
  if (typeof c.expirationDate === "number" && Number.isFinite(c.expirationDate)) {
    out.expirationDate = c.expirationDate;
  }
  if (c.partitionKey && typeof c.partitionKey === "object" && c.partitionKey.topLevelSite) {
    out.partitionKey = {
      topLevelSite: String(c.partitionKey.topLevelSite),
      hasCrossSiteAncestor: Boolean(c.partitionKey.hasCrossSiteAncestor),
    };
  }
  return out;
}

function cookieKey(c) {
  const dom = String(c.domain || "")
    .replace(/^\./, "")
    .toLowerCase();
  const pk =
    c.partitionKey && c.partitionKey.topLevelSite
      ? `${c.partitionKey.topLevelSite}:${Boolean(c.partitionKey.hasCrossSiteAncestor)}`
      : "";
  return `${dom}\n${c.path || "/"}\n${c.name}\n${pk}\n${Boolean(c.hostOnly)}`;
}

// Chrome saves cookies to disk in batches, so after a crash its cookies can be
// older than this extension's saved state. Without a check, the difference looks
// like a change to the site.
// A cookie of the extension's own settles it: its number goes up after every
// saved site version, and Chrome saves cookies in order. If it comes back lower
// than a version's number, Chrome lost cookies that version had. A missing mark
// proves nothing, since clearing all cookies also removes it.
const MARK_HOST = "marker.executor-browse.invalid";
const MARK = { url: "https://" + MARK_HOST + "/", name: "seq" };

// The number for a version whose cookies were just read. The cookie is set
// later, so it can never be saved ahead of the cookies it vouches for.
function nextMark(s) {
  if (!s.timers.has("mark")) {
    s.mark++;
    schedule(s, "mark", 250, () => setMark(s));
  }
  return s.mark;
}

// Without its cookie, a number would later read as a loss that never happened.
// The next saved version tries again.
async function setMark(s) {
  const { mark } = s;
  const expirationDate = Date.now() / 1000 + 34560000;
  const saved = await chrome.cookies
    .set({ ...MARK, value: String(mark), secure: true, httpOnly: true, expirationDate })
    .catch(() => null);
  if (saved) s.savedMark = Math.max(s.savedMark, mark);
  if (saved || s !== current) return;
  for (const version of s.versions.values()) if (version.mark > s.savedMark) delete version.mark;
  await saveState(s);
}

// Only a new browser session can start with an older cookie jar. `watched` means
// that every cookie change since then has been seen. Changes to a paused, unlinked
// or excluded site are not, so nothing tells them from what Chrome lost.
async function findRewound(s, newBrowser, watched) {
  const saved = Number((await chrome.cookies.get(MARK).catch(() => null))?.value);
  guard(s);
  const versions = [...s.versions.values()];
  s.savedMark = saved || 0;
  s.mark = Math.max(s.savedMark, ...versions.map((v) => v.mark || 0));
  let changed = false;
  for (const [site, version] of s.versions) {
    if (newBrowser && saved && version.mark > saved && !version.rewound) {
      // Cookies the user or a site changes from now on are real changes.
      version.rewound = [];
      changed = true;
    }
    if (version.rewound && !version.unsure && (!watched || policy.blocksHost(site))) {
      version.unsure = true;
      changed = true;
    }
  }
  if (changed) await saveState(s);
  guard(s);
  // Without a mark yet, set one now, so the first change after an update is covered.
  s.mark ||= 1;
  if (saved !== s.mark) await setMark(s);
}

// Return a site to the copy sq kept. Cookies changed since the browser started
// keep their local state and sync as ordinary changes. Session cookies stay
// dropped, as after any browser restart. If changes may have been missed, keep
// only cookies that match the copy exactly and sync the rest as removed.
async function restoreRewound(s, site, previous, msg, cookies) {
  for (let attempt = 1; ; attempt++) {
    const local = await siteCookies(s, site);
    const byKey = new Map(local.map((c) => [cookieKey(c), c]));
    const touched = new Set(previous.rewound);
    if (previous.unsure) {
      const copy = new Map(cookies.map((c) => [cookieKey(c), mapCookie(c)]));
      for (const key of new Set([...byKey.keys(), ...copy.keys()])) {
        const mine = byKey.get(key), theirs = copy.get(key);
        if (mine && theirs && sameCookie(mine, theirs)) continue;
        if (!mine && theirs.session) continue;
        byKey.delete(key);
        touched.add(key);
      }
    }
    const target = new Map([...byKey].filter(([key]) => touched.has(key)));
    const dropped = [];
    for (const c of cookies) {
      const key = cookieKey(c);
      if (touched.has(key)) continue;
      if (c.session && !byKey.has(key)) dropped.push(c);
      else target.set(key, c);
    }
    let skipped;
    try {
      ({ skipped } = await replaceCookies(s, site, [...target.values()], JSON.stringify(local)));
    } catch (e) {
      if (!(e instanceof RestoreCookiesChanged) || attempt === 3) throw e;
      continue;
    }
    if (policy.blocksHost(site)) return previous;
    const actual = (await siteCookies(s, site)).filter((c) => !touched.has(cookieKey(c)));
    const absent = await cookieMarkers(s, [...dropped, ...cookies.filter((c) => touched.has(cookieKey(c)))].map(mapCookie));
    for (const marker of absent.slice(0, dropped.length)) marker.browserSession = undefined;
    const newer = msg.epoch > previous.epoch || (msg.epoch === previous.epoch && msg.nodeId > previous.nodeId);
    const { epoch, nodeId } = newer ? previous : msg;
    const version = {
      ...previous, epoch, nodeId, hash: undefined, markers: [...await cookieMarkers(s, actual), ...absent],
      skipped, mark: nextMark(s), rewound: undefined, unsure: undefined,
    };
    s.versions.set(site, version);
    await saveState(s);
    if (touched.size) schedule(s, "site:" + site, 400, () => flushSite(s, site, false));
    return version;
  }
}

async function readAllCookies(session, check = () => guard(session), filter = {}) {
  const seen = new Map();
  const addList = (list) => {
    for (const c of list || []) {
      if ((c.storeId && c.storeId !== "0") || c.domain === MARK_HOST) continue;
      const mapped = mapCookie(c);
      seen.set(cookieKey(mapped), mapped);
    }
  };
  addList(await chrome.cookies.getAll({ ...filter }));
  check();
  addList(await chrome.cookies.getAll({ ...filter, partitionKey: {} }));
  check();
  return Array.from(seen.values());
}

function cookieDetails(c, forRemove = false) {
  const domainBare = String(c.domain).replace(/^\./, "").toLowerCase();
  if (!domainBare) throw new PublicError("Invalid cookie");
  const path = c.path && c.path.startsWith("/") ? c.path : "/";
  const isHostPrefix = c.name.startsWith("__Host-");
  const hasPartition = Boolean(c.partitionKey && c.partitionKey.topLevelSite);
  const secure = Boolean(c.secure || isHostPrefix || c.name.startsWith("__Secure-") || hasPartition);
  // Chromium enforces RFC 6265bis strict-secure-cookies when setting a non-Secure cookie over
  // http:// if a Secure cookie with the same name exists on a parent domain (e.g. .doordash.com
  // + www.doordash.com). Setting via https:// preserves secure: false while passing the check.
  const scheme = !forRemove || secure ? "https" : "http";
  const details = {
    url: `${scheme}://${domainBare}${path}`,
    name: c.name,
    value: c.value,
    path,
    secure,
    httpOnly: Boolean(c.httpOnly),
  };
  if (!c.hostOnly && !isHostPrefix) {
    details.domain = c.domain;
  }
  if (c.sameSite && ["no_restriction", "lax", "strict", "unspecified"].includes(c.sameSite)) {
    if (c.sameSite !== "no_restriction" || details.secure) {
      details.sameSite = c.sameSite;
    }
  }
  if (!c.session && typeof c.expirationDate === "number" && Number.isFinite(c.expirationDate)) {
    details.expirationDate = c.expirationDate;
  }
  if (hasPartition) {
    details.partitionKey = {
      topLevelSite: c.partitionKey.topLevelSite,
      hasCrossSiteAncestor: Boolean(c.partitionKey.hasCrossSiteAncestor),
    };
  }
  return details;
}

function sameCookie(a, b) {
  if (!a || !b) return false;
  return (
    a.value === b.value &&
    Boolean(a.secure) === Boolean(b.secure) &&
    Boolean(a.httpOnly) === Boolean(b.httpOnly) &&
    Boolean(a.hostOnly) === Boolean(b.hostOnly) &&
    (a.sameSite || "unspecified") === (b.sameSite || "unspecified") &&
    Boolean(a.session) === Boolean(b.session) &&
    (a.session || Math.abs((a.expirationDate || 0) - (b.expirationDate || 0)) < 1)
  );
}

// Chrome can refuse to store a cookie that another device still holds, such as
// one saved before Chrome tightened its rules. Its message can name the cookie,
// so only this category leaves the function. Losing access to the site is not
// about one cookie and still fails the whole update.
function cookieRejection(e) {
  const message = String(e?.message ?? "");
  if (/host permission/i.test(message)) return null;
  return /partitionKey|hasCrossSiteAncestor|topLevelSite/i.test(message) ? "partition" : "other";
}

// The saved copy of a refused cookie, if it still belongs in this site's data.
function heldCookies(version) {
  const now = Date.now() / 1000;
  return (version?.skipped || []).filter(({ cookie }) =>
    !policy.blocksSharedData(cookie) &&
    (cookie.session || !Number.isFinite(cookie.expirationDate) || cookie.expirationDate > now));
}

// Every upload replaces the whole site on the other devices. Send refused
// cookies back unchanged, so this device's gap never signs another device out.
// A local cookie with the same key wins once it differs from the one left behind.
async function withHeldCookies(version, cookies) {
  const held = heldCookies(version);
  if (!held.length) return { cookies, skipped: undefined };
  const local = new Map(cookies.map((c) => [cookieKey(c), c]));
  const skipped = [];
  for (const item of held) {
    const key = cookieKey(item.cookie);
    const mine = local.get(key);
    if ((mine && (await digest(mine))) !== item.kept) continue;
    local.set(key, item.cookie);
    skipped.push(item);
  }
  return { cookies: [...local.values()], skipped: skipped.length ? skipped : undefined };
}

async function onCookieChanged(change) {
  const generation = revision;
  await ready;
  const s = current;
  if (!s || generation !== revision) return;
  const c = change.cookie;
  if (!c || c.storeId !== "0" || c.domain === MARK_HOST || policy.blocksSharedData(c)) return;
  const key = cookieKey(c);
  const echo = s.echo.get(key);
  if (echo && echo.deleted === change.removed && (echo.deleted || echo.value === c.value)) {
    s.echo.delete(key);
    return;
  }
  const site = siteKeyForHost(c.domain);
  noteCookie(s.firstVisits.get(site), key, c, change);
  if (change.cause === "overwrite") return;
  const rewound = s.versions.get(site)?.rewound;
  if (rewound && !rewound.includes(key)) {
    rewound.push(key);
    saveState(s).catch((e) => report(s, e));
  }
  if (!change.removed || (c.session && ["explicit", "expired_overwrite"].includes(change.cause))) {
    siteTask(s, site, () => recordSessionChange(s, site, c, change.removed));
  }
  schedule(s, "site:" + site, 400, () => flushSite(s, site, false));
}

// Record deliberate removals before the debounced upload. If Chrome quits
// offline, only these missing session cookies still count as local changes.
async function recordSessionChange(s, site, cookie, removed) {
  const base = s.versions.get(site);
  const pending = s.sentBundles.get(site) || [];
  if (base?.receiving || (!base?.markers && !pending.length)) return;
  const [scopeHash, hash] = await Promise.all([digest(cookieKey(cookie)), digest(mapCookie(cookie))]);
  function update(version) {
    // Older markers can identify only the exact cookie. The scope also
    // matches a value rotated while the companion was unavailable.
    const marker = version?.markers?.find((m) =>
      m.expires === 0 && (m.scopeHash ? m.scopeHash === scopeHash : m.hash === hash));
    if (!marker || (Boolean(marker.removed) === removed && marker.browserSession === s.browserSession))
      return version;
    const next = { ...marker, scopeHash, browserSession: s.browserSession, removed: removed || undefined };
    return { ...version, markers: version.markers.map((m) => m === marker ? next : m) };
  }
  // An older snapshot can be acknowledged after the removal. Carry the
  // observation forward only if that snapshot still contains the cookie.
  for (const entry of pending) entry.version = update(entry.version);
  const next = update(base);
  if (next !== base) {
    s.versions.set(site, next);
    await saveState(s);
  }
}

function siteTask(s, site, fn) {
  const previous = s.sites.get(site) || Promise.resolve();
  const task = previous.then(() => {
    guard(s);
    return fn();
  });
  const settled = task
    .catch((e) => report(s, e))
    .finally(() => {
      if (s.sites.get(site) === settled) s.sites.delete(site);
    });
  s.sites.set(site, settled);
  return task;
}

function groupSites(cookies, tabs) {
  const groups = new Map();
  function group(host) {
    const key = siteKeyForHost(host);
    if (!groups.has(key)) groups.set(key, { cookies: [], tabs: new Map() });
    return groups.get(key);
  }
  for (const c of cookies) if (!policy.blocksSharedData(c)) group(c.domain).cookies.push(c);
  for (const tab of tabs) {
    if (tab.discarded) continue;
    const url = new URL(tab.url);
    group(url.hostname).tabs.set(url.origin, tab.id);
  }
  return groups;
}

async function captureSites(s) {
  guard(s);
  const versions = new Map(s.versions);
  const groups = groupSites(await readAllCookies(s), await visibleTabs(s));
  // A logout while paused can leave neither a tab nor a cookie to group.
  for (const [site, base] of versions) {
    if (!groups.has(site) && !base.receiving && base.markers?.some((m) => liveCookie(s, m))) {
      groups.set(site, { cookies: [], tabs: new Map() });
    }
  }
  for (const site of s.failedSites) {
    if (!groups.has(site)) groups.set(site, { cookies: [], tabs: new Map() });
  }
  // Persist restored cookies as one batch before any slow tab capture can be interrupted.
  let restored = false;
  for (const [site, data] of groups) {
    if (await observeSessions(s, versions.get(site), data.cookies)) restored = true;
  }
  if (restored) await saveState(s);
  const failures = [];
  for (const [site, data] of groups) {
    guard(s);
    try {
      await siteTask(s, site, () => {
        // An update applied while this capture waited makes its cookie snapshot stale.
        if (versions.get(site) === s.versions.get(site)) return pushBundle(s, site, data, false);
      });
    } catch (e) {
      failures.push(e);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    // Each site reports its own error as it fails. One site's lasting problem
    // must not hide why another site did not sync.
    const combined = new PublicError([...new Set(failures.map(publicReason))].join(" "));
    report(s, combined);
    throw combined;
  }
}

// A handoff token expires when its FlushAck is sent. A capture that was still
// queued or running then must not publish over the device that took over.
async function flushSite(s, site, force = true, retry, handoff) {
  if (!site || site !== siteKeyForHost(site) || policy.blocksHost(site)) return false;
  return siteTask(s, site, async () => {
    if (handoff?.expired) return false;
    const groups = groupSites(await readAllCookies(s), await visibleTabs(s));
    if (retry) {
      if (s.captures.get(site) !== retry) return false;
      retry.waiting = false;
      if (!s.accepted || [...retry.tabs].some(([origin, id]) => groups.get(site)?.tabs.get(origin) !== id)) {
        cancelCapture(s, site);
        return false;
      }
    }
    if (!groups.has(site) && !s.versions.has(site)) return false;
    const data = groups.get(site) || { cookies: [], tabs: new Map() };
    if (await observeSessions(s, s.versions.get(site), data.cookies)) await saveState(s);
    const outcome = await pushBundle(s, site, data, force, false, handoff);
    return !outcome.captureIssue && (outcome.published || outcome.storage === "unchanged");
  });
}

// storage.session survives a worker restart, but not a browser restart. Keep only
// a random ID there. All cookie fingerprints stay inside the encrypted sync record.
async function browserSession() {
  const saved = (await chrome.storage.session.get("browserSession")).browserSession;
  if (saved) return { id: saved, started: false };
  const id = crypto.randomUUID();
  await chrome.storage.session.set({ browserSession: id });
  return { id, started: true };
}

async function cookieMarkers(s, cookies) {
  return Promise.all(cookies.map(async (c) => ({
    hash: await digest(c),
    scopeHash: c.session ? await digest(cookieKey(c)) : undefined,
    expires: c.session ? 0 : c.expirationDate,
    browserSession: c.session ? s.browserSession : undefined,
    domain: c.domain,
    partitionKey: c.partitionKey,
  })));
}

// Chrome can restore only some session cookies. Remember which ones were actually
// present so a later explicit logout still syncs after a worker restart.
async function observeSessions(s, base, cookies) {
  if (base?.receiving || !base?.markers || !cookies.length) return false;
  const unknown = base.markers.filter((m) => m.expires === 0 && (m.removed || m.browserSession !== s.browserSession));
  if (!unknown.length) return false;
  // A sign-in while paused can replace a pending deletion without an event.
  const scopes = new Set(await Promise.all(cookies.map((c) => digest(cookieKey(c)))));
  const exact = unknown.some((m) => !m.scopeHash)
    ? new Set(await Promise.all(cookies.filter((c) => c.session).map(digest)))
    : null;
  let changed = false;
  for (const m of unknown) {
    if (!(m.scopeHash ? scopes.has(m.scopeHash) : exact.has(m.hash))) continue;
    m.browserSession = s.browserSession;
    delete m.removed;
    changed = true;
  }
  return changed;
}

function droppedSession(s, marker) {
  return marker.expires === 0 && !marker.removed && marker.browserSession !== s.browserSession;
}

function hiddenCookie(s, marker) {
  return policy.blocksSharedData(marker) || droppedSession(s, marker);
}

function liveCookie(s, marker) {
  return !hiddenCookie(s, marker) && (marker.expires === 0 || marker.expires > Date.now() / 1000);
}

async function changedCookies(s, base, cookies) {
  if (!base.markers) {
    // Older saved versions have only a digest of the complete bundle.
    return cookies.length > 0 && base.hash !== (await digest([cookies, [], []]));
  }
  const prior = new Map(base.markers.map((item) => [item.hash, item]));
  for (const hash of await Promise.all(cookies.map(digest))) if (!prior.delete(hash)) return true;
  // A first download can be interrupted before all its cookies reach Chrome.
  if (base.receiving) return false;
  for (const m of prior.values()) if (liveCookie(s, m)) return true;
  return false;
}

// Chrome silently filters cookies.getAll when access is withheld. A site snapshot
// is only authoritative when the entire cookie scope is visible to this extension.
async function requireSiteAccess(s, site) {
  const host = site.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(site) ? site : "*." + site;
  const origins = ["http://" + host + "/*", "https://" + host + "/*"];
  if (!(await chrome.permissions.contains({ origins })))
    throw new PublicError("Check Executor Browse’s site access in Chrome before syncing " + site + ".");
  guard(s);
}

function hasStorage(o) {
  return Object.keys(o.localStorage || {}).length || o.indexedDb?.length || o.opfs?.length;
}

// Compare the data the browser can restore. Rewriting an OPFS file necessarily
// changes its modification time, and the daemon can reorder JSON object keys.
function storageDigest(origins, manifests = []) {
  function ordered(value) {
    if (Array.isArray(value)) return value.map(ordered);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  // Tab order and enumeration order are not part of a session. Keep record arrays
  // in their original order, since their contents can include ordered user data.
  const by = (key) => (a, b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0;
  const withFiles = origins.map((o) => ({
    ...o, opfs: o.opfs?.length ? o.opfs : manifests.filter((file) => file.origin === o.origin),
  }));
  const data = withFiles.filter(hasStorage).sort(by("origin")).map(({ origin, localStorage, indexedDb, opfs, opfsComplete }) => ({
    origin,
    localStorage: localStorage || {},
    indexedDb: [...(indexedDb || [])].sort(by("name")),
    opfsComplete: opfsComplete ?? (opfs?.length ? true : undefined),
    opfs: (opfs || []).map(({ lastModified, ...file }) => file).sort(by("path")),
  }));
  return digest(ordered(data));
}

// A cycle object is also a generation token. Invalidation makes queued timer
// callbacks and in-flight reads obsolete without holding the site's task queue.
function cancelCapture(s, site) {
  const cycle = s.captures.get(site);
  if (cycle) cycle.cancelled = true;
  s.captures.delete(site);
  const key = "capture-retry:" + site;
  clearTimeout(s.timers.get(key));
  s.timers.delete(key);
}

function retireSite(s, site) {
  cancelCapture(s, site);
  const key = "site:" + site;
  clearTimeout(s.timers.get(key));
  s.timers.delete(key);
  s.captureWarnings.delete(site);
  s.failedSites.delete(site);
  s.sentBundles.delete(site);
  s.deferredBundles.delete(site);
  for (const [origin, pending] of s.pending) {
    if (pending.siteKey !== site) continue;
    // Preserve any saved recovery backup slot so another site cannot overwrite it.
    if (pending.recovery && (!pending.recoveryKey || pending.recoveryKey === s.recoveryKey))
      s.recoveryKey += ":" + crypto.randomUUID();
    if (pending.error === error) error = "";
    s.pending.delete(origin);
  }
  for (const restore of s.restores.values()) {
    if (restore.pending.siteKey !== site) continue;
    restore.cancelled = true;
    // Reserve the encrypted original for recovery if protection is removed.
    if (restore.started && restore.recoveryKey === s.recoveryKey) s.recoveryKey += ":" + crypto.randomUUID();
    chrome.tabs.sendMessage(restore.tabId, { type: "cancelRestore", restoreId: restore.id }).catch(() => {});
  }
}

function resetCapture(s, site) {
  cancelCapture(s, site);
  const warning = s.captureWarnings.get(site);
  if (warning) {
    const { issue, warningId, dismissed, browserSession, tabId } = warning;
    s.captureWarnings.set(site, { issue, warningId, dismissed, browserSession, tabId });
  }
}

function scheduleCapture(s, site, cycle, delay) {
  cycle.waiting = true;
  schedule(s, "capture-retry:" + site, delay, () => {
    if (s.captures.get(site) !== cycle) return;
    return flushSite(s, site, false, cycle);
  });
}

function beginCapture(s, site, tabs) {
  let cycle = s.captures.get(site);
  if (cycle && (tabs.size !== cycle.tabs.size || [...tabs].some(([o, id]) => cycle.tabs.get(o) !== id))) {
    resetCapture(s, site);
    cycle = null;
  }
  if (cycle) return cycle;
  const warning = s.captureWarnings.get(site);
  cycle = { tabs, socket: s.socket, documents: new Map(), uploads: new Map(), attempts: 0 };
  s.captures.set(site, cycle);
  if (warning?.retryAt && warning.browserSession === s.browserSession &&
      warning.tabId === tabs.get(warning.issue.origin)) {
    if (warning.cooldown) cycle.cooldown = warning.retryAt;
    else {
      cycle.attempts = warning.attempts;
      if (warning.retryAt > Date.now()) scheduleCapture(s, site, cycle, warning.retryAt - Date.now());
    }
  }
  return cycle;
}

async function warnCapture(s, site, cycle, issue) {
  const attempts = ++cycle.attempts;
  const cooldown = !issue.retryable || attempts >= (issue.code === "CAPTURE_UNKNOWN" ? 2 : 3);
  const minimum = attempts === 1 ? 250 : 1000;
  const delay = cooldown ? 900000 : minimum + Math.floor(Math.random() * (minimum + 1));
  const retryAt = Date.now() + delay;
  const previous = s.captureWarnings.get(site);
  const repeat = attempts > 1 && previous?.issue.origin === issue.origin && previous.issue.code === issue.code;
  s.captureWarnings.set(site, {
    warningId: repeat ? previous.warningId : crypto.randomUUID(),
    dismissed: repeat && previous.dismissed,
    issue, attempts, retryAt, cooldown, browserSession: s.browserSession, tabId: cycle.tabs.get(issue.origin),
  });
  if (cooldown) {
    cycle.uploads.clear();
    cycle.documents.clear();
    cycle.cooldown = retryAt;
  } else scheduleCapture(s, site, cycle, delay);
  paint();
  await saveState(s);
}

// A failed capture holds remote updates only while this browser can still
// verify the site soon: one of its documents is open and is not cooling down
// after a lasting failure. Otherwise holding would block logins indefinitely.
// Remote storage still waits for a restore into an idle tab, and later pushes keep
// the saved storage until a capture succeeds.
function awaitingCapture(s, site, tabs, issue) {
  if (!issue || !tabs.has(issue.origin)) return false;
  const now = Date.now();
  const warning = s.captureWarnings.get(site);
  if (s.captures.get(site)?.cooldown > now) return false;
  return !(warning?.cooldown && warning.retryAt > now &&
    warning.browserSession === s.browserSession && warning.tabId === tabs.get(issue.origin));
}

async function pushBundle(s, site, data, force, reconciling = false, handoff) {
  const result = await submitBundle(s, site, data, force, reconciling, handoff);
  if (!reconciling && !s.sentBundles.has(site) && ["unchanged", "waiting"].includes(result.storage) &&
      s.deferredBundles.has(site) && !awaitingCapture(s, site, data.tabs, result.captureIssue))
    await stageDeferred(s, site);
  if (!reconciling) await stageLater(s, site, data.tabs);
  return result;
}

async function submitBundle(s, site, { cookies, tabs }, force, reconciling, handoff) {
  let issue = s.captureWarnings.get(site)?.issue;
  function outcome(storage = "blocked", published = false) {
    return { published, storage, captureIssue: issue };
  }
  if (boundRecord?.saveFailed) {
    await saveBoundSites();
    guard(s);
  }
  if ([...s.pending.values()].some((item) => item.siteKey === site && !item.later)) return outcome();
  const socket = s.socket;
  const base = s.versions.get(site);
  // Pages that still lack the saved storage have nothing to say about it.
  if (base?.lacking) tabs = new Map([...tabs].filter(([origin]) => !base.lacking[origin]));
  // The worker can restart before sq replays a staged update. A background
  // rotation must not publish on the older local stamp in that interval.
  if (!tabs.size && base?.awaitingWinner && !s.failedSites.has(site)) return outcome();
  if (base?.rewound) return outcome();
  if (base?.receiving && !(await changedCookies(s, base, cookies))) return outcome();
  if (policy.blocksHost(site)) return outcome();
  const partial = cookies.length < (base?.markers?.length || 0) &&
    base.markers.some((m) => hiddenCookie(s, m));
  if (!reconciling && neverSynced(base)) {
    // sq can already hold this site from another device.
    const saved = await savedSite(s, site);
    if (socket !== s.socket) return outcome();
    if (saved && !sameStamp(saved, s.dismissed.get(site))) {
      await stageBundle(s, saved);
      return outcome("waiting");
    }
  }
  await learnStates(s, site, base);
  // The first sync offers what is open here, and nothing that sq holds already.
  const first = reconciling?.first;
  const common = first ? undefined : base?.common;
  const closed = !first && base?.origins?.some((origin) => !tabs.has(origin));
  // `reconciling` is the update at hand. Origins it did not change need no
  // look at their pages. Their local changes are sent after it.
  const update = common && reconciling;
  let preserveOrigins = !!(closed && !(common && tabs.size)) ||
    !!(update && !update.edited && !update.waiting.some(({ data }) => tabs.has(data.origin))) ||
    !!(issue && !tabs.has(issue.origin));
  let origins = [], opfsManifests = [], states, reusable;
  const cycle = !preserveOrigins && tabs.size ? beginCapture(s, site, tabs) : null;
  // The first sync has just read these pages, whatever an earlier attempt met.
  if (!first && (cycle?.waiting || cycle?.cooldown > Date.now())) preserveOrigins = true;
  function obsolete() {
    issue = captureIssue(tabs.keys().next().value, "DOCUMENT_GONE");
    return outcome();
  }
  if (!preserveOrigins && cycle) {
    if (cycle.cooldown) {
      cycle.attempts = 0;
      cycle.cooldown = 0;
    }
    issue = undefined;
    const previous = s.sentBundles.get(site)?.at(-1)?.version ?? base;
    for (const [origin, tabId] of tabs) {
      const result = await captureForSync(s, tabId, origin, s.failedSites.has(site) ? [] : previous?.files, cycle);
      if (s.captures.get(site) !== cycle || socket !== s.socket) return obsolete();
      if (!result.ok) {
        const open = (await visibleTabs(s)).some((tab) =>
          tab.id === tabId && !tab.discarded && new URL(tab.url).origin === origin);
        if (s.captures.get(site) !== cycle) return obsolete();
        issue = result.issue;
        if (open && issue.code !== "DOCUMENT_GONE") {
          await warnCapture(s, site, cycle, issue);
          if (cycle.cancelled) return obsolete();
        } else cancelCapture(s, site);
        preserveOrigins = true;
        origins.length = 0;
        opfsManifests.length = 0;
        break;
      }
      const { data, files } = result.value;
      if (files.length) {
        delete data.opfsComplete;
        data.opfsFileCount = files.length;
      }
      opfsManifests.push(...files);
      origins.push(data);
    }
  }
  if (first && preserveOrigins) return outcome();
  // Cookies were read before the pages. Both have to belong to the same moment.
  if (!preserveOrigins && cycle && sessionChanged(await jarState(cookies), await jarState(await siteCookies(s, site)))) {
    if (!first) schedule(s, "site:" + site, 0, () => flushSite(s, site, false));
    return { ...outcome(), moved: true };
  }
  if (!preserveOrigins) {
    states = await originStates(origins, opfsManifests);
    reusable = opfsManifests;
    if (common && tabs.size && !s.failedSites.has(site)) {
      const sent = s.sentBundles.get(site);
      const known = sent?.at(-1).version.common ?? common;
      const changed = new Set();
      for (const { origin } of origins) if (!(await sameState(states[origin], known[origin]))) changed.add(origin);
      if (update) {
        // Changes wait for the update. Only when both sides wrote something of
        // their own is this one saved on the old version, so sq keeps a copy.
        const clashes = new Set();
        for (const { data } of update.waiting) {
          if (!changed.has(data.origin)) continue;
          const mine = origins.find((o) => o.origin === data.origin);
          const files = opfsManifests.filter((file) => file.origin === data.origin);
          const { clash } = await chooseOrigin(common[data.origin], { ...mine, opfs: files }, data,
            update.files.filter((file) => file.origin === data.origin));
          if (clash) clashes.add(data.origin);
        }
        // Together with session cookies it is one change.
        const jar = [...await jarState(cookies), ...keptJar(base?.jar, base?.markers?.filter((m) => droppedSession(s, m)))];
        if (!sessionChanged(base.jar, jar))
          for (const origin of changed) if (!clashes.has(origin)) changed.delete(origin);
      }
      if (!changed.size) {
        // Every open page still holds what was saved. Send cookies only.
        const warning = s.captureWarnings.get(site);
        if (cycle) {
          if (s.captures.get(site) !== cycle) return obsolete();
          cycle.attempts = 0;
          cycle.uploads.clear();
          cycle.documents.clear();
        }
        if (warning) {
          s.captureWarnings.delete(site);
          paint();
          await saveState(s);
        }
        preserveOrigins = true;
        origins = [];
        opfsManifests = [];
      } else if (sent) {
        sent.at(-1).recapture = true;
        return outcome();
      } else {
        const saved = await savedSite(s, site);
        if (socket !== s.socket || s.captures.get(site) !== cycle) return obsolete();
        if (saved) {
          // A newer version is on its way. Compare with it first, unless the
          // user chose to skip it.
          if (!update && !sameStamp(saved, base) && !sameStamp(saved, s.dismissed.get(site))) return outcome("waiting");
          const unseen = [];
          for (const data of saved.origins)
            if (changed.has(data.origin) && !common[data.origin] && !(await sameState(await originState(data, saved.opfsManifests)))) unseen.push(data.origin);
          if (!update && unseen.length && sameStamp(saved, base)) {
            base.lacking = { ...base.lacking, ...Object.fromEntries(unseen.map((origin) => [origin, {}])) };
            await saveState(s);
            return outcome("waiting");
          }
          // Send what changed here with the saved data of every other origin.
          const own = ({ origin }) => changed.has(origin);
          const other = (item) => !own(item);
          origins = [...origins.filter(own), ...saved.origins.filter(other)];
          reusable = [...opfsManifests.filter(own), ...(base?.files || []).filter(other)];
          opfsManifests = [...opfsManifests.filter(own), ...saved.opfsManifests.filter(other)];
          states = { ...common, ...Object.fromEntries([...changed].map((origin) => [origin, states[origin]])) };
        } else if (closed) {
          preserveOrigins = true;
          origins = [];
          opfsManifests = [];
        }
      }
    }
  }
  if (preserveOrigins) {
    if (!s.accepted?.has("cookie-snapshots") || (!base && !cookies.length)) return outcome();
    if ((issue || partial || !force) && base && !s.failedSites.has(site) &&
        !(await changedCookies(s, base, cookies))) return outcome("unchanged");
  }
  // Missing sessions are still part of the saved version. Include them in
  // the fingerprint so a later logout changes it even if the jar stays empty.
  const dropped = base?.receiving ? [] : (base?.markers || []).filter((m) =>
    droppedSession(s, m) && !policy.blocksSharedData(m));
  const preserveSessionCookies = dropped.map((m) => m.scopeHash);
  const hash = await digest(dropped.length
    ? [cookies, origins, opfsManifests, preserveSessionCookies]
    : [cookies, origins, opfsManifests]);
  const pending = s.sentBundles.get(site) || [];
  const storageHash = preserveOrigins ? base?.storageHash : await storageDigest(origins, opfsManifests);
  const warning = s.captureWarnings.get(site);
  if (!preserveOrigins && cycle) {
    if (s.captures.get(site) !== cycle) return obsolete();
    if (warning && base?.storageHash === storageHash) {
      s.captureWarnings.delete(site);
      paint();
      await saveState(s);
    }
    cycle.attempts = 0;
    cycle.uploads.clear();
    cycle.documents.clear();
  }
  if ((!force || issue) && !s.failedSites.has(site) && (pending.at(-1)?.version.hash || base?.hash) === hash)
    return outcome("unchanged");
  // A forced handoff also has to ignore cookies hidden by a restart or an exclusion.
  if (base && !pending.length && !s.failedSites.has(site) && (partial || (!force && (reconciling || !base.hash)))) {
    const unchangedStorage = base.origins?.length
      ? base.storageHash === storageHash
      : !opfsManifests.length && !origins.some(hasStorage);
    if (unchangedStorage && !(await changedCookies(s, base, cookies))) {
      if (!preserveOrigins && !base.hash && opfsManifests.length) {
        base.files = opfsManifests;
        base.hash = hash;
        await saveState(s);
      }
      return outcome("unchanged");
    }
  }
  if (dropped.length) {
    if (!s.accepted) throw new CompanionUnavailable("Waiting for sq.");
    if (!s.accepted.has("session-cookie-preservation"))
      throw new PublicError("Update sq to sync changes without clearing saved session cookies.");
    if (dropped.some((m) => !m.scopeHash)) return outcome();
  }
  // Never pipeline a second SiteBundlePush on a stale baseEpoch while an earlier
  // push for this site is still unacknowledged, or the daemon will record a self-conflict.
  if (pending.length) {
    pending.at(-1).recapture = true;
    return outcome();
  }
  await requireSiteAccess(s, site);
  const markers = [...await cookieMarkers(s, cookies), ...dropped];
  const upload = await withHeldCookies(base, cookies);
  const jar = [...await jarState(cookies), ...keptJar(base?.jar, dropped)];
  const mark = nextMark(s);
  if (socket !== s.socket) throw new PublicError("Connection changed during capture. Sync again.");
  if (!preserveOrigins && cycle && s.captures.get(site) !== cycle) return obsolete();
  // Cookie-only pushes have no capture cycle. A DBSC signal may also have
  // protected a third-party partition while we were hashing this snapshot.
  if (handoff?.expired || policy.blocksHost(site) || upload.cookies.some(policy.blocksSharedData) ||
      dropped.some(policy.blocksSharedData)) return outcome();
  const requestId = crypto.randomUUID();
  scoped(s, {
    tag: "SiteBundlePush",
    requestId,
    ...(preserveOrigins ? { preserveOrigins: true } : {}),
    ...(dropped.length ? { preserveSessionCookies } : {}),
    siteKey: site,
    baseEpoch: base?.epoch || 0,
    baseNodeId: base?.nodeId || "",
    cookies: upload.cookies,
    origins,
    opfsManifests,
  });
  const captured = preserveOrigins ? base?.origins || [] : Object.keys(states);
  const files = preserveOrigins ? base?.files : reusable;
  pending.push({ requestId, preserveOrigins, warning, version: {
    ...(first ? { first: true, states } : {}),
    hash, markers, storageHash, origins: captured, files, skipped: upload.skipped, mark,
    common: preserveOrigins ? (base ? common : {}) : states,
    // What was agreed before this storage was sent. An update made at the same
    // time, without knowing about it, is compared with this instead.
    before: preserveOrigins ? undefined : base ? common : {},
    jar,
    whole: !preserveOrigins && !!base && sessionChanged(base.jar, jar),
    offered: preserveOrigins ? undefined : Object.fromEntries(Object.entries(states).map(([origin, { all }]) => [origin, all])),
  } });
  s.sentBundles.set(site, pending);
  return outcome(preserveOrigins ? "preserved" : "complete", true);
}

function rejectBundle(s, requestId) {
  for (const [site, pending] of s.sentBundles) {
    const index = pending.findIndex((entry) => entry.requestId === requestId);
    if (index < 0) continue;
    pending.splice(index, 1);
    if (!pending.length) s.sentBundles.delete(site);
    s.failedSites.add(site);
    answered(s, site);
    return;
  }
}

async function applied(s, { siteKey, epoch, nodeId, requestId, applied, conflictId }) {
  const pending = s.sentBundles.get(siteKey);
  if (!pending || pending[0].requestId !== requestId) return;
  if (applied === false && !conflictId) {
    rejectBundle(s, requestId);
    throw new PublicError("Executor Browse could not save local site changes. Sync again to retry.");
  }
  const { version, recapture, warning, preserveOrigins } = pending.shift();
  if (!pending.length) s.sentBundles.delete(siteKey);
  s.failedSites.delete(siteKey);
  if (version.mark > s.savedMark) nextMark(s);
  const latest = s.versions.get(siteKey);
  if (!latest || latest.epoch < epoch || (latest.epoch === epoch && latest.nodeId <= nodeId)) {
    if (latest?.lacking) {
      // Someone signed in or out here. What sq has for the other pages can
      // belong to the session before that.
      const old = sessionChanged(latest.jar, version.jar);
      version.lacking = Object.fromEntries(Object.entries(latest.lacking).map(([origin, item]) => [origin, old ? { ...item, old } : item]));
      if (old) for (const item of s.pending.values()) if (item.later && item.siteKey === siteKey) item.old = old;
    }
    if (preserveOrigins && latest) {
      version.origins = latest.origins;
      version.storageHash = latest.storageHash;
      version.files = latest.files;
      version.common = latest.common;
    }
    if (!preserveOrigins && applied !== false && warning && warning === s.captureWarnings.get(siteKey)) {
      s.captureWarnings.delete(siteKey);
      cancelCapture(s, siteKey);
      paint();
    }
    // A losing ack identifies the saved local copy. The winner follows in a
    // separate update, possibly after another rotation or a worker restart.
    if (applied === false) {
      version.awaitingWinner = true;
      version.lost = true;
      if (!preserveOrigins) version.common = version.before;
      if (neverSynced(latest)) version.first = true;
    } else {
      delete version.first;
      delete version.states;
    }
    s.versions.set(siteKey, { ...version, epoch, nodeId, since: latest?.since ?? 0, arrived: latest?.arrived });
    await saveState(s);
  }
  if (recapture) schedule(s, "site:" + siteKey, 0, () => flushSite(s, siteKey, false));
  answered(s, siteKey);
  queueLater(s, siteKey);
  if (pending.length) return;
  const held = s.deferredBundles.get(siteKey), saved = s.versions.get(siteKey);
  // These cookies were saved on top of an update that is still held here. Its
  // storage is part of the saved version now, but not of this device yet.
  if (held && saved?.common && (held.epoch < saved.epoch || (held.epoch === saved.epoch && held.nodeId <= saved.nodeId))) {
    s.deferredBundles.delete(siteKey);
    const current = await savedSite(s, siteKey);
    if (current && sameStamp(current, s.versions.get(siteKey))) await stageBundle(s, current, true);
    return;
  }
  await stageDeferred(s, siteKey);
}

// Only the worker holds the remote payload. Persist a flag on the old
// baseline so background captures still wait after a worker restart.
async function markAwaitingWinner(s, site) {
  const base = s.versions.get(site);
  if (!base || base.awaitingWinner) return;
  s.versions.set(site, { ...base, awaitingWinner: true });
  await saveState(s);
}

function holdBundle(s, bundle) {
  const { siteKey, epoch, nodeId } = bundle;
  const waiting = s.deferredBundles.get(siteKey);
  if (!waiting || waiting.epoch < epoch || (waiting.epoch === epoch && waiting.nodeId < nodeId))
    s.deferredBundles.set(siteKey, bundle);
}

async function stageDeferred(s, siteKey) {
  const deferred = s.deferredBundles.get(siteKey);
  if (deferred) {
    s.deferredBundles.delete(siteKey);
    await stageBundle(s, deferred);
  }
}

async function siteCookies(s, site) {
  return (await readAllCookies(s)).filter(
    (c) => siteKeyForHost(c.domain) === site && !policy.blocksSharedData(c),
  );
}

function sameCookieValueAndAttrs(a, b) {
  return Boolean(
    a &&
    b &&
    a.value === b.value &&
    Boolean(a.secure) === Boolean(b.secure) &&
    Boolean(a.httpOnly) === Boolean(b.httpOnly) &&
    Boolean(a.hostOnly) === Boolean(b.hostOnly) &&
    (a.sameSite || "unspecified") === (b.sameSite || "unspecified") &&
    Boolean(a.session) === Boolean(b.session),
  );
}

function matchExpectedCookies(existing, expectedRaw) {
  const expected = typeof expectedRaw === "string" ? JSON.parse(expectedRaw) : expectedRaw;
  if (!Array.isArray(expected) || existing.length !== expected.length) return null;
  const byKey = new Map();
  for (const c of expected) {
    const key = cookieKey(c);
    if (byKey.has(key)) return null;
    byKey.set(key, c);
  }
  const matched = new Map();
  for (const c of existing) {
    const key = cookieKey(c);
    const prior = byKey.get(key);
    if (!prior) return null;
    byKey.delete(key);
    if (!sameCookieValueAndAttrs(c, prior)) return null;
    if (!c.session) {
      const hasActual = c.expirationDate !== undefined;
      const hasPrior = prior.expirationDate !== undefined;
      if (hasActual !== hasPrior) return null;
      if (hasActual) {
        if (!Number.isFinite(c.expirationDate) || !Number.isFinite(prior.expirationDate)) return null;
        // Allow same-value sliding expiry extensions during navigation, but reject shortened expiry.
        if (c.expirationDate < prior.expirationDate - 1) return null;
      }
    }
    matched.set(key, prior);
  }
  return byKey.size === 0 ? matched : null;
}

function requireExpectedCookies(existing, expected) {
  const matched = matchExpectedCookies(existing, expected);
  if (!matched) throw new RestoreCookiesChanged("Cookies changed during restore. Local cookies were kept.");
  return matched;
}

// Returns the cookies Chrome refused. The rest of the site is applied without them.
// Returns what the site holds now. `rollback` gets the steps that undo it, for
// a caller that fails later. They leave alone what someone changed since.
async function replaceCookies(s, site, cookies, expected, rollback = []) {
  const all = (await readAllCookies(s)).filter((c) => siteKeyForHost(c.domain) === site);
  if (policy.blocksHost(site)) return { skipped: [], actual: [] };
  const existing = all.filter((c) => !policy.blocksSharedData(c));
  const expectedByKey = requireExpectedCookies(existing, expected);
  const nowSec = Date.now() / 1000;
  const old = new Map(existing.map((c) => [cookieKey(c), c]));
  const next = new Map();
  for (const c of cookies) {
    if (policy.blocksSharedData(c)) continue;
    const key = cookieKey(c);
    const local = old.get(key);
    const staged = expectedByKey.get(key);
    const locallyExtended =
      local &&
      staged &&
      !local.session &&
      !c.session &&
      sameCookieValueAndAttrs(local, c) &&
      Number.isFinite(local.expirationDate) &&
      Number.isFinite(staged.expirationDate) &&
      local.expirationDate > staged.expirationDate &&
      local.expirationDate > nowSec;
    if (!c.session && typeof c.expirationDate === "number" && c.expirationDate <= nowSec) {
      if (locallyExtended) next.set(key, { ...c, expirationDate: local.expirationDate });
      continue;
    }
    if (locallyExtended && (!Number.isFinite(c.expirationDate) || local.expirationDate > c.expirationDate)) {
      next.set(key, { ...c, expirationDate: local.expirationDate });
    } else {
      next.set(key, c);
    }
  }
  const skipped = [];
  const candidates = [...all, ...next.values()];
  function ambiguous(c) {
    const host = c.domain.replace(/^\./, "");
    return candidates.some((other) => {
      if (other.name !== c.name || cookieKey(other) === cookieKey(c)) return false;
      const domain = other.domain.replace(/^\./, "");
      return host === domain || (!other.hostOnly && host.endsWith("." + domain));
    });
  }
  async function write(c, deleted) {
    if (policy.blocksSharedData(c)) return;
    const details = cookieDetails(c, deleted);
    const key = cookieKey(c);
    s.echo.set(key, { value: c.value, deleted });
    schedule(s, "echo:" + key, 5000, () => s.echo.delete(key));
    if (deleted && ambiguous(c)) {
      // remove(url, name) can select a different scope. Expire this exact cookie instead.
      await chrome.cookies.set({ ...cookieDetails(c), expirationDate: 1 });
    } else if (deleted) {
      const { url, name, partitionKey } = details;
      if (!(await chrome.cookies.remove({ url, name, partitionKey })))
        throw new PublicError("Chrome did not remove a cookie.");
    } else {
      let reason = "other";
      try {
        if (await chrome.cookies.set(details)) return;
      } catch (e) {
        reason = cookieRejection(e);
        if (!reason) throw new PublicError("Check Executor Browse’s site access in Chrome before syncing " + site + ".");
      }
      s.echo.delete(key);
      return reason;
    }
  }
  // Also when this session has ended, since its writes are still there.
  const inChrome = async (c) => (await readAllCookies(s, () => {}, { name: c.name })).find((other) => cookieKey(other) === cookieKey(c));
  // Someone can sign in or out between two of these writes.
  async function unchanged(key, c) {
    const was = old.get(key), now = await inChrome(c);
    if (was?.value === now?.value || (now ? visitCookie(now.name, now.value) : visitCookie(was.name, was.value))) return;
    throw new RestoreCookiesChanged("Cookies changed during restore. Local cookies were kept.");
  }
  try {
    const expired = new Set();
    for (const [key, c] of old) {
      if (next.has(key)) continue;
      await unchanged(key, c);
      guard(s);
      await write(c, true);
      rollback.push(async () => { if (!(await inChrome(c))) await write(c, false); });
      if (ambiguous(c)) expired.add(key);
    }
    if (expired.size && (await siteCookies(s, site)).some((c) => expired.has(cookieKey(c))))
      throw new PublicError("Chrome did not remove a cookie.");
    for (const [key, c] of next) {
      if (sameCookie(old.get(key), c)) continue;
      await unchanged(key, c);
      guard(s);
      const reason = await write(c, false);
      if (reason) skipped.push({ cookie: c, reason, kept: old.has(key) ? await digest(old.get(key)) : undefined });
      else rollback.push(async () => { if ((await inChrome(c))?.value === c.value) await write(old.get(key) || c, !old.has(key)); });
    }
    // Someone can sign in or out in the middle of this. That is a change of
    // their own, never a part of the update.
    const actual = await siteCookies(s, site), refused = new Set(skipped.map(({ cookie }) => cookieKey(cookie)));
    const wanted = [...next].flatMap(([key, c]) => (refused.has(key) ? (old.has(key) ? [old.get(key)] : []) : [c]));
    if (!policy.blocksHost(site) && sessionChanged(await jarState(wanted), await jarState(actual)))
      throw new RestoreCookiesChanged("Cookies changed during restore. Local cookies were kept.");
    return { skipped, actual };
  } catch (e) {
    for (const revert of rollback.splice(0).reverse()) await revert();
    throw e;
  }
}

// What a page of the update holds, as its restore needs it.
function restoreData(data, { opfsManifests }) {
  const opfs = data.opfs?.length ? data.opfs : opfsManifests.filter((item) => item.origin === data.origin);
  const opfsComplete = data.opfsFileCount === undefined
    ? data.opfsComplete
    : data.opfsComplete === undefined && !data.opfs?.length && opfs.length > 0 && opfs.length === data.opfsFileCount;
  return { ...data, opfs, opfsComplete, ...(withoutFiles(data) ? { keepFiles: true } : {}) };
}

// What this browser and a version agree on once its cookies are written. Pages
// in `lacking` still hold what they had before and get their storage later,
// from whichever version is the saved one by then.
function agreedStates({ states, lacking = {} }) {
  return {
    ...(Object.keys(lacking).length ? { lacking } : {}),
    common: Object.fromEntries(Object.entries(states).filter(([origin]) => !lacking[origin])),
  };
}

// `again` stages a version this device already has the cookies of, for the
// storage it still lacks.
async function stageBundle(s, msg, again = false) {
  const { siteKey, epoch, nodeId } = msg;
  if (!siteKey || policy.blocksHost(siteKey) || siteKeyForHost(siteKey) !== siteKey) return;
  if (
    msg.cookies.some((c) => siteKeyForHost(c.domain) !== siteKey) ||
    [...msg.origins, ...(msg.opfsManifests || [])].some(
      ({ origin }) =>
        typeof origin !== "string" ||
        !/^https?:\/\//.test(origin) ||
        new URL(origin).origin !== origin ||
        siteKeyForHost(new URL(origin).hostname) !== siteKey,
    )
  )
    throw new PublicError("Bundle contains an invalid or unrelated site.");
  const cookies = msg.cookies.filter((c) => !policy.blocksSharedData(c));
  const origins = msg.origins.filter((item) => !policy.blocksUrl(item.origin));
  const opfsManifests = (msg.opfsManifests || []).filter((item) => !policy.blocksUrl(item.origin));
  if (!origins.length && !cookies.length && (msg.origins.length || msg.cookies.length || msg.opfsManifests?.length))
    return;
  const bundle = { ...msg, cookies, origins, opfsManifests, known: [], arrived: msg.arrived ?? Date.now() };
  if ([...s.restores.values()].some((r) => r.pending.siteKey === siteKey && !r.complete)) {
    holdBundle(s, bundle);
    return;
  }
  for (const pending of s.pending.values()) {
    if (pending.siteKey !== siteKey) continue;
    if (pending.recovery) {
      holdBundle(s, bundle);
      return;
    }
    if (
      pending.msg.epoch > epoch ||
      (pending.msg.epoch === epoch && pending.msg.nodeId >= nodeId)
    )
      return;
  }
  const skipped = s.dismissed.get(siteKey);
  if (skipped && (skipped.epoch > epoch || (skipped.epoch === epoch && skipped.nodeId >= nodeId))) return;
  let previous = s.versions.get(siteKey);
  if (previous?.rewound) {
    await requireSiteAccess(s, siteKey);
    previous = await restoreRewound(s, siteKey, previous, msg, cookies);
    if (policy.blocksHost(siteKey)) return;
  }
  if (previous) {
    const same = previous.epoch === epoch && previous.nodeId === nodeId;
    if (same && !previous.receiving && !again) {
      // A matching replay can supply the scope missing from older profiles.
      const legacy = previous.markers?.filter((m) => m.expires === 0 && !m.scopeHash);
      if (legacy?.length) {
        const markers = await cookieMarkers(s, cookies.map(mapCookie));
        for (const m of legacy) m.scopeHash = markers.find((c) => c.hash === m.hash)?.scopeHash;
        await saveState(s);
      }
      return;
    }
    // What sq sends after this browser's own version lost is the current one.
    if (!previous.lost && (previous.epoch > epoch || (previous.epoch === epoch && previous.nodeId > nodeId))) return;
  }
  // On reconnect sq can send a newer head before our first capture. Submit offline
  // edits on their original base so sq can keep the losing version as a conflict.
  await requireSiteAccess(s, siteKey);
  const local = await siteCookies(s, siteKey);
  const tabs = groupSites([], await visibleTabs(s)).get(siteKey)?.tabs || new Map();
  if (policy.blocksHost(siteKey)) return;
  if (!previous && awaitingCapture(s, siteKey, tabs, s.captureWarnings.get(siteKey)?.issue)) {
    holdBundle(s, bundle);
    return;
  }
  // Compare an update that says nothing about files as if they had not changed.
  const quiet = new Set(origins.filter(withoutFiles).map((o) => o.origin));
  const known = (previous?.files || []).filter((file) => quiet.has(file.origin));
  bundle.known = known;
  const states = bundle.states = await originStates(origins, [...opfsManifests, ...known]);
  if (neverSynced(previous)) return stageFirst(s, bundle, local, tabs);
  if (previous?.origins?.length && !previous.common) {
    // Saved by an earlier release. If the whole site still matches, so does each origin.
    if (previous.storageHash && previous.storageHash === await storageDigest(origins, [...opfsManifests, ...known]))
      previous.common = states;
    else await learnStates(s, siteKey, previous);
  }
  // Storage that came with another session belongs to that one. Another cookie, such
  // as a theme, says nothing about it.
  const sessions = (list) => JSON.stringify(list.filter(possibleSession).map((c) => [cookieKey(c), c.value]).sort());
  const moved = cookies.some((c) => possibleSession(mapCookie(c))) && sessions(cookies.map(mapCookie)) !== sessions(local);
  // An update with no higher number than ours was made without knowing ours.
  function agreed() {
    const latest = s.versions.get(siteKey);
    return !again && latest && epoch <= latest.epoch && latest.before ? latest.before : latest?.common;
  }
  // What this device sent when sq had to choose between it and this update.
  function contested() {
    const latest = s.versions.get(siteKey);
    return !again && (latest?.lost || epoch <= latest?.epoch) ? latest.offered : undefined;
  }
  async function outdated() {
    const common = agreed(), prior = s.versions.get(siteKey), items = [], offered = contested();
    const sent = prior?.whole ? offered : undefined;
    bundle.lacking = {};
    for (const data of origins) {
      const { origin } = data;
      if (prior?.lacking?.[origin]) {
        bundle.lacking[origin] = moved ? { ...prior.lacking[origin], old: undefined } : prior.lacking[origin];
        continue;
      }
      const unknown = !common && prior?.origins?.includes(data.origin);
      const missing = data.opfsFileCount !== undefined && !data.opfs?.length &&
        opfsManifests.filter((file) => file.origin === data.origin).length !== data.opfsFileCount;
      // Storage sent together with session cookies follows them.
      const held = sent && data.origin in sent ? { all: sent[data.origin] } : common?.[data.origin];
      // Empty in the update, but nobody has read this page here yet.
      if (!unknown && common && !held && !tabs.has(origin) && await sameState(states[origin])) {
        bundle.lacking[origin] = {};
        continue;
      }
      if (!unknown && !missing && await sameState(states[origin], held)) continue;
      // While the site is in use, its cookies do not wait for a page that is
      // closed or that this browser has not synced yet. That storage follows.
      const item = { common: common?.[origin], offered: offered?.[origin], whole: !!sent };
      if (!unknown && tabs.size && (!tabs.has(origin) || !common?.[origin])) bundle.lacking[origin] = item;
      else items.push({ data, unknown, ...item });
    }
    // A page keeps what it had until it is opened, also when it is emptied meanwhile.
    for (const [origin, item] of Object.entries(prior?.lacking || {})) bundle.lacking[origin] ??= item;
    // The same for a page that went with those cookies and that the update lacks.
    for (const [origin, all] of Object.entries(sent || {})) {
      if (bundle.lacking[origin] || origins.some((data) => data.origin === origin) || await sameState({ all }, common?.[origin])) continue;
      const item = { common: common?.[origin], offered: all, whole: true };
      if (tabs.has(origin)) items.push({ data: emptyPage(origin), ...item });
      else bundle.lacking[origin] = item;
    }
    return items;
  }
  if (previous && !s.sentBundles.has(siteKey) && !s.failedSites.has(siteKey)) {
    if (await observeSessions(s, previous, local)) await saveState(s);
    const edited = await changedCookies(s, previous, local);
    if (edited && previous.awaitingWinner && !tabs.size) {
      // Keep both copies until a live document can capture the local edits
      // on their original base. Never adopt the peer stamp for local cookies.
      holdBundle(s, bundle);
      return;
    }
    const update = { waiting: await outdated(), files: [...opfsManifests, ...known], edited };
    if (edited || update.waiting.some(({ data }) => tabs.has(data.origin)) ||
        (!previous.common && (tabs.size || previous.origins?.length || s.captureWarnings.has(siteKey)))) {
      const captured = await pushBundle(s, siteKey, { cookies: local, tabs }, false, update);
      if (policy.blocksHost(siteKey)) return;
      if (captured.moved || awaitingCapture(s, siteKey, tabs, captured.captureIssue)) {
        await markAwaitingWinner(s, siteKey);
        holdBundle(s, bundle);
        return;
      }
      if (captured.storage === "blocked" && edited)
        throw new PublicError("Open the affected site to sync local changes before restoring.");
    }
  }
  if (policy.blocksHost(siteKey)) return;
  if (s.sentBundles.has(siteKey) || s.failedSites.has(siteKey)) {
    holdBundle(s, bundle);
    return;
  }
  for (const [origin, pending] of s.pending) {
    if (pending.siteKey !== siteKey) continue;
    // A newer version replaces one that failed to restore, along with its error.
    if (pending.error && error === pending.error) error = "";
    s.pending.delete(origin);
  }
  const waiting = await outdated();
  if (policy.blocksHost(siteKey)) return;
  if (!waiting.length) {
    // Pause or worker shutdown can happen between Chrome's first write and
    // saving its readback. Mark both sides of that write before changing the jar.
    // A partial download must be replayed, never published as a logout.
    if ((!previous || previous.receiving) && cookies.length) {
      const markers = await cookieMarkers(s, [...local, ...cookies.map(mapCookie)]);
      s.versions.set(siteKey, { epoch, nodeId, markers, receiving: true });
      await saveState(s);
    }
    const { skipped, actual } = await replaceCookies(s, siteKey, cookies, JSON.stringify(local));
    if (policy.blocksHost(siteKey)) return;
    const hash = origins.length ? undefined : await digest([actual, [], []]);
    s.versions.set(siteKey, {
      epoch, nodeId, hash, markers: await cookieMarkers(s, actual), skipped, mark: nextMark(s), arrived: bundle.arrived, since: sessionSince(previous, await jarState(actual)),
      origins: origins.map((o) => o.origin), ...agreedStates(bundle), jar: await jarState(actual),
      ...(origins.length ? { storageHash: await storageDigest(origins, [...opfsManifests, ...known]), files: previous?.files } : {}),
    });
    await saveState(s);
    // Pages can hold changes that had to wait for this update.
    if (Object.keys(bundle.lacking).length) await watchLacking(s, siteKey);
    await stageLater(s, siteKey, tabs, bundle);
    if (tabs.size) schedule(s, "site:" + siteKey, 900, () => flushSite(s, siteKey, false));
  } else {
    await markAwaitingWinner(s, siteKey);
    // Pages this browser never synced are judged by how they open.
    if (waiting.some((item) => !item.common && !item.whole)) await watchLacking(s, siteKey);
    const expectedCookies = JSON.stringify(local);
    for (const { data, ...item } of waiting) {
      s.pending.set(data.origin, {
        siteKey, msg: bundle, expectedCookies, ...item,
        data: restoreData(data, bundle),
      });
      queueAutoRestore(s, data.origin);
    }
  }
  paint();
}

// Cookies changed since this update was staged, so they have to reach sq first.
async function restageUpdate(s, origin, pending) {
  const { siteKey, msg } = pending;
  await siteTask(s, siteKey, async () => {
    if (s.pending.get(origin) !== pending || s.restores.size) return;
    const waiting = [...s.pending].filter(([, item]) => item.msg === msg);
    for (const [key] of waiting) s.pending.delete(key);
    holdBundle(s, { ...msg, restaged: (msg.restaged || 0) + 1 });
    try {
      if (!s.sentBundles.has(siteKey)) await stageDeferred(s, siteKey);
    } catch (e) {
      if (!s.deferredBundles.has(siteKey) && ![...s.pending.values()].some((item) => item.siteKey === siteKey))
        for (const [key, item] of waiting) s.pending.set(key, item);
      throw e;
    }
  });
}

// From the popup, restore into the active tab. An automatic restore names an
// idle tab of the origin and rechecks it just before changing site data.
// What a page that follows later stored by itself can only be replaced if it was
// opened after this browser's session began and after the last update came.
function laterMoment(version, { old } = {}) {
  return old ? Infinity : Math.max(version?.since ?? Infinity, version?.arrived ?? Infinity);
}

async function applyPending(s, origin, auto) {
  const pending = s.pending.get(origin);
  if (!pending) throw new PublicError("No pending restore.");
  if (pending.first) return applyFirstSync(s, pending.siteKey);
  if (s.restores.size || (!pending.recovery && [...s.pending.values()].some((p) => p.recovery)))
    throw new PublicError("Finish the previous restore first.");
  if (auto && pending.recovery) throw new AutoRestoreBusy();
  const tab = (await visibleTabs(s)).find((t) =>
    (auto ? t.id === auto.tabId : t.active) && new URL(t.url).origin === origin);
  if (auto && !tab) throw new AutoRestoreBusy();
  if (!tab || !allowed(origin)) throw new PublicError("Open the site to restore.");
  const recoveryKey = pending.recoveryKey ?? s.recoveryKey;
  const restore = { tabId: tab.id, id: crypto.randomUUID(), pending, recoveryKey, chunks: [] };
  guard(s);
  if (s.restores.size) throw new PublicError("Another restore is running.");
  s.restores.set(origin, restore);
  try {
    const { keepFiles } = pending.data;
    if (pending.data.opfsComplete !== true && !keepFiles)
      throw new PublicError(
        pending.recovery
          ? "Saved recovery snapshot is incomplete. Nothing changed."
          : "Site files snapshot is incomplete. Nothing changed.",
      );
    if (!pending.recovery && pending.data.opfs?.some((file) => file.rootHash) && !s.accepted?.has("opfs-ranges"))
      throw new PublicError("Update sq to restore site files.");
    let snapshot;
    try {
      snapshot = await injectCapture(s, { tabId: tab.id }, captureOriginStorage, [origin, !!pending.recovery]);
    } catch (e) {
      if (!(e instanceof CaptureFailure)) throw e;
      throw new PublicError("Could not back up the site. Nothing changed.");
    }
    const target = { tabId: tab.id, documentIds: [snapshot.documentId] };
    // During recovery even a damaged IndexedDB must not prevent restoring the
    // original. Only the current files need a temporary copy for streamed undo.
    const original = pending.recovery
      ? { origin, opfsPending: snapshot.value, opfs: [], opfsComplete: Array.isArray(snapshot.value) }
      : snapshot.value;
    if (original?.origin !== origin || original.skippedRecords || original.skippedOpfs)
      throw new PublicError("Could not back up the site. Nothing changed.");
    if (keepFiles) {
      // Files that stay need no copy, also when this restore is undone.
      delete original.opfsPending;
      Object.assign(original, { opfs: [], opfsComplete: true, keepFiles: true });
    } else await backupSiteFiles(s, target, original, restore.chunks);
    if (original.opfsComplete !== true) throw new PublicError("Could not back up the site. Nothing changed.");
    restore.original = original;
    restore.document = snapshot.documentId;
    if (!pending.recovery) await savePrivate(s, recoveryKey, original);
    guard(s);
    if (s.pending.get(origin) !== pending) throw new PublicError("Site update changed.");
    if (pending.later) {
      // A page that holds the same already needs no restore and no reload.
      const own = (file) => file.origin === origin;
      const held = keepFiles ? (s.versions.get(pending.siteKey)?.files || []).filter(own) : knownFiles(original.opfs, pending.msg.opfsManifests.filter(own));
      const mine = { ...original, opfs: held };
      delete mine.keepFiles;
      const same = await sameState(await originState(mine, held), pending.state);
      // Nor does one that is empty in the update and was empty when it opened
      // here. What it holds now is new, such as a sign-in, and is sent.
      const fresh = !same && !pending.common && !pending.whole && await sameState(pending.state) &&
        (await visitBefore(s, target, laterMoment(s.versions.get(pending.siteKey))))?.after;
      if (same || fresh) {
        await siteTask(s, pending.siteKey, () => settleLater(s, pending.siteKey, origin, pending.state, same ? held : [], recoveryKey));
        if (fresh) schedule(s, "site:" + pending.siteKey, 400, () => flushSite(s, pending.siteKey, false));
        await chrome.storage.local.remove(recoveryKey).catch(() => {});
        if (s.pending.get(origin) === pending) s.pending.delete(origin);
        queueLater(s, pending.siteKey);
        paint();
        return { ok: true, reloaded: true };
      }
    }
    // Someone can have signed in or out a moment ago, before it was sent.
    const jar = pending.recovery ? [] : await siteCookies(s, pending.siteKey);
    if (pending.later && !pending.old) {
      const base = s.versions.get(pending.siteKey);
      const now = [...await jarState(jar), ...keptJar(base?.jar, base?.markers?.filter((m) => droppedSession(s, m)))];
      if (base?.jar && sessionChanged(base.jar, now)) pending.old = true;
    }
    const unshared = !pending.recovery && (pending.old || (!pending.common && !pending.unknown && !pending.whole));
    if (auto || unshared) {
      if (auto && pending.deferAutoRestore) throw new AutoRestoreBusy();
      // Storage that changed here since the last agreed version can be kept and
      // is sent afterwards. What stays unclear waits for the user's choice.
      const prev = s.versions.get(pending.siteKey);
      const held = (prev?.files || []).filter((file) => file.origin === origin);
      const mine = { ...original, opfs: keepFiles ? held : knownFiles(original.opfs, held) };
      const files = keepFiles ? held : pending.msg.opfsManifests.filter((file) => file.origin === origin);
      if (unshared) {
        // This page was never synced. What it stored before that belongs to other
        // cookies and cannot go to sq beside these, so it is for the user. Nor can
        // a page that was open before the update came: it may have signed in.
        const there = await originState(pending.data, files), here = await originState(mine, mine.opfs);
        const moment = pending.later ? laterMoment(prev, pending) : pending.msg.arrived;
        const others = (await visibleTabs(s)).filter((t) => t.id !== tab.id && originOf(t.url) === origin);
        const visits = await Promise.all([target, ...others.map((t) => ({ tabId: t.id }))].map((page) => visitBefore(s, page, moment)));
        // A click in a frame of another page of the site is only seen there, and
        // one that was not watched can have had any.
        if (await usedNow(s, pending.siteKey, origin)) noteTouched(s, pending.siteKey);
        const untouched = visits.every((visit) => visit?.after && !visit.used) && s.touched.get(pending.siteKey) === false && !ownRecords(mine, pending.data);
        const empty = visits.every((visit) => visit?.empty);
        // An empty page can be what a sign-out here left.
        const settled = await sameState(here, there) || (!pending.old && (await onlyDates(mine) || untouched ||
          pending.offered === here.all || (empty && holdsAll(there, here))));
        if (!settled && auto) throw new AutoRestoreBusy();
        // sq has no copy of it, so the user says so twice. Saving the time again
        // changes nothing about the answer. A page that never stands still, such
        // as one that counts, gets a third question and no more.
        const seen = JSON.stringify([here.rest, here.keys.filter(([, , matters]) => matters), [...cookieValues(jar)].sort()]);
        const entries = JSON.stringify([heldEntries(here, mine), [...cookieValues(jar).keys()].sort()]);
        const asked = pending.confirming?.entries === entries && Date.now() - pending.confirming.at <= ANSWER_AGE ? pending.confirming : undefined;
        if (!settled && asked?.seen !== seen && !(asked?.times > 2)) {
          pending.confirming = { seen, entries, at: Date.now(), times: (asked?.times || 0) + 1 };
          throw new PublicError(pending.old
            ? "You signed in or out here since. Restoring brings back what this page had before."
            : "You may already be signed in here. Restoring replaces that sign-in.");
        }
      } else if (pending.unknown) {
        const alone = prev?.origins?.length === 1 && await storageDigest([mine], mine.opfs) === prev.storageHash;
        if (!alone && !(await sameState(await originState(mine, mine.opfs), await originState(pending.data, files))))
          throw new AutoRestoreBusy();
      } else if (pending.whole) {
        // sq keeps the other side as a conflict, as long as it is what was sent.
        const { all } = await originState(mine, mine.opfs);
        const unseen = pending.offered === undefined && !pending.common && await sameState({ all });
        if (all !== pending.offered && all !== pending.common?.all && !unseen) throw new AutoRestoreBusy();
      } else {
        const { use } = await chooseOrigin(pending.common, mine, pending.data, files, pending.offered);
        restore.data = use;
        if (!restore.data) throw new AutoRestoreBusy();
      }
    }
    if (auto) {
      if (!(await tabIsSafe(s, target, origin))) throw new AutoRestoreBusy();
      // Recheck sibling tabs of the site so typing started during backup aborts before mutation.
      const siteTabs = (await visibleTabs(s)).filter((t) => {
        const u = originOf(t.url);
        return u && t.id !== tab.id && !t.discarded && siteKeyForHost(new URL(u).hostname) === pending.siteKey;
      });
      for (const otherTab of siteTabs) {
        if (!(await tabIsSafe(s, { tabId: otherTab.id }, originOf(otherTab.url)))) throw new AutoRestoreBusy();
      }
    }
    // Recheck before changing each document. Only the last origin commits
    // cookies, so relying on that check alone can reload an earlier origin
    // with signed-out storage after the person has just signed in.
    if (!pending.recovery && !pending.later) {
      const existing = await siteCookies(s, pending.siteKey);
      // Cookies that only date a visit are no reason to refuse an update.
      const now = matchExpectedCookies(existing, pending.expectedCookies) ? undefined : await jarState(existing);
      if (now && !sessionChanged(await jarState(JSON.parse(pending.expectedCookies)), now)) {
        const expectedCookies = JSON.stringify(existing);
        for (const item of s.pending.values()) if (item.msg === pending.msg) item.expectedCookies = expectedCookies;
      }
      requireExpectedCookies(existing, pending.expectedCookies);
    }
    guard(s);
    if (auto && pending.deferAutoRestore) throw new AutoRestoreBusy();
    if (s.pending.get(origin) !== pending) throw new PublicError("Site update changed.");
    const [result] = await chrome.scripting.executeScript({ target, files: ["hydrate.js"] }).catch(() => {
      throw new PublicError("Site restore interrupted. The document closed or its context detached.");
    });
    guard(s);
    if (restore.cancelled || !restore.complete || !result?.result?.ok) throw new PublicError(restore.error || "Site restore interrupted.");
    // The backup is restored. Offer the latest waiting update as a separate
    // choice before reloading the tab, while its document is still available.
    if (pending.recovery || s.deferredBundles.has(pending.siteKey))
      await siteTask(s, pending.siteKey, () => stageDeferred(s, pending.siteKey));
    guard(s);
    if (auto) {
      s.autoReloading.add(tab.id);
      s.autoRestored.set(origin, [...(s.autoRestored.get(origin) || []), Date.now()]);
    }
    await chrome.tabs.reload(tab.id);
    return { ok: true, reloaded: true };
  } catch (e) {
    if (!pending.recovery && !restore.started && restore.original)
      await chrome.storage.local.remove(recoveryKey);
    if (restore.cancelled) throw new PublicError("Restore cancelled.");
    if (e instanceof RestoreCookiesChanged) restore.stale = true;
    // Nothing was changed, or it was undone. Compare the update with these cookies
    // again.
    if (restore.stale && !pending.recovery && (!restore.started || restore.rolledBack) &&
        s.pending.get(origin) === pending && (pending.msg.restaged || 0) < OFFER_ATTEMPTS) {
      restore.restage = true;
      throw e;
    }
    // A stale snapshot needs the popup's Dismiss action. Other early
    // automatic failures can back off quietly.
    if (auto && !restore.started && !(e instanceof RestoreCookiesChanged)) {
      if (!(e instanceof AutoRestoreBusy) && s.pending.get(origin) === pending) noteRestoreFailure(pending);
      throw e;
    }
    if (!pending.recovery && restore.original && !restore.complete && !restore.rolledBack && restore.started) {
      holdBundle(s, s.pending.get(origin)?.msg || pending.msg);
      s.pending.set(origin, { siteKey: pending.siteKey, data: restore.original, recovery: true, recoveryKey, error: publicReason(e) });
    }
    // Local data is unchanged. Keep the update so the user can retry or dismiss it.
    // Retry automatically only after the site loads again, with a growing delay.
    if (s.pending.get(origin) === pending && !pending.recovery) {
      pending.error = publicReason(e);
      noteRestoreFailure(pending);
    }
    report(s, e);
    throw e;
  } finally {
    s.restores.delete(origin);
    if ((pending.recovery || !restore.started) && restore.chunks.length)
      await chrome.storage.local.remove(restore.chunks);
    if (restore.restage) schedule(s, "restage:" + origin, 0, () => restageUpdate(s, origin, pending));
  }
}

// A version that fails to restore every time must not hold the site forever.
// Dismissing it skips that version for every origin of the site and keeps this
// device's data. When the site is open, sync resumes from the last applied
// version so local changes can conflict with the skipped version.
function dismissPending(s, origin) {
  const pending = s.pending.get(origin);
  if (!pending) return { ok: true };
  const { siteKey, msg } = pending;
  if (pending.later) {
    // Keep what the page holds, and send it like any other change.
    s.pending.delete(origin);
    siteTask(s, siteKey, () => settleLater(s, siteKey, origin, pending.state)).catch(() => {});
    schedule(s, "site:" + siteKey, 900, () => flushSite(s, siteKey, false));
    if (pending.error && error === pending.error) error = "";
    paint();
    return { ok: true };
  }
  const site = [...s.pending.values()].filter((item) => item.siteKey === siteKey);
  if (site.some((item) => item.recovery)) throw new PublicError("Recover the saved site data first.");
  if (s.restores.size) throw new PublicError("Finish the current restore first.");
  for (const [key, item] of s.pending) if (item.siteKey === siteKey) s.pending.delete(key);
  forgetFirstVisit(siteKey);
  s.dismissed.set(siteKey, { epoch: msg.epoch, nodeId: msg.nodeId });
  if (site.some((item) => item.error === error)) error = "";
  paint();
  return { ok: true };
}

function restoreReason(reason) {
  if (/rollback incomplete/i.test(reason)) return "Rollback incomplete. Recover the saved original from Executor Browse.";
  if (/quota/i.test(reason)) return "Site restore exceeded the storage quota.";
  if (/uniqueness|constraint/i.test(reason)) return "A database uniqueness constraint prevented the restore.";
  if (/file range/i.test(reason)) return "Invalid site file range.";
  if (/changed during restore/i.test(reason)) return "Site data changed during restore.";
  if (/locked/i.test(reason)) return "The site database is locked.";
  return "Unable to restore the site.";
}

async function hydrationMessage(s, msg, sender) {
  try {
    return await hydrationStep(s, msg, sender);
  } catch (e) {
    const restore = s.restores.get(msg.origin);
    if (restore && e instanceof RestoreCookiesChanged) restore.stale = true;
    throw e;
  }
}

async function hydrationStep(s, msg, sender) {
  guard(s);
  const { origin, type, restoreId } = msg;
  const restore = s.restores.get(origin);
  if (
    !restore ||
    !allowed(sender.url) ||
    new URL(sender.url).origin !== origin ||
    sender.tab?.id !== restore.tabId ||
    sender.documentId !== restore.document ||
    sender.frameId !== 0 ||
    sender.tab.incognito ||
    restore.pending !== s.pending.get(origin)
  )
    throw new PublicError("Restore cancelled.");
  if (type === "getHydrationData" && !restore.started) {
    restore.started = true;
    return {
      ...(restore.data || restore.pending.data), originalOpfs: restore.original.opfs, restoreId: restore.id, ok: true,
      ...(restore.pending.first || restore.pending.later ? { originalLocal: restore.original.localStorage } : {}),
    };
  }
  if (!restore.started || restore.id !== restoreId || restore.complete)
    throw new PublicError("Stale restore.");
  if (type === "readRestoreChunk") return readRestoreChunk(s, restore, msg);
  if (type === "continueRestore") return { ok: true };
  if (!msg.ok) {
    restore.rolledBack = msg.rolledBack;
    if (msg.rolledBack && !restore.pending.recovery)
      await chrome.storage.local.remove([restore.recoveryKey, ...restore.chunks]);
    restore.error = restoreReason(msg.error);
    restore.changed = /changed during restore/i.test(msg.error);
    // One page of a first sync also undoes its part for the others.
    if (!restore.commit) report(s, new PublicError(restore.error));
    return { ok: false };
  }
  if (restore.commit) {
    // Every open page of the site is replaced together with its cookies.
    restore.written = msg.written;
    restore.ready.resolve();
    await restore.commit;
    return { ok: true };
  }
  const bundle = restore.pending.msg;
  if (bundle?.opfsManifests.length) {
    // OPFS assigns a local timestamp on close. Pair it with the verified
    // content root so the first capture after restore can reuse that file.
    const written = new Map(msg.written);
    for (const file of bundle.opfsManifests) {
      if (file.origin === origin) file.lastModified = written.get(file.path);
    }
  }
  if (restore.pending.later) {
    await siteTask(s, bundle.siteKey, () => settleLater(s, bundle.siteKey, origin, restore.pending.state,
      bundle.opfsManifests.filter((file) => file.origin === origin), restore.recoveryKey));
  } else if (bundle) {
    // This page takes the cookies with it. Other open pages follow on their own.
    for (const [key, item] of s.pending) if (item.msg === bundle && key !== origin)
      bundle.lacking[key] = { common: item.common, offered: item.offered, whole: item.whole };
    const base = s.versions.get(bundle.siteKey), prior = base?.files || [], undo = [];
    try {
      const { skipped, actual } = await replaceCookies(s, bundle.siteKey, bundle.cookies, restore.pending.expectedCookies, undo);
      guard(s);
      if (restore.cancelled) throw new PublicError("Restore cancelled.");
      s.versions.set(bundle.siteKey, {
        epoch: bundle.epoch,
        nodeId: bundle.nodeId,
        markers: await cookieMarkers(s, actual),
        storageHash: await storageDigest(bundle.origins, [...bundle.opfsManifests, ...bundle.known]),
        files: [
          ...bundle.opfsManifests.filter((file) => file.origin === origin && !restore.pending.data.keepFiles),
          ...prior.filter((file) => file.origin !== origin || restore.pending.data.keepFiles),
        ],
        origins: bundle.origins.map((o) => o.origin),
        ...agreedStates(bundle),
        jar: await jarState(actual),
        skipped,
        arrived: bundle.arrived, since: sessionSince(base, await jarState(actual)),
        mark: nextMark(s),
      });
      (s.spent ??= new Set()).add(restore.recoveryKey);
      await saveOwn(s);
    } catch (e) {
      s.spent?.delete(restore.recoveryKey);
      // The page goes back to what it had, so the cookies do as well.
      for (const revert of undo.reverse()) await revert();
      if (base) s.versions.set(bundle.siteKey, base);
      else s.versions.delete(bundle.siteKey);
      throw e;
    }
  }
  guard(s);
  if (restore.cancelled) throw new PublicError("Restore cancelled.");
  const chunks = restore.pending.recovery ? backupKeys(s, restore.pending.data.opfs) : restore.chunks;
  await chrome.storage.local.remove([restore.recoveryKey, ...chunks]).catch((e) => {
    // The saved state ends the backup of any other restore.
    if (!bundle) throw e;
  });
  guard(s);
  restore.complete = true;
  s.offers.delete(origin);
  if (s.pending.get(origin) === restore.pending) s.pending.delete(origin);
  for (const [key, item] of s.pending) if (bundle && item.msg === bundle && !item.later) s.pending.delete(key);
  if (bundle) queueLater(s, bundle.siteKey);
  clearError(s);
  paint();
  if (bundle && !s.versions.get(bundle.siteKey)?.lacking && ![...s.pending.values()].some((item) => item.siteKey === bundle.siteKey))
    await forgetFirstVisit(bundle.siteKey);
  return { ok: true };
}
