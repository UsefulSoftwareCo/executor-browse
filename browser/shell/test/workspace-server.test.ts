import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Path, Schema, Scope, String as Str } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { serve, type ServerSettings } from "../src/node/server.ts";
import { defaults, WorkspaceSaved, WorkspaceSnapshot } from "../src/workspace.ts";

const snapshot = WorkspaceSnapshot.make({
  ...defaults,
  theme: "dark",
  sidebarWidth: 300,
  spaces: [{ id: "research", label: "Research Lab", color: "#ff3366" }],
  updatedAt: 1,
});

const json = Schema.fromJsonString(WorkspaceSnapshot);

const encode = Schema.encodeEffect(json);

const decodeLoaded = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(WorkspaceSnapshot)));

const decodeSaved = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceSaved));

/** Starts the shell server in its own scope, so a test can stop it and start another on the same data. */
const start = (settings: ServerSettings) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shell = yield* serve(settings, 0).pipe(Scope.provide(scope));
    const url = (path: string) => new URL(path, shell.url);

    const send = (request: HttpClientRequest.HttpClientRequest) =>
      HttpClient.execute(request).pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body) => ({ status: response.status, body })),
        ),
      );

    return {
      get: (headers: Record<string, string> = {}) =>
        send(HttpClientRequest.get(url("/api/workspace"), { headers })),
      put: (body: string, headers: Record<string, string> = {}) =>
        send(
          HttpClientRequest.put(url("/api/workspace"), { headers }).pipe(
            HttpClientRequest.bodyText(body, "application/json"),
          ),
        ),
      stop: Scope.close(scope, Exit.void),
    };
  });

it.live("PUT /api/workspace persists atomically to SHELL_DATA_DIR and survives a server restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const dir = path.join(root, "state");
    const file = path.join(dir, "preferences.json");
    const body = yield* encode(snapshot);

    const first = yield* start({ SHELL_DATA_DIR: dir });
    const empty = yield* first.get();
    expect(empty).toEqual({ status: 200, body: "null" });
    const created = yield* fs.exists(dir);
    expect(created).toBe(false);

    const saved = yield* first.put(body);
    expect(saved.status).toBe(200);
    const { ok, updatedAt } = yield* decodeSaved(saved.body);
    expect(ok).toBe(true);
    expect(updatedAt).toBeGreaterThan(snapshot.updatedAt);

    // The atomic write leaves only the finished file, readable by its owner alone.
    const entries = yield* fs.readDirectory(dir);
    expect(entries).toEqual(["preferences.json"]);
    const info = yield* fs.stat(file);
    expect((info.mode & 0o777).toString(8)).toBe("600");
    const text = yield* fs.readFileString(file);
    const stored = yield* Schema.decodeEffect(json)(text);
    expect(stored).toEqual({ ...snapshot, updatedAt });

    // Malformed, invalid and cross-origin writes are refused and leave the file alone.
    const refused = yield* Effect.forEach(
      [
        first.put("{not json"),
        first.put(Str.replace(body, '"theme":"dark"', '"theme":"invalid"')),
        first.put('{"version":1}'),
        first.put(body, { origin: "https://evil.example" }),
        first.put(body, { "sec-fetch-site": "cross-site" }),
        first.get({ origin: "https://evil.example" }),
      ],
      (request) => Effect.map(request, (response) => response.status),
      { concurrency: 1 },
    );

    expect(refused).toEqual([400, 400, 400, 403, 403, 403]);
    const after = yield* fs.readFileString(file);
    expect(after).toBe(text);
    const remaining = yield* fs.readDirectory(dir);
    expect(remaining).toEqual(["preferences.json"]);

    yield* first.stop;

    const second = yield* start({ SHELL_DATA_DIR: dir });
    const restored = yield* second.get({ "sec-fetch-site": "same-origin" });
    expect(restored.status).toBe(200);
    const loaded = yield* decodeLoaded(restored.body);
    expect(loaded).toEqual({ ...snapshot, updatedAt });
    yield* second.stop;
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeServices.layer])),
);

it.live("without SHELL_DATA_DIR the workspace lasts as long as the server", () =>
  Effect.gen(function* () {
    const body = yield* encode(snapshot);
    const first = yield* start({});
    const saved = yield* first.put(body);
    expect(saved.status).toBe(200);
    const response = yield* first.get();
    const loaded = yield* decodeLoaded(response.body);
    expect(loaded).toMatchObject({ theme: "dark", sidebarWidth: 300, spaces: snapshot.spaces });
    yield* first.stop;

    const second = yield* start({});
    const empty = yield* second.get();
    expect(empty).toEqual({ status: 200, body: "null" });
    yield* second.stop;
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeServices.layer])),
);

it.live("serves only preferences.json and reports a corrupt file instead of replacing it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const file = path.join(dir, "preferences.json");
    const stray = path.join(dir, "workspace.json");
    const other = '{"spaces":[{"id":"stray","label":"Stray"}],"updatedAt":3}';

    // Other files in the data directory are never read or rewritten.
    yield* fs.writeFileString(stray, other);
    const server = yield* start({ SHELL_DATA_DIR: dir });
    const empty = yield* server.get();
    expect(empty).toEqual({ status: 200, body: "null" });

    const body = yield* encode(snapshot);
    const saved = yield* server.put(body);
    expect(saved.status).toBe(200);
    const { updatedAt } = yield* decodeSaved(saved.body);
    const loaded = yield* decodeLoaded((yield* server.get()).body);
    expect(loaded).toEqual({ ...snapshot, updatedAt });
    const untouched = yield* fs.readFileString(stray);
    expect(untouched).toBe(other);

    yield* fs.writeFileString(file, "corrupt");
    const failed = yield* server.get();
    expect(failed.status).toBe(500);
    const kept = yield* fs.readFileString(file);
    expect(kept).toBe("corrupt");
    yield* server.stop;
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeServices.layer])),
);
