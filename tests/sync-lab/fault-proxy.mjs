#!/usr/bin/env node
/**
 * Zero-dependency programmable TCP fault & latency proxy for the browser sync lab.
 *
 * Raw TCP forwarding means TLS/HTTPS, HTTP, and WebSockets all pass through
 * transparently. Faults can be changed at runtime through the returned controller:
 *
 *   const proxy = await startFaultProxy({ targetHost: "127.0.0.1", targetPort: 443 });
 *   proxy.setLatency(150, 20);          // 150ms + 0..20ms additive jitter per chunk
 *   proxy.setBlackhole(true);           // silently swallow traffic (lid close)
 *   proxy.killActiveConnections();      // destroy open sockets abruptly
 *   proxy.dropAfterBytes(1024);         // truncate each connection after 1 KiB
 *   proxy.reset();                      // clear all faults and flush pending data
 *   proxy.stats();                      // counters
 *   await proxy.close();                // destroy sockets and close listener
 */

import net from "node:net";
import { pathToFileURL } from "node:url";

function normalizeDelay(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new RangeError(`${name} must be a finite number >= 0 (received ${String(value)})`);
  }
  return n;
}

/**
 * Start a fault-injecting TCP proxy listening on 127.0.0.1 with an ephemeral port.
 *
 * @param {object} options
 * @param {string} [options.targetHost="127.0.0.1"]
 * @param {number} options.targetPort
 * @param {number} [options.latencyMs=0]
 * @param {number} [options.jitterMs=0]
 * @returns {Promise<{
 *   host: string,
 *   port: number,
 *   targetHost: string,
 *   targetPort: number,
 *   setLatency: (latencyMs: number, jitterMs?: number) => object,
 *   setBlackhole: (enabled: boolean) => object,
 *   killActiveConnections: () => number,
 *   dropAfterBytes: (limitBytes: number | null) => object,
 *   reset: () => object,
 *   stats: () => { connections: number, activeConnections: number, bytesClientToServer: number, bytesServerToClient: number, delayedChunks: number, droppedConnections: number },
 *   close: () => Promise<void>
 * }>}
 */
export async function startFaultProxy({
  targetHost = "127.0.0.1",
  targetPort,
  latencyMs = 0,
  jitterMs = 0,
} = {}) {
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    throw new RangeError("startFaultProxy requires targetPort as an integer in 1..65535");
  }

  const state = {
    latencyMs: normalizeDelay(latencyMs, "latencyMs"),
    jitterMs: normalizeDelay(jitterMs, "jitterMs"),
    blackhole: false,
    dropAfterBytes: null,
    connections: 0,
    bytesClientToServer: 0,
    bytesServerToClient: 0,
    delayedChunks: 0,
    droppedConnections: 0,
  };

  const activeSet = new Set();
  let serverClosed = false;

  function computeDelay() {
    const base = state.latencyMs;
    const jitter = state.jitterMs;
    let delay = base;
    if (jitter > 0) delay += Math.random() * jitter;
    return Math.max(0, delay);
  }

  function clearPipe(pipe) {
    if (pipe.timer) {
      clearTimeout(pipe.timer);
      pipe.timer = null;
    }
    pipe.queue.length = 0;
    pipe.cleared = true;
  }

  function writeDest(pipe, data) {
    if (pipe.dest.destroyed || pipe.dest.writableEnded) return;
    try {
      pipe.dest.write(data);
    } catch {
      destroyConnection(pipe.conn, false);
      return;
    }
    if (pipe.direction === "c2s") {
      state.bytesClientToServer += data.length;
    } else {
      state.bytesServerToClient += data.length;
    }
  }

  function endDest(pipe) {
    if (pipe.destEnded) return;
    pipe.destEnded = true;
    if (!pipe.dest.destroyed && !pipe.dest.writableEnded) {
      try {
        pipe.dest.end();
      } catch {
        destroyConnection(pipe.conn, false);
      }
    }
  }

  function maybeEnd(pipe) {
    if (state.blackhole) return;
    if (pipe.conn.dropping) {
      if (pipe.queue.length === 0) {
        // The budgeted prefix has finished flushing; sever abruptly now.
        if (!pipe.conn.dropTimer) {
          pipe.conn.dropTimer = setTimeout(() => {
            pipe.conn.dropTimer = null;
            destroyConnection(pipe.conn, true);
          }, 10);
        }
      }
      return;
    }
    if (!pipe.cleared && pipe.endRequested && pipe.queue.length === 0) {
      endDest(pipe);
    }
  }

  function pump(pipe) {
    if (pipe.cleared || !pipe.conn.active) return;
    const now = Date.now();
    while (pipe.queue.length > 0 && pipe.queue[0].dueAt <= now + 1) {
      const item = pipe.queue.shift();
      writeDest(pipe, item.data);
      if (!pipe.conn.active || pipe.cleared) return;
    }
    if (pipe.queue.length > 0) {
      schedulePump(pipe);
    } else {
      maybeEnd(pipe);
    }
  }

  function schedulePump(pipe) {
    if (pipe.cleared || !pipe.conn.active || pipe.timer) return;
    if (pipe.queue.length === 0) {
      maybeEnd(pipe);
      return;
    }
    const waitMs = Math.max(1, pipe.queue[0].dueAt - Date.now());
    pipe.timer = setTimeout(() => {
      pipe.timer = null;
      pump(pipe);
    }, waitMs);
  }

  function forwardChunk(pipe, data) {
    if (data.length === 0) return;
    const delay = computeDelay();
    if (delay <= 0 && pipe.queue.length === 0) {
      writeDest(pipe, data);
      return;
    }
    pipe.queue.push({ data, dueAt: Date.now() + delay });
    if (delay > 0) state.delayedChunks++;
    schedulePump(pipe);
  }

  function handleData(pipe, chunk) {
    const conn = pipe.conn;
    if (!conn.active || conn.dropping) return;

    // Blackhole: consume bytes so writers do not block, but never forward.
    if (state.blackhole) return;

    const limit = state.dropAfterBytes;
    if (limit === null) {
      conn.totalBytes += chunk.length;
      forwardChunk(pipe, chunk);
      return;
    }

    const used = conn.totalBytes - conn.dropBase;
    const remaining = limit - used;
    if (remaining <= 0) {
      destroyConnection(conn, true);
      return;
    }

    const allowed = Math.min(chunk.length, remaining);
    const prefix = allowed === chunk.length ? chunk : chunk.subarray(0, allowed);
    conn.totalBytes += allowed;

    if (allowed > 0) forwardChunk(pipe, prefix);

    if (allowed < chunk.length || used + allowed >= limit) {
      // The byte budget has been reached: stop forwarding new data, and sever once any queued prefix flushes.
      conn.dropping = true;
      if (pipe.queue.length === 0 && !conn.dropTimer) {
        conn.dropTimer = setTimeout(() => {
          conn.dropTimer = null;
          destroyConnection(conn, true);
        }, 10);
      }
    }
  }

  function createPipe(conn, direction, source, dest) {
    const pipe = {
      conn,
      direction,
      source,
      dest,
      queue: [],
      timer: null,
      cleared: false,
      sourceEnded: false,
      endRequested: false,
      destEnded: false,
    };

    source.on("data", (chunk) => handleData(pipe, chunk));
    source.on("end", () => {
      pipe.sourceEnded = true;
      pipe.endRequested = true;
      maybeEnd(pipe);
    });

    return pipe;
  }

  function finalizeConnection(conn) {
    if (conn.finalized) return;
    conn.finalized = true;
    conn.active = false;
    if (conn.dropTimer) {
      clearTimeout(conn.dropTimer);
      conn.dropTimer = null;
    }
    activeSet.delete(conn);
    for (const pipe of Object.values(conn.pipes)) clearPipe(pipe);
  }

  function destroyConnection(conn, dropped = false) {
    if (conn.dropTimer) {
      clearTimeout(conn.dropTimer);
      conn.dropTimer = null;
    }
    if (dropped && !conn.dropped) {
      conn.dropped = true;
      state.droppedConnections++;
    }
    finalizeConnection(conn);
    if (!conn.client.destroyed) conn.client.destroy();
    if (!conn.upstream.destroyed) conn.upstream.destroy();
  }

  function handleSocketClose(conn, role) {
    if (!conn.active || conn.finalized) return;
    const outPipe = role === "client" ? conn.pipes.c2s : conn.pipes.s2c;
    if (!outPipe.sourceEnded) {
      // Abrupt close (RST/destroy) rather than a clean FIN: tear down the pair.
      destroyConnection(conn, false);
      return;
    }
    if (conn.client.destroyed && conn.upstream.destroyed) {
      finalizeConnection(conn);
    }
  }

  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    state.connections++;
    client.setNoDelay(true);

    const upstream = net.createConnection({
      host: targetHost,
      port: targetPort,
      allowHalfOpen: true,
    });
    upstream.setNoDelay(true);

    const conn = {
      client,
      upstream,
      pipes: {},
      active: true,
      finalized: false,
      dropped: false,
      dropping: false,
      dropTimer: null,
      totalBytes: 0,
      dropBase: 0,
    };
    conn.pipes.c2s = createPipe(conn, "c2s", client, upstream);
    conn.pipes.s2c = createPipe(conn, "s2c", upstream, client);
    activeSet.add(conn);

    client.on("error", () => destroyConnection(conn, false));
    upstream.on("error", () => destroyConnection(conn, false));
    client.on("close", () => handleSocketClose(conn, "client"));
    upstream.on("close", () => handleSocketClose(conn, "upstream"));
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Fault proxy failed to obtain a TCP listen address");
  }

  function setLatency(nextLatencyMs, nextJitterMs = 0) {
    state.latencyMs = normalizeDelay(nextLatencyMs, "latencyMs");
    state.jitterMs = normalizeDelay(nextJitterMs, "jitterMs");
    return controller;
  }

  function setBlackhole(enabled) {
    state.blackhole = Boolean(enabled);
    if (state.blackhole) {
      // Drop anything already queued so delayed traffic cannot leak through.
      for (const conn of activeSet) {
        for (const pipe of Object.values(conn.pipes)) {
          if (pipe.timer) {
            clearTimeout(pipe.timer);
            pipe.timer = null;
          }
          pipe.queue.length = 0;
        }
      }
    } else {
      for (const conn of activeSet) {
        for (const pipe of Object.values(conn.pipes)) maybeEnd(pipe);
      }
    }
    return controller;
  }

  function killActiveConnections() {
    let killed = 0;
    for (const conn of [...activeSet]) {
      destroyConnection(conn, true);
      killed++;
    }
    return killed;
  }

  function dropAfterBytes(limitBytes) {
    if (limitBytes === null || limitBytes === undefined) {
      state.dropAfterBytes = null;
      return controller;
    }
    const n = Number(limitBytes);
    if (!Number.isFinite(n) || n < 0) {
      throw new RangeError(
        `dropAfterBytes limit must be a finite number >= 0 or null (received ${String(limitBytes)})`
      );
    }
    state.dropAfterBytes = n;
    // Budget applies from the moment the rule is installed, per connection.
    for (const conn of activeSet) {
      conn.dropBase = conn.totalBytes;
      if (!conn.active) continue;
    }
    return controller;
  }

  function reset() {
    state.latencyMs = 0;
    state.jitterMs = 0;
    state.blackhole = false;
    state.dropAfterBytes = null;
    for (const conn of activeSet) {
      conn.dropBase = 0;
      for (const pipe of Object.values(conn.pipes)) {
        if (pipe.timer) {
          clearTimeout(pipe.timer);
          pipe.timer = null;
        }
        // Flush pending delayed chunks immediately, preserving stream order.
        while (pipe.queue.length > 0) {
          const item = pipe.queue.shift();
          writeDest(pipe, item.data);
          if (!conn.active) break;
        }
        if (conn.active) maybeEnd(pipe);
      }
    }
    return controller;
  }

  function stats() {
    return {
      connections: state.connections,
      activeConnections: activeSet.size,
      bytesClientToServer: state.bytesClientToServer,
      bytesServerToClient: state.bytesServerToClient,
      delayedChunks: state.delayedChunks,
      droppedConnections: state.droppedConnections,
    };
  }

  async function close() {
    for (const conn of [...activeSet]) {
      destroyConnection(conn, false);
    }
    if (serverClosed) return;
    serverClosed = true;
    await new Promise((resolve) => {
      server.close((err) => {
        if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
          // Listener was already unusable; nothing else to clean up.
        }
        resolve();
      });
    });
  }

  const controller = {
    host: "127.0.0.1",
    port: address.port,
    targetHost,
    targetPort,
    setLatency,
    setBlackhole,
    killActiveConnections,
    dropAfterBytes,
    reset,
    stats,
    close,
  };

  return controller;
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForClose(socket, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for socket to close"));
    }, timeoutMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function roundTrip(port, chunks, { chunkIntervalMs = 0, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    const received = [];
    let writeStart = 0;
    let firstByteMs = null;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`roundTrip timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        buffer: Buffer.concat(received),
        firstByteMs,
        ...extra,
      });
    };

    socket.on("data", (chunk) => {
      if (firstByteMs === null) firstByteMs = performance.now() - writeStart;
      received.push(chunk);
    });
    socket.on("error", () => {
      // Expected for abrupt fault drops; closure resolves the round trip.
    });
    socket.on("close", () => finish());

    socket.on("connect", async () => {
      writeStart = performance.now();
      for (let i = 0; i < chunks.length; i++) {
        if (socket.destroyed) return;
        socket.write(chunks[i]);
        if (chunkIntervalMs > 0 && i < chunks.length - 1) {
          await sleep(chunkIntervalMs);
        }
      }
      if (!socket.destroyed && !socket.writableEnded) socket.end();
    });
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

async function startEchoServer() {
  const state = { totalReceived: 0, sockets: new Set() };
  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    socket.setNoDelay(true);
    socket.on("data", (chunk) => {
      state.totalReceived += chunk.length;
      socket.write(chunk);
    });
    socket.on("end", () => socket.end());
    socket.on("error", () => {});
    socket.on("close", () => state.sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    state,
    port: server.address().port,
    async close() {
      for (const socket of state.sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function runSelfTest() {
  const log = (line) => console.log(line);
  const echo = await startEchoServer();
  let proxy = null;

  try {
    proxy = await startFaultProxy({
      targetHost: "127.0.0.1",
      targetPort: echo.port,
      latencyMs: 0,
      jitterMs: 0,
    });

    // 1. 0ms pass-through.
    {
      const payload = Buffer.from("zero-latency-pass-through-0123456789");
      const result = await roundTrip(proxy.port, [payload]);
      assert(result.buffer.equals(payload), "0ms pass-through echo matches payload");
      assert(result.firstByteMs < 200, `0ms RTT is fast (got ${result.firstByteMs.toFixed(1)}ms)`);
      log(
        `PASS 0ms pass-through: ${result.buffer.length} bytes echoed in ${result.firstByteMs.toFixed(1)}ms`
      );
    }

    // 2. 150ms latency (+ jitter) and chunk ordering.
    {
      proxy.setLatency(150, 20);
      const chunks = Array.from({ length: 12 }, (_, i) =>
        Buffer.from(`chunk-${String(i).padStart(2, "0")}::${"x".repeat(24)}`)
      );
      const expected = Buffer.concat(chunks);
      const result = await roundTrip(proxy.port, chunks, { chunkIntervalMs: 5 });
      assert(result.buffer.equals(expected), "150ms delayed stream preserves byte ordering");
      assert(
        result.firstByteMs >= 140,
        `150ms latency adds measurable RTT (got ${result.firstByteMs.toFixed(1)}ms, expected >= 140ms)`
      );
      log(
        `PASS 150ms latency + jitter ordering: ${chunks.length} chunks / ${result.buffer.length} bytes in order, RTT ${result.firstByteMs.toFixed(1)}ms`
      );
    }

    // 3. Blackhole + killActiveConnections severs traffic.
    {
      proxy.setLatency(0, 7);
      proxy.setBlackhole(true);
      const beforeBytes = echo.state.totalReceived;
      const client = net.createConnection({ host: "127.0.0.1", port: proxy.port });
      let received = 0;
      client.on("data", (chunk) => {
        received += chunk.length;
      });
      client.on("error", () => {});
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("blackhole client connect timeout")), 2000);
        client.once("connect", () => {
          clearTimeout(timer);
          resolve();
        });
        client.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      client.write("blackholed-traffic-must-not-arrive");
      await sleep(60);
      assert(!client.destroyed, "blackhole alone keeps existing socket open");
      const during = proxy.stats();
      assert(during.activeConnections >= 1, "active connection visible during blackhole");

      const closePromise = waitForClose(client);
      const killed = proxy.killActiveConnections();
      assert(killed >= 1, "killActiveConnections reports killed socket");
      await closePromise;
      assert(client.destroyed, "client socket destroyed by killActiveConnections");
      assert(received === 0, "blackholed client received no data");
      assert(
        echo.state.totalReceived === beforeBytes,
        "blackholed bytes never reached target server"
      );
      assert(proxy.stats().activeConnections === 0, "no active connections after kill");
      log(
        `PASS blackhole + killActiveConnections: killed ${killed} socket, client closed, target received 0 bytes`
      );
    }

    // 4. reset() restores clean pass-through.
    {
      proxy.reset();
      const payload = Buffer.from("after-reset-clean-pass-through-" + "r".repeat(48));
      const result = await roundTrip(proxy.port, [payload]);
      assert(result.buffer.equals(payload), "reset restores clean pass-through after latency/blackhole");
      assert(result.firstByteMs < 140, `reset removes latency (RTT ${result.firstByteMs.toFixed(1)}ms)`);
      log(
        `PASS reset() clean pass-through: ${result.buffer.length} bytes echoed in ${result.firstByteMs.toFixed(1)}ms`
      );
    }

    // 5. dropAfterBytes(10) truncates mid-transfer.
    {
      proxy.dropAfterBytes(10);
      const big = Buffer.from(
        "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-truncate-me"
      );
      const beforeBytes = echo.state.totalReceived;
      const result = await roundTrip(proxy.port, [big]);
      const serverGot = echo.state.totalReceived - beforeBytes;
      assert(result.buffer.length < big.length, "dropAfterBytes truncates echoed payload");
      assert(serverGot === 10, `server received exactly 10 bytes (got ${serverGot})`);
      assert(proxy.stats().droppedConnections >= 1, "dropped connection counted in stats");
      log(
        `PASS dropAfterBytes(10): sent ${big.length} bytes, target received ${serverGot}, echoed ${result.buffer.length}, connection dropped`
      );
    }

    // 6. dropAfterBytes(10) combined with 100ms latency still delivers the 10-byte prefix before severing.
    {
      proxy.reset();
      proxy.setLatency(100, 0);
      proxy.dropAfterBytes(10);
      const big = Buffer.from("ABCDEFGHIJ0123456789-delayed-truncate");
      const beforeBytes = echo.state.totalReceived;
      const result = await roundTrip(proxy.port, [big]);
      const serverGot = echo.state.totalReceived - beforeBytes;
      assert(serverGot === 10, `delayed dropAfterBytes delivered 10 bytes (got ${serverGot})`);
      assert(result.buffer.length < big.length, "delayed dropAfterBytes truncates payload");
      log(`PASS latency(100ms) + dropAfterBytes(10): target received ${serverGot} bytes before drop`);
    }

    // 7. reset() clears drop rule and restores clean pass-through again.
    {
      proxy.reset();
      const payload = Buffer.from("post-drop-reset-clean-" + "c".repeat(64));
      const result = await roundTrip(proxy.port, [payload]);
      assert(result.buffer.equals(payload), "reset clears dropAfterBytes and restores echo");
      assert(result.firstByteMs < 140, "clean RTT after reset");
      log(
        `PASS reset() after drop rule: ${result.buffer.length} bytes echoed in ${result.firstByteMs.toFixed(1)}ms`
      );
    }

    const s = proxy.stats();
    for (const key of [
      "connections",
      "activeConnections",
      "bytesClientToServer",
      "bytesServerToClient",
      "delayedChunks",
      "droppedConnections",
    ]) {
      assert(typeof s[key] === "number" && Number.isFinite(s[key]), `stats().${key} is finite`);
    }
    assert(s.connections >= 5, "stats counts connections");
    assert(s.activeConnections === 0, "stats activeConnections returns to 0");
    assert(s.bytesClientToServer > 0 && s.bytesServerToClient > 0, "byte counters populated");
    assert(s.delayedChunks > 0, "delayedChunks counted");
    assert(s.droppedConnections >= 2, "droppedConnections counted for kill + drop");
    log(
      `PASS stats(): ${JSON.stringify(s)}`
    );
    log("SELF-TEST PASSED");
  } finally {
    if (proxy) await proxy.close();
    await echo.close();
  }
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  if (process.argv.includes("--self-test")) {
    runSelfTest()
      .then(() => {
        process.exitCode = 0;
      })
      .catch((err) => {
        console.error(`SELF-TEST FAILED: ${err && err.stack ? err.stack : err}`);
        process.exitCode = 1;
      });
  } else {
    console.error("Usage: node fault-proxy.mjs --self-test");
    process.exitCode = 2;
  }
}
