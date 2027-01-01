// Linux only. Run with bun tests/sync-memory.mjs ./target/release/sq [rounds] [entries].
// Based on the synthetic load from executor-browse#35. Compare the same machine and
// toolchain across builds. MAX_IDLE_MIB optionally enforces a local regression budget.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const sq = resolve(process.argv[2] ?? "target/release/sq");
const rounds = Number(process.argv[3] ?? 24);
const entries = Number(process.argv[4] ?? 15000);
assert.equal(process.platform, "linux");
assert(Number.isSafeInteger(rounds) && rounds > 0);
assert(Number.isSafeInteger(entries) && entries > 0);

function memory(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const fields = status.matchAll(/^(VmRSS|VmHWM|VmSwap):\s+(\d+)/gm);
  return Object.fromEntries([...fields].map(([, name, kb]) => [name, Math.round(Number(kb) / 1024)]));
}

async function run(daemon, root) {
  const reader = daemon.stdout.getReader();
  let output = "";
  while (!output.includes("\n")) {
    const { value, done } = await reader.read();
    assert(!done, "sq exited before serving");
    output += new TextDecoder().decode(value);
  }
  const url = output.split("\n")[0];
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const token = readFileSync(root + "/data/local.token", "utf8").trim();
  const waiting = new Map(), latest = new Map(), heads = new Map();

  function connect(clientId) {
    return new Promise((ok, reject) => {
      const ws = new WebSocket(url.replace("http:", "ws:") + "/v1/client/ws", {
        headers: { Authorization: "Bearer " + token },
      });
      ws.onopen = () => ws.send(JSON.stringify({
        tag: "Hello", protocolVersion: 1, clientId, clientKind: "extension", deviceName: clientId,
        capabilities: ["site-bundles", "flush", "apply-bundle", "bookmarks", "history"],
        vaultBindings: [{ contextId: "default", vaultId: "personal" }],
      }));
      ws.onerror = () => reject(Error("socket failed"));
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data));
        if (msg.tag === "Welcome") ok(ws);
        if (clientId === "two" && msg.tag === "SiteBundleUpdate") latest.set(msg.siteKey, msg);
        waiting.get(msg.requestId)?.(msg);
      };
    });
  }

  const ws = await connect("one"), receiver = await connect("two");
  async function push(siteKey, n, version) {
    const localStorage = {};
    for (let i = 0; i < n; i++) {
      localStorage["k" + i] = JSON.stringify({ i, v: i % 50 ? 0 : version, t: "x".repeat(60 + (i * 37) % 900) });
    }
    const requestId = siteKey + version;
    const base = heads.get(siteKey) ?? { epoch: 0, nodeId: "" };
    const reply = new Promise((ok) => waiting.set(requestId, ok));
    ws.send(JSON.stringify({
      tag: "SiteBundlePush", requestId, vaultId: "personal", siteKey,
      baseEpoch: base.epoch, baseNodeId: base.nodeId,
      cookies: [], origins: [{ origin: "https://" + siteKey, localStorage, indexedDb: [] }],
    }));
    const msg = await reply;
    assert.equal(msg.applied, true, msg.tag);
    assert(msg.epoch > base.epoch);
    waiting.delete(requestId);
    heads.set(siteKey, { epoch: msg.epoch, nodeId: msg.nodeId, localStorage });
  }

  const start = memory(daemon.pid), t = Date.now();
  for (let v = 1; v <= rounds; v++) {
    await Promise.all([
      push("big.example", entries, v),
      push("mid.example", Math.ceil(entries / 3), v),
      push("small.test", Math.min(entries, 200), v),
    ]);
  }
  const ms = Date.now() - t, end = memory(daemon.pid);
  await Bun.sleep(12000);
  const idle = memory(daemon.pid);
  for (const [site, head] of heads) {
    const msg = latest.get(site);
    assert.equal(msg?.epoch, head.epoch, site);
    assert.equal(msg.nodeId, head.nodeId);
    assert.deepEqual(msg.origins[0].localStorage, head.localStorage);
  }
  ws.close();
  receiver.close();
  console.log(JSON.stringify({ sq, rounds, entries, ms, start, end, idle, verified: heads.size }));
  if (process.env.MAX_IDLE_MIB) assert(idle.VmRSS <= Number(process.env.MAX_IDLE_MIB), "idle RSS exceeds budget");
}

const root = mkdtempSync(tmpdir() + "/sq-bench-");
let daemon, timer;
try {
  daemon = Bun.spawn([sq, "serve", "--port", "0", "--data-dir", root + "/data", "--no-browser", "--name", "memory-test"], {
    env: { HOME: root, PATH: "/usr/bin", SQUISHY_P2P_LOOPBACK: "1" },
    stdout: "pipe", stderr: "inherit",
  });
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error("sync timed out")), 180000);
  });
  await Promise.race([run(daemon, root), timeout]);
} finally {
  clearTimeout(timer);
  if (daemon) {
    daemon.kill();
    await daemon.exited;
  }
  rmSync(root, { recursive: true, force: true });
}
