import { Context, Effect, Layer, Option, Ref } from "effect";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { HubSpace, WorkspaceStoreError } from "./api.ts";
import type { WorkspaceSnapshot } from "./workspace.ts";

type Response = Effect.Effect<HttpServerResponse.HttpServerResponse>;

export class ShellAssets extends Context.Service<
  ShellAssets,
  {
    readonly fetch: (request: HttpServerRequest.HttpServerRequest) => Response;
  }
>()("@squishy/shell-app/services/ShellAssets") {}

/** Where the server keeps the shell's saved workspace. */
export class ShellWorkspaceStore extends Context.Service<
  ShellWorkspaceStore,
  {
    readonly load: Effect.Effect<Option.Option<WorkspaceSnapshot>, WorkspaceStoreError>;
    readonly save: (snapshot: WorkspaceSnapshot) => Effect.Effect<void, WorkspaceStoreError>;
  }
>()("@squishy/shell-app/services/ShellWorkspaceStore") {
  /** Keeps the workspace in memory for the life of the server, when it has no data directory. */
  static readonly make = Effect.map(Ref.make(Option.none<WorkspaceSnapshot>()), (saved) =>
    ShellWorkspaceStore.of({
      load: Ref.get(saved),
      save: (snapshot) => Ref.set(saved, Option.some(snapshot)),
    }),
  );

  static readonly layer = Layer.effect(this, this.make);
}

/** An absent result means the optional browser hub is unavailable. */
export class BrowserContexts extends Context.Service<
  BrowserContexts,
  {
    readonly list: Effect.Effect<Option.Option<readonly HubSpace[]>>;
    readonly put: (space: HubSpace) => Effect.Effect<Option.Option<HubSpace>>;
  }
>()("@squishy/shell-app/services/BrowserContexts") {
  static readonly make = Effect.sync(() => {
    const spaces = new Map<string, HubSpace>();

    return BrowserContexts.of({
      list: Effect.sync(() => Option.some([...spaces.values()])),
      put: (space) =>
        Effect.sync(() => {
          spaces.set(space.id, space);

          return Option.some(space);
        }),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
