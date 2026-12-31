// Random first meetings of a browser with a site that another device has synced.
// The extension's worker and its restore script are the real ones. Pages, tabs
// and sq are small models. FIRST_SYNC_RUNS and FIRST_SYNC_SEED choose the runs.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { setImmediate } from "node:timers/promises";
import { worker, enabled, connect, load, MARK_HOST } from "./worker-fixture.mjs";

const siteKey = "example.org";
const origins = ["app", "docs", "mail"].map((name) => `https://${name}.${siteKey}`);
const route = "/v1/sites/" + siteKey;
const OWN = "mm";
const before = load("before.js"), hydrate = load("hydrate.js");

function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)] };
}

const cookieOf = (name, value, extra) => ({
  name, value, domain: "." + siteKey, path: "/", secure: true, httpOnly: false, hostOnly: false,
  sameSite: "lax", session: false, expirationDate: Math.floor(Date.now() / 1000) + 86400, storeId: "0", ...extra,
});

// The parts of sq that decide between versions: whole bundles, a higher number
// wins, then the higher node, and the other one is kept as a conflict.
class Sq {
  head = null;
  own = 0;
  kept = new Set();
  conflicts = [];
  // What one device's version means: every value it holds.
  static values(version) {
    return [...version.cookies.map((c) => c.value), ...version.origins.flatMap((o) => Object.values(o.localStorage || {}))];
  }
  keep(version) {
    for (const value of Sq.values(version)) this.kept.add(value);
  }
  push(msg) {
    const current = this.head?.epoch === msg.baseEpoch && this.head.nodeId === msg.baseNodeId;
    if (msg.preserveOrigins && this.head && !current && !process.env.FIRST_SYNC_OLD_SQ) {
      // Cookies alone on a version that is gone. sq 0.7.22 and earlier join them
      // with the current storage, which no extension can prevent.
      this.own = Math.max(msg.baseEpoch, this.own) + 1;
      const version = { cookies: msg.cookies, origins: [], epoch: this.own, nodeId: OWN };
      this.keep(version);
      this.conflicts.push(version);
      return { epoch: this.own, nodeId: OWN, applied: false, conflictId: "c" + this.conflicts.length };
    }
    const content = {
      cookies: msg.cookies,
      origins: msg.preserveOrigins ? this.head?.origins || [] : msg.origins,
    };
    if (this.head && JSON.stringify([this.head.cookies, this.head.origins]) === JSON.stringify([content.cookies, content.origins]))
      return { epoch: this.head.epoch, nodeId: this.head.nodeId, applied: true };
    const epoch = Math.max(msg.baseEpoch, this.own) + 1;
    this.own = epoch;
    const version = { ...content, epoch, nodeId: OWN };
    this.keep(version);
    const child = !this.head || (this.head.epoch === msg.baseEpoch && this.head.nodeId === msg.baseNodeId);
    const wins = child || epoch > this.head.epoch || (epoch === this.head.epoch && OWN > this.head.nodeId);
    if (wins) {
      if (!child) this.conflicts.push(this.head);
      this.head = version;
      return { epoch, nodeId: OWN, applied: true };
    }
    this.conflicts.push(version);
    return { epoch, nodeId: OWN, applied: false, conflictId: "c" + this.conflicts.length };
  }
  peer(version) {
    this.keep(version);
    this.head = version;
  }
}

// A page's own session belongs to the cookies it was used with. People and the
// site can bring any two together, and those pairs are remembered. Sync must
// not make new ones.
const pair = (sid, origin, login) => [sid ?? "", origin, login].join(" ");
function pairs({ cookies, origins: pages }) {
  const sid = cookies.find((c) => c.name === "sid")?.value;
  return pages.filter((o) => o.localStorage?.login).map((o) => pair(sid, o.origin, o.localStorage.login));
}

export async function run(seed, trace) {
  const r = random(seed), sq = new Sq(), notes = [];
  const say = (...args) => { if (trace) console.log(...args); };
  const world = {
    // How the site and this meeting are made.
    anonymous: r.pick([null, "long", "short", "hidden"]), stamps: r.chance(0.4), chatty: seed % 5 === 0, visitor: r.chance(0.5),
    history: r.chance(0.35), sameNode: r.chance(0.1), peerNode: r.pick(["aa", "zz"]),
    epoch: r.pick([1, 1, 2, 5, 20]), restarts: r.chance(0.3), late: r.chance(0.4), clicks: r.chance(0.15),
    theirs: origins.filter(() => r.chance(0.6)), calm: false,
    // A page without HTTPS, whose storage no device can read.
    plain: seed % 7 === 3 ? origins[2] : null,
    // Chrome stops the worker in the middle of its work, or cannot save.
    stops: seed % 6 === 1, full: seed % 11 === 4,
    // A page signs itself in with the site's cookie. A sign-out leaves a guest.
    opensSignedIn: seed % 4 === 2, guest: seed % 9 === 5,
  };
  world.theirs = world.theirs.filter((origin) => origin !== world.plain);
  let count = 0, doc = 0;
  const natural = new Set();
  const signed = new Map(), session = {}, stored = enabled(), storage = Object.fromEntries(origins.map((o) => [o, {}]));
  const tabs = [], jar = [], docs = new Map();
  let f, socket, delivering = [];
  // What the person did last here, until another device does something later.
  let wish = null;
  const token = (who) => `${who}-${++count}-${Math.floor(r.next() * 1e9)}`;

  function changed(cookie, removed) {
    f?.emit("cookies.onChanged", { removed, cause: removed ? "expired_overwrite" : "explicit", cookie: { ...cookie } });
  }
  function drop(name) {
    const at = jar.findIndex((c) => c.name === name);
    if (at < 0) return null;
    const [old] = jar.splice(at, 1);
    changed(old, true);
    return old;
  }
  function put(name, value, extra) {
    const at = jar.findIndex((c) => c.name === name), next = cookieOf(name, value, extra);
    jar.splice(at < 0 ? jar.length : at, at < 0 ? 0 : 1, next);
    changed(next, false);
  }
  // Someone replaces their own session. The earlier one is theirs to lose.
  function forget(origin) {
    for (const value of [jar.find((c) => c.name === "sid")?.value, storage[origin].login]) if (value) signed.delete(value);
  }
  const browser = () => ({ cookies: jar, origins: origins.filter((origin) => origin !== world.plain).map((origin) => ({ origin, localStorage: storage[origin] })) });
  function byHand(act) {
    return (origin) => {
      const known = new Set(pairs(browser()));
      act(origin);
      for (const one of pairs(browser())) if (!known.has(one)) natural.add(one);
      // The same with pages that this browser has yet to get.
      if (sq.head) for (const one of pairs({ cookies: jar, origins: sq.head.origins })) natural.add(one);
    };
  }
  const mixed = (version) => pairs(version).filter((one) => !natural.has(one));
  const person = {
    signIn: byHand((origin) => {
      forget(origin);
      const value = token("here");
      put("sid", value, { httpOnly: true });
      storage[origin].login = value;
      signed.set(value, new Set(["cookie", origin]));
      wish = { sid: value };
      for (const d of docs.values()) if (d.origin === origin) d.used = true;
      say("  person signs in on", origin, value);
    }),
    signOut: byHand((origin) => {
      if (!jar.some((c) => c.name === "sid")) return;
      forget(origin);
      drop("sid");
      delete storage[origin].login;
      if (world.guest) put("sid", "guest");
      wish = { out: true, empty: origins.filter((o) => !storage[o].login) };
      // A restore that is putting this page back cannot see what was removed.
      for (const { restoring } of docs.values()) if (restoring) natural.add(pair(undefined, restoring.origin, restoring.login));
      say("  person signs out on", origin);
    }),
  };
  // before.js says when someone first clicks or types on a page.
  function touch(tab) {
    const page = docs.get(tab.id);
    if (!page || page.touched) return;
    page.touched = true;
    return tell(tab, page, { type: "siteUsed", stored: { ...storage[page.origin] } });
  }
  function tell(tab, page, message) {
    if (page && page.note !== null) return f.message(message, { url: tab.url, tab: { ...tab }, frameId: 0, documentId: page.id });
  }
  const leaves = (tab, page = docs.get(tab.id)) => tell(tab, page, { type: "siteLeft", late: Boolean(page?.touched || page?.used) });
  // Something can happen between any two steps of the extension.
  function meanwhile(p = 0.02) {
    if (world.stops && !world.calm && !f.stopped && r.chance(p / 2)) { f.stopped = true; say("  worker stops"); }
    if (world.calm || !tabs.length || !r.chance(p)) return;
    const tab = r.pick(tabs), origin = new URL(tab.url).origin;
    // Nobody signs in or out without a click or a key before that.
    if (!docs.get(tab.id)?.touched) return void touch(tab);
    r.pick([person.signIn, person.signIn, person.signOut, () => tick(origin), () => close(tab)])(origin);
  }
  // What the site does by itself.
  function tick() {
    if (world.stamps) put("seen", String(Date.now() + Math.floor(r.next() * 1e6)));
  }
  function loadPage(tab) {
    const origin = new URL(tab.url).origin, own = Object.keys(storage[origin]).length > 0;
    const id = "doc" + ++doc;
    leaves(tab);
    docs.set(tab.id, { id, origin, note: f.watched ? own : null, used: false, at: f.inside("Date.now()") + 0.5 });
    tell(tab, docs.get(tab.id), { type: "siteOpened" });
    f.emit("tabs.onUpdated", tab.id, { status: "loading" }, { ...tab, status: "loading" });
    tick();
    const has = (name) => jar.some((c) => c.name === name);
    if (world.anonymous && !has("anon"))
      put("anon", world.anonymous === "short" ? "x" + Math.floor(r.next() * 99) : "anon" + Math.floor(r.next() * 1e12), { httpOnly: world.anonymous === "hidden" });
    if (world.chatty) storage[origin].seen = String(Date.now() + ++count);
    if (world.visitor && !storage[origin].visitor) storage[origin].visitor = "v" + Math.floor(r.next() * 1e9);
    const sid = jar.find((c) => c.name === "sid")?.value;
    if (world.opensSignedIn && sid && sid !== "guest" && !storage[origin].login) {
      storage[origin].login = sid;
      natural.add(pair(sid, origin, sid));
      say("  signs itself in on", origin, sid);
    }
    f.emit("tabs.onUpdated", tab.id, { status: "complete" }, { ...tab });
  }
  let tabId = 0;
  function open(origin) {
    for (const tab of tabs) tab.active = false;
    const tab = { id: ++tabId, url: origin + "/", active: true, status: "complete", index: tabs.length, windowId: 1 };
    tabs.push(tab);
    f.tabs.push(tab);
    say("  opens", origin);
    f.emit("tabs.onCreated", tab);
    // Storage from before this browser was linked, on a page nobody has synced.
    if (!sq.head?.origins.some((o) => o.origin === origin)) for (const one of pairs(browser())) if (one.split(" ")[1] === origin) natural.add(one);
    loadPage(tab);
  }
  function close(tab) {
    const at = tabs.indexOf(tab);
    if (at < 0) return;
    tabs.splice(at, 1);
    f.tabs.splice(f.tabs.indexOf(tab), 1);
    leaves(tab);
    docs.delete(tab.id);
    say("  closes", tab.url);
    f.emit("tabs.onRemoved", tab.id, { isWindowClosing: false });
  }

  const pageState = (origin) => ({ origin, localStorage: { ...storage[origin] }, indexedDb: [], opfsPending: [], opfs: [], opfsComplete: true });
  function peerVersion(epoch) {
    const session = r.chance(0.85) ? token("there") : null, held = world.theirs;
    const version = {
      epoch, nodeId: world.sameNode ? OWN : world.peerNode,
      cookies: [cookieOf("theme", "a"), ...(session ? [cookieOf("sid", session, { httpOnly: true })] : [])],
      origins: held.map((origin) => ({
        origin, localStorage: session ? { login: session, visitor: "v" + epoch } : { visitor: "v" + epoch },
        indexedDb: [], opfs: [], opfsComplete: true,
      })),
    };
    // It has the pages of the version it continues, and keeps those it did not use.
    const forgets = r.chance(0.15);
    for (const page of sq.head?.origins || [])
      if (!held.includes(page.origin) && !forgets) version.origins.push(structuredClone(page));
    for (const one of pairs(version)) natural.add(one);
    return version;
  }
  function publish() {
    if (sq.head) f.routes[route] = { ...structuredClone(sq.head), siteKey, vaultId: "personal", opfsManifests: [] };
  }
  const frame = () => ({ tag: "SiteBundleUpdate", vaultId: "personal", siteKey, ...structuredClone(sq.head), opfsManifests: [] });

  async function start() {
    const g = await worker(stored, {}, session);
    f = g;
    f.watched = false;
    if (trace) f.inside("{ const tell = report; report = (s, e) => { if (!(e instanceof PublicError)) console.log(e.stack); return tell(s, e); }; }");
    const live = f, { local } = f.chrome.storage, { set, remove } = local;
    const here = () => { if (live !== f || live.stopped) throw Error("This worker is gone"); };
    local.set = async (items) => { here(); if (world.full && !world.calm && r.chance(0.03)) throw Error("The disk is full"); return set(items); };
    local.remove = async (keys) => { here(); return remove(keys); };
    f.chrome.scripting.registerContentScripts = async () => { live.watched = true; };
    f.chrome.scripting.unregisterContentScripts = async () => { live.watched = false; };
    f.tabs.push(...tabs);
    const mark = f.chrome.cookies.set;
    f.chrome.cookies.getAll = async () => { meanwhile(); return structuredClone(jar); };
    f.chrome.cookies.set = async (c) => {
      if (new URL(c.url).hostname === MARK_HOST) return mark(c);
      here();
      if (c.expirationDate === 1) return drop(c.name);
      put(c.name, c.value, { httpOnly: !!c.httpOnly, session: c.expirationDate === undefined, expirationDate: c.expirationDate });
      meanwhile();
      return c;
    };
    f.chrome.cookies.remove = async ({ name }) => { here(); return drop(name); };
    f.chrome.tabs.reload = async (id) => {
      here();
      const tab = tabs.find((t) => t.id === id);
      if (!tab) throw Error("No tab");
      say("  reload", tab.url);
      loadPage(tab);
    };
    f.chrome.scripting.executeScript = async ({ target, files, func, args }) => {
      here();
      if (trace > 1) say("    script", func?.name ?? files?.[0], target.tabId);
      meanwhile();
      const tab = tabs.find((t) => t.id === target.tabId), page = docs.get(target.tabId);
      if (!tab || (target.documentIds && target.documentIds[0] !== page.id)) throw Error("No frame with this document");
      const { origin, id } = page;
      if (func?.name === "isTabSafeForAutoRestore") return [{ documentId: id, result: { safe: true } }];
      if (func?.name === "loadedAt") return [{ documentId: id, result: page.at }];
      if (func?.name === "storageBefore")
        return [{ documentId: id, result: page.note === null ? null : page.note ? page.touched || page.used || "own" : (page.touched || page.used) && "used" }];
      if (func?.name === "readStored") return [{ documentId: id, result: { ...storage[origin] } }];
      if (files?.[0] === "hydrate.js") return [{ documentId: id, result: await restore(live, tab, page) }];
      if (files) return [];
      if (origin === world.plain)
        return [{ documentId: id, result: { ok: false, issue: { origin, code: "OPFS_UNAVAILABLE", operation: "inventory", name: "Error" } } }];
      const value = { documentId: id, result: { ok: true, value: args?.[1] ? [] : pageState(origin) } };
      meanwhile();
      return [value];
    };
    publish();
    const gone = socket;
    socket = await connect(f);
    socket.seen = 0;
    if (gone) socket.onceLost = gone;
    delivering = [];
    if (sq.head) await socket.receive(frame());
  }

  // The real restore script in a page of its own.
  async function restore(live, tab, page) {
    const { origin } = page, here = () => docs.get(tab.id) === page && (live === f || live.stopped);
    const store = {
      get length() { return Object.keys(storage[origin]).length; },
      key: (i) => Object.keys(storage[origin])[i] ?? null,
      getItem: (key) => storage[origin][key] ?? null,
      setItem: (key, value) => { storage[origin][key] = String(value); },
      removeItem: (key) => { delete storage[origin][key]; },
    };
    const window = {};
    window.top = window;
    const context = vm.createContext({
      window, console, location: { origin }, localStorage: store, setTimeout, clearTimeout, atob, Blob, crypto,
      indexedDB: { databases: async () => [] },
      navigator: { storage: { getDirectory: async () => ({ async *entries() {}, async *[Symbol.asyncIterator]() {} }) } },
      chrome: { runtime: {
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async (msg) => {
          await setImmediate();
          meanwhile(0.05);
          // A closed page never hears the answer, and does nothing any more.
          if (!here()) return new Promise(() => {});
          if (live.stopped || live !== f) throw Error("The message port closed.");
          const answer = await live.message(msg, { tab: { ...tab }, frameId: 0, documentId: page.id, url: tab.url });
          if (!here()) return new Promise(() => {});
          meanwhile(0.05);
          if (live.stopped || live !== f) throw Error("The message port closed.");
          return answer;
        },
      } },
    });
    if (storage[origin].login) page.restoring = { origin, login: storage[origin].login };
    const finished = vm.runInContext(hydrate, context).finally(() => { delete page.restoring; });
    let open = true;
    return Promise.race([
      finished.finally(() => { open = false; }),
      (async () => {
        while (open && here()) await setImmediate();
        if (open) throw Error("The frame was removed.");
        return new Promise(() => {});
      })(),
    ]);
  }

  // Answers sq still owes this connection.
  async function answer() {
    for (; socket.seen < socket.sent.length; socket.seen++) {
      const msg = socket.sent[socket.seen];
      if (msg.tag !== "SiteBundlePush" || msg.siteKey !== siteKey) continue;
      const mix = mixed(msg);
      const result = sq.push(msg);
      say("  push", msg.baseEpoch, "->", result.epoch, result.applied ? "wins" : "conflict", msg.preserveOrigins ? "cookies only" : "",
        JSON.stringify(msg.cookies.map((c) => c.name + "=" + c.value)), JSON.stringify(msg.origins.map((o) => [o.origin, o.localStorage])));
      if (mix.length) notes.push(result.applied ? "mixed version won" : "mixed conflict");
      publish();
      delivering.push({ tag: "SiteBundleApplied", vaultId: "personal", siteKey, requestId: msg.requestId, ...result });
      if (!result.applied) delivering.push(null);
    }
    const one = delivering.splice(0, 1);
    if (one.length) await socket.receive(one[0] ?? frame());
  }
  // However busy the machine is, the worker finishes what it has begun.
  const clicks = new Set();
  function click(origin) {
    const clicked = f.message({ type: "applyPendingOrigin", origin }).then((answer) => {
      clicks.delete(clicked);
      say("  restored", answer.error ?? answer.ok);
    });
    clicks.add(clicked);
    return clicked;
  }
  const idle = () => f.inside(`(async (s) => {
    for (let last; last !== s.autoRestoring || s.sites.size || s.saving;) {
      last = s.autoRestoring;
      await Promise.allSettled([last, s.saving, ...s.sites.values()]);
    }
  })(current)`);
  async function rest(rounds) {
    for (let i = 0; i < rounds; i++) {
      const due = f.tick(3000);
      for (let n = 0; n < 4; n++) await setImmediate();
      // Now and then sq answers in the middle of something.
      if (world.calm || r.chance(0.6)) { await due; await idle(); }
      if (f.stopped) {
        await due;
        await idle();
        while (socket.seen < socket.sent.length) await answer();
        await start();
      }
      await answer();
    }
  }
  // From then on it is an ordinary sync, with the ordinary conflicts.
  const synced = () => f.inside(`(() => { const v = current.versions.get("${siteKey}"); return Boolean(v && !v.lost && !v.receiving); })()`);
  const guardedRest = (rounds) => rest(rounds).catch((e) => { notes.push("error " + e.message); });

  // Earlier use of the site, before this browser was linked.
  if (world.history) for (const origin of origins) if (r.chance(0.5)) {
    storage[origin].visitor = "v0";
    if (r.chance(0.6)) person.signIn(origin);
  }
  if (world.sameNode) sq.own = world.epoch;
  if (!world.late) sq.peer(peerVersion(world.epoch));
  say(JSON.stringify(world), Object.fromEntries(jar.map((c) => [c.name, c.value])), storage);
  await start();
  const acts = 4 + Math.floor(r.next() * 8);
  for (let i = 0; i < acts; i++) {
    const act = r.pick(["open", "open", "open", "close", "rest", "rest", "peer", "sign", "lose", "restart", "restore", "reload"]);
    say(act);
    if (act === "open") {
      const origin = r.pick(origins);
      if (!tabs.some((t) => t.url === origin + "/")) open(origin);
    } else if (act === "close" && tabs.length) close(r.pick(tabs));
    else if (act === "reload" && tabs.length) loadPage(r.pick(tabs));
    else if (act === "sign" && tabs.length) {
      const doing = r.pick([person.signIn, person.signOut]), tab = r.pick(tabs);
      await touch(tab);
      doing(new URL(tab.url).origin);
    }
    else if (act === "peer" && (process.env.FIRST_SYNC_MORE || !synced())) {
      sq.peer(peerVersion((sq.head?.epoch || 0) + 1));
      wish = null;
      if (world.sameNode) sq.own = sq.head.epoch;
      publish();
      say("  peer", sq.head.epoch, JSON.stringify(sq.head.cookies.map((c) => c.value)), sq.head.origins.map((o) => o.origin).join());
      delivering.push(null);
    } else if (act === "lose") {
      socket.close();
      await f.tick(5000);
      socket = await connect(f);
      Object.assign(socket, { seen: 0 });
      delivering = [];
      if (sq.head) await socket.receive(frame());
    } else if (act === "restart" && world.restarts) {
      await f.saved?.();
      await start();
    } else if (act === "restore" && world.clicks) {
      const tab = tabs.find((t) => t.active);
      if (tab) click(new URL(tab.url).origin);
    }
    await guardedRest(r.pick([0, 1, 1, 2, 5]));
  }
  // Nobody touches anything any more. Everything has to come to rest.
  world.calm = true;
  await guardedRest(10);
  for (const origin of origins) if (!tabs.some((t) => t.url === origin + "/")) { open(origin); await guardedRest(6); }
  for (let i = 0; i < 6; i++) {
    f.advance(31 * 60_000);
    for (const tab of [...tabs]) {
      if (!tabs.includes(tab)) continue;
      loadPage(tab);
      await guardedRest(4);
      // A page closed in the middle of a restore. Its user recovers it.
      const { recoveryOrigin } = await f.message({ type: "status" });
      if (recoveryOrigin !== new URL(tab.url).origin) continue;
      notes.push("recovered");
      for (const other of tabs) other.active = other === tab;
      const before = storage[recoveryOrigin];
      click(recoveryOrigin);
      for (let n = 0; n < 200 && clicks.size; n++) await guardedRest(1);
      // They put it back beside the cookies of today.
      if (storage[recoveryOrigin] !== before) for (const one of pairs(browser())) if (one.split(" ")[1] === recoveryOrigin) natural.add(one);
    }
  }
  // Nothing that someone did here last is undone unless they ask for it.
  if (wish && !world.clicks && !notes.includes("recovered")) {
    const sid = jar.find((c) => c.name === "sid")?.value;
    if (wish.out && sid && sid !== "guest") notes.push("session after sign-out");
    if (wish.out && wish.empty.some((origin) => storage[origin].login)) notes.push("page filled after sign-out");
    if (wish.sid && sid !== wish.sid) notes.push("other session");
  }
  // Storage from before a page's first sync, which only its user can judge.
  for (let i = 0; i < 12; i++) {
    const { pendingReloadOrigins: [waiting] } = await f.message({ type: "status" });
    if (!waiting) break;
    if (!notes.includes("asked")) notes.push("asked");
    say("asked for", waiting);
    for (const tab of tabs) tab.active = tab.url === waiting + "/";
    click(waiting);
    for (let n = 0; n < 200 && clicks.size; n++) await guardedRest(1);
  }
  await guardedRest(6);
  const status = await f.message({ type: "status" });
  const state = browser();
  say("end", JSON.stringify(state.cookies.map((c) => c.name + "=" + c.value)), JSON.stringify(state.origins), status.pendingReloadOrigins, status.error);
  say("head", JSON.stringify(sq.head));
  if (mixed(state).length) notes.push("mixed browser");
  if (sq.head && mixed(sq.head).length) notes.push("mixed head");
  for (const [value, places] of signed) {
    if (sq.kept.has(value) || jar.some((c) => c.value === value) || state.origins.some((page) => page.localStorage.login === value)) continue;
    notes.push("no copy");
    say("LOST", value, [...places]);
  }
  if (status.pendingReloadOrigins?.length) notes.push("still waiting");
  else {
    const sid = (cookies) => cookies.find((c) => c.name === "sid")?.value;
    if (sq.head && sid(jar) !== sid(sq.head.cookies)) notes.push("not in sync");
  }
  return { notes: [...new Set(notes)], conflicts: sq.conflicts.length, world };
}

if (process.env.FIRST_SYNC_TRACE) {
  console.log(await run(Number(process.env.FIRST_SYNC_TRACE), Number(process.env.FIRST_SYNC_DEEP || 1)));
} else if (process.env.FIRST_SYNC_RUNS) {
  // A summary of many runs, for work on this code.
  const from = Number(process.env.FIRST_SYNC_SEED || 1), runs = Number(process.env.FIRST_SYNC_RUNS);
  for (let seed = from; seed < from + runs; seed++) {
    const begun = Date.now();
    const { notes } = await run(seed).catch((e) => ({ notes: ["crash " + e.message] }));
    console.log(JSON.stringify([seed, Date.now() - begun, notes]));
  }
} else {
  test("a first sync keeps every session whole", async () => {
    const late = [];
    for (let seed = 1; seed <= 150; seed++) {
      const { notes } = await run(seed);
      assert.deepEqual(notes.filter((note) => /mixed head|mixed browser|no copy|crash|error/.test(note)), [], "seed " + seed);
      if (notes.some((note) => /mixed version|still waiting|not in sync/.test(note))) late.push(seed);
    }
    // The other device can change again within a second of a change here. Pages
    // can then wait for their user, or a version join the two for a moment.
    assert.ok(late.length <= 4, "late: " + late);
  });
}
void before;
