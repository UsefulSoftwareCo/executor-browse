import { Array, Effect, Option } from "effect";
import { Command } from "effect/ui";
import { Shell, type ImportKind, type ImportResult } from "@squishy/shell";
import { restoreImportTabs } from "./import-open-tabs.ts";

export { ImportCount, ImportInstallStatus, ImportKind, ImportResult, ImportSource } from "@squishy/shell";

export const installExtension = (extensionId: string) =>
  Shell.invoke("browserImport.installExtension", { extensionId });

export const listSources = () => Shell.invoke("browserImport.list", {});

export const inspectSource = (id: string) => Shell.invoke("browserImport.inspect", { id });

export const runImport = Effect.fn("BrowserImport.run")(function* (id: string, kinds: readonly ImportKind[]) {
  const { source, tabs, items, ...extensions } = yield* Effect.tryPromise({
    try: () => Shell.invoke("browserImport.run", { id, kinds }),
    catch: () => "Couldn’t import this browser profile.",
  });

  if (tabs.length === 0) {
    return { items, ...extensions };
  }

  const restored = yield* restoreImportTabs(source, tabs);

  return {
    items: Array.map(items, (item) => {
      const result = Option.getOrUndefined(Array.findFirst(restored, (row) => row.kind === item.kind));

      return result === undefined ? item : { ...item, ...result, skipped: item.skipped + result.skipped };
    }),
    ...extensions,
  } satisfies ImportResult;
});

export const refreshImport = Command.make("shell/RefreshImport", {}, () =>
  Effect.all([Shell.History.invalidate(), Shell.Bookmarks.invalidate(), Shell.BookmarkFavicon.invalidate()], {
    discard: true,
    concurrency: 3,
  }),
);
