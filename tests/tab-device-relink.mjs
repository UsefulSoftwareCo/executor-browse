import assert from "node:assert/strict";
import test from "node:test";
import { worker, enabled, connect } from "./worker-fixture.mjs";

const link = { type: "enable", daemonToken: "t+/=", vaultId: "personal" };

async function helloId(f) {
  const socket = await connect(f);
  const hello = socket.sent.find((m) => m.tag === "Hello");
  assert.ok(hello, "the worker greets the companion");
  return hello.clientId;
}

test("unlinking and relinking keeps this browser's device ID", async () => {
  const stored = enabled();
  const f = await worker(stored);
  assert.equal(await helloId(f), "test");
  const off = await f.message({ type: "decline" });
  assert.equal(off.consented, false);
  assert.equal(stored.daemonToken, "");
  assert.equal(stored.deviceId, "test", "unlink keeps the device ID in storage");
  assert.equal((await f.message(link)).consented, true);
  assert.equal(await helloId(f), "test", "relink reuses the device ID");
});

test("a device ID minted on first link survives unlink, a worker restart and relink", async () => {
  const stored = {};
  const first = await worker(stored);
  assert.equal((await first.message(link)).consented, true);
  const minted = await helloId(first);
  assert.match(minted, /^[0-9a-f-]{36}$/);
  assert.equal(stored.deviceId, minted);
  await first.message({ type: "decline" });

  // The service worker restarts while unlinked, then the user relinks.
  const restarted = await worker(stored);
  assert.equal((await restarted.message({ type: "status" })).consented, false);
  assert.equal(stored.deviceId, minted, "startup while unlinked keeps the device ID");
  assert.equal((await restarted.message(link)).consented, true);
  assert.equal(await helloId(restarted), minted);
  assert.equal(stored.deviceId, minted);
});

test("switching Identity keeps the device ID", async () => {
  const stored = enabled();
  const f = await worker(stored, {
    "/v1/vaults": [
      { vaultId: "personal", name: "Personal" },
      { vaultId: "work", name: "Work" },
    ],
  });
  assert.equal(await helloId(f), "test");
  assert.equal((await f.message({ ...link, vaultId: "work" })).vaultId, "work");
  assert.equal(await helloId(f), "test");
});
