// A controlled test hub for reconnect, handoff, and process restart tests.
import {
  Array,
  Config,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  String as Str,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import assert from "node:assert/strict";
import { decode, encode, launchBrowser, listenLocal, poll } from "./harness.mjs";
import { html, shellRun } from "./shell-fixture.mjs";

const server = Data.taggedEnum();

const contextId = "default";

/** @template A, E, R
 * @param {Effect.Effect<A, E, R>} effect
 */
const until = (name, effect) => poll(effect, 10000, 25, name);

export const syncFixture = Effect.gen(function* () {
  const { run, check, binary } = yield* shellRun("sync reconnect", "squishy-sync-reconnect-");
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const connections = [];
  const hubId = SecureRandom.uuidV4Unsafe();
  const services = yield* Layer.build(Digest.layerWebCrypto);
  const digest = Context.get(services, Digest.Digest);
  const uploaded = new Map();
  const upload = { interrupt: false };
  /** @type {{ started: Deferred.Deferred<void>, resume: Deferred.Deferred<void> } | undefined} */
  let pauseMissing;

  const origin = yield* listenLocal(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      const { pathname } = new URL(request.url, "http://localhost");

      if (pathname === "/v1/blobs/missing") {
        const { hashes } = yield* request.json;

        if (pauseMissing !== undefined) {
          const { started, resume } = pauseMissing;
          pauseMissing = undefined;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
        }

        return HttpServerResponse.jsonUnsafe({
          missing: Array.filter(hashes, (hash) => !uploaded.has(hash)),
        });
      }

      if (request.method === "PUT" && Str.startsWith(pathname, "/v1/blobs/")) {
        const payload = yield* request.arrayBuffer;
        const bytes = new Uint8Array(payload);
        const hash = yield* digest.digestHex(Digest.sha256, bytes);
        assert.equal(pathname, "/v1/blobs/" + hash);

        if (upload.interrupt) {
          upload.interrupt = false;

          return HttpServerResponse.empty({ status: 503 });
        }

        uploaded.set(hash, bytes);

        return HttpServerResponse.empty({ status: 201 });
      }

      if (request.method === "GET" && Str.startsWith(pathname, "/v1/blobs/")) {
        const bytes = uploaded.get(Str.slice(pathname, "/v1/blobs/".length));

        return bytes === undefined
          ? HttpServerResponse.empty({ status: 404 })
          : HttpServerResponse.uint8Array(bytes);
      }

      if (pathname !== "/v1/sync") {
        return html("<!doctype html><title>Sync fixture</title>");
      }

      const socket = yield* request.upgrade;
      const pull = yield* Socket.readerString(socket);
      const writer = yield* socket.writer;
      const messages = [];
      connections.push({ writer, messages });

      return yield* pull.pipe(
        Effect.flatMap((frames) =>
          Effect.forEach(frames, (frame) => Effect.map(decode(frame), (m) => messages.push(m)), {
            concurrency: 1,
            discard: true,
          }),
        ),
        Effect.forever,
      );
    }).pipe(Effect.scoped),
  );

  let nextConnection = 0;

  const connect = () =>
    Effect.gen(function* () {
      const index = nextConnection++;

      const connected = yield* until(
        "connection " + index,
        Effect.sync(() => connections[index]),
      );

      /** @type {Socket.Writer} */
      const writer = connected.writer;
      const messages = connected.messages;
      const consumed = new Set();

      const send = (tag, fields) => Effect.flatMap(encode(server[tag](fields)), (text) => writer.write(text));

      const received = (tag, match = () => true) =>
        until(
          tag,
          Effect.sync(() => {
            const pending = Array.findFirst(
              messages,
              (m) => !consumed.has(m) && Predicate.isTagged(m, tag) && match(m),
            );

            if (Option.isSome(pending)) {
              consumed.add(pending.value);

              return pending.value;
            }
          }),
        );

      const hello = yield* received("Hello");
      const ack = (revision) => send("CookieDeltaApplied", { contextId, revision });
      const welcome = () => send("Welcome", { hubId, historyClearCutoff: true });

      const caughtUp = (cookieRev, storageRev = 0, indexedDbRev = 0) =>
        send("CaughtUp", { revisions: { [contextId]: { cookieRev, storageRev } }, indexedDbRev });

      const close = () => writer.write(new Socket.CloseEvent(1000));

      const reject = (operation, details = {}) =>
        send("SyncError", { message: "transient store failure", operation, status: 500, ...details });

      const originMessage = (tag) => received(tag, (m) => m.origin === origin);

      const grant = (storage) => send("OriginLeaseGranted", { contextId, origin, storage });

      const barrier = (requestId) =>
        Effect.gen(function* () {
          yield* send("CommandRequest", { requestId, method: "listTabs", params: {} });
          const response = yield* received("CommandResponse", (m) => m.requestId === requestId);
          assert.equal(response.ok, true);
        });

      return {
        hello,
        send,
        received,
        messages,
        ack,
        welcome,
        caughtUp,
        close,
        barrier,
        reject,
        originMessage,
        grant,
      };
    });

  const args = [
    "--headless=new",
    "--disable-gpu",
    "--disable-background-networking",
    "--malleable-device-id=reconnect-test",
    "--malleable-sync-url=" + origin,
  ];

  if ((yield* Config.String("SQUISHY_E2E_NO_SANDBOX").pipe(Config.withDefault(""))) === "1") {
    args.push("--no-sandbox");
  }

  const home = path.join(run, "restart");
  yield* fs.makeDirectory(home);
  const token = SecureRandom.uuidV4Unsafe();

  const start = (directory = home, credential = token) =>
    launchBrowser(binary, directory, args, {
      MALLEABLE_CONFIG: path.join(directory, "no-config.json"),
      MALLEABLE_SYNC_TOKEN: credential,
      HOME: directory,
    });

  const metadata = fs.readFileString(path.join(home, "profile/Default/malleable-sync-state.json"));

  /** @param {Effect.Success<ReturnType<typeof start>>} client */
  const stop = (client, stateFile = metadata, terminate = false) =>
    Effect.gen(function* () {
      if (terminate) {
        // Chromium handles SIGTERM as desktop session end. This skips
        // the normal profile shutdown and its deferred storage writes.
        yield* client.browser.kill();
      } else {
        yield* Effect.result(client.cdp.send("Browser.close"));
      }

      yield* client.browser.exitStatus.pipe(Effect.timeout(Duration.seconds(6)));

      return yield* stateFile;
    });

  const pauseUpload = Effect.gen(function* () {
    const started = yield* Deferred.make();
    const resume = yield* Deferred.make();
    pauseMissing = { started, resume };

    return {
      started: Deferred.await(started).pipe(Effect.timeout(Duration.seconds(10))),
      resume: Deferred.succeed(resume, undefined),
    };
  });

  /** @param {string} name */
  const profile = (name) =>
    Effect.gen(function* () {
      const directory = path.join(run, name);
      yield* fs.makeDirectory(directory);
      const cursor = fs.readFileString(path.join(directory, "profile/Default/malleable-sync-state.json"));

      return { directory, cursor };
    });

  /** @param {string} tab @param {string} name @param {Effect.Success<ReturnType<typeof start>>["cdp"]} connection */
  const writeDatabase = (tab, name, connection) =>
    Effect.gen(function* () {
      yield* connection.evaluate(
        tab,
        `new Promise((resolve, reject) => {
          const request = indexedDB.open(${yield* encode(name)}, 1);
          request.onupgradeneeded = () => request.result.createObjectStore("items").add("kept", 1);
          request.onsuccess = () => {
            request.result.close();
            resolve(true);
          };
          request.onerror = () => reject(request.error);
        })`,
      );
    });

  return {
    run,
    path,
    fs,
    check,
    token,
    hubId,
    origin,
    contextId,
    start,
    stop,
    connect,
    until,
    uploaded,
    upload,
    pauseUpload,
    metadata,
    writeDatabase,
    profile,
  };
});
