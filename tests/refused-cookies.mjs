import assert from "node:assert/strict";
import test from "node:test";
import { connect, enabled, MARK_HOST, worker } from "./worker-fixture.mjs";

const vaultId = "personal";
const siteKey = "example.org";
const later = Date.now() / 1000 + 3600;
const cookie = (name, value, extra = {}) => ({
  domain: ".example.org", path: "/", name, value, secure: true, httpOnly: false, hostOnly: false,
  sameSite: "lax", session: false, storeId: "0", expirationDate: later, ...extra,
});
const partitionKey = { topLevelSite: "https://other.test", hasCrossSiteAncestor: false };
const refused = cookie("clearance", "refused-secret", { partitionKey });
const update = (epoch, cookies, site = siteKey) => ({
  tag: "SiteBundleUpdate", vaultId, siteKey: site, epoch, nodeId: "peer", cookies, origins: [], opfsManifests: [],
});
const status = (f) => f.message({ type: "status" });
const pushes = (socket) => socket.sent.filter((m) => m.tag === "SiteBundlePush" && m.siteKey === siteKey);
const values = (cookies) => Object.fromEntries(cookies.map((c) => [c.name, c.value]));
const partitionError =
  "partitionKey has a first party value for hasCrossSiteAncestor when the url and the topLevelSite are not first party.";

// Store cookies as Chrome does, and refuse those `refuse` returns a message for.
async function chromeProfile({ stored, session, cookies = [], refuse }) {
  const f = await worker(stored ?? enabled(), {}, session);
  f.cookies.push(...cookies.map((c) => ({ ...c })));
  const same = (a, b) => a.name === b.name && a.path === b.path &&
    a.domain.replace(/^\./, "") === b.domain.replace(/^\./, "") &&
    JSON.stringify(a.partitionKey) === JSON.stringify(b.partitionKey);
  const drop = (c) => {
    const at = f.cookies.findIndex((item) => same(item, c));
    return at < 0 ? null : f.cookies.splice(at, 1)[0];
  };
  const setMark = f.chrome.cookies.set;
  f.chrome.cookies.set = async ({ url, ...c }) => {
    if (new URL(url).hostname === MARK_HOST) return setMark({ url, ...c });
    const next = {
      ...c, domain: c.domain ?? new URL(url).hostname, hostOnly: !c.domain,
      session: c.expirationDate === undefined, storeId: "0",
    };
    const message = refuse(next);
    if (message) throw Error(message);
    drop(next);
    if (next.session || next.expirationDate > Date.now() / 1000) f.cookies.push(next);
    return next;
  };
  f.chrome.cookies.remove = async ({ url, name, partitionKey }) =>
    drop({ name, partitionKey, path: new URL(url).pathname, domain: new URL(url).hostname });
  return f;
}
const refusePartition = (c) => c.partitionKey && partitionError;

test("a refused cookie is skipped, its site's other cookies apply and a notice names the site", async () => {
  const f = await chromeProfile({ refuse: refusePartition });
  const socket = await connect(f);
  const twice = { ...refused, name: "clearance2" };
  await socket.receive(update(2, [cookie("a", "1"), refused, cookie("b", "2")]));
  await socket.receive(update(2, [cookie("c", "3", { domain: ".good.test" })], "good.test"));
  assert.deepEqual(values(f.cookies), { a: "1", b: "2", c: "3" });
  let state = await status(f);
  assert.equal(state.error, "");
  assert.deepEqual(state.cookieNotices, [
    "Chrome didn’t accept one cookie for example.org because of how the other device stored it. " +
      "The rest of the site’s cookies are up to date.",
  ]);
  assert.doesNotMatch(JSON.stringify(state), /refused-secret|clearance|first party/);

  await socket.receive(update(3, [cookie("a", "1"), refused, twice]));
  state = await status(f);
  assert.match(state.cookieNotices[0], /2 cookies for example\.org because of how the other device stored them/);
  await socket.receive(update(4, [cookie("a", "1")]));
  assert.deepEqual((await status(f)).cookieNotices, []);
});

test("a refused cookie goes back unchanged with this device's next change, even after a restart", async () => {
  const f = await chromeProfile({ refuse: refusePartition });
  await (await connect(f)).receive(update(2, [cookie("a", "1"), refused]));
  assert.doesNotMatch(JSON.stringify(f.stored), /refused-secret/, "saved site data stays encrypted");
  const g = await chromeProfile({ stored: f.stored, session: f.session, cookies: f.cookies, refuse: refusePartition });
  const socket = await connect(g);
  assert.deepEqual(pushes(socket), []);
  assert.equal((await status(g)).cookieNotices.length, 1);

  g.cookies[0].value = "changed";
  await g.message({ type: "sync" });
  const [push] = pushes(socket);
  assert.equal(push.baseEpoch, 2);
  assert.deepEqual(values(push.cookies), { a: "changed", clearance: "refused-secret" });
  assert.deepEqual(push.cookies.find((c) => c.name === "clearance"), refused);
  await socket.receive({
    tag: "SiteBundleApplied", vaultId, siteKey, requestId: push.requestId, epoch: 3, nodeId: "local", applied: true,
  });
  await g.message({ type: "sync" });
  assert.equal(pushes(socket).length, 1);
  assert.equal((await status(g)).cookieNotices.length, 1);

  await g.message({ type: "excludeSite", host: siteKey, excluded: true });
  assert.deepEqual((await status(g)).cookieNotices, []);
});

test("a refused new value never lets this device's older value replace it elsewhere", async () => {
  const f = await chromeProfile({ refuse: (c) => c.value === "new" && "Failed to parse or set cookie." });
  const socket = await connect(f);
  await socket.receive(update(2, [cookie("a", "1"), cookie("sid", "old")]));
  await socket.receive(update(3, [cookie("a", "1"), cookie("sid", "new")]));
  assert.deepEqual(values(f.cookies), { a: "1", sid: "old" });
  assert.deepEqual((await status(f)).cookieNotices, [
    "Chrome didn’t accept one cookie for example.org. The rest of the site’s cookies are up to date.",
  ]);
  f.cookies.find((c) => c.name === "a").value = "2";
  await f.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[0].cookies), { a: "2", sid: "new" });
  await socket.receive({
    tag: "SiteBundleApplied", vaultId, siteKey, requestId: pushes(socket)[0].requestId,
    epoch: 4, nodeId: "local", applied: true,
  });

  f.cookies.find((c) => c.name === "sid").value = "signed-in-here";
  await f.message({ type: "sync" });
  assert.deepEqual(values(pushes(socket)[1].cookies), { a: "2", sid: "signed-in-here" });
  await socket.receive({
    tag: "SiteBundleApplied", vaultId, siteKey, requestId: pushes(socket)[1].requestId,
    epoch: 5, nodeId: "local", applied: true,
  });
  assert.deepEqual((await status(f)).cookieNotices, []);
});

test("losing access to a site still fails the whole update and keeps its local cookies", async () => {
  const local = cookie("a", "local");
  const f = await chromeProfile({
    cookies: [], refuse: (c) => c.name === "b" && 'No host permissions for cookies at url: "https://example.org/".',
  });
  const socket = await connect(f);
  await socket.receive(update(2, [local]));
  await socket.receive(update(3, [cookie("a", "remote"), cookie("b", "2")]));
  assert.deepEqual(values(f.cookies), { a: "local" });
  const state = await status(f);
  assert.match(state.error, /site access in Chrome before syncing example\.org/);
  assert.deepEqual(state.cookieNotices, []);
});
