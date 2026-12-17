import { NodeHttpServer, NodeServices } from "@effect/platform-node";

import {
  ConfigProvider,
  FileSystem,
  Context,
  Effect,
  Exit,
  Layer,
  Scope,
  Stream,
  Option,
  String as Str,
} from "effect";
import { SecureRandom } from "effect/crypto";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse as Reply,
} from "effect/http";
import { expect, it } from "@effect/vitest";
import { makeShell, resolveBrowserSettings, resolveShellPort, serve } from "../src/node/server.ts";

it.live("Node revalidates the browser shell and serves a single entry for both layers", () =>
  Effect.gen(function* () {
    const token = SecureRandom.uuidV4Unsafe();
    const shell = yield* serve({ MALLEABLE_BROWSER_TOKEN: token }, 0);

    const get = (path: string, init?: { headers?: Record<string, string> }) => {
      const url = new URL(path, shell.url);

      return HttpClient.execute(HttpClientRequest.get(url, { headers: init?.headers }));
    };

    const health = yield* (yield* get("/healthz")).json;

    expect(health).toEqual({ ok: true });
    const document = yield* get("/");
    // Pages revalidate on every load and come back as a bodiless 304 while the build is the same.
    expect(document.headers["cache-control"]).toBe("no-cache");
    const etag = document.headers["etag"] ?? "";
    expect(etag).not.toBe("");
    const index = yield* document.text;
    const revalidated = yield* get("/", { headers: { "if-none-match": etag } });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers["etag"]).toBe(etag);
    const revalidatedBody = yield* revalidated.text;
    expect(revalidatedBody).toBe("");
    expect((yield* get("/", { headers: { "if-none-match": '"stale"' } })).status).toBe(200);
    const script = Option.getOrThrow(Str.match(index, /src="(\.\/assets\/[^"]+\.js)"/))[1];
    expect(script).toBeDefined();
    const bundle = yield* get(script);
    expect(bundle.headers["content-type"]).toContain("javascript");
    expect(bundle.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    const source = yield* bundle.text;
    expect(source.length).toBeGreaterThan(1000);
    expect(index + source).not.toContain(token);
    expect(source).not.toContain("MALLEABLE_BROWSER_TOKEN");

    yield* Effect.forEach(
      Str.matchAll(index, /href="(\.\/assets\/[^"]+)"/g),
      Effect.fnUntraced(function* ([, path]) {
        const asset = yield* get(path);
        expect(asset.status).toBe(200);
        const assetText = yield* asset.text;
        expect(assetText).not.toContain(token);
      }),
      { concurrency: 2 },
    );

    const overlay = yield* get("/?layer=overlay");
    expect(overlay.status).toBe(200);
    expect(overlay.headers["cache-control"]).toBe("no-cache");
    const html = yield* overlay.text;
    expect(html).toBe(index);

    yield* Effect.forEach(
      [
        "/chrome/titlebar",
        "/chrome/window",
        "/api/base/v1/machines",
        "/api/host/apps",
        "/api/inventory",
        "/lake.webp",
      ],
      (path) => Effect.map(get(path), (response) => expect(response.status).toBe(404)),
      { concurrency: 2, discard: true },
    );
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeHttpServer.layerHttpServices])),
);

it.effect("a Worker can supply its own asset binding with no base configured", () =>
  Effect.gen(function* () {
    const fetched: string[] = [];

    const shell = makeShell({
      ASSETS: {
        fetch: (request) => {
          fetched.push(request.url);

          return Promise.resolve(new Response("asset"));
        },
      },
    });

    yield* Effect.addFinalizer(() => Effect.promise(shell.dispose));

    const get = (path: string) =>
      Effect.promise(() => shell.fetch(new Request("https://browser.example" + path)));

    const asset = yield* get("/");
    const text = yield* Effect.promise(() => asset.text());
    expect(text).toBe("asset");
    expect(fetched).toEqual(["https://browser.example/"]);
  }),
);

it.live("shell port honors PORT before the config file and defaults to 7535", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = (yield* fs.makeTempDirectoryScoped()) + "/config.json";

    const port = (env: Record<string, string>) =>
      resolveShellPort(path).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
      );

    const defaultPort = yield* port({});
    expect(defaultPort).toBe(7535);
    yield* fs.writeFileString(path, '{"shellPort":8543}');
    const configured = yield* port({});
    const override = yield* port({ PORT: "9321" });
    expect(configured).toBe(8543);
    expect(override).toBe(9321);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("derives the browser hub from sync settings and honors explicit browser credentials", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = dir + "/config.json";
    const token = SecureRandom.uuidV4Unsafe();

    const settings = (env: Record<string, string>) =>
      resolveBrowserSettings(path).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord(env)),
      );

    yield* fs.writeFileString(path, '{"syncUrl":"wss://hub.example/path/v1/sync","syncTokenFile":"token"}');
    const missing = yield* settings({});

    expect(missing).toEqual({});
    yield* fs.writeFileString(dir + "/token", token, { mode: 0o600 });
    const derived = yield* settings({});
    const explicit = { MALLEABLE_BROWSER_URL: "http://localhost:1234", MALLEABLE_BROWSER_TOKEN: "override" };
    const override = yield* settings(explicit);

    expect(derived).toEqual({
      MALLEABLE_BROWSER_URL: "https://hub.example/path",
      MALLEABLE_BROWSER_TOKEN: token,
    });
    expect(override).toEqual(explicit);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("the same-origin spaces proxy forwards only metadata with server credentials", () =>
  Effect.gen(function* () {
    const token = SecureRandom.uuidV4Unsafe();
    const space = { id: SecureRandom.uuidV4Unsafe(), label: "Home", color: "#abc" };
    const services = yield* Layer.build(NodeHttpServer.layerTest);
    const hub = Context.get(services, HttpServer.HttpServer);
    const calls: string[] = [];
    const uploads: unknown[] = [];

    yield* hub.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        calls.push(request.method + " " + request.url);

        if (request.headers.authorization !== "Bearer " + token) {
          return Reply.empty({ status: 401 });
        }

        if (request.method === "PUT") {
          const body = yield* request.json;

          uploads.push(body);

          return Reply.jsonUnsafe(space);
        }

        return Reply.jsonUnsafe({ contexts: [{ ...space, agentFetchAllowed: true, createdAt: 42 }] });
      }).pipe(Effect.orDie),
    );

    const shell = yield* serve(
      { MALLEABLE_BROWSER_URL: HttpServer.formatAddress(hub.address), MALLEABLE_BROWSER_TOKEN: token },
      0,
    );

    const url = new URL("/api/spaces", shell.url);
    const listed = yield* HttpClient.get(url).pipe(Effect.flatMap((reply) => reply.json));

    const uploaded = yield* HttpClientRequest.put(url).pipe(
      HttpClientRequest.bodyJsonUnsafe(space),
      HttpClient.execute,
      Effect.flatMap((reply) => reply.json),
    );

    const forbidden = yield* HttpClient.get(url, { headers: { origin: "https://other.example" } });

    expect(listed).toEqual([space]);
    expect(uploaded).toEqual(space);
    expect(uploads).toEqual([{ label: space.label, color: space.color }]);
    expect(forbidden.status).toBe(403);
    expect(calls).toEqual(["GET /v1/contexts", "PUT /v1/contexts/" + space.id]);
  }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
);

it.live("shell reload watches the index through replacement and ends on disconnect or server shutdown", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const index = directory + "/index.html";
    yield* fs.writeFileString(index, "one");
    const lifetime = yield* Effect.scope;
    const scope = yield* Scope.fork(lifetime);
    const { url } = yield* serve({}, 0, directory).pipe(Scope.provide(scope));
    const connect = HttpClient.get(new URL("/api/shell-reload", url));
    const response = yield* connect;
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.headers["cache-control"]).toBe("no-cache");
    expect(response.headers["connection"]).toBe("keep-alive");

    const versions = yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter(Str.startsWith("data: ")),
      Stream.take(2),
      Stream.tap((line) =>
        line === "data: 7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed"
          ? Effect.gen(function* () {
              yield* fs.writeFileString(index, "one");
              yield* fs.writeFileString(index + ".next", "two");
              yield* fs.rename(index + ".next", index);
            })
          : Effect.void,
      ),
      Stream.runCollect,
      Effect.timeout("5 seconds"),
    );

    expect(versions).toEqual([
      "data: 7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed",
      "data: 3fc4ccfe745870e2c0d99f71f30ff0656c8dedd41cc1d7d3d376b0dbe685e2f3",
    ]);
    yield* fs.remove(index);
    const reconnected = yield* connect;
    yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("3 seconds"));
    const body = yield* reconnected.text;
    expect(body).toBe("event: version\ndata: missing\n\n");
  }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
);
