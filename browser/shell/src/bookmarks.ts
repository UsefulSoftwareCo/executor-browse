import { Array, Effect, Layer, Option, Schema as S, String as Str } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command } from "effect/ui";
import { BookmarkNode, Shell, type Method, type Params } from "@squishy/shell";
import { isBlankUrl, settingsUrl } from "./tabs.ts";

export const canBookmark = (url: string) =>
  url !== settingsUrl && !isBlankUrl(url) && !Str.startsWith(url, "chrome://");

export const validNewBookmark = (draft: Params<"bookmarks.create">) =>
  draft.url === undefined ? Str.trim(draft.title) !== "" : URL.canParse(draft.url);

// Chromium returns permanent roots (bar first) and omits parentId on their descendants.
export function children(node: Shell.Bookmark) {
  return Array.map(node.children ?? [], (child) => ({ ...child, parentId: node.id }));
}

export function barItems(tree: readonly Shell.Bookmark[]) {
  const bar = tree[0];

  return bar !== undefined && bar.url === undefined ? children(bar) : tree;
}

/** The bar keeps its place until the first read finishes, so saved pages don't push the page down. */
export const barIsEmpty = (bookmarks: AsyncResult.AsyncResult<readonly Shell.Bookmark[], string>) =>
  !AsyncResult.isInitial(bookmarks) &&
  (!AsyncResult.isSuccess(bookmarks) || barItems(bookmarks.value).length === 0);

export function flattenBookmarks(tree: readonly Shell.Bookmark[]): Shell.Bookmark[] {
  return Array.flatMap(tree, (node) =>
    node.url === undefined ? [node, ...flattenBookmarks(children(node))] : [node],
  );
}

export function bookmarked(tree: readonly Shell.Bookmark[], url: string): Option.Option<Shell.Bookmark> {
  for (const node of tree) {
    if (node.url === url) {
      return Option.some(node);
    }

    if (node.children !== undefined) {
      const found = bookmarked(node.children, url);

      if (Option.isSome(found)) {
        return Option.some({ ...found.value, parentId: found.value.parentId ?? node.id });
      }
    }
  }

  return Option.none();
}

const call = <K extends Method>(method: K, params: Params<K>) =>
  Effect.tryPromise({ try: () => Shell.invoke(method, params), catch: String });

export class BookmarkPage extends Command.Service<BookmarkPage>()("shell/BookmarkPage", {
  args: { title: S.String, url: S.String },
  success: BookmarkNode,
  error: S.String,
  invalidates: () => [Shell.Bookmarks],
}) {
  static readonly layer = this.toLayer(
    Effect.fn("bookmarkPage")(function* ({ title, url }: { title: string; url: string }) {
      const tree = yield* call("bookmarks.tree", {});
      const existing = bookmarked(tree, url);

      if (Option.isSome(existing)) {
        return existing.value;
      }

      const created = yield* call("bookmarks.create", { title, url });

      if (created !== null && created !== undefined) {
        const parentId = created.parentId ?? tree[0]?.id;

        return parentId === undefined ? created : { ...created, parentId };
      }

      const refreshed = yield* call("bookmarks.tree", {});
      const saved = bookmarked(refreshed, url);

      return Option.isSome(saved) ? saved.value : yield* Effect.fail("Could not find the new bookmark");
    }),
  );
}

export const bookmarkUrls = (folder: Shell.Bookmark) =>
  Array.flatMap(flattenBookmarks([folder]), (node) => (node.url === undefined ? [] : [node.url]));

export class CopyURL extends Command.Service<CopyURL>()("shell/CopyURL", {
  args: { url: S.String, tabId: S.optional(S.String) },
  success: S.Void,
  error: S.String,
}) {
  static readonly layer = this.toLayer(({ url, tabId }) => {
    if (url === settingsUrl) {
      return Effect.fail("Executor Browse Settings has no shareable URL.");
    }

    if (tabId === undefined) {
      return Effect.tryPromise({
        try: () => navigator.clipboard.writeText(url),
        catch: () => "Could not copy URL",
      });
    }

    return call("window.runCommand", { command: "copyUrl", tabId });
  });
}

export const bookmarkLayer = Layer.mergeAll(BookmarkPage.layer, CopyURL.layer);

export const refreshBookmarks = Command.make("shell/RefreshBookmarks", {}, () =>
  Shell.Bookmarks.invalidate(),
);

export const shortcutLabel = (node: { readonly title: string; readonly url?: string }) =>
  node.title !== "" && node.title !== node.url
    ? node.title
    : Str.replace(URL.parse(node.url ?? "")?.hostname ?? node.url ?? "Untitled folder", /^www\./, "");

export function siteIcon(tabs: readonly Shell.Tab[], url: string) {
  const origin = URL.parse(url)?.origin;

  return Option.getOrUndefined(
    Array.findFirst(tabs, (tab) => tab.favicon !== undefined && URL.parse(tab.url)?.origin === origin),
  )?.favicon;
}
