import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { connect, enabled, MARK_HOST, settle, worker } from "./worker-fixture.mjs";

// After a crash, Chrome's cookies can be older than the extension's saved state.
const vaultId = "personal";
const siteKey = "example.org";
const later = Date.now() / 1000 + 3600;
const cookie = (name, value, extra = {}) => ({
  domain: ".example.org", path: "/", name, value, secure: true, httpOnly: false, hostOnly: false,
  sameSite: "lax", session: false, storeId: "0", expirationDate: later, ...extra,
});
const session = { session: true, expirationDate: undefined };
const pref = cookie("pref", "p"), extra = cookie("extra", "e");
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
async function browser(jar, { stored = enabled(), mark, sessionStorage, refuseMark = false } = {}) {
  const f = await worker(stored, {}, sessionStorage, undefined, { cookie: mark && { ...mark }, refuse: refuseMark });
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

test("a site gets a cookie Chrome lost from the companion's copy", async () => {
  const { stored, before } = await synced([pref], [pref, extra]);
  const { f, socket, early } = await reopen([pref], { stored, mark: before }, [pref, extra]);
  assert.equal(early, 0);
  assert.deepEqual(pushes(socket), []);
  assert.deepEqual(values(f.cookies), { extra: "e", pref: "p" });
  f.cookies.find((c) => c.name === "pref").value = "changed";
  await f.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[0].cookies), { extra: "e", pref: "changed" });
});

test("a site drops a cookie that the companion's copy does not have", async () => {
  const { stored, before } = await synced([pref, extra], [pref]);
  const { f, socket, early } = await reopen([pref, extra], { stored, mark: before }, [pref]);
  assert.equal(early, 0);
  assert.deepEqual(pushes(socket), []);
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("a missing cookie syncs as removed when Chrome lost nothing", async () => {
  const { stored, after } = await synced([pref], [pref, extra]);
  const { socket } = await reopen([pref], { stored, mark: after });
  assert.deepEqual(values(pushes(socket)[0].cookies), { pref: "p" });
});

test("a missing mark is not read as a loss", async () => {
  const { stored } = await synced([pref], [pref, extra]);
  const { f, socket } = await reopen([], { stored }, [pref, extra]);
  assert.deepEqual(values(f.cookies), {});
  assert.deepEqual(pushes(socket)[0].cookies, []);
});

test("changes made before the companion answers win over its copy", async () => {
  const { stored, before } = await synced([pref], [pref, extra, cookie("theme", "dark")]);
  const f = await browser([pref], { stored, mark: before });
  await settle();
  // Add and remove a cookie while the companion is unreachable, across a worker restart.
  event(f, extra, false);
  event(f, extra, true);
  f.cookies.find((c) => c.name === "pref").value = "mine";
  event(f, cookie("pref", "mine"), false);
  await saved(f);
  const g = await browser(f.cookies, { stored: f.stored, mark: f.mark.cookie, sessionStorage: f.session });
  const socket = await connect(g);
  assert.deepEqual(pushes(socket), []);
  await socket.receive(update(2, [pref, extra, cookie("theme", "dark")], "local"));
  assert.deepEqual(values(g.cookies), { pref: "mine", theme: "dark" });
  await g.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[0].cookies), { pref: "mine", theme: "dark" });
});

test("session cookies end with the browser and stay on other devices", async () => {
  const sid = cookie("sid", "session-secret", session);
  const { stored, before } = await synced([pref], [pref, extra, sid]);
  const { f, socket } = await reopen([pref], { stored, mark: before }, [pref, extra, sid]);
  assert.deepEqual(values(f.cookies), { extra: "e", pref: "p" });
  assert.deepEqual(pushes(socket), []);
  f.cookies.find((c) => c.name === "pref").value = "changed";
  await f.message({ type: "sync" });
  assert.equal(pushes(socket)[0].preserveSessionCookies.length, 1);
});

test("resuming a paused profile keeps only cookies that match the companion's copy", async () => {
  const removed = await synced([pref, extra], [pref]);
  const added = await synced([pref], [pref, extra]);
  for (const [{ stored, before }, jar, copy] of [[removed, [pref, extra], [pref]], [added, [pref], [pref, extra]]]) {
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

test("a site excluded across the restart keeps only matching cookies", async () => {
  const { stored, before } = await synced([pref], [pref, extra]);
  const f = await browser([pref], { stored: { ...stored, excludedSites: [siteKey] }, mark: before });
  await (await connect(f)).receive(update(2, [pref, extra], "local"));
  await f.message({ type: "excludeSite", host: siteKey, excluded: false });
  const socket = await connect(f);
  await socket.receive(update(2, [pref, extra], "local"));
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("pausing before the companion answers keeps only matching cookies", async () => {
  const { stored, before } = await synced([pref], [pref, extra]);
  const f = await browser([pref], { stored, mark: before });
  await settle();
  await f.message({ type: "pause", paused: true });
  await f.message({ type: "pause", paused: false });
  const socket = await connect(f);
  await socket.receive(update(2, [pref, extra], "local"));
  assert.deepEqual(values(f.cookies), { pref: "p" });
});

test("a mark is set before the first change", async () => {
  const f = await browser([pref]);
  await settle();
  assert.ok(Number(f.mark.cookie.value) > 0);
});

for (const first of [true, false]) {
  test(`a mark Chrome refuses once is set again with the next version (${first ? "first" : "later"} mark)`, async () => {
    const f = await browser([pref], { refuseMark: first });
    await settle();
    f.mark.refuse = true;
    const before = Number(f.mark.cookie?.value ?? 0);
    assert.equal(before > 0, !first);
    const socket = await connect(f);
    await ack(socket, pushes(socket)[0], 1);
    await f.tick();
    assert.equal(Number(f.mark.cookie?.value ?? 0), before);
    f.mark.refuse = false;
    f.cookies.push({ ...extra });
    await f.message({ type: "sync" });
    await ack(socket, pushes(socket)[1], 2);
    await f.tick();
    assert.ok(Number(f.mark.cookie.value) > before);
    assert.equal((await f.message({ type: "status" })).error, "");
  });
}
