import {
  Array,
  Clock,
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Stream,
  String as Str,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { browserBinary, encode, HarnessError, launchBrowser, listenLocal, poll, report } from "./harness.mjs";

export const log = (...values) =>
  report(Str.slice(DateTime.formatIso(DateTime.nowUnsafe()), 11, 23), ...values);

/** @template A, E, R
 * @param {Effect.Effect<A, E, R>} probe
 */
export const until = (probe, ms = 10000, every = 100) => poll(probe, ms, every);

export const shellRun = (name, prefix) =>
  Effect.gen(function* () {
    const keep = yield* Config.String("KEEP_RUN").pipe(Config.withDefault(""));
    const fs = yield* FileSystem.FileSystem;
    const run = yield* fs.makeTempDirectory({ prefix });
    const results = [];

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const failed = Array.filter(results, (r) => r.ok === false);
        log(`${name}: ${results.length - failed.length}/${results.length} passed`);

        for (const f of failed) {
          log("  failed:", f.name);
        }

        if (keep !== "") {
          log("kept", run);
        } else {
          yield* fs.remove(run, { recursive: true, force: true }).pipe(Effect.orDie);
        }

        if (failed.length > 0) {
          return yield* Effect.die(HarnessError.make({ message: name + " failed" }));
        }
      }),
    );

    const check = (label, ok, detail) =>
      Effect.gen(function* () {
        const passed = Boolean(ok);
        results.push({ name: label, ok: passed });
        const text = detail === undefined ? "" : yield* encode(detail);
        log(passed ? "PASS" : "FAIL", label, Str.slice(text, 0, 600));
      });

    return { run, check, binary: yield* browserBinary };
  });

export const html = (body) =>
  HttpServerResponse.text(body, {
    contentType: "text/html",
    headers: { "cache-control": "no-store" },
  });

const display = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const xvfb = yield* spawner.spawn(
    ChildProcess.make("Xvfb", ["-displayfd", "1", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: Duration.seconds(4),
    }),
  );

  const line = yield* xvfb.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.timeout(Duration.seconds(10)),
  );

  if (Option.isNone(line)) {
    return yield* Effect.fail(HarnessError.make({ message: "Xvfb did not provide a display" }));
  }

  return ":" + Str.trim(line.value);
});

export const execute = (program, args, env, input) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const child = yield* spawner.spawn(
      ChildProcess.make(program, args, {
        env,
        extendEnv: true,
        stdin: input === undefined ? "ignore" : Stream.make(Buffer.from(input)),
        stderr: "inherit",
        forceKillAfter: Duration.seconds(4),
      }),
    );

    const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    const code = yield* child.exitCode;

    if (code !== 0) {
      return yield* Effect.fail(HarnessError.make({ message: program + " exited with " + code }));
    }

    return Str.trim(output);
  }).pipe(Effect.scoped);

export const x11Shell = (binary, run, page, download) =>
  Effect.gen(function* () {
    const events = [];
    const path = yield* Path.Path;

    const SHELL = yield* listenLocal(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(req.url, "http://x");

        if (req.method === "POST") {
          const event = yield* req.json;
          events.push({
            role: event.role,
            type: event.type,
            href: event.href,
            x: event.x,
            y: event.y,
            at: yield* Clock.currentTimeMillis,
          });

          return HttpServerResponse.text("ok");
        }

        if (download !== undefined && Str.startsWith(url.pathname, "/dl/")) {
          return download(req, url);
        }

        if (url.pathname === "/tab") {
          return html(page("tab"));
        }

        return html(page(url.searchParams.get("layer") === "overlay" ? "overlay" : "base"));
      }),
    );

    const DISPLAY = yield* display;
    log("Xvfb", DISPLAY, "shell", SHELL);

    // Packaged builds also acquire an installation lock and start a local
    // MCP listener. Each test window needs to own both, even on the same X11 host.
    const fs = yield* FileSystem.FileSystem;
    const data = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "sq-x11-" });
    const endpoint = yield* html("").pipe(Effect.succeed, listenLocal, Effect.scoped);
    const { port } = new URL(endpoint);

    const { cdp } = yield* launchBrowser(
      binary,
      run,
      [
        "--ozone-platform=x11",
        "--no-sandbox",
        "--window-position=100,60",
        "--window-size=1000,700",
        `--malleable-shell=${SHELL}`,
      ],
      {
        DISPLAY,
        XDG_DATA_HOME: data,
        BROWSER_DATA_DIR: "",
        BROWSER_ENCRYPTION_KEY: "",
        MALLEABLE_CONFIG: path.join(run, "none.json"),
        SQUISHY_MCP_PORT: port,
      },
    );

    const attachWhere = (pred) =>
      Effect.gen(function* () {
        const t = yield* until(Effect.map(cdp.targets(), (targets) => targets.find(pred)));

        if (t === null) {
          return yield* Effect.fail(HarnessError.make({ message: "no target" }));
        }

        return yield* cdp.attach(t.targetId);
      });

    const ready = (role) => Array.some(events, (event) => event.role === role && event.type === "ready");

    yield* until(
      Effect.sync(() => ready("base") && ready("overlay")),
      20000,
    );

    const base = yield* attachWhere(
      (t) => t.url.startsWith(SHELL + "/?") && t.url.includes("layer=overlay") === false,
    );

    const call = (session, method, params = {}) =>
      Effect.gen(function* () {
        return yield* cdp.evaluate(
          session,
          `window.__malleableShell.invoke(${yield* encode(method)}, ${yield* encode(params)}).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: e.message }))`,
        );
      });

    const invoke = (method, params) => call(base, method, params);
    const state = () => Effect.map(invoke("debug.state"), (result) => result.r);

    return { events, SHELL, DISPLAY, attachWhere, base, call, invoke, state, ...cdp };
  });
