import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { createServer } from "node:http";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import {
  Config,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Stream,
  String as Str,
} from "effect";
import {
  HttpPlatform,
  HttpServer,
  HttpRouter,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { browserLayer, shellRoutes, type Settings } from "../shell.ts";
import { ShellAssets, ShellWorkspaceStore } from "../services.ts";
import { loadConfig, readSyncToken } from "./config.ts";
import { fileWorkspaceStore } from "./workspace-store.ts";

export { makeShell, type Environment } from "../shell.ts";

const missing = HttpServerResponse.empty({ status: 404 });

const dist = import.meta.dirname + "/../../dist";

/**
 * How long a browser may keep a file. Hashed bundles never change. Pages are revalidated on every
 * load, which their ETag turns into a `304` without a body while the build is unchanged.
 */
function cacheControl(path: string) {
  if (Str.startsWith("/assets/")(path)) {
    return "public, max-age=31536000, immutable";
  }

  if (/\.(?:webp|svg|png|jpg|woff2)$/.test(path)) {
    return "public, max-age=3600";
  }

  return "no-cache";
}

function reloadRoute(directory: string, shutdown: Deferred.Deferred<void>) {
  return HttpRouter.add(
    "GET",
    "/api/shell-reload",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const digest = yield* Digest.Digest;

      const version = fs.readFile(directory + "/index.html").pipe(
        Effect.flatMap((bytes) => digest.digest(Digest.sha256, bytes)),
        Effect.map(Hex.encode),
        Effect.option,
      );

      const options = {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache", connection: "keep-alive" },
      };

      const built = yield* fs.exists(directory).pipe(Effect.orDie);

      if (!built) {
        return HttpServerResponse.text("event: version\ndata: missing\n\n", options);
      }

      const ready = yield* Deferred.make<void>();

      const changes = fs.watch(directory, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
        Stream.filter((event) => event.path === "index.html"),
        Stream.debounce("300 millis"),
        Stream.mapEffect(() => version),
        Stream.filter(Option.isSome),
        Stream.map((item) => item.value),
      );

      const initial = Deferred.await(ready).pipe(
        Effect.andThen(version),
        Effect.map(Option.getOrElse(() => "missing")),
      );

      const events = Stream.fromEffect(initial).pipe(
        Stream.merge(changes),
        Stream.changes,
        Stream.map((hash) => "event: version\ndata: " + hash + "\n\n"),
        Stream.merge(
          Stream.tick("15 seconds").pipe(
            Stream.drop(1),
            Stream.map(() => ": keepalive\n\n"),
          ),
        ),
        Stream.interruptWhen(Deferred.await(shutdown)),
        Stream.encodeText,
      );

      return HttpServerResponse.stream(events, options);
    }),
  );
}

const assets = (dist: string) =>
  Layer.unwrap(
    Effect.map(HttpPlatform.HttpPlatform, (platform) => {
      const file = (request: HttpServerRequest.HttpServerRequest, path: string) =>
        platform.fileResponse(dist + path).pipe(
          Effect.map((response) => {
            const headers = { "cache-control": cacheControl(path), etag: response.headers["etag"] ?? "" };
            const fresh = headers.etag !== "" && request.headers["if-none-match"] === headers.etag;

            return fresh
              ? HttpServerResponse.empty({ status: 304, headers })
              : HttpServerResponse.setHeaders(response, headers);
          }),
          Effect.catch((error) => Effect.as(Effect.logDebug("Asset unavailable", error._tag), missing)),
        );

      return Layer.succeed(ShellAssets, {
        fetch: (request) => {
          const path = new URL(request.url, "http://localhost").pathname;

          if (!/^\/(?:assets\/)?[\w.-]*$/.test(path)) {
            return Effect.succeed(missing);
          }

          return file(request, path === "/" ? "/index.html" : path);
        },
      });
    }),
  );

export interface ServerSettings extends Settings {
  /** Keeps the workspace in `preferences.json` here. Without it the workspace lasts as long as the server. */
  readonly SHELL_DATA_DIR?: string;
}

export const serve = Effect.fn("Shell.serve")(function* (
  settings: ServerSettings,
  port: number,
  directory: string = dist,
) {
  const data = settings.SHELL_DATA_DIR;
  const stored = data !== undefined && data !== "";

  const shutdown = yield* Deferred.make<void>();

  const routes = Layer.merge(shellRoutes, reloadRoute(directory, shutdown)).pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        browserLayer(settings),
        Digest.layerWebCrypto,
        assets(directory),
        stored ? fileWorkspaceStore(data) : ShellWorkspaceStore.layer,
      ),
    ),
  );

  const services = yield* HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port })),
    Layer.build,
  );

  yield* Effect.addFinalizer(() => Deferred.succeed(shutdown, undefined));
  const server = Context.get(services, HttpServer.HttpServer);

  return { url: new URL(HttpServer.formatAddress(server.address)) };
});

export const resolveShellPort = (path?: string) =>
  Config.Port("PORT").pipe(
    Config.option,
    Effect.map((port) => Option.getOrElse(port, () => loadConfig(path).shellPort)),
  );

export const resolveBrowserSettings = (path?: string) =>
  Effect.gen(function* () {
    const url = yield* Config.String("MALLEABLE_BROWSER_URL").pipe(Config.withDefault(""));

    const token = yield* Config.Redacted("MALLEABLE_BROWSER_TOKEN").pipe(
      Config.withDefault(Redacted.make("")),
    );

    if (url !== "" || Redacted.value(token) !== "") {
      return { MALLEABLE_BROWSER_URL: url, MALLEABLE_BROWSER_TOKEN: Redacted.value(token) };
    }

    return yield* Effect.try({
      try: (): Settings => {
        const config = loadConfig(path);
        const secret = readSyncToken(config, path);

        if (config.syncUrl === undefined || secret === undefined) {
          return {};
        }

        const base = new URL(config.syncUrl);
        base.protocol = base.protocol === "wss:" || base.protocol === "https:" ? "https:" : "http:";

        return {
          MALLEABLE_BROWSER_URL: base.origin + Str.replace(base.pathname, /\/v1\/sync\/?$/, ""),
          MALLEABLE_BROWSER_TOKEN: secret,
        };
      },
      catch: () => "Browser settings unavailable",
    }).pipe(Effect.orElseSucceed(() => ({})));
  });

if (import.meta.main) {
  const program = Effect.gen(function* () {
    const port = yield* resolveShellPort();
    const SHELL_DATA_DIR = yield* Config.String("SHELL_DATA_DIR").pipe(Config.withDefault(""));

    const server = yield* serve(
      {
        ...(yield* resolveBrowserSettings()),
        SHELL_DATA_DIR,
      },
      port,
    );

    yield* Effect.logInfo("Squishy Browser listening on " + server.url.href);

    return yield* Effect.never;
  });

  program.pipe(Effect.scoped, NodeRuntime.runMain);
}
