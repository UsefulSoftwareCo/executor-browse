import { Schema as S } from "effect";

export const ImportKind = S.Literals([
  "bookmarks",
  "history",
  "cookies",
  "tabs",
  "pinnedTabs",
  "extensions",
  "addresses",
]);

export type ImportKind = typeof ImportKind.Type;

export const ImportSource = S.Struct({
  id: S.String,
  browser: S.String,
  name: S.String,
  profile: S.String,
  lastUsed: S.Finite,
  isDefault: S.Boolean,
  kinds: S.Array(ImportKind),
});

export type ImportSource = typeof ImportSource.Type;

export const ImportCount = S.Struct({
  kind: ImportKind,
  count: S.optionalKey(S.Natural),
  omitted: S.optionalKey(S.Natural),
});

export type ImportCount = typeof ImportCount.Type;

const ImportItem = S.Struct({
  kind: ImportKind,
  imported: S.Natural,
  skipped: S.Natural,
  omitted: S.optionalKey(S.Natural),
  error: S.optionalKey(S.String),
});

export const ImportInstallStatus = S.Literals(["installed", "skipped", "failed"]);

export const ImportResult = S.Struct({
  items: S.Array(ImportItem),
  extensions: S.Array(
    S.Struct({
      id: S.String,
      name: S.String,
      installed: S.optionalKey(S.Boolean),
      disabled: S.optionalKey(S.Boolean),
    }),
  ),
});

export type ImportResult = typeof ImportResult.Type;

export const ImportTransfer = S.Struct({
  ...ImportResult.fields,
  source: ImportSource,
  tabs: S.Array(S.Struct({ url: S.String, title: S.String, pinned: S.Boolean, space: S.String })),
});
