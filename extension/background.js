"use strict";

importScripts("public-suffixes.js");
importScripts("site-policy.js");
importScripts("health.js");
importScripts("capture.js");
importScripts("opfs.js");
importScripts("origins.js");
importScripts("bundles.js");
importScripts("first-sync.js");
importScripts("auto-restore.js");
importScripts("state.js");
importScripts("items.js");
importScripts("tabs.js");

const DEFAULT_PORT = 7543;
const ALARM = "squishy-sync";
const UNREADABLE_STATE = "Could not read saved data. Check your local sq token before resuming.";
const LINK_LOST = "The linked Identity was deleted or replaced. Unlink this profile and choose an Identity again.";
const CONTEXT = "chrome-profile";
// Only locally authored diagnostics can reach status, restore prompts and
// copied text. Browser and transport exceptions may contain private data.
class PublicError extends Error {}
class SiteAccessError extends PublicError {}
class RestoreCookiesChanged extends PublicError {}
class CompanionUnavailable extends PublicError {}

function publicReason(reason) {
  if (reason instanceof PublicError || reason instanceof CaptureFailure) return reason.message;
  if (reason?.name === "QuotaExceededError" || /disk full/i.test(reason?.message))
    return "Storage unavailable (disk full or quota exceeded).";
  return "Sync failed. Check the companion and try again.";
}

const CAPABILITIES = [
  "site-bundles",
  "flush",
  "apply-bundle",
  "bookmarks",
  "history",
  "opfs",
  "opfs-ranges",
  "tabs-sync",
  "cookie-snapshots",
  "session-cookie-preservation",
  "tab-commands",
  "sync-progress",
];
// sq waits 2 seconds for a FlushAck before handing a site to another device.
// Answer first, so a slow capture can never publish after that handoff.
const FLUSH_BUDGET = 1600;
const OFF = {
  consented: false, paused: true, daemonToken: "", vaultId: "", port: DEFAULT_PORT,
  instanceId: "", relinkRequired: false,
};
let config, policy, current, summary, lastSyncAt;
let error = "";
let revision = 0;
let linking = false;
let vaults = [];
const conflicts = new Map();
const controllers = new Map();

function enabled() {
  return config.consented && !config.paused && config.daemonToken && config.vaultId;
}

function guard(session) {
  if (!session || session !== current || !enabled()) throw new PublicError("Sync stopped.");
}

// A sign-in takeover's live view, local or relayed from another device,
// carries a one-time token that controls the tab. Never treat it as a page to
// sync, open, list or inspect.
const TAKEOVER_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
function takeoverView(url) {
  try {
    const { protocol, hostname, pathname } = new URL(url);
    return protocol === "http:" && TAKEOVER_HOSTS.has(hostname.replace(/\.$/, "")) &&
      /^\/v1\/(?:remote-)?takeover(?:\/|$)/i.test(pathname);
  } catch {
    return false;
  }
}

function allowed(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url) && !takeoverView(url) && !policy.blocksUrl(url);
}

const SESSION_HEADER = /^(?:secure|sec)-session-(?:registration|challenge)$/i;
// Chromium also uses a Google-specific protocol for bound Google sign-ins.
const GOOGLE_SESSION_HEADER = /^sec-session-google-(?:registration-list|challenge)$/i;
const HEADER_TYPES = [
  "main_frame", "sub_frame", "xmlhttprequest", "other", "script", "image", "stylesheet", "font", "media", "ping",
];
// Signals that wake the worker arrive before consent is read. Hold only their
// site keys in memory until then, and drop them if this profile is not linked.
const earlySignals = new Set();
let platformRead;
let localBinding = "unknown";

function readPlatform() {
  platformRead ??= (async () => {
    try {
      const os = (await chrome.runtime.getPlatformInfo?.())?.os;
      localBinding = os === "linux" ? "unsupported" : ["mac", "win"].includes(os) ? "likely" : "unknown";
    } catch {
      localBinding = "unknown";
    }
  })();
  return platformRead;
}

// Only header names are read. Values and URLs never leave this listener.
function onSessionHeaders(details) {
  const standard = details.responseHeaders?.some(({ name }) => SESSION_HEADER.test(name));
  if (!standard && !details.responseHeaders?.some(({ name }) => GOOGLE_SESSION_HEADER.test(name))) return;
  let url;
  try {
    url = new URL(details.url);
  } catch {
    return;
  }
  if (url.protocol !== "https:") return;
  const siteKey = siteKeyForHost(url.hostname);
  if (!standard && siteKey !== "google.com") return;
  if (!config) earlySignals.add(siteKey);
  else if (config.consented === true) protectBoundSite(siteKey);
}

// Close the gate before yielding, even if Chrome already sent the cookie event.
// This also applies while paused, so resuming never syncs a bound session.
// The user can also keep a site's logins on this device by hand.
function protectBoundSite(siteKey, source = "dbsc") {
  if (policy.bound.includes(siteKey)) return;
  boundSites = [...boundSites, { siteKey, source, localBinding, seenAt: Date.now() }];
  policy = sitePolicy(policy.hosts, boundSites);
  if (current) retireSite(current, siteKey);
  sendProtectedSites(current);
  paint();
  saveBoundSites().catch(reportBoundSites);
}

// sq keeps protected sites out of every device's sync, so it needs the
// current list. Each report replaces the last one. A connection hears nothing
// until there is a site to protect, or an earlier report to clear.
let protectedReported = false;
function sendProtectedSites(s) {
  if (!s || s !== current || !s.accepted || s.socket?.readyState !== WebSocket.OPEN || !config.consented) return;
  const sites = boundSites.map((entry) => entry.siteKey);
  if (!sites.length && !protectedReported) return;
  s.socket.send(JSON.stringify({ tag: "ProtectedSites", vaultId: config.vaultId, sites }));
  protectedReported = sites.length > 0;
}

async function protectSite(siteKey) {
  let valid = false;
  try {
    valid = typeof siteKey === "string" && new URL("https://" + siteKey).hostname === siteKey &&
      siteKeyForHost(siteKey) === siteKey;
  } catch {}
  if (!config.consented || !valid) throw new PublicError("Unknown site.");
  protectBoundSite(siteKey, "manual");
  sendProtectedSites(current);
  await paint();
  return status();
}

// Sign-in requests from other devices live only in this worker's memory.
// Neither the request nor its live view token is ever persisted or shown.
function takeoverRequest(msg) {
  const text = (value) => (typeof value === "string" ? value : "");
  return {
    takeoverId: text(msg.takeoverId),
    vaultId: text(msg.vaultId),
    siteKey: text(msg.siteKey),
    url: text(msg.url),
    reason: text(msg.reason),
    deviceName: text(msg.deviceName),
    nodeId: text(msg.nodeId),
    remote: msg.remote === true,
    expiresAt: Number.isFinite(msg.expiresAt) ? msg.expiresAt : undefined,
  };
}

function ownTakeover(msg) {
  return typeof msg?.takeoverId === "string" && msg.takeoverId &&
    (!msg.vaultId || msg.vaultId === config.vaultId);
}

function pendingTakeovers() {
  if (!config.consented || !current) return [];
  const now = Date.now();
  return [...current.takeoverRequests.values()]
    .filter((item) => !(item.expiresAt && item.expiresAt <= now))
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))
    .map((item) => ({ ...item }));
}

// A reconnect can miss pushes, so ask sq for the requests still open. Older
// companions have no such endpoint and simply have none to report.
async function loadTakeovers(s) {
  const socket = s.socket;
  s.takeoverLive = new Set();
  s.takeoverEnded = new Set();
  let list;
  try {
    list = await api("/takeover/pending?vaultId=" + encodeURIComponent(config.vaultId));
  } catch {
    return;
  }
  if (s !== current || socket !== s.socket) return;
  const next = new Map();
  for (const item of Array.isArray(list?.takeovers) ? list.takeovers : []) {
    if (ownTakeover(item) && !s.takeoverEnded.has(item.takeoverId))
      next.set(item.takeoverId, takeoverRequest(item));
  }
  for (const id of s.takeoverLive) {
    const live = s.takeoverRequests.get(id);
    if (live) next.set(id, live);
  }
  s.takeoverRequests = next;
  paint();
}

async function openTakeover(s, takeoverId) {
  if (typeof takeoverId !== "string" || !takeoverId) throw new PublicError("Unknown sign-in request.");
  let resp;
  try {
    resp = await api("/takeover/open", config, { takeoverId });
  } catch (e) {
    if (!/\((?:404|410)\)/.test(e?.message)) throw e;
    if (s === current) s.takeoverRequests.delete(takeoverId);
    paint();
    throw new PublicError("This sign-in request has ended or expired.");
  }
  guard(s);
  if (typeof resp?.liveUrl !== "string" || !takeoverView(resp.liveUrl))
    throw new PublicError("sq returned an invalid sign-in link.");
  await chrome.tabs.create({ url: resp.liveUrl, active: true });
  return { ok: true, takeoverId };
}

function reportBoundSites(e) {
  if (!config.consented) return;
  error = publicReason(e);
  paint();
}

async function allowBoundSite(siteKey) {
  const removed = boundSites.find((entry) => entry.siteKey === siteKey);
  if (!config.consented || !removed) throw new PublicError("Unknown protected site.");
  // Restart to recheck encrypted recovery snapshots before syncing this site.
  stop();
  boundSites = boundSites.filter((entry) => entry !== removed);
  policy = sitePolicy(policy.hosts, boundSites);
  try {
    await saveBoundSites();
  } catch (e) {
    if (!policy.bound.includes(siteKey)) {
      boundSites = [...boundSites, removed];
      policy = sitePolicy(policy.hosts, boundSites);
    }
    throw e;
  } finally {
    await start();
    sendProtectedSites(current);
    await paint();
  }
  return status();
}

// Sites synced without a cookie Chrome refused. This is read from the saved
// site data, so a notice ends with the next version, the cookie's expiry or an
// exclusion. It names the site and the reason, never the cookie.
function cookieNotices() {
  return [...(current?.versions || [])].flatMap(([siteKey, version]) => {
    const held = heldCookies(version);
    if (!held.length) return [];
    const cookies = held.length === 1 ? "one cookie" : held.length + " cookies";
    const reason = held.every((item) => item.reason === "partition")
      ? " because of how the other device stored " + (held.length === 1 ? "it" : "them")
      : "";
    return "Chrome didn’t accept " + cookies + " for " + siteKey + reason + ". The rest of the site’s cookies are up to date.";
  });
}

function status() {
  const { consented, paused, vaultId } = config;
  const recoveryOrigin = current && [...current.pending].find(([, item]) => item.recovery)?.[0];
  const recoveryError = recoveryOrigin ? "Restore interrupted. The previous site data is available to recover." : "";
  return {
    consented,
    paused,
    vaultId,
    vaults,
    summary,
    error: error || recoveryError || current?.connectionError || "",
    lastSyncAt,
    connecting: current?.failures === 0 && !current.accepted,
    reconnecting: current?.failures === 1,
    busy: !!current?.busy,
    excludedSites: policy.hosts,
    boundSites: consented ? boundSites : [],
    pendingTakeovers: pendingTakeovers(),
    conflicts: [...conflicts.values()],
    cookieNotices: cookieNotices(),
    recoveryOrigin,
    captureWarnings: [...(current?.captureWarnings || [])]
      .filter(([, warning]) => !warning.dismissed && allowed(warning.issue.origin))
      .map(([siteKey, { issue, warningId, attempts, retryAt, cooldown }]) => ({
        siteKey, warningId, ...captureIssue(issue.origin, issue.code, issue), attempts, retryAt, cooldown,
      })),
    pendingReloadOrigins: current ? [...current.pending.keys()] : [],
    failedRestores: Object.fromEntries(
      [...(current?.pending || [])]
        .filter(([, item]) => item.error && !item.recovery)
        .map(([origin, item]) => [origin, item.error]),
    ),
  };
}

function paint() {
  const { text, color, title } = toolbarHealth(status());
  return Promise.all([
    chrome.action.setTitle({ title }),
    chrome.action.setBadgeText({ text }),
    chrome.action.setBadgeBackgroundColor({ color }),
  ]);
}

function report(session, reason) {
  if (!session || session !== current) return;
  if (reason instanceof CompanionUnavailable) session.connectionError = reason.message;
  else error = publicReason(reason);
  paint();
}

// An earlier error is over once a sync or a restore works. A failed restore is
// not: its site still holds the update, so its reason stays until that is settled.
// A site that only waits for a reload has no reason and keeps nothing here.
function clearError(s) {
  const unsettled = [...s.pending.values()].flatMap((item) => item.error || []);
  if (!unsettled.includes(error)) error = unsettled[0] || "";
}

function cleanToken(raw) {
  const token = String(raw || "")
    .trim()
    .replace(/[\u23ce\u240a]+$/g, "")
    .trim();
  if (token && !/^[\x21-\x7e]+$/.test(token))
    throw new PublicError("Invalid access token — paste only the plain token without extra symbols.");
  return token;
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

// Only called by the two setup actions. A check never persists or returns credentials.
async function companion(raw) {
  const manual = cleanToken(raw);
  if (manual) return { daemonToken: manual, port: DEFAULT_PORT };
  if (config.consented) return config;
  let host;
  try {
    host = await chrome.runtime.sendNativeMessage("software.squishy.sq", { type: "getToken" });
  } catch {
    return { port: DEFAULT_PORT };
  }
  if (!host?.ok || !host.token || !validPort(host.port)) return { port: DEFAULT_PORT };
  return {
    daemonToken: cleanToken(host.token),
    port: host.port,
    version: /^\d+\.\d+\.\d+$/.test(host.version) ? host.version : undefined,
    identities: host.identities?.map(({ id, name, isDefault, instanceId }) => ({ vaultId: id, name, isDefault, instanceId })),
  };
}

async function listIdentities(connection) {
  if (connection.identities?.length) return connection.identities;
  const list = await api("/vaults", connection);
  return list.vaults || list;
}

async function api(path, connection = config, body) {
  return companionRequest(path, connection, {
    method: body ? "POST" : "GET",
    body: body && JSON.stringify(body),
    contentType: "application/json",
  });
}

async function companionRequest(path, { daemonToken, port }, { method, body, contentType, read }) {
  const bearer = cleanToken(daemonToken);
  if (!bearer && path !== "/health") throw new PublicError("Link your companion first.");
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 8000);
  controllers.set(ctrl, timeout);
  try {
    const headers = { Accept: read ? "application/octet-stream" : "application/json" };
    if (bearer) headers.Authorization = "Bearer " + bearer;
    if (body) headers["Content-Type"] = contentType;
    const res = await fetch("http://127.0.0.1:" + port + "/v1" + path, {
      method,
      headers,
      body,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: ctrl.signal,
    });
    if (!res.ok)
      throw new PublicError(
        res.status === 401 ? "Check the local sq token." : "Companion request failed (" + res.status + ").",
      );
    if (read) return await read(res);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  } catch (err) {
    if (err instanceof TypeError && !ctrl.signal.aborted &&
        !(await chrome.permissions.contains({ origins: ["http://127.0.0.1/*"] })))
      throw new SiteAccessError(
        "Chrome is limiting site access. Open chrome://extensions and check Executor Browse’s access to 127.0.0.1.",
      );
    if (err instanceof TypeError || ctrl.signal.aborted)
      throw new CompanionUnavailable("Can’t reach sq. Run sq serve on this computer.");
    throw err;
  } finally {
    clearTimeout(timeout);
    controllers.delete(ctrl);
  }
}

function schedule(s, key, delay, fn) {
  if (s !== current) return;
  clearTimeout(s.timers.get(key));
  s.timers.set(
    key,
    setTimeout(() => {
      s.timers.delete(key);
      if (s === current)
        return Promise.resolve()
          .then(() => {
            guard(s);
            return fn();
          })
          .catch((e) => report(s, e));
    }, delay),
  );
}

function listen(s, event, fn) {
  event.addListener(fn);
  s.unsubscribe.push(() => event.removeListener(fn));
}

function send(s, msg) {
  guard(s);
  if (s.socket?.readyState !== WebSocket.OPEN || (!s.accepted && msg.tag !== "Hello"))
    throw new CompanionUnavailable("Waiting for sq.");
  s.socket.send(JSON.stringify(msg));
}

function scoped(s, msg) {
  send(s, { ...msg, vaultId: config.vaultId });
}

function stop() {
  revision++;
  chrome.cookies.onChanged.removeListener(onCookieChanged);
  const s = current;
  if (s?.timers.has("mark")) setMark(s).catch(() => {});
  current = null;
  for (const [ctrl, timer] of controllers) {
    clearTimeout(timer);
    ctrl.abort();
  }
  if (!s) return;
  s.socket?.close();
  for (const timer of s.timers.values()) clearTimeout(timer);
  for (const unsubscribe of s.unsubscribe) unsubscribe();
  for (const restore of s.restores.values()) {
    chrome.tabs.sendMessage(restore.tabId, { type: "cancelRestore", restoreId: restore.id }).catch(() => {});
  }
  s.restores.clear();
  s.pending.clear();
  s.takeoverRequests.clear();
}

async function pause(paused) {
  if (!config.consented || typeof paused !== "boolean") throw new PublicError("Enable sync first.");
  if (!paused && config.relinkRequired) throw new PublicError(LINK_LOST);
  config.paused = paused;
  stop();
  await Promise.all([chrome.storage.local.set({ paused }), chrome.alarms.clear(ALARM)]);
  if (!paused) await start();
  await paint();
  return status();
}

async function lostLink(s) {
  guard(s);
  stop();
  summary = null;
  conflicts.clear();
  error = LINK_LOST;
  config.paused = true;
  config.relinkRequired = true;
  await Promise.all([chrome.storage.local.set({ paused: true, relinkRequired: true }), chrome.alarms.clear(ALARM)]);
  await paint();
}

async function start(prepared, restoredAccess = false, workerStart = false) {
  if (!enabled() || current) return;
  const s = (current = {
    socket: null,
    failures: 0,
    timers: new Map(),
    unsubscribe: [],
    restores: new Map(),
    autoRestored: new Map(),
    autoReloading: new Set(),
    offers: new Map(),
    answers: new Map(),
    firstVisits: new Map(),
    // Sites whose first visit is watched, and whether anyone has used them since.
    // "known" is a site with cookies from before its first update.
    touched: new Map(),
    // The pages of such a site that opened before its first update was applied,
    // and whether they are still open.
    documents: new Map(),
    looks: new Map(),
    pending: new Map(),
    accepted: null,
    sites: new Map(),
    captures: new Map(),
    captureWarnings: new Map(),
    sentBundles: new Map(),
    deferredBundles: new Map(),
    // The newest version per site the user chose not to restore.
    dismissed: new Map(),
    mark: 0,
    savedMark: 0,
    conflictRevision: 0,
    connectionError: "",
    failedSites: new Set(),
    echo: new Map(),
    takeoverRequests: new Map(),
    takeoverLive: new Set(),
    takeoverEnded: new Set(),
    queue: Promise.resolve(),
    saving: null,
  });
  await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  guard(s);
  const oldScripts = await chrome.scripting.getRegisteredContentScripts();
  guard(s);
  const ids = oldScripts.map((x) => x.id).filter((id) => /^sq-(hydrate|before)-/.test(id));
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  guard(s);
  try {
    const session = await browserSession();
    guard(s);
    s.browserSession = session.id;
    await loadState(s, prepared);
    guard(s);
    await findRewound(s, session.started, workerStart);
    // Nobody watched while sync was off or Chrome was starting.
    if (session.started || !workerStart) for (const site of s.touched.keys()) s.touched.set(site, true);
    for (const [site, { lacking }] of s.versions) if (lacking) await watchFirstVisit(site);
    guard(s);
  } catch (e) {
    if (s !== current) return;
    stop();
    config.paused = true;
    await chrome.storage.local.set({ paused: true });
    error = UNREADABLE_STATE;
    return;
  }
  guard(s);
  for (const warning of s.captureWarnings.values()) warning.warningId ??= crypto.randomUUID();
  // An excluded site keeps no capture state, even if it was excluded while paused.
  const excluded = [...s.captureWarnings].filter(([, { issue }]) => !allowed(issue.origin));
  if (excluded.length) {
    for (const [site] of excluded) s.captureWarnings.delete(site);
    await saveState(s);
    guard(s);
  }
  watchItems(s);
  if (!chrome.cookies.onChanged.hasListener(onCookieChanged))
    chrome.cookies.onChanged.addListener(onCookieChanged);
  watchTabs(s);
  watchAutoRestore(s);
  if (restoredAccess) {
    for (const [site, { issue }] of s.captureWarnings) {
      const { hostname, protocol } = new URL(issue.origin);
      const matches = restoredAccess.some((pattern) => {
        if (pattern === "<all_urls>") return true;
        const match = /^(\*|https?):\/\/([^/]+)/.exec(pattern);
        if (!match || (match[1] !== "*" && match[1] + ":" !== protocol)) return false;
        const host = match[2];
        return host === "*" || host === hostname ||
          (host.startsWith("*.") && (hostname === host.slice(2) || hostname.endsWith(host.slice(1))));
      });
      if (matches) resetCapture(s, site);
    }
    if (s.captureWarnings.size) await saveState(s);
    guard(s);
  }
  // A capture belongs to one document. Closing, discarding, reloading or
  // leaving the origin starts over. Same-document route changes in a single
  // page app only change the URL, so they keep the retry budget and cooldown.
  function invalidateTab(tabId, url) {
    let origin;
    try {
      origin = url && new URL(url).origin;
    } catch {
      origin = undefined;
    }
    const left = (from) => !url || origin !== from;
    let changed = false;
    for (const [site, warning] of s.captureWarnings) {
      if (warning.browserSession !== s.browserSession || warning.tabId !== tabId || !left(warning.issue.origin)) continue;
      // Chrome can report an interrupted injection before reporting the tab's departure.
      if (warning.issue.code === "INJECTION_INTERRUPTED") {
        warning.issue = captureIssue(warning.issue.origin, "DOCUMENT_GONE");
        warning.dismissed = true;
        changed = true;
      }
      delete warning.tabId;
      resetCapture(s, site);
    }
    for (const [site, cycle] of s.captures) {
      if ([...cycle.tabs].some(([from, id]) => id === tabId && left(from))) resetCapture(s, site);
    }
    if (changed) {
      paint();
      saveState(s).catch((e) => report(s, e));
    }
  }
  listen(s, chrome.tabs.onRemoved, (tabId) => invalidateTab(tabId));
  listen(s, chrome.tabs.onUpdated, (tabId, change) => {
    if (change.status === "loading" || change.discarded) invalidateTab(tabId);
    else if (change.url) invalidateTab(tabId, change.url);
  });
  // A cookie read begun under a narrower grant can finish after access returns.
  // Retire that session and request fresh site versions under the new grant.
  function accessChanged({ origins }, restored) {
    if (!origins?.length || s !== current) return;
    stop();
    const restart = start(undefined, restored && origins);
    const next = current;
    restart.catch((e) => report(next, e));
  }
  listen(s, chrome.permissions.onAdded, (change) => accessChanged(change, true));
  listen(s, chrome.permissions.onRemoved, accessChanged);
  connect(s);
}

function connect(s) {
  if (s !== current || s.socket) return;
  const socket = (s.socket = new WebSocket(
    "ws://127.0.0.1:" + config.port + "/v1/client/ws?token=" + encodeURIComponent(config.daemonToken),
  ));
  socket.onopen = () => {
    if (current === s && socket === s.socket)
      send(s, {
        tag: "Hello",
        protocolVersion: 1,
        clientId: config.deviceId,
        clientKind: "extension",
        deviceName: "Chrome",
        capabilities: CAPABILITIES,
        vaultBindings: [{ contextId: CONTEXT, vaultId: config.vaultId, instanceId: s.instanceId || undefined }],
      });
  };
  socket.onmessage = async ({ data }) => {
    if (current !== s || socket !== s.socket) return;
    try {
      const msg = JSON.parse(data);
      if (msg.tag === "Error") {
        if (msg.vaultId != null && msg.vaultId !== config.vaultId) return;
        if (msg.contextId != null && msg.contextId !== CONTEXT) return;
        if (["unknown_vault", "vault_deleted", "vault_replaced"].includes(msg.code)) return await lostLink(s);
        // An older sq cannot keep protected sites out of other devices' sync.
        // Local protection still applies, so there is nothing for the user to fix.
        if (msg.code === "unknown_message" && /'ProtectedSites'/.test(msg.message)) return;
        if (msg.requestId) {
          rejectBundle(s, msg.requestId);
          throw new PublicError("Executor Browse could not save local changes. Sync again to retry.");
        }
        if (msg.message === "Invalid binding.") throw new PublicError("Invalid binding.");
        if (msg.message === "Could not save bookmarks.") throw new PublicError("Could not save bookmarks.");
        throw new PublicError("The companion rejected a sync request.");
      }
      if (msg.tag === "Welcome") {
        if (
          msg.protocolVersion !== 1 ||
          !CAPABILITIES.slice(0, 5).every((c) => msg.acceptedCapabilities?.includes(c))
        ) {
          socket.close();
          throw new PublicError("Incompatible sq version.");
        }
        const instance = msg.vaults.find((v) => v.vaultId === config.vaultId)?.instanceId;
        if (s.instanceId && instance !== s.instanceId) return await lostLink(s);
        s.failures = 0;
        s.accepted = new Set(msg.acceptedCapabilities);
        s.nodeId = msg.nodeId;
        vaults = msg.vaults.map(({ vaultId, name }) => ({ vaultId, name }));
        if (instance && !s.instanceId) {
          s.instanceId = instance;
          await saveState(s);
          guard(s);
          if (socket !== s.socket) return;
        }
        summary ??= { p2p: { nodeId: msg.nodeId, name: msg.deviceName, peers: [] } };
        sendProtectedSites(s);
        schedule(s, "initial", 300, () => sync(s));
        schedule(s, "keepalive", 20000, () => keepAlive(s));
        loadTakeovers(s);
        await refreshDevices(s);
        return;
      }
      if (s.accepted && msg.tag === "TakeoverRequested") {
        if (!ownTakeover(msg)) return;
        s.takeoverLive.add(msg.takeoverId);
        s.takeoverEnded.delete(msg.takeoverId);
        s.takeoverRequests.set(msg.takeoverId, takeoverRequest(msg));
        return paint();
      }
      if (s.accepted && msg.tag === "TakeoverEnded") {
        if (!ownTakeover(msg)) return;
        s.takeoverLive.delete(msg.takeoverId);
        s.takeoverEnded.add(msg.takeoverId);
        s.takeoverRequests.delete(msg.takeoverId);
        return paint();
      }
      if (s.accepted && msg.tag === "SyncProgress" && summary?.p2p &&
          (msg.vaultId == null || msg.vaultId === config.vaultId) &&
          (msg.contextId == null || msg.contextId === CONTEXT)) {
        const snapshot = msg.syncProgress ?? msg.progress ?? msg;
        const progress = syncProgress(snapshot, summary.p2p.peers, msg.vaultId === config.vaultId);
        if (progress) summary.syncProgress = mergeProgress(summary.syncProgress, progress);
        return;
      }
      if (
        !s.accepted ||
        msg.vaultId !== config.vaultId ||
        (msg.contextId != null && msg.contextId !== CONTEXT)
      )
        return;
      switch (msg.tag) {
        case "SiteBundleApplied":
          return await siteTask(s, msg.siteKey, () => socket === s.socket && applied(s, msg));
        case "SiteBundleUpdate":
          return await siteTask(s, msg.siteKey, () => socket === s.socket && stageBundle(s, msg));
        case "SiteConflictDetected":
          s.conflictRevision++;
          addConflict(msg);
          break;
        case "FlushRequest": {
          let flushed = false;
          try {
            flushed = await flushWithin(s, msg.siteKey);
          } finally {
            scoped(s, { tag: "FlushAck", requestId: msg.requestId, siteKey: msg.siteKey, flushed });
          }
          break;
        }
        case "BookmarksSync":
        case "HistorySync":
          return await itemTask(s, () => applyItems(s, msg));
        case "CommandRequest":
          return await command(s, msg);
      }
    } catch (e) {
      report(s, e);
    }
  };
  socket.onerror = () => socket.close();
  socket.onclose = () => {
    if (s !== current || s.socket !== socket) return;
    s.socket = null;
    s.accepted = null;
    for (const site of s.captures.keys()) cancelCapture(s, site);
    s.sentBundles.clear();
    s.deferredBundles.clear();
    // What sq never answered has to be offered again.
    for (const offer of s.offers.values()) offer.tries = 0;
    for (const site of [...s.answers.keys()]) answered(s, site);
    if (++s.failures >= 2) summary = null;
    // Only the first two failures change the badge. Repeating the same
    // toolbar calls keeps Chrome awake even during a prolonged outage.
    if (s.failures <= 2) paint();
    schedule(s, "reconnect", 3000, () => connect(s));
  };
}

// A flush can wait behind another capture of the same site. Past the budget,
// acknowledge without flushing and retire that work so nothing it read is
// published after another device takes over the site.
async function flushWithin(s, site) {
  const handoff = { expired: false };
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      handoff.expired = true;
      if (s === current && s.captures.has(site)) cancelCapture(s, site);
      resolve(false);
    }, FLUSH_BUDGET);
  });
  try {
    return await Promise.race([flushSite(s, site, true, undefined, handoff), deadline]);
  } finally {
    clearTimeout(timer);
    handoff.expired = true;
  }
}

async function keepAlive(s) {
  if (!s.accepted) return;
  schedule(s, "keepalive", 20000, () => keepAlive(s));
  await sendTabs(s);
}

async function sync(s) {
  guard(s);
  if (!s.accepted || s.busy) return;
  s.busy = true;
  try {
    await sendTabs(s);
    await itemTask(s, () => syncItems(s));
    await captureSites(s);
    guard(s);
    if (!s.failedSites.size) clearError(s);
    lastSyncAt = Date.now();
    await chrome.storage.local.set({ lastSyncAt });
  } finally {
    s.busy = false;
    paint();
  }
}

function addConflict(item) {
  if (item.vaultId !== config.vaultId) return;
  const { conflictId, siteKey, winnerEpoch } = item;
  conflicts.set(String(conflictId), {
    conflictId,
    siteKey,
    winnerEpoch,
    loserEpoch: item.loserEpoch ?? item.epoch,
    loserNodeId: item.loserNodeId ?? item.nodeId,
  });
}

const PROGRESS_LABELS = new Map([
  "Announced", "Complete", "Applied", "Connected", "Transferring", "Applying", "Synced", "Blocked",
  "Offline", "Idle", "Waiting", "Requesting", "Downloading", "Uploading", "Verifying", "Receiving",
  "Sending", "Resolving", "Reconciling", "Fetching blocks", "Requesting blocks", "Receiving blocks",
  "Sending blocks", "Verifying blocks", "Applying changes", "Applying bundle", "Waiting for peer",
  "Waiting for blocks", "Waiting for manifest", "Waiting for storage", "Waiting for connection",
  "Peer offline", "No peers", "No sources", "Missing blocks", "Missing manifest", "Storage full",
  "Disk full", "Quota exceeded", "Storage error", "Permission denied", "Corrupt data",
  "Access revoked", "Backoff", "Retrying",
  "Timeout", "Paused", "Conflict", "Network", "Unavailable", "Missing",
].map((label) => [label.toLowerCase().replaceAll(" ", ""), label]));

// Only publish counters and recognized protocol labels for the linked Space.
// Site lists, peer-provided descriptions and other Spaces stay in the worker.
function counter(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

// A frame explicitly addressed to the linked Space may report a peer's
// progress at the top level. Otherwise only that Space's own row counts, so
// progress from another Space a peer shares never appears here.
function syncProgress(snapshot, peers, scoped = false) {
  if (!snapshot || typeof snapshot !== "object") return;
  scoped ||= snapshot.vaultId === config.vaultId;
  function label(value) {
    if (typeof value === "string") return PROGRESS_LABELS.get(value.toLowerCase().replace(/[ _-]/g, ""));
  }
  function metrics(row) {
    if (!row) return;
    const stage = label(row.stage) || label(row.state);
    const bytesVerified = counter(row.bytesVerified);
    const bytesNeeded = counter(row.bytesNeeded);
    const currentAction = label(row.currentAction);
    const blockingReason = label(row.blockingReason) || (row.blockingReason ? "Blocked" : undefined);
    if (stage || bytesVerified != null || bytesNeeded != null || currentAction || blockingReason)
      return { stage, bytesVerified, bytesNeeded, currentAction, blockingReason };
  }
  function linked(rows) {
    return Array.isArray(rows) && rows.find((row) => row?.vaultId === config.vaultId);
  }
  const space = metrics(linked(snapshot.spaces));
  const devices = [];
  const reported = new Set();
  for (const peer of peers) {
    const row = Array.isArray(snapshot.peers) &&
      snapshot.peers.find((item) => item?.deviceId === peer.nodeId);
    const own = row && (Array.isArray(row.spaces) ? linked(row.spaces) : scoped && row);
    if (!own) continue;
    reported.add(peer.nodeId);
    const progress = metrics(own);
    if (progress) devices.push({ deviceId: peer.nodeId, ...progress });
  }
  if (space || reported.size) return { space, peers: devices, reported };
}

// Live frames can describe only the Space or only some devices. Keep what a
// frame leaves out. A device row without recognized progress clears it.
function mergeProgress(previous, next) {
  const { space, peers, reported } = next;
  const kept = (previous?.peers || []).filter((row) => !reported.has(row.deviceId));
  const merged = { space: space ?? previous?.space, peers: [...kept, ...peers] };
  if (merged.space || merged.peers.length) return merged;
}

async function refreshDevices(s) {
  guard(s);
  const socket = s.socket;
  const refresh = ++s.conflictRevision;
  s.latestRefresh = refresh;
  const stale = () => socket !== s.socket || s.latestRefresh !== refresh;
  let status, list;
  try {
    [status, list] = await Promise.all([api("/status"), api("/conflicts")]);
  } catch (e) {
    if (stale()) return;
    throw e;
  }
  guard(s);
  if (!s.accepted || stale()) return;
  // A pending site can outlive a disconnect. Keep its restore errors separate.
  s.connectionError = "";
  if (Array.isArray(status.vaults)) {
    vaults = status.vaults.map(({ vaultId, name }) => ({ vaultId, name }));
    const name = vaults.find((v) => v.vaultId === config.vaultId)?.name;
    if (name && s.identityName !== name) {
      s.identityName = name;
      await saveState(s);
      guard(s);
      if (stale()) return;
    }
  }
  const overview = status.p2p || status;
  const address = /^(?:[0-9.]+|\[[0-9a-f:.]+\]):\d+$/i;
  const peers = (overview.peers || []).filter((peer) => !peer.revoked).map((peer) => {
    const name = peer.name?.trim();
    return {
      nodeId: peer.nodeId,
      name: name && !address.test(name) ? name : "Unnamed device",
      lastSeenAt: peer.lastSeenAt,
      connected: Boolean(peer.connected),
    };
  });
  const stats = (status.sync || []).find((entry) => entry.vaultId === config.vaultId);
  const progress = syncProgress(status.syncProgress, peers);
  const fresh = progress && mergeProgress(undefined, progress);
  summary = {
    ...(fresh ? { syncProgress: fresh } : {}),
    ...(stats
      ? {
          cookies: { count: counter(stats.cookies?.count) },
          origins: {
            count: counter(stats.origins?.count),
            localStorageKeys: counter(stats.origins?.localStorageKeys),
            indexedDbDbs: counter(stats.origins?.indexedDbDbs),
            opfsFiles: counter(stats.origins?.opfsFiles),
          },
          tabs: { count: counter(stats.tabs?.count) },
          bookmarks: { count: counter(stats.bookmarks?.count) },
          history: { count: counter(stats.history?.count) },
        }
      : {}),
    p2p: {
      nodeId: overview.nodeId ?? status.nodeId ?? summary?.p2p?.nodeId,
      name: overview.name ?? status.deviceName ?? summary?.p2p?.name,
      online: overview.online,
      peers,
    },
  };
  // Another profile can resolve a conflict. Only replace the list if no
  // newer refresh, live notification or local decision has superseded it.
  if (refresh === s.conflictRevision) {
    conflicts.clear();
    for (const item of list.conflicts || list) addConflict(item);
  }
  paint();
}

async function enable(message) {
  const generation = revision;
  let nextPolicy = policy;
  if (message.type === "enableWithPreferences") {
    if (config.consented) throw new PublicError("Already linked. Reopen Executor Browse to review your settings.");
    if (typeof message.startPaused !== "boolean") throw new PublicError("Invalid pause preference.");
    try {
      const hosts = message.excludedSites.map(exclusionHost);
      nextPolicy = sitePolicy([...policy.hosts, ...hosts], boundSites);
    } catch {
      return {
        ok: false,
        code: "invalid-exclusion",
        error: "Enter site names separated by commas, like example.org, work.example. Leave out URLs and paths.",
      };
    }
  }
  const connection = await companion(message.daemonToken);
  const { daemonToken, port } = connection;
  if (generation !== revision) throw new PublicError("Setup cancelled.");
  if (!daemonToken) throw new PublicError("Couldn’t connect automatically. Install sq or connect manually with a token.");
  let available = await listIdentities(connection);
  if (generation !== revision) throw new PublicError("Setup cancelled.");
  const vaultId = message.vaultId?.trim() ?? available.find((v) => v.isDefault)?.vaultId ?? "personal";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(vaultId)) throw new PublicError("Choose an Identity.");
  const existing = available.find((v) => v.vaultId === vaultId);
  const exists = !!existing;
  if (exists && message.create && !message.useExisting)
    return {
      ok: false,
      code: "identity-exists",
      error: "That Identity already exists. Select it or choose a different name.",
    };
  if (!exists && !message.create) throw new PublicError("Identity not found. Check your connection or select + New.");

  // Check the encrypted records before changing the link or creating an Identity.
  // An active session for the same Identity may still be writing, so let it stop first.
  let prepared;
  if (!current || daemonToken !== config.daemonToken || vaultId !== config.vaultId) {
    try {
      prepared = await readState(daemonToken, vaultId, existing?.instanceId);
    } catch {
      throw new PublicError(
        "Couldn’t unlock saved data for this Identity. Reconnect the original companion or choose a different Identity. Your saved data is unchanged.",
      );
    }
    if (generation !== revision) throw new PublicError("Setup cancelled.");
  }
  if (!exists) {
    const created = await api("/vaults", connection, { vaultId, name: message.name?.trim() || vaultId });
    available = [...available, created.vault || created];
    const instance = (created.vault || created).instanceId;
    if (instance) prepared = await readState(daemonToken, vaultId, instance);
  }
  const paused = config.consented ? config.paused : message.startPaused === true;
  // Pause can precede the first status refresh. Save the chosen name with the
  // link, preserving every other encrypted field and any recovery copy.
  const update = {};
  if (prepared) {
    const { state, saved } = prepared;
    const name = available.find((v) => v.vaultId === vaultId)?.name;
    if ((name && name !== saved.identityName) || state.instanceId !== saved.instanceId) {
      state.identityName = name || saved.identityName;
      update[state.stateKey] = await encryptPrivate(state, state.stateKey, {
        ...saved, identityName: state.identityName, instanceId: state.instanceId,
      });
    }
  }
  await readPlatform();
  if (generation !== revision) throw new PublicError("Setup cancelled.");
  stop();
  const next = {
    ...config,
    consented: true,
    paused,
    daemonToken,
    port,
    vaultId,
    instanceId: prepared?.state.instanceId || existing?.instanceId || "",
    relinkRequired: false,
    deviceId: config.deviceId || crypto.randomUUID(),
  };
  const saving = revision;
  await chrome.storage.local.set({ ...next, excludedSites: nextPolicy.hosts, lastSyncAt: 0, ...update });
  if (saving !== revision) throw new PublicError("Setup cancelled.");
  config = next;
  // Protection carries over from any earlier link of this profile.
  policy = sitePolicy(nextPolicy.hosts, boundSites);
  const protection = openBoundSites();
  await setToolbarPopup();
  lastSyncAt = 0;
  summary = null;
  error = "";
  // start() stops with this error if the record cannot be read.
  await protection.catch(() => { error = UNREADABLE_STATE; });
  conflicts.clear();
  vaults = available.map(({ vaultId, name }) => ({ vaultId, name }));
  await start(prepared);
  await paint();
  return status();
}

async function excludeSite(host, excluded) {
  const name = new URL("https://" + host).hostname;
  if (name !== host || typeof excluded !== "boolean") throw new PublicError("Invalid site preference.");
  const set = new Set(policy.hosts);
  if (excluded) set.add(name);
  else set.delete(name);
  policy = sitePolicy([...set], boundSites);
  stop();
  await chrome.storage.local.set({ excludedSites: policy.hosts });
  await start();
  return { ok: true, excludedSites: policy.hosts };
}

// A pairing ticket shares the linked Identity unless the user picks others the token can reach.
function shareable(ids) {
  if (ids === undefined) return [config.vaultId];
  const known = new Set([config.vaultId, ...vaults.map((v) => v.vaultId)]);
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => typeof id === "string" && known.has(id))
  )
    throw new PublicError("Choose which Identities to share.");
  return ids;
}

async function popup(msg) {
  const s = current;
  if (msg.origin && policy.blocksUrl(msg.origin)) throw new PublicError("Site excluded from sync.");
  if (linking && ["enable", "enableWithPreferences", "excludeSite", "allowBoundSite", "protectSite"].includes(msg.type))
    return { ok: false, code: "setup-busy", error: "Setup is in progress in another window." };
  switch (msg.type) {
    case "status":
      if (s?.accepted && msg.refresh) await refreshDevices(s).catch((e) => report(s, e));
      return status();
    case "checkCompanion": {
      const connection = await companion(msg.daemonToken);
      const health = await api("/health", { port: connection.port });
      const ok = health.ok === true && health.protocolVersion === 1 && health.authRequired === true;
      if (!ok || !connection.daemonToken) return { ok };
      const available = await listIdentities(connection);
      const result = { ok, vaults: available.map(({ vaultId, name }) => ({ vaultId, name })) };
      if (connection.version) result.version = connection.version;
      const primary = available.find((v) => v.isDefault);
      if (primary) result.defaultId = primary.vaultId;
      return result;
    }
    case "enable":
    case "enableWithPreferences": {
      linking = true;
      try {
        return await enable(msg);
      } finally {
        linking = false;
      }
    }
    case "decline": {
      stop();
      // Keep this browser's device ID so relinking replaces its last synced tabs instead of
      // leaving a second, orphaned device behind.
      // Bound sessions stay in this profile's cookie jar, so their protection
      // outlives the link and applies to the next Identity.
      config = { ...OFF, deviceId: config.deviceId };
      summary = null;
      error = "";
      vaults = [];
      conflicts.clear();
      await Promise.all([chrome.storage.local.set(OFF), chrome.alarms.clear(ALARM)]);
      await setToolbarPopup();
      await paint();
      return status();
    }
    case "pause":
      return pause(msg.paused);
    case "allowBoundSite":
      return allowBoundSite(msg.siteKey);
    case "protectSite":
      return protectSite(msg.siteKey);
    case "excludeSite":
      return excludeSite(msg.host, msg.excluded);
    case "retryCapture":
      return retryCapture(s, msg.origin);
  }
  guard(s);
  const post = (path, body) => api(path, config, body);
  switch (msg.type) {
    case "dismissCaptureWarning": {
      const site = allowed(msg.origin) && siteKeyForHost(new URL(msg.origin).hostname);
      const warning = s.captureWarnings.get(site);
      if (warning && warning.issue.origin === msg.origin && warning.warningId === msg.warningId) {
        // A failed read still protects saved storage from cookie-only snapshots.
        warning.dismissed = true;
        await saveState(s);
        await paint();
      }
      return status();
    }
    case "sync":
      await sync(s);
      await refreshDevices(s).catch(() => {});
      return status();
    case "applyPendingOrigin":
      return applyPending(s, msg.origin);
    case "dismissPending":
      return dismissPending(s, msg.origin);
    case "deferPending":
      return deferPending(s, msg.origin);
    case "openTakeover":
      return openTakeover(s, msg.takeoverId);
    case "p2pPair": {
      const response = await post("/hosting/pair", { vaultIds: shareable(msg.vaultIds) });
      return { ok: true, ticket: response.code, vaultIds: response.vaultIds };
    }
    case "p2pJoin":
      await post("/hosting/connect", { code: msg.ticket });
      break;
    case "p2pRevoke": {
      const { pairingRevision } = await api("/hosting/status");
      guard(s);
      await post("/hosting/revoke", { deviceId: msg.nodeId, pairingRevision });
      break;
    }
    case "conflict": {
      const id = String(msg.conflictId);
      if (!conflicts.has(id) || !["restore", "dismiss"].includes(msg.action))
        throw new PublicError("Unknown conflict.");
      await post("/conflicts/" + encodeURIComponent(id) + "/" + msg.action, { vaultId: config.vaultId });
      guard(s);
      s.conflictRevision++;
      conflicts.delete(id);
      break;
    }
    default:
      throw new PublicError("Unsupported request.");
  }
  return { ok: true };
}

async function retryCapture(s, origin) {
  if (!s || s !== current || !enabled() || !s.accepted)
    throw new PublicError("Resume sync and connect to sq to retry.");
  const site = allowed(origin) && siteKeyForHost(new URL(origin).hostname);
  if (!site || !s.captureWarnings.has(site))
    throw new PublicError("Open the affected site while connected to retry.");
  resetCapture(s, site);
  await flushSite(s, site, false);
  return status();
}

function setToolbarPopup() {
  return chrome.action.setPopup({ popup: config.consented ? "popup.html" : "" });
}

// Chrome can wake a suspended worker with the removal itself. Register before
// loading preferences, and do not inspect the change until the link is ready.
// A DBSC header can also wake the worker, so observe it from the first event.
chrome.cookies.onChanged.addListener(onCookieChanged);
if (chrome.webRequest?.onHeadersReceived)
  chrome.webRequest.onHeadersReceived.addListener(onSessionHeaders, {
    urls: ["https://*/*"],
    types: HEADER_TYPES,
  }, ["responseHeaders"]);
const ready = (async () => {
  await chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  const stored = await chrome.storage.local.get([
    ...Object.keys(OFF),
    "deviceId",
    "lastSyncAt",
    "excludedSites",
  ]);
  policy = sitePolicy(stored.excludedSites || []);
  lastSyncAt = stored.lastSyncAt || 0;
  const { consented, paused, daemonToken, vaultId, deviceId } = stored;
  if (consented === true && daemonToken && vaultId) {
    // Read before applying early signals, so each records its binding support.
    await readPlatform();
    config = {
      consented,
      paused: paused !== false,
      port: validPort(stored.port) ? stored.port : DEFAULT_PORT,
      daemonToken,
      vaultId,
      instanceId: stored.instanceId || "",
      relinkRequired: stored.relinkRequired === true,
      deviceId: deviceId || crypto.randomUUID(),
    };
    openBoundSites().then(() => sendProtectedSites(current), () => {});
    for (const siteKey of earlySignals) protectBoundSite(siteKey);
    earlySignals.clear();
    if (!deviceId) await chrome.storage.local.set({ deviceId: config.deviceId });
  } else {
    config = { ...OFF, deviceId };
    earlySignals.clear();
    await chrome.storage.local.set(OFF);
  }
  await setToolbarPopup();
  if (enabled()) {
    await start(undefined, false, true);
  } else {
    chrome.cookies.onChanged.removeListener(onCookieChanged);
    await chrome.alarms.clear(ALARM);
    if (config.consented) {
      try {
        const { saved } = await readSavedState(daemonToken, vaultId, config.instanceId);
        await openBoundSites();
        if (saved.identityName) vaults = [{ vaultId, name: saved.identityName }];
        if (config.relinkRequired) error = LINK_LOST;
      } catch {
        error = UNREADABLE_STATE;
      }
    }
  }
  await paint();
  return { firstRun: stored.consented === undefined };
})();

// Only Executor Browse's own pages may change settings: the toolbar popup and the full-page setup tab.
function pagePath(href) {
  const url = new URL(href);
  return url.protocol + "//" + url.host + url.pathname;
}
const PAGES = new Set(["popup.html", "onboarding.html"].map((page) => pagePath(chrome.runtime.getURL(page))));
function fromPage(sender) {
  try {
    return PAGES.has(pagePath(sender.url));
  } catch {
    return false;
  }
}

// Opening the local setup page sends nothing over the network. Sync still waits for consent there.
chrome.action.onClicked.addListener(async () => {
  await ready;
  // The first click after a browser restart can wake the worker before setPopup runs.
  if (config.consented) return chrome.action.openPopup();
  const url = chrome.runtime.getURL("onboarding.html");
  const [tab] = await chrome.tabs.query({ url });
  if (!tab) return chrome.tabs.create({ url });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
});
chrome.runtime.onInstalled.addListener(async (details) => {
  // An unpacked extension can receive another install event on browser launch.
  if (details?.reason !== "install") return;
  const { firstRun } = await ready;
  if (firstRun && !config.consented)
    chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html") }).catch(() => {});
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  ready
    .then(() => {
      if (fromPage(sender)) return popup(message);
      if (["getHydrationData", "readRestoreChunk", "continueRestore", "hydrationComplete"].includes(message.type))
        return hydrationMessage(current, message, sender);
      if (["siteOpened", "siteUsed", "siteLeft"].includes(message.type) && sender.tab && !sender.tab.incognito && allowed(sender.url))
        // Chrome keeps the worker until this answers, so the note is saved by then.
        return Promise.resolve(pageNote(current, message, sender)).then(() => ({ ok: true }));
      throw new PublicError("Open the Executor Browse popup.");
    })
    .then(respond, (e) => respond({
      ok: false,
      error: publicReason(e),
      ...(e instanceof SiteAccessError ? { code: "site-access" } : {}),
    }));
  return true;
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await ready;
  const s = current;
  if (alarm.name !== ALARM || !s) return;
  try {
    connect(s);
    if (s.accepted) {
      await refreshDevices(s);
      await sync(s);
      retryWaitingRestores(s);
    }
  } catch (e) {
    report(s, e);
  }
});
