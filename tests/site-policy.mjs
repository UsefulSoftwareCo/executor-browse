import { strict as assert } from "node:assert";
import { worker, load } from "./worker-fixture.mjs";
import vm from "node:vm";
import test from "node:test";

const policy = vm.runInNewContext(load("public-suffixes.js") + "\n" + load("site-policy.js") + "\nsitePolicy", { URL });

test("exclusions respect label boundaries and international host names", () => {
  const rule = policy(["Example.ORG", "xn--bcher-kva.example"]);
  assert.equal(rule.blocksUrl("https://example.org/"), true);
  assert.equal(rule.blocksUrl("http://News.Example.org.:8080/page"), true);
  assert.equal(rule.blocksUrl("http://bücher.example/"), true);
  assert.equal(rule.blocksUrl("https://notexample.org"), false);
  assert.equal(rule.blocksUrl("https://example.org.other.test/"), false);
  assert.equal(rule.blocksUrl("https://other.test/example.org"), false);
});

test("shared parent domains and excluded top-level partitions are protected", () => {
  const rule = policy(["docs.example.org"]);
  for (const domain of [".example.org", "docs.example.org", "x.docs.example.org"]) {
    assert.equal(rule.blocksSharedData({ domain }), true);
  }
  assert.equal(rule.blocksSharedData({ domain: "test.example.org" }), false);
  assert.equal(
    rule.blocksSharedData({
      domain: "other.test",
      partitionKey: { topLevelSite: "https://docs.example.org" },
    }),
    true,
  );
});

test("a subdomain exclusion covers its shared top-level cookie partition and respects private suffixes", () => {
  const rule = policy(["secure.example.org", "private.team.github.io"]);
  const blocked = (topLevelSite) => rule.blocksSharedData({ domain: "cdn.test", partitionKey: { topLevelSite } });
  assert.equal(blocked("https://example.org"), true);
  assert.equal(blocked("https://shop.example.org"), true);
  assert.equal(blocked("https://team.github.io"), true);
  assert.equal(blocked("https://other.github.io"), false);
  assert.equal(blocked("https://other.test"), false);
  assert.equal(blocked("bad partition"), true);
  assert.equal(rule.blocksHost("shop.example.org"), false);
});

test("the popup saves exclusions across worker restarts and blocks pending updates", async () => {
  const persistent = { paused: true, deviceId: "test" };
  let { message: request } = await worker(persistent);
  const command = { type: "excludeSite", host: "example.org", excluded: true };
  assert.match((await request(command, { url: "chrome-extension://fixture/elsewhere.html" })).error, /popup/);
  assert.equal(persistent.excludedSites, undefined);
  assert.deepEqual(Array.from((await request(command)).excludedSites), ["example.org"]);
  request = (await worker(persistent)).message;
  assert.deepEqual(Array.from((await request({ type: "status" })).excludedSites), ["example.org"]);
  const response = await request({ type: "applyPendingOrigin", origin: "https://www.example.org" });
  assert.equal(response.ok, false);
  assert.match(response.error, /excluded/);
  await request({ ...command, excluded: false });
  assert.equal(persistent.excludedSites.length, 0);
});

test("bundle keys respect public suffixes, private registries, exceptions and IPs", () => {
  const key = vm.runInNewContext(
    load("public-suffixes.js") + "\n" + load("site-policy.js") + "\nsiteKeyForHost",
    { URL },
  );
  for (const [input, expected] of [
    [".www.Example.co.uk.", "example.co.uk"],
    ["x.user.github.io", "user.github.io"],
    ["a.b.ck", "a.b.ck"],
    ["news.www.ck", "www.ck"],
    ["127.0.0.1", "127.0.0.1"],
    ["localhost", "localhost"],
  ])
    assert.equal(key(input), expected);
});
