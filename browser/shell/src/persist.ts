import {
  Array,
  Clock,
  Context,
  Duration,
  Equal,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
  Record,
  Schema,
  Stream,
  Struct,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Command, Subscription } from "effect/ui";
import { Shell } from "@squishy/shell";
import { SpaceChange, SpaceEdit } from "./panel-message.ts";
import { editSpace } from "./space-edits.ts";
import { HubSpace, WorkspaceGroup } from "./api.ts";
import { contextColor } from "./tabs.ts";
import { defaults, Preferences, PreferenceUpdate, WorkspaceSnapshot, WorkspaceSpace } from "./workspace.ts";

/** The browser's copy of the workspace, for when the server is unreachable. */
export const workspaceStorageKey = "shell.preferences";

class StorageError extends Schema.TaggedError<StorageError, { readonly brand: unique symbol }>()(
  "StorageError",
  { cause: Schema.Defect() },
) {}

const snapshotJson = Schema.fromJsonString(WorkspaceSnapshot);

const nativeSnapshot = Schema.decodeUnknownOption(WorkspaceSnapshot);

const byUpdate = Order.mapInput(Order.Number, (snapshot: WorkspaceSnapshot) => snapshot.updatedAt);

const nativeSettings = (snapshot: WorkspaceSnapshot) => Struct.omit(snapshot, ["spaces", "updatedAt"]);

/** Native windows share profile storage. Preview and pre-storage hosts use the HTTP client. */
export class WorkspaceClient extends Context.Service<
  WorkspaceClient,
  {
    readonly load: Effect.Effect<Option.Option<WorkspaceSnapshot>, string>;
    readonly syncSpaces: (
      local: readonly WorkspaceSpace[],
      fresh: boolean,
      localSpaceIds?: readonly string[],
    ) => Effect.Effect<readonly WorkspaceSpace[], string>;

    /** When set, only the Space store and its events own the list, independently of preference timestamps. */
    readonly separateSpaces?: boolean;
    readonly changes: Stream.Stream<PreferenceUpdate>;
    readonly local: Effect.Effect<Option.Option<WorkspaceSnapshot>, string>;
    readonly save: (
      snapshot: WorkspaceSnapshot,
      space?: typeof SpaceEdit.Type,
    ) => Effect.Effect<void, string>;
  }
>()("@squishy/shell-app/persist/WorkspaceClient") {
  static readonly preview = Effect.gen(function* () {
    const client = yield* HttpApiClient.fromGroup(WorkspaceGroup, {
      baseUrl: "",
      transformClient: HttpClient.filterStatusOk,
    });

    const remote = client.load().pipe(
      Effect.timeout(Duration.seconds(3)),
      Effect.map(Option.fromNullishOr),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning("Workspace server unavailable", error._tag), Option.none()),
      ),
    );

    const local = Effect.try({
      try: () => localStorage.getItem(workspaceStorageKey),
      catch: (cause) => StorageError.make({ cause }),
    }).pipe(
      Effect.flatMap((text) =>
        text === null ? Effect.succeedNone : Effect.asSome(Schema.decodeEffect(snapshotJson)(text)),
      ),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning("Browser workspace unreadable", error._tag), Option.none()),
      ),
    );

    const keep = (snapshot: WorkspaceSnapshot) =>
      Schema.encodeEffect(snapshotJson)(snapshot).pipe(
        Effect.flatMap((text) =>
          Effect.try({
            try: () => localStorage.setItem(workspaceStorageKey, text),
            catch: (cause) => StorageError.make({ cause }),
          }),
        ),
        Effect.catch((error) => Effect.logWarning("Workspace not kept in the browser", error._tag)),
      );

    const upload = (snapshot: WorkspaceSnapshot) =>
      client.save({ payload: snapshot }).pipe(
        Effect.timeout(Duration.seconds(3)),
        Effect.catch((error) => Effect.logWarning("Workspace not saved on the server", error._tag)),
      );

    const save = (snapshot: WorkspaceSnapshot) =>
      Effect.all([keep(snapshot), upload(snapshot)], { concurrency: 2, discard: true }).pipe(
        Effect.withSpan("WorkspaceClient.save"),
      );

    const syncSpaces = Effect.fn("WorkspaceClient.syncSpaces")(function* (
      local: readonly WorkspaceSpace[],
      fresh: boolean,
      localSpaceIds: readonly string[] = [],
    ) {
      const remote = yield* client.spaces().pipe(
        Effect.timeout(Duration.seconds(4)),
        Effect.orElseSucceed(() => null),
      );

      if (remote === null) {
        return local;
      }

      const byId = new Map(Array.map(remote, (space) => [space.id, space] as const));
      const labels = new Set(Array.map(remote, (space) => space.label));
      const saved = fresh ? Array.filter(local, (space) => !labels.has(space.label)) : local;
      const localIds = new Set(Array.map(saved, (space) => space.id));
      const missing = Array.filter(saved, (space) => !byId.has(space.id) && Schema.is(HubSpace)(space));
      yield* Effect.forEach(missing, (payload) => client.putSpace({ payload }).pipe(Effect.ignore), {
        concurrency: 4,
        discard: true,
      }).pipe(Effect.timeout(Duration.seconds(4)), Effect.ignore);

      return [
        ...Array.map(saved, (space) =>
          Array.contains(localSpaceIds, space.id) ? space : { ...space, ...byId.get(space.id) },
        ),
        ...Array.filter(
          remote,
          (space) => !localIds.has(space.id) && !Array.contains(localSpaceIds, space.id),
        ),
      ];
    });

    return WorkspaceClient.of({
      local: local.pipe(Effect.withSpan("WorkspaceClient.local")),
      changes: Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
        Stream.filter((event) => event.key === workspaceStorageKey),
        Stream.mapEffect(() => local),
        Stream.filter(Option.isSome),
        Stream.map((option) => option.value),
      ),
      syncSpaces,
      load: Effect.all([remote, local], { concurrency: 2 }).pipe(
        Effect.flatMap(([server, browser]) => {
          const latest = Array.last(Array.sort(Array.getSomes([server, browser]), byUpdate));

          return Option.isSome(latest) && !Equal.equals(latest, browser)
            ? Effect.as(keep(latest.value), latest)
            : Effect.succeed(latest);
        }),
        Effect.withSpan("WorkspaceClient.load"),
      ),
      save,
    });
  });

  static readonly native = Effect.gen(function* () {
    const preview = yield* WorkspaceClient.preview;
    let previewStorage = false;

    const storage = <A>(request: () => Promise<A>, fallback: Effect.Effect<A, string>) =>
      Effect.suspend(() =>
        previewStorage
          ? fallback
          : Effect.tryPromise({ try: request, catch: (cause) => String(cause) }).pipe(
              Effect.catch((reason) => {
                if (!/Unknown method(?:$|: shellStorage\.)/i.test(reason)) {
                  return Effect.fail("Could not access native preferences");
                }

                previewStorage = true;

                return fallback;
              }),
            ),
      );

    const load = storage(
      () => Shell.invoke("shellStorage.loadPrefs", {}),
      Effect.map(preview.load, Option.getOrNull),
    ).pipe(
      Effect.flatMap((value) =>
        value === null
          ? Effect.succeedNone
          : Option.match(nativeSnapshot(value), {
              onNone: () => Effect.fail("Invalid native preferences"),
              onSome: Effect.succeedSome,
            }),
      ),
    );

    const list = Effect.tryPromise({
      try: () => Shell.invoke("spaces.list", {}),
      catch: () => "Could not load Spaces",
    }).pipe(Effect.map((result) => result.spaces));

    const writeSpace = (id: string, space?: WorkspaceSpace, seed = false) =>
      Effect.tryPromise({
        try: () =>
          space === undefined
            ? Shell.invoke("spaces.delete", { id })
            : Shell.invoke("spaces.put", {
                id,
                seed,
                label: space.label,
                color: space.color ?? contextColor(id, []),
              }),
        catch: () => "Could not save Space",
      }).pipe(Effect.flatMap(({ ok }) => (ok ? Effect.void : Effect.fail("Could not save Space"))));

    const syncSpaces: WorkspaceClient["Service"]["syncSpaces"] = (initial, fresh, ids) =>
      Effect.gen(function* () {
        if (previewStorage) {
          return yield* preview.syncSpaces(initial, fresh, ids);
        }

        const spaces = yield* list;

        const missing = Array.filter(
          initial,
          (item) =>
            !Array.some(spaces, (space) => space.id === item.id || (fresh && space.label === item.label)),
        );

        yield* Effect.forEach(missing, (space) => writeSpace(space.id, space, true), {
          discard: true,
          concurrency: 1,
        });

        return missing.length === 0 ? spaces : yield* list;
      });

    const local = Effect.gen(function* () {
      if (previewStorage) {
        return yield* preview.local;
      }

      const saved = yield* load;

      if (previewStorage || Option.isNone(saved)) {
        return saved;
      }

      return Option.some({ ...saved.value, spaces: yield* list });
    });

    const changes = Shell.events.pipe(
      Stream.filter(Shell.Event.guards.ShellPrefsChanged),
      Stream.map((event) => nativeSnapshot(event.prefs)),
      Stream.filter(Option.isSome),
      Stream.map((prefs) => nativeSettings(prefs.value)),
    );

    return WorkspaceClient.of({
      load,
      local,
      syncSpaces,
      get separateSpaces() {
        return !previewStorage;
      },
      changes: Stream.suspend(() => (previewStorage ? preview.changes : changes)),
      save: (snapshot, edit) =>
        Effect.gen(function* () {
          if (!previewStorage && edit !== undefined) {
            const space = Option.getOrUndefined(
              Array.findFirst(snapshot.spaces, (item) => item.id === edit.id),
            );

            yield* writeSpace(edit.id, space);
          }

          const result = yield* storage(
            () => Shell.invoke("shellStorage.savePrefs", { prefs: snapshot }),
            Effect.as(preview.save(snapshot), { ok: true, updatedAt: snapshot.updatedAt }),
          );

          if (!result.ok) {
            return yield* Effect.fail("Could not save native preferences");
          }
        }),
    });
  });

  static readonly forHost = (native: boolean) =>
    Layer.effect(this, native ? this.native : this.preview).pipe(Layer.provide(FetchHttpClient.layer));
}

/** Serialize read-modify-write across same-origin browser windows. */
export const exclusive = <A, E>(operation: Effect.Effect<A, E>) =>
  Effect.suspend(() => {
    const locks = globalThis.navigator?.locks;

    if (locks?.request === undefined) {
      return operation;
    }

    const release = Promise.withResolvers<void>();

    const acquire = Effect.callback<void, StorageError>((resume, signal) => {
      void locks
        .request(workspaceStorageKey, { signal }, () => {
          resume(Effect.void);

          return release.promise;
        })
        .catch((cause) => resume(Effect.fail(StorageError.make({ cause }))));
    });

    return acquire.pipe(
      Effect.catch((error) => Effect.logWarning("Preference lock unavailable", error._tag)),
      Effect.andThen(operation),
      Effect.ensuring(Effect.sync(() => release.resolve())),
    );
  });

export class LoadWorkspace extends Command.Service<LoadWorkspace>()("shell/LoadWorkspace", {
  args: {},
  success: Preferences,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(
    WorkspaceClient.useSync(
      (client) => () =>
        Effect.gen(function* () {
          const saved = yield* client.load;
          const state = Option.getOrElse(saved, () => defaults);
          const synced = yield* client.syncSpaces(state.spaces, Option.isNone(saved), state.localSpaceIds);
          const latest = yield* client.local;

          if (
            Option.isSome(latest) &&
            (Option.isNone(saved) || latest.value.updatedAt > saved.value.updatedAt)
          ) {
            return latest.value;
          }

          const spaces =
            client.separateSpaces === true && Option.isSome(latest) ? latest.value.spaces : synced;

          const preferences = { ...state, spaces };

          if (Option.isNone(saved) || !Equal.equals(state.spaces, spaces)) {
            yield* client.save({ ...preferences, updatedAt: yield* Clock.currentTimeMillis });
          }

          return preferences;
        }).pipe(exclusive),
    ),
  );
}

const Changes = Schema.Struct({
  ...Struct.map(
    Struct.omit(Preferences.fields, ["spaces", "localSpaceIds", "pinnedExtensions", "spaceIcons"]),
    Schema.optionalKey,
  ),
  space: Schema.optionalKey(SpaceEdit),
  spaceIcon: Schema.optionalKey(SpaceChange.cases.SetSpaceIcon),
  pin: Schema.optionalKey(Schema.Struct({ id: Schema.String, pinned: Schema.Boolean })),
});

export type Changes = typeof Changes.Type;

export class SavePreferences extends Command.Service<SavePreferences>()("shell/SavePreferences", {
  args: { state: Preferences, changes: Changes },
  success: PreferenceUpdate,
  error: Schema.String,
}) {
  static readonly layer = this.toLayer(
    WorkspaceClient.useSync(
      (client) =>
        ({ state, changes: { space, spaceIcon, pin, ...fields } }) =>
          Effect.gen(function* () {
            if (Predicate.isTagged(space, "DeleteSpace")) {
              const tabs = yield* Effect.tryPromise({
                try: () => Shell.invoke("tabs.list", { allWindows: true }),
                catch: () => "Could not check other windows for tabs",
              });

              if (Array.some(tabs, (tab) => tab.contextId === space.id)) {
                return yield* Effect.fail("Move or close tabs in all windows before deleting this Space");
              }
            }

            const local = yield* client.local;
            const stored = Option.isSome(local) ? local : yield* client.load;
            const latest = Option.getOrElse(stored, () => state);
            const next = space === undefined ? latest : editSpace(latest, space);

            const pinnedExtensions =
              pin === undefined ? next.pinnedExtensions : { ...next.pinnedExtensions, [pin.id]: pin.pinned };

            const icons = next.spaceIcons ?? {};

            const spaceIcons =
              spaceIcon === undefined
                ? icons
                : spaceIcon.icon === null
                  ? Record.remove(icons, spaceIcon.id)
                  : { ...icons, [spaceIcon.id]: spaceIcon.icon };

            const preferences = { ...next, ...fields, pinnedExtensions, spaceIcons };

            const snapshot = { ...preferences, updatedAt: yield* Clock.currentTimeMillis };
            yield* client.save(snapshot, next === latest ? undefined : space);

            return client.separateSpaces === true ? nativeSettings(snapshot) : preferences;
          }).pipe(exclusive),
    ),
  );
}

export const workspaceLayer = Layer.merge(LoadWorkspace.layer, SavePreferences.layer);

export const onPreferences = <Msg>(map: (preferences: PreferenceUpdate) => Msg) =>
  Subscription.make(
    "shell/preferences",
    Stream.unwrap(WorkspaceClient.useSync((client) => Stream.map(client.changes, map))),
  );
