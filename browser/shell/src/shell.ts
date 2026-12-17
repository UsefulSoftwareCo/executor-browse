import { Clock, Duration, Effect, Layer, Option, Schema, String as Str } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse as ResponseBody,
} from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import { HubSpace, ShellApi } from "./api.ts";
import { BrowserContexts, ShellAssets, ShellWorkspaceStore } from "./services.ts";

export interface Settings {
  readonly MALLEABLE_BROWSER_URL?: string;
  readonly MALLEABLE_BROWSER_TOKEN?: string;
}

export interface Environment extends Settings {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const missing = ResponseBody.empty({ status: 404 });

class AssetError extends Schema.TaggedError<AssetError, { readonly brand: unique symbol }>()("AssetError", {
  cause: Schema.Defect(),
}) {}

const checkOrigin = Effect.fn("Shell.checkOrigin")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const origin = request.headers["origin"];
  const site = request.headers["sec-fetch-site"];
  const requestOrigin = Option.getOrUndefined(HttpServerRequest.toURL(request))?.origin;

  const allowedOrigin = origin === undefined || origin === requestOrigin;
  const allowedSite = site === undefined || site === "same-origin" || site === "none";

  if (!allowedOrigin || !allowedSite) {
    return yield* HttpApiError.Forbidden.make();
  }
});

export function browserLayer({ MALLEABLE_BROWSER_URL: url, MALLEABLE_BROWSER_TOKEN: token }: Settings) {
  if (url === undefined || token === undefined || url === "" || token === "") {
    return Layer.succeed(BrowserContexts, { list: Effect.succeedNone, put: () => Effect.succeedNone });
  }

  const endpoint = Str.replace(url, /\/$/, "") + "/v1/contexts";

  const make = Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const client = HttpClient.filterStatusOk(http);

    const request = <A>(input: HttpClientRequest.HttpClientRequest, schema: Schema.Decoder<A>) =>
      client
        .execute(HttpClientRequest.bearerToken(input, token))
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout(Duration.seconds(3)),
          Effect.option,
        );

    return Layer.succeed(BrowserContexts, {
      list: request(
        HttpClientRequest.get(endpoint),
        Schema.Struct({ contexts: Schema.Array(HubSpace) }),
      ).pipe(Effect.map(Option.map((response) => response.contexts))),
      put: ({ id, label, color }) =>
        request(
          HttpClientRequest.put(endpoint + "/" + id).pipe(HttpClientRequest.bodyJsonUnsafe({ label, color })),
          HubSpace,
        ),
    });
  });

  return Layer.unwrap(make).pipe(Layer.provide(FetchHttpClient.layer));
}

const workspaceHandlers = HttpApiBuilder.group(ShellApi, "workspace", (handlers) =>
  handlers
    .handle("spaces", () =>
      checkOrigin().pipe(
        Effect.andThen(BrowserContexts.use((hub) => hub.list)),
        Effect.map(Option.getOrNull),
      ),
    )
    .handle("putSpace", ({ payload }) =>
      checkOrigin().pipe(
        Effect.andThen(BrowserContexts.use((hub) => hub.put(payload))),
        Effect.map(Option.getOrNull),
      ),
    )
    .handle("load", () =>
      checkOrigin().pipe(
        Effect.andThen(ShellWorkspaceStore.use((store) => store.load)),
        Effect.map(Option.getOrNull),
      ),
    )
    .handle(
      "save",
      Effect.fn("Shell.saveWorkspace")(function* ({ payload }) {
        yield* checkOrigin();
        const store = yield* ShellWorkspaceStore;
        const updatedAt = yield* Clock.currentTimeMillis;
        yield* store.save({ ...payload, updatedAt });

        return { ok: true as const, updatedAt };
      }),
    ),
);

export const shellRoutes = Layer.mergeAll(
  HttpRouter.add("GET", "/*", (request) => ShellAssets.use((assets) => assets.fetch(request))),
  HttpRouter.add("GET", "/healthz", ResponseBody.jsonUnsafe({ ok: true })),
  HttpApiBuilder.layer(ShellApi).pipe(Layer.provide([workspaceHandlers, HttpServer.layerServices])),
);

export function makeShell(env: Environment) {
  const load = (request: Effect.Effect<Request, HttpServerError.RequestError>) =>
    request.pipe(
      Effect.flatMap((web) =>
        Effect.tryPromise({
          try: () => env.ASSETS.fetch(web),
          catch: (cause) => AssetError.make({ cause }),
        }),
      ),
      Effect.map((response) => ResponseBody.fromWeb(response, { raw: true })),
      Effect.catch((error) => Effect.as(Effect.logWarning("Asset unavailable", error._tag), missing)),
    );

  const assets = Layer.succeed(ShellAssets, {
    fetch: (request) => load(HttpServerRequest.toWeb(request)),
  });

  const routes = shellRoutes.pipe(
    HttpRouter.provideRequest(Layer.mergeAll(browserLayer(env), assets, ShellWorkspaceStore.layer)),
  );

  const { handler, dispose } = HttpRouter.toWebHandler(routes, {
    disableLogger: true,
  });

  return { fetch: (request: Request) => handler(request), dispose };
}
