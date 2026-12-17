import { Schema as S } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { WorkspaceSaved, WorkspaceSnapshot } from "./workspace.ts";

/** The workspace file could not be read or written. */
export class WorkspaceStoreError extends S.TaggedError<
  WorkspaceStoreError,
  { readonly brand: unique symbol }
>()("WorkspaceStoreError", { message: S.String }) {}

export const HubSpace = S.Struct({
  id: S.Union([S.Literal("default"), S.String.check(S.isUUID(4), S.isLowercased())]),
  label: S.NonEmptyString.check(S.isTrimmed(), S.isMaxLength(96)),
  color: S.optionalKey(
    S.String.check(
      S.isMaxLength(32),
      S.isPattern(/^(?:#(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{6})|[a-zA-Z]+|hsl\(\d{1,3} 70% 55%\))$/),
    ),
  ),
});

export type HubSpace = typeof HubSpace.Type;

export const WorkspaceGroup = HttpApiGroup.make("workspace", { topLevel: true })
  .add(
    HttpApiEndpoint.get("spaces", "/spaces", {
      success: HubSpace.pipe(S.Array, S.NullOr),
      error: HttpApiError.Forbidden,
    }),
    HttpApiEndpoint.put("putSpace", "/spaces", {
      payload: HubSpace,
      success: S.NullOr(HubSpace),
      error: HttpApiError.Forbidden,
    }),
    HttpApiEndpoint.get("load", "/workspace", {
      success: S.NullOr(WorkspaceSnapshot),
      error: [HttpApiError.Forbidden, WorkspaceStoreError.pipe(HttpApiSchema.status(500))],
    }),
    HttpApiEndpoint.put("save", "/workspace", {
      payload: WorkspaceSnapshot,
      success: WorkspaceSaved,
      error: [HttpApiError.Forbidden, WorkspaceStoreError.pipe(HttpApiSchema.status(500))],
    }),
  )
  .prefix("/api");

export const ShellApi = HttpApi.make("shell").add(WorkspaceGroup);
