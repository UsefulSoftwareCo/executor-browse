import { TestHost } from "effect/ui/testing";
import { Array, Effect, Layer, Option, PubSub, Schema, Stream } from "effect";
import {
  type Method,
  type Params,
  type Response,
  Shell,
  type ShellBridge,
  type ShellEvent,
} from "@squishy/shell";
import { type Bus, Post, ShellBus } from "../src/bus.ts";
import { workspaceLayer, WorkspaceClient } from "../src/persist.ts";
import type { WorkspaceSnapshot, WorkspaceSpace } from "../src/workspace.ts";

/** The contexts of the starter spaces a test workspace gets, fixed so tests can name them. */
export const contexts = {
  work: "6f1c2b9e-8d4a-4e2f-9a7b-3c5d1e0f2a4b",
  personal: "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a",
};

export const starterSpaces: readonly WorkspaceSpace[] = [
  { id: contexts.work, label: "Work", color: "#3b82f6" },
  { id: contexts.personal, label: "Personal", color: "#22b07d" },
];

/**
 * A workspace client that keeps every save in memory, starting from `saved`. A new workspace
 * gets `starterSpaces`.
 */
export function memoryWorkspace(
  saved?: WorkspaceSnapshot,
  changes: Stream.Stream<WorkspaceSnapshot> = Stream.empty,
) {
  let loads = 0;

  const saves: WorkspaceSnapshot[] = saved === undefined ? [] : [saved];

  const client = WorkspaceClient.of({
    local: Effect.sync(() => Array.last(saves)),
    changes,
    syncSpaces: (spaces, fresh) => Effect.succeed(fresh ? starterSpaces : spaces),
    load: Effect.sync(() => {
      loads++;

      return Array.last(saves);
    }),
    save: (snapshot) => Effect.sync(() => void saves.push(snapshot)),
  });

  return {
    saves,
    loads: () => loads,
    latest: () => Option.getOrUndefined(Array.last(saves)),
    layer: workspaceLayer.pipe(Layer.provideMerge(Layer.succeed(WorkspaceClient, client))),
  };
}

export const memoryBus = Effect.gen(function* () {
  const hub = yield* PubSub.unbounded<Bus>();
  const sent: Bus[] = [];

  const bus = ShellBus.of({
    name: "memory",
    post: (message) =>
      Effect.sync(() => sent.push(message)).pipe(Effect.andThen(PubSub.publish(hub, message)), Effect.asVoid),
    messages: Stream.fromPubSub(hub),
  });

  return {
    bus,
    sent,
    layer: Post.layer.pipe(Layer.provideMerge(Layer.succeed(ShellBus, bus))),
  };
});

export interface Call {
  readonly method: string;
  readonly params: unknown;
}

/**
 * The browser fallback bridge with native-only methods answered by `native`, every
 * call recorded, and `emit` standing in for events the native host sends.
 */
export type NativeStubs = {
  readonly [K in Method]?: (params: Params<K>) => Response<K> | Promise<Response<K>>;
};

export function recordingBridge(native: NativeStubs = {}, downloads: readonly Shell.Download[] = []) {
  const browser = Shell.createBrowserBridge(downloads);
  const calls: Call[] = [];
  const listeners = new Set<(event: ShellEvent) => void>();

  const bridge: ShellBridge = {
    invoke<K extends Method>(method: K, params: Params<K>) {
      calls.push({ method, params });
      const stub: NativeStubs[K] = native[method];

      return stub === undefined ? browser.invoke(method, params) : Promise.resolve(stub(params));
    },
    subscribe(listener) {
      listeners.add(listener);
      const stop = browser.subscribe(listener);

      return () => {
        listeners.delete(listener);
        stop();
      };
    },
  };

  const emit = (event: ShellEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  const install = Effect.acquireRelease(
    Effect.sync(() => Shell.setShellBridge(bridge)),
    (restore) => Effect.sync(restore),
  );

  return { bridge, calls, emit, install, listeners };
}

/** The host's prompt when a closing page asks whether to leave. */
export const askToLeave = (tabId: string) =>
  Shell.Event.cases.DialogRequested.make({ dialogId: "leave", tabId, kind: "beforeunload", message: "" });

/** TestHost records the toast mount. Deliver the browser's transition completion only after dismissal. */
export const finishToastExit = Effect.gen(function* () {
  const { host } = yield* TestHost.TestHost;

  const exiting = Option.getOrThrow(
    Array.findFirst(
      host.mounts(),
      ({ node }) => node.attrs?.["data-ending-style"] === "" && node.attrs?.["data-toast-root"] !== undefined,
    ),
  );

  exiting.answer(Schema.TaggedStruct("FinishedExit", {}).make({}));
  yield* TestHost.settle;
});

export const autocompleteUpdate = (
  queryId: number,
  input: string,
  matches: readonly Shell.AutocompleteMatch[],
  done = true,
) => Shell.Event.cases.AutocompleteUpdated.make({ queryId, input, matches, done });

export const googleMatch = {
  contents: "google.com",
  description: "Google",
  destinationUrl: "https://www.google.com/",
  type: "history",
  relevance: 100,
  allowedToBeDefaultMatch: true,
  inlineAutocompletion: "ogle.com",
};

export const googleSearch = {
  contents: "google maps",
  description: "",
  destinationUrl: "https://www.google.com/search?q=google+maps",
  type: "search",
  isSearch: true,
  relevance: 90,
};
