import { NodeHttpServer, NodeRuntime, NodeServices, NodeWS } from "@effect/platform-node";
import {
  Clock,
  Context,
  Config,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient, HttpServer } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Socket } from "effect/socket";
import { format } from "node:util";

export const HarnessError = Schema.TaggedStruct("HarnessError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
});

export const browserBinary = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* Config.String("CHROME").pipe(Config.withDefault(""));

  if (binary === "" || !(yield* fs.exists(binary))) {
    return yield* Effect.fail(HarnessError.make({ message: "set CHROME to a built chrome: " + binary }));
  }

  return binary;
});

const wireJson = Schema.fromJsonString(Schema.Unknown);

export const encode = Schema.encodeEffect(wireJson);

export const decode = Schema.decodeUnknownEffect(wireJson);

export const report = (...values) => process.stdout.write(format(...values) + "\n");

export const runHarness = (program) =>
  program.pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, FetchHttpClient.layer, NodeWS.layerWebSocketConstructor]),
    NodeRuntime.runMain,
  );

/**
 * @template E, R
 * @param {Effect.Effect<import("effect/http/HttpServerResponse").HttpServerResponse, E, R>} app
 */
export const listenLocal = (app) =>
  Effect.gen(function* () {
    const services = yield* NodeHttpServer.layerTest.pipe(Layer.fresh, Layer.build);
    const server = Context.get(services, HttpServer.HttpServer);
    yield* server.serve(Effect.interruptible(app));

    return HttpServer.formatAddress(server.address);
  });

export const sleep = (ms) => Effect.sleep(Duration.millis(ms));

// Readiness probes can fail while a page reloads or a profile file is being written.
// The shell tests record a failed check on timeout. The bundled tests fail immediately.
/**
 * @template A, E, R
 * @param {Effect.Effect<A, E, R>} probe
 * @param {number} ms
 * @param {number} every
 * @param {string} [name]
 */
export const poll = (probe, ms, every, name) =>
  Effect.gen(function* () {
    const end = (yield* Clock.currentTimeMillis) + ms;
    let last;

    while ((yield* Clock.currentTimeMillis) < end) {
      const result = yield* Effect.result(probe);

      if (Result.isFailure(result)) {
        last = result.failure;
      } else if (
        name === undefined
          ? Boolean(result.success)
          : result.success !== undefined && result.success !== null && result.success !== false
      ) {
        return result.success;
      }

      yield* sleep(every);
    }

    if (name !== undefined) {
      return yield* Effect.fail(HarnessError.make({ message: "Timeout waiting for " + name, cause: last }));
    }

    return null;
  });

const connect = (port) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.get(`http://127.0.0.1:${port}/json/version`);
    const { webSocketDebuggerUrl } = yield* response.json;
    const socket = yield* Socket.makeWebSocket(webSocketDebuggerUrl);
    const pull = yield* Socket.readerString(socket);
    const writer = yield* socket.writer;
    const pending = new Map();
    let id = 0;

    // CDP sends events and replies for all flattened sessions over the same socket.
    const receive = Effect.flatMap(pull, (frames) =>
      Effect.forEach(
        frames,
        (frame) =>
          Effect.gen(function* () {
            const message = yield* decode(frame);
            const reply = pending.get(message.id);

            if (reply !== undefined) {
              yield* message.error === undefined
                ? Deferred.succeed(reply, message.result)
                : Deferred.fail(reply, HarnessError.make({ message: message.error.message }));
            }
          }),
        { concurrency: 1, discard: true },
      ),
    );

    const reader = yield* receive.pipe(Effect.forever, Effect.forkScoped);

    const send = (method, params = {}, sessionId, timeoutMs = 20000) =>
      Effect.gen(function* () {
        const requestId = ++id;
        const frame = yield* encode({ id: requestId, method, params, sessionId });
        const reply = yield* Deferred.make();
        pending.set(requestId, reply);

        return yield* writer.write(frame).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.raceFirst(Fiber.join(reader)),
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () => Effect.fail(HarnessError.make({ message: method + " timed out" })),
          }),
          Effect.ensuring(Effect.sync(() => pending.delete(requestId))),
        );
      });

    const targets = () => Effect.map(send("Target.getTargets"), (r) => r.targetInfos);

    const attach = (targetId) =>
      Effect.map(send("Target.attachToTarget", { targetId, flatten: true }), (r) => r.sessionId);

    const evaluate = (sessionId, expression) =>
      Effect.gen(function* () {
        const r = yield* send(
          "Runtime.evaluate",
          { expression, awaitPromise: true, returnByValue: true },
          sessionId,
        );

        if (r.exceptionDetails !== undefined) {
          return yield* Effect.fail(
            HarnessError.make({
              message: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text,
            }),
          );
        }

        return r.result.value;
      });

    return { send, targets, attach, evaluate };
  });

export const launchBrowser = (binary, run, args, env, waitMs = 20000) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const profile = path.join(run, "profile");
    const portFile = path.join(profile, "DevToolsActivePort");
    const logFile = path.join(run, "chrome.log");
    const log = yield* fs.open(logFile, { flag: "a" });

    yield* fs.remove(portFile, { force: true });

    const browser = yield* spawner.spawn(
      ChildProcess.make(
        binary,
        [
          "--no-first-run",
          "--no-default-browser-check",
          "--enable-logging=stderr",
          "--password-store=basic",
          "--remote-debugging-port=0",
          "--user-data-dir=" + profile,
          ...args,
          "about:blank",
        ],
        { env, extendEnv: true, stdin: "ignore", forceKillAfter: Duration.seconds(4) },
      ),
    );

    const logWriter = yield* browser.all.pipe(
      Stream.runForEach((bytes) => log.writeAll(bytes)),
      Effect.forkScoped,
    );

    const readPort = Effect.map(fs.readFileString(portFile), (text) => {
      const port = Number.parseInt(text, 10);

      return port > 0 ? port : undefined;
    });

    const port = yield* poll(readPort, waitMs, 80, "browser DevToolsActivePort; see " + logFile);
    const cdp = yield* connect(port);

    return { browser, cdp, logFile, logWriter };
  });
