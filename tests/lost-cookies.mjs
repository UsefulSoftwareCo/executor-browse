import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { connect, enabled, MARK_HOST, settle, worker } from "./worker-fixture.mjs";

// Chrome saves cookies about every 30 seconds. A crash or a system shutdown can bring
// back an older cookie jar, while the extension's saved state is newer.
const vaultId = "personal";
const siteKey = "example.org";
const later = Date.now() / 1000 + 3600;
const cookie = (name, value, extra = {}) => ({
  domain: ".example.org", path: "/", name, value, secure: true, httpOnly: false, hostOnly: false,
  sameSite: "lax", session: false, storeId: "0", expirationDate: later, ...extra,
});
const session = { session: true, expirationDate: undefined };
const pref = cookie("pref", "p"), login = cookie("login", "secret-login");
const update = (epoch, cookies, nodeId = "peer") => ({
  tag: "SiteBundleUpdate", vaultId, siteKey, epoch, nodeId, cookies, origins: [], opfsManifests: [],
});
const pushes = (socket) => socket.sent.filter((m) => m.tag === "SiteBundlePush" && m.siteKey === siteKey);
const values = (cookies) => Object.fromEntries(cookies.map((c) => [c.name, c.value]).sort());
const ack = (socket, push, epoch) => socket.receive({
  tag: "SiteBundleApplied", vaultId, siteKey, requestId: push.requestId, epoch, nodeId: "local", applied: true,
});
const event = (f, c, removed) =>
  f.emit("cookies.onChanged", { cookie: { storeId: "0", ...c }, removed, cause: "explicit" });

// `jar` and `mark` are what Chrome had on disk when it started again.
async function browser(jar, { stored = enabled(), mark, sessionStorage } = {}) {
  const f = await worker(stored, {}, sessionStorage, undefined, mark && { cookie: { ...mark } });
  f.cookies.push(...jar.map((c) => ({ ...c })));
  const at = (c) => f.cookies.findIndex((item) => item.name === c.name);
  const setMark = f.chrome.cookies.set;
  f.chrome.cookies.set = async ({ url, ...c }) => {
    if (new URL(url).hostname === MARK_HOST) return setMark({ url, ...c });
    const next = { ...c, hostOnly: !c.domain, session: c.expirationDate === undefined, storeId: "0" };
    if (at(c) >= 0) f.cookies.splice(at(c), 1);
    f.cookies.push(next);
    return next;
  };
  f.chrome.cookies.remove = async (c) => (at(c) < 0 ? null : f.cookies.splice(at(c), 1)[0]);
  return f;
}

// Two saved site versions, with the cookie jar and mark as they were after each.
async function synced(first, second) {
  const f = await browser(first);
  const socket = await connect(f);
  await ack(socket, pushes(socket)[0], 1);
  await f.tick();
  const before = { ...f.mark.cookie };
  f.cookies.splice(0, f.cookies.length, ...second.map((c) => ({ ...c })));
  await f.message({ type: "sync" });
  await ack(socket, pushes(socket)[1], 2);
  await f.tick();
  assert.ok(Number(f.mark.cookie.value) > Number(before.value));
  return { stored: f.stored, before, after: { ...f.mark.cookie } };
}

// Wait until the encrypted state has been written and stays the same.
async function saved(f) {
  for (let last; last !== f.stored["sync:personal"];) {
    last = f.stored["sync:personal"];
    await setTimeout(50);
  }
}

async function reopen(jar, options, copy) {
  const f = await browser(jar, options);
  const socket = await connect(f);
  const early = pushes(socket).length;
  if (copy) await socket.receive(update(2, copy, "local"));
  await f.tick();
  await f.message({ type: "sync" });
  return { f, socket, early };
}

test("a new cookie Chrome lost comes back from the companion and is never removed elsewhere", async () => {
  const { stored, before } = await synced([pref], [pref, login]);
  const { f, socket, early } = await reopen([pref], { stored, mark: before }, [pref, login]);
  assert.equal(early, 0);
  assert.deepEqual(pushes(socket), []);
  assert.deepEqual(values(f.cookies), { login: "secret-login", pref: "p" });
  f.cookies.find((c) => c.name === "pref").value = "changed";
  await f.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[0].cookies), { login: "secret-login", pref: "changed" });
});

test("a removed cookie stays removed when Chrome brings it back", async () => {
  const { stored, before } = await synced([pref, login], [pref]);
  const { f, socket, early } = await reopen([pref, login], { stored, mark: before }, [pref]);
  assert.equal(early, 0);
  assert.deepEqual(pushes(socket), []);
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("a missing cookie still syncs as removed when Chrome lost nothing", async () => {
  const { stored, after } = await synced([pref], [pref, login]);
  const { socket } = await reopen([pref], { stored, mark: after });
  assert.deepEqual(values(pushes(socket)[0].cookies), { pref: "p" });
});

test("cookies cleared together with the mark are not brought back", async () => {
  const { stored } = await synced([pref], [pref, login]);
  const { f, socket } = await reopen([], { stored }, [pref, login]);
  assert.deepEqual(values(f.cookies), {});
  assert.deepEqual(pushes(socket)[0].cookies, []);
});

test("changes made before the companion answers win over its copy", async () => {
  const { stored, before } = await synced([pref], [pref, login, cookie("theme", "dark")]);
  const f = await browser([pref], { stored, mark: before });
  await settle();
  // Add and remove a cookie while the companion is unreachable, across a worker restart.
  event(f, login, false);
  event(f, login, true);
  f.cookies.find((c) => c.name === "pref").value = "mine";
  event(f, cookie("pref", "mine"), false);
  await saved(f);
  const g = await browser(f.cookies, { stored: f.stored, mark: f.mark.cookie, sessionStorage: f.session });
  const socket = await connect(g);
  assert.deepEqual(pushes(socket), []);
  await socket.receive(update(2, [pref, login, cookie("theme", "dark")], "local"));
  assert.deepEqual(values(g.cookies), { pref: "mine", theme: "dark" });
  await g.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[0].cookies), { pref: "mine", theme: "dark" });
});

test("session cookies end with the browser and stay on other devices", async () => {
  const sid = cookie("sid", "session-secret", session);
  const { stored, before } = await synced([pref], [pref, login, sid]);
  const { f, socket } = await reopen([pref], { stored, mark: before }, [pref, login, sid]);
  assert.deepEqual(values(f.cookies), { login: "secret-login", pref: "p" });
  assert.deepEqual(pushes(socket), []);
  f.cookies.find((c) => c.name === "pref").value = "changed";
  await f.message({ type: "sync" });
  assert.equal(pushes(socket)[0].preserveSessionCookies.length, 1);
});

// Nothing tells a change made while paused from one Chrome lost.
test("resuming a paused profile keeps only cookies that match the companion's copy", async () => {
  const removed = await synced([pref, login], [pref]);
  const added = await synced([pref], [pref, login]);
  for (const [{ stored, before }, jar, copy] of [[removed, [pref, login], [pref]], [added, [pref], [pref, login]]]) {
    const f = await browser(jar, { stored: { ...stored, paused: true }, mark: before });
    await settle();
    await f.message({ type: "pause", paused: false });
    const socket = await connect(f);
    assert.deepEqual(pushes(socket), []);
    await socket.receive(update(2, copy, "local"));
    await f.tick();
    await f.message({ type: "sync" });
    assert.deepEqual(values(f.cookies), { pref: "p" });
    for (const push of pushes(socket)) assert.deepEqual(values(push.cookies), { pref: "p" });
    assert.equal(pushes(socket).length, copy.length - 1);
  }
});

test("a site excluded across the restart never gets a removed cookie back", async () => {
  const { stored, before } = await synced([pref], [pref, login]);
  const f = await browser([pref], { stored: { ...stored, excludedSites: [siteKey] }, mark: before });
  await (await connect(f)).receive(update(2, [pref, login], "local"));
  await f.message({ type: "excludeSite", host: siteKey, excluded: false });
  const socket = await connect(f);
  await socket.receive(update(2, [pref, login], "local"));
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("pausing before the companion answers never brings back a cookie removed meanwhile", async () => {
  const { stored, before } = await synced([pref], [pref, login]);
  const f = await browser([pref], { stored, mark: before });
  await settle();
  await f.message({ type: "pause", paused: true });
  await f.message({ type: "pause", paused: false });
  const socket = await connect(f);
  await socket.receive(update(2, [pref, login], "local"));
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("a mark Chrome refuses once is set again with the next version", async () => {
  const f = await browser([pref]);
  const { set } = f.chrome.cookies;
  f.chrome.cookies.set = async () => { throw Error("Failed to parse or set cookie."); };
  const socket = await connect(f);
  await ack(socket, pushes(socket)[0], 1);
  await f.tick();
  assert.equal(f.mark.cookie, undefined);
  f.chrome.cookies.set = set;
  f.cookies.push({ ...login });
  await f.message({ type: "sync" });
  await ack(socket, pushes(socket)[1], 2);
  await f.tick();
  assert.ok(Number(f.mark.cookie.value) > 0);
  assert.equal((await f.message({ type: "status" })).error, "");
});
