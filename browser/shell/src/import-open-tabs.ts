import { Array, Effect, Filter, String as Str } from "effect";
import { Hex } from "effect/encoding";
import { Shell, type ImportSource, type Response } from "@squishy/shell";
import { exclusive } from "./persist.ts";
import { contextColor, defaultContextId } from "./tabs.ts";

type Source = Pick<ImportSource, "id" | "name" | "profile">;

type ImportedTab = Response<"browserImport.run">["tabs"][number];

interface Outcome {
  readonly kind: "tabs" | "pinnedTabs";
  readonly imported: number;
  readonly skipped: number;
  readonly error?: string;
}

const attempt = <A>(action: () => Promise<A>) =>
  Effect.tryPromise({ try: action, catch: () => "Couldn’t restore tabs." });

// Chromium context IDs require v4 UUID version and variant bits. Derive the
// remaining bits from the source identity so renaming a Space preserves it.
function contextIdFor(source: Source, space: string) {
  const bytes = new TextEncoder().encode("squishy-import\0" + source.id + "\0" + space);

  return attempt(() => crypto.subtle.digest("SHA-256", bytes)).pipe(
    Effect.map((digest) => {
      const id = Hex.encode(new Uint8Array(digest));
      const part = (start: number, end: number) => Str.slice(id, start, end);

      return Array.join([part(0, 8), part(8, 12), "4" + part(13, 16), "8" + part(17, 20), part(20, 32)], "-");
    }),
  );
}

function labelFor(source: Source, space: string) {
  const parts = Array.map([space, source.profile, source.name], (name) =>
    Str.trim(Str.replace(name, /[\p{Cc}\p{Bidi_Control}]/gu, " ")),
  );

  const label = Array.join(Array.dedupe(Array.filter(parts, Str.isNonEmpty)), " · ");

  return Str.toWellFormed(Str.trim(Str.slice(label, 0, 96)));
}

function webUrl(input: string) {
  const url = URL.parse(input);

  return url !== null && (url.protocol === "https:" || url.protocol === "http:") ? url.href : undefined;
}

export function restoreImportTabs(
  source: Source,
  tabs: readonly ImportedTab[],
): Effect.Effect<readonly Outcome[]> {
  if (tabs.length === 0) {
    return Effect.succeed([]);
  }

  // Preserve order within each group. A pin wins over a duplicate ordinary tab.
  const [pinned, ordinary] = Array.partition(
    tabs,
    Filter.fromPredicate((tab) => tab.pinned),
  );

  const groups = Array.filter([pinned, ordinary], Array.isArrayNonEmpty);

  const kindOf = (group: Array.NonEmptyArray<ImportedTab>): Outcome["kind"] =>
    group[0].pinned ? "pinnedTabs" : "tabs";

  return Effect.gen(function* () {
    const existing = yield* attempt(() => Shell.invoke("tabs.list", { allWindows: true }));
    const spaces = yield* attempt(() => Shell.invoke("spaces.list", {}));
    const known = new Set(Array.map(spaces.spaces, (space) => space.id));
    const opened = new Map<string, Pick<Shell.Tab, "id" | "pinned">>();
    const destinations = new Map<string, string>();

    for (const tab of existing) {
      const key = tab.contextId + "\0" + webUrl(tab.url);

      if (tab.pinned || !opened.has(key)) {
        opened.set(key, tab);
      }
    }

    const open = Effect.fn("Import.openTab")(function* (tab: ImportedTab) {
      const url = webUrl(tab.url);

      if (url === undefined) {
        return "skipped";
      }

      // Imported cookies live in the default storage partition, so tabs without
      // a named source Space open there signed in. Named Spaces (Arc) keep a
      // deterministic Space of their own.
      const contextId =
        tab.space === ""
          ? defaultContextId
          : (destinations.get(tab.space) ?? (yield* contextIdFor(source, tab.space)));

      destinations.set(tab.space, contextId);

      if (contextId !== defaultContextId && !known.has(contextId)) {
        const saved = yield* attempt(() =>
          Shell.invoke("spaces.put", {
            id: contextId,
            label: labelFor(source, tab.space),
            color: contextColor(contextId, []),
          }),
        );

        if (!saved.ok) {
          return "failed";
        }

        known.add(contextId);
      }

      const key = contextId + "\0" + url;
      const match = opened.get(key);

      if (match !== undefined) {
        if (!tab.pinned || match.pinned) {
          return "skipped";
        }

        yield* attempt(() => Shell.invoke("tabs.setPinned", { tabId: match.id, pinned: true }));
        opened.set(key, { id: match.id, pinned: true });

        return "imported";
      }

      const created = yield* attempt(() =>
        Shell.invoke("tabs.create", { url, contextId, pinned: tab.pinned, active: false }),
      );

      opened.set(key, created);

      return "imported";
    });

    return yield* Effect.forEach(
      groups,
      (group) =>
        Effect.forEach(group, (tab) => open(tab).pipe(Effect.orElseSucceed(() => "failed")), {
          concurrency: 1,
        }).pipe(
          Effect.map((actions): Outcome => {
            const { imported, skipped, failed } = Array.groupBy(actions, (status) => status);

            const row = {
              kind: kindOf(group),
              imported: imported?.length ?? 0,
              skipped: skipped?.length ?? 0,
            };

            return failed === undefined
              ? row
              : { ...row, error: "Couldn’t restore all tabs. Try importing again." };
          }),
        ),
      { concurrency: 1 },
    );
  }).pipe(
    exclusive,
    Effect.orElseSucceed(() =>
      Array.map(groups, (group): Outcome => ({
        kind: kindOf(group),
        imported: 0,
        skipped: 0,
        error: "Couldn’t load current Spaces or tabs. Try importing again.",
      })),
    ),
  );
}
