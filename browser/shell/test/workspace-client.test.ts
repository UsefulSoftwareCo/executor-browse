// @vitest-environment happy-dom
// @vitest-environment-options {"url": "http://shell.test/"}
import { Shell } from "@squishy/shell";
import { TestHost } from "effect/ui/testing";
import { TestHtmlHost, TestGlobalEvents } from "effect/ui/html/testing";
import { ShellApp } from "../src/app.ts";
import { Bus } from "../src/bus.ts";
import { Msg } from "../src/model.ts";
import { SpaceChange } from "../src/panel-message.ts";
import { memoryBus, recordingBridge } from "./support.ts";
import { expect, it } from "@effect/vitest";
import { Array, Effect, Layer, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkspaceClient, workspaceLayer, workspaceStorageKey } from "../src/persist.ts";
import { defaults, WorkspaceSnapshot } from "../src/workspace.ts";

const snapshot = (updatedAt: number): WorkspaceSnapshot => ({ ...defaults, updatedAt });

const encode = Schema.encodeEffect(Schema.fromJsonString(WorkspaceSnapshot));

/** A shell server reachable through `fetch` that answers `GET /api/workspace` with `body`, or is down. */
function fakeServer(body: Option.Option<string>, native = false) {
  const requests: string[] = [];
  const uploads: Promise<unknown>[] = [];

  const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request.method + " " + new URL(request.url).pathname);

    if (request.method === "PUT" && new URL(request.url).pathname === "/api/spaces") {
      uploads.push(request.json());

      return Promise.resolve(Response.json(personal));
    }

    return Option.match(body, {
      onNone: () => Promise.reject(new TypeError("Failed to fetch")),
      onSome: (text) =>
        Promise.resolve(
          request.method === "PUT"
            ? Response.json({ ok: true, updatedAt: 99 })
            : new Response(text, { headers: { "content-type": "application/json" } }),
        ),
    });
  };

  const layer = WorkspaceClient.forHost(native).pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );

  return { requests, layer, uploads };
}

const load = (body: Option.Option<string>) =>
  WorkspaceClient.use((client) => client.load).pipe(Effect.provide(fakeServer(body).layer));

it.effect("with the server down the workspace is kept in and loaded from localStorage", () =>
  Effect.gen(function* () {
    localStorage.clear();
    const server = fakeServer(Option.none());
    const saved = snapshot(5);
    const stored = yield* encode(saved);

    yield* Effect.gen(function* () {
      const client = yield* WorkspaceClient;
      const nothing = yield* client.load;
      expect(nothing).toEqual(Option.none());
      yield* client.save(saved);
      expect(localStorage.getItem(workspaceStorageKey)).toBe(stored);
      const loaded = yield* client.load;
      expect(loaded).toEqual(Option.some(saved));
    }).pipe(Effect.provide(server.layer));

    expect(server.requests).toEqual(["GET /api/workspace", "PUT /api/workspace", "GET /api/workspace"]);
  }),
);

it.effect("the newer of the server's and the browser's workspace wins", () =>
  Effect.gen(function* () {
    const browser = yield* encode(snapshot(10));
    const newerServer = yield* encode(snapshot(20));
    const olderServer = yield* encode(snapshot(3));
    localStorage.clear();
    localStorage.setItem(workspaceStorageKey, browser);

    const newer = yield* load(Option.some(newerServer));
    expect(newer).toEqual(Option.some(snapshot(20)));
    expect(localStorage.getItem(workspaceStorageKey)).toBe(newerServer);
    localStorage.setItem(workspaceStorageKey, browser);
    const older = yield* load(Option.some(olderServer));
    expect(older).toEqual(Option.some(snapshot(10)));

    // A corrupt browser copy is ignored rather than breaking the shell's start.
    localStorage.setItem(workspaceStorageKey, "{corrupt");
    const fallback = yield* load(Option.some("null"));
    expect(fallback).toEqual(Option.none());
  }),
);

const work = { id: "f9a7c8ea-437c-41c9-9ad5-e6326e30d57f", label: "Work", color: "#123" };

const personal = { id: "be493e16-df1d-49cd-9916-dedc07ab1282", label: "Personal", color: "#456" };

it.effect("merges hub metadata by UUID, adds remote spaces and uploads only local spaces", () =>
  Effect.gen(function* () {
    const server = fakeServer(
      Option.some(
        '[{"id":"default","label":"Home","color":"red"},{"id":"f9a7c8ea-437c-41c9-9ad5-e6326e30d57f","label":"Work","color":"#123"}]',
      ),
    );

    const merged = yield* WorkspaceClient.use((client) =>
      client.syncSpaces([{ ...work, label: "Old", color: "blue" }, personal], false),
    ).pipe(Effect.provide(server.layer));

    expect(merged).toEqual([work, personal, { id: "default", label: "Home", color: "red" }]);
    expect(server.requests).toEqual(["GET /api/spaces", "PUT /api/spaces"]);

    const sent = yield* Effect.forEach(server.uploads, (upload) => Effect.promise(() => upload), {
      concurrency: 1,
    });

    expect(sent).toEqual([personal]);
  }),
);

it.effect("a fresh workspace reuses the hub's starter UUID", () =>
  Effect.gen(function* () {
    const server = fakeServer(
      Option.some('[{"id":"f9a7c8ea-437c-41c9-9ad5-e6326e30d57f","label":"Work","color":"#123"}]'),
    );

    const merged = yield* WorkspaceClient.use((client) =>
      client.syncSpaces([{ ...personal, label: "Work" }], true),
    ).pipe(Effect.provide(server.layer));

    expect(merged).toEqual([work]);
    expect(server.requests).toEqual(["GET /api/spaces"]);
  }),
);

it.effect("keeps the local workspace when disabled or offline without attempting any writes", () =>
  Effect.forEach(
    [Option.none<string>(), Option.some("null")],
    (body) =>
      Effect.gen(function* () {
        const server = fakeServer(body);

        const spaces = yield* WorkspaceClient.use((client) => client.syncSpaces([work], false)).pipe(
          Effect.provide(server.layer),
        );

        expect(spaces).toEqual([work]);
        expect(server.requests).toEqual(["GET /api/spaces"]);
      }),
    { concurrency: 1 },
  ),
);

it.effect("local Space edits survive a hub refresh without deleting the remote context", () =>
  Effect.gen(function* () {
    const server = fakeServer(
      Option.some(
        '[{"id":"f9a7c8ea-437c-41c9-9ad5-e6326e30d57f","label":"Work"},{"id":"be493e16-df1d-49cd-9916-dedc07ab1282","label":"Personal"}]',
      ),
    );

    const renamed = { ...work, label: "Studio" };

    const merged = yield* WorkspaceClient.use((client) =>
      client.syncSpaces([renamed], false, [work.id, personal.id]),
    ).pipe(Effect.provide(server.layer));

    expect(merged).toEqual([renamed]);
    expect(server.requests).toEqual(["GET /api/spaces"]);
  }),
);

it.effect("a browser with no saved workspace starts empty without writing anything", () =>
  Effect.gen(function* () {
    localStorage.clear();
    // Keys from before `shell.preferences` are not workspace state and stay untouched.
    localStorage.setItem("shell.workspace", '{"spaces":[],"updatedAt":900}');
    const server = fakeServer(Option.some("null"));
    const result = yield* WorkspaceClient.use((client) => client.load).pipe(Effect.provide(server.layer));
    expect(result).toEqual(Option.none());
    expect(server.requests).toEqual(["GET /api/workspace"]);
    expect(localStorage.getItem(workspaceStorageKey)).toBeNull();
    expect(localStorage.getItem("shell.workspace")).toBe('{"spaces":[],"updatedAt":900}');
  }),
);

it.effect("native windows share preferences and Space edits without HTTP or a localStorage mirror", () =>
  Effect.gen(function* () {
    localStorage.clear();
    const bridge = recordingBridge();
    yield* bridge.install;
    const server = fakeServer(Option.none(), true);
    const bus = yield* memoryBus;

    const layer = Layer.mergeAll(
      Shell.layer,
      bus.layer,
      workspaceLayer.pipe(Layer.provideMerge(server.layer)),
      TestGlobalEvents.layer,
      TestHtmlHost.layer(),
    ).pipe(Layer.provideMerge(TestHost.layer()));

    const props = { viewport: { width: 1440, height: 900 }, origin: "squishy-shell://app", native: true };
    yield* Effect.gen(function* () {
      const first = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const second = yield* TestHost.mount(ShellApp, props);
      yield* TestHost.settle;
      const initial = first.model()?.spaces;
      expect(initial).toEqual([]);
      expect(first.model()?.activeSpaceId).toBe("default");
      expect(second.model()?.activeSpaceId).toBe("default");
      expect(second.model()?.spaces).toEqual(initial);

      const change = (change: typeof SpaceChange.Type) =>
        Effect.sync(() => first.send(Msg.Received({ message: Bus.cases.ChangeSpace.make({ change }) }))).pipe(
          Effect.andThen(TestHost.settle),
        );

      first.send(Msg.ToggleSidebar());
      yield* TestHost.settle;
      expect(second.model()?.sidebarCollapsed).toBe(true);
      const studio = { ...work, label: "Studio" };
      yield* change(SpaceChange.cases.CreateSpace.make(studio));
      expect(second.model()?.spaces).toContainEqual(studio);
      yield* change(SpaceChange.cases.SetSpaceIcon.make({ id: work.id, icon: "🎨" }));
      yield* change(SpaceChange.cases.SetSpaceIcon.make({ id: "default", icon: "🌙" }));
      yield* change(SpaceChange.cases.RenameSpace.make({ ...studio, label: "Design" }));
      expect(second.model()?.spaceIcons).toEqual({ [work.id]: "🎨", default: "🌙" });
      expect(second.model()?.spaces).toContainEqual({ ...studio, label: "Design" });
      yield* change(SpaceChange.cases.DeleteSpace.make({ id: work.id }));
      expect(second.model()?.spaces).toEqual(initial);
      expect(second.model()?.spaceIcons).toEqual({ default: "🌙" });
      const remote = { ...personal, label: "Remote" };
      yield* Effect.promise(() => Shell.invoke("spaces.put", remote));
      yield* TestHost.settle;
      expect(first.model()?.spaces).toContainEqual(remote);
      expect(second.model()?.spaces).toContainEqual(remote);
      expect(first.model()?.sidebarCollapsed).toBe(true);
      const stored = yield* Effect.promise(() => Shell.invoke("shellStorage.loadPrefs", {}));
      expect(stored).toMatchObject({ sidebarCollapsed: true, spaces: initial });
      const calls = Array.map(bridge.calls, (call) => call.method);
      expect(calls).toContain("spaces.list");
      expect(calls).toContain("shellStorage.savePrefs");
      expect(bridge.calls).toContainEqual({ method: "spaces.delete", params: { id: work.id } });
    }).pipe(Effect.provide(layer));
    expect(server.requests).toEqual([]);
    expect(localStorage.length).toBe(0);
  }),
);

it.effect("a stale workspace cannot restore a deleted Space but an explicit edit can", () =>
  Effect.gen(function* () {
    const bridge = recordingBridge();
    yield* bridge.install;
    const server = fakeServer(Option.none(), true);
    yield* WorkspaceClient.use((client) =>
      Effect.gen(function* () {
        const first = yield* client.syncSpaces([work], false);
        expect(first).toEqual([work]);
        yield* Effect.promise(() => Shell.invoke("spaces.delete", { id: work.id }));
        const reloaded = yield* client.syncSpaces([work], false);
        expect(reloaded).toEqual([]);
        const edited = { ...work, label: "Restored" };
        yield* Effect.promise(() => Shell.invoke("spaces.put", edited));
        const restored = yield* client.syncSpaces([work], false);
        expect(restored).toEqual([edited]);
      }),
    ).pipe(Effect.provide(server.layer));
    expect(server.requests).toEqual([]);
  }),
);

it.effect("native first read returns the stored snapshot and seeds its Spaces when Spaces is empty", () =>
  Effect.gen(function* () {
    const stored: WorkspaceSnapshot = {
      ...snapshot(7),
      spaces: [work],
      activeSpaceId: work.id,
      sidebarWidth: 324,
      sidebarCollapsed: true,
      bookmarksBarMode: "always",
    };

    const bridge = recordingBridge({ "shellStorage.loadPrefs": () => stored });
    yield* bridge.install;
    const server = fakeServer(Option.none(), true);
    yield* WorkspaceClient.use((client) =>
      Effect.gen(function* () {
        const saved = yield* client.load;
        expect(saved).toEqual(Option.some(stored));
        const spaces = yield* client.syncSpaces(stored.spaces, false);
        expect(spaces).toEqual([work]);
        expect(bridge.calls).toContainEqual({ method: "spaces.put", params: { ...work, seed: true } });
      }),
    ).pipe(Effect.provide(server.layer));
    expect(server.requests).toEqual([]);
  }),
);

it.effect("only Unknown method on older hosts selects preview storage for the rest of the session", () =>
  Effect.gen(function* () {
    localStorage.clear();

    const bridge = recordingBridge({
      "shellStorage.loadPrefs": () => Promise.reject(new Error("Unknown method: shellStorage.loadPrefs")),
    });

    yield* bridge.install;
    const server = fakeServer(Option.some("null"), true);
    yield* WorkspaceClient.use((client) =>
      Effect.gen(function* () {
        const empty = yield* client.load;
        expect(empty).toEqual(Option.none());
        yield* client.save(snapshot(50));
        const saved = yield* client.load;
        expect(saved).toEqual(Option.some(snapshot(50)));
        yield* client.syncSpaces([], false);
      }),
    ).pipe(Effect.provide(server.layer));
    expect(server.requests).toEqual([
      "GET /api/workspace",
      "PUT /api/workspace",
      "GET /api/workspace",
      "GET /api/spaces",
    ]);
    expect(bridge.calls).toEqual([{ method: "shellStorage.loadPrefs", params: {} }]);
    const serialized = yield* encode(snapshot(50));
    expect(localStorage.getItem(workspaceStorageKey)).toBe(serialized);
  }),
);

it.effect("corrupt native data and real read failures never fall through to a different store", () =>
  Effect.gen(function* () {
    const server = fakeServer(Option.some("null"), true);

    const bridge = recordingBridge({
      "shellStorage.loadPrefs": () => Promise.reject(new Error("disk error")),
    });

    yield* bridge.install;

    const failed = WorkspaceClient.use((client) => Effect.flip(client.load)).pipe(
      Effect.provide(server.layer),
    );

    const unavailable = yield* failed;
    expect(unavailable).toBe("Could not access native preferences");
    yield* recordingBridge({ "shellStorage.loadPrefs": () => ({ spaces: [], theme: 42 }) }).install;
    const corrupt = yield* failed;
    expect(corrupt).toBe("Invalid native preferences");

    // A partial snapshot is not filled in with defaults.
    yield* recordingBridge({
      "shellStorage.loadPrefs": () => ({ spaces: [work], activeSpaceId: work.id, updatedAt: 1 }),
    }).install;
    const partial = yield* failed;
    expect(partial).toBe("Invalid native preferences");
    expect(server.requests).toEqual([]);
  }),
);
