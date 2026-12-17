import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { WorkspaceStoreError } from "../api.ts";
import { ShellWorkspaceStore } from "../services.ts";
import { WorkspaceSnapshot } from "../workspace.ts";

const json = Schema.fromJsonString(WorkspaceSnapshot);

const failed = (action: string) => (error: { readonly message: string }) =>
  Effect.logWarning("Workspace not " + action, error.message).pipe(
    Effect.andThen(Effect.fail(WorkspaceStoreError.make({ message: "Workspace not " + action }))),
  );

/**
 * Keeps the workspace in `<dir>/preferences.json`. Every save writes a private temporary file
 * beside it and renames it into place, so a crash mid-write leaves the previous workspace intact.
 */
export const fileWorkspaceStore = (dir: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const file = paths.join(dir, "preferences.json");

      const replace = Effect.fn("ShellWorkspaceStore.replace")(function* (text: string) {
        const tmp = file + "." + SecureRandom.uuidV4Unsafe();
        yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });

        yield* fs
          .writeFileString(tmp, text, { mode: 0o600, flag: "wx" })
          .pipe(
            Effect.andThen(fs.rename(tmp, file)),
            Effect.ensuring(fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
          );
      });

      const load = fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeEffect(json)),
        Effect.asSome,
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
        Effect.catch(failed("loaded")),
        Effect.withSpan("ShellWorkspaceStore.load"),
      );

      const save = (snapshot: WorkspaceSnapshot) =>
        Schema.encodeEffect(json)(snapshot).pipe(
          Effect.flatMap(replace),
          Effect.catch(failed("saved")),
          Effect.withSpan("ShellWorkspaceStore.save"),
        );

      return Layer.succeed(ShellWorkspaceStore, ShellWorkspaceStore.of({ load, save }));
    }),
  );
