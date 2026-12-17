import { keyHints } from "./shortcuts.ts";
import { Array, Iterable, Schema as S, String as Str } from "effect";
import type { Shell } from "@squishy/shell";
import { closedTabDetail, isSearch, settingsPageTitle, settingsUrl, tabDetail, tabTitle, toUrl } from "./tabs.ts";
import type { WorkspaceSpace } from "./workspace.ts";

export const ShellCommand = S.Literals([
  "settings",
  "squishySettings",
  "manageExtensions",
  "toggleBookmarksBar",
  "moveToNewWindow",
  "devtools",
  "reload",
  "newTab",
]);

export type ShellCommand = typeof ShellCommand.Type;

export const Action = S.TaggedUnion({
  SelectSpace: { contextId: S.String },
  ManageExtension: { extensionId: S.String },
  FocusTab: { tabId: S.String },
  OpenUrl: { url: S.String },
  Restore: { sessionId: S.String },
  Command: { command: ShellCommand },
});

export type Action = typeof Action.Type;

export const commands: ReadonlyArray<readonly [ShellCommand, string, string]> = [
  ["settings", "Browser Settings", "chrome://settings"],
  ["squishySettings", settingsPageTitle, "Agent access, hosting, sync and UI recovery"],
  ["manageExtensions", "Manage Extensions", "chrome://extensions"],
  [
    "toggleBookmarksBar",
    "Toggle Bookmarks Bar",
    "Show or hide bookmarks below the toolbar (" + keyHints.toggleBookmarksBar + ")",
  ],
  ["moveToNewWindow", "Move Tab to New Window", "Give the current tab a window of its own"],
  ["devtools", "Open DevTools", "Inspect the active tab"],
  ["newTab", "New Tab", "Open a tab in the current space"],
  ["reload", "Reload Shell", "Reload the shell UI (" + keyHints.reloadShell + " in native)"],
];

export interface Entry {
  readonly key: string;
  readonly group: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "tab" | "space" | "extension" | "web" | "history" | "bookmark" | "closed" | "command";
  readonly action: Action;
  /** The page's own icon, for tabs. */
  readonly favicon?: string;
  readonly audio?: "muted" | "speaker";
  /** A web search rather than an address. */
  readonly query?: boolean;
}

/** A virtual list needs all keys, but only the highlighted and visible entries. */
export interface Results {
  readonly keys: readonly string[];
  readonly at: (index: number) => Entry;
  readonly startsGroup: (index: number) => boolean;
}

export function paletteResults(items: readonly Entry[]): Results {
  return {
    keys: Array.map(items, (item) => item.key),
    at: (index) => items[index],
    startsGroup: (index) => index === 0 || items[index - 1].group !== items[index].group,
  };
}

export interface Sources {
  readonly tabs: readonly Shell.Tab[];
  readonly extensions: readonly Shell.Extension[];
  readonly suggestions: readonly Shell.AutocompleteMatch[];
  readonly history: readonly Shell.HistoryItem[];
  readonly bookmarks: readonly Shell.Bookmark[];
  readonly closed: readonly Shell.ClosedTab[];
  /** The workspace's spaces, which name the space each tab is in. */
  readonly spaces: readonly WorkspaceSpace[];
}

const perGroup = 6;

function matchingBookmarks(
  nodes: readonly Shell.Bookmark[],
  matches: (label: string, detail: string) => boolean,
  entries: Entry[] = [],
) {
  for (const node of nodes) {
    if (entries.length === perGroup) {
      break;
    }

    if (node.url === undefined) {
      matchingBookmarks(node.children ?? [], matches, entries);
    } else if (matches(node.title, node.url)) {
      entries.push({
        key: "bookmark:" + node.id,
        group: "Bookmarks",
        label: node.title,
        detail: node.url,
        kind: "bookmark",
        action: Action.cases.OpenUrl.make({ url: node.url }),
      });
    }
  }

  return entries;
}

export function spotlightEntries(text: string, sources: Sources): Entry[] {
  const query = Str.toLowerCase(Str.trim(text));

  const matches = (label: string, detail: string) =>
    query === "" ||
    Str.includes(Str.toLowerCase(label), query) ||
    Str.includes(Str.toLowerCase(detail), query);

  const matching = (entries: Iterable<Entry>) =>
    Iterable.filter(entries, (entry) => matches(entry.label, entry.detail));

  const tabs = Iterable.map(sources.tabs, (tab): Entry => {
    const entry: Entry = {
      key: "tab:" + tab.id,
      group: "Tabs",
      label: tabTitle(tab),
      detail: tabDetail(tab, sources.spaces),
      kind: "tab",
      action: Action.cases.FocusTab.make({ tabId: tab.id }),
    };

    return tab.favicon === undefined ? entry : { ...entry, favicon: tab.favicon };
  });

  const spaces = Iterable.map(sources.spaces, ({ id, label }): Entry => ({
    key: "space:" + id,
    group: "Spaces",
    label,
    detail: "Switch to Space",
    kind: "space",
    action: Action.cases.SelectSpace.make({ contextId: id }),
  }));

  const extensions = Iterable.map(sources.extensions, (extension): Entry => {
    const entry: Entry = {
      key: "extension:" + extension.id,
      group: "Extensions",
      label: extension.name,
      detail: "Manage extension",
      kind: "extension",
      action: Action.cases.ManageExtension.make({ extensionId: extension.id }),
    };

    return extension.iconDataUrl === "" ? entry : { ...entry, favicon: extension.iconDataUrl };
  });

  const suggestions = Iterable.filter(sources.suggestions, (match) => match.destinationUrl !== settingsUrl);
  const web = Iterable.map(suggestions, (match, index): Entry => {
    const entry: Entry = {
      key: "web:" + index + ":" + match.destinationUrl,
      group: "Suggestions",
      label: match.contents,
      detail: match.description === "" ? match.destinationUrl : match.description,
      kind: "web",
      action: Action.cases.OpenUrl.make({ url: match.destinationUrl }),
    };

    return match.faviconDataUrl === undefined ? entry : { ...entry, favicon: match.faviconDataUrl };
  });

  const url = toUrl(text);
  const search = isSearch(url);

  const typed: Entry[] =
    query === ""
      ? []
      : [
          {
            key: "typed",
            group: "Suggestions",
            label: Str.trim(text),
            detail: search ? "Search the web" : "Open address",
            kind: "web",
            query: search,
            action: Action.cases.OpenUrl.make({ url }),
          },
        ];

  const visits = Iterable.filter(sources.history, (item) => item.url !== settingsUrl);
  const history = Iterable.map(visits, (item): Entry => ({
    key: "history:" + item.url,
    group: "History",
    label: item.title,
    detail: item.url,
    kind: "history",
    action: Action.cases.OpenUrl.make({ url: item.url }),
  }));

  const closed = Iterable.map(sources.closed, (item): Entry => ({
    key: "closed:" + item.sessionId,
    group: "Recently Closed",
    label: tabTitle(item),
    detail: closedTabDetail(item),
    kind: "closed",
    action: Action.cases.Restore.make({ sessionId: item.sessionId }),
  }));

  const shell = Iterable.map(
    Array.filter(commands, ([command]) => command !== "moveToNewWindow" || sources.tabs.length > 1),
    ([command, label, detail]): Entry => ({
      key: "command:" + command,
      group: "Commands",
      label,
      detail,
      kind: "command",
      action: Action.cases.Command.make({ command }),
    }),
  );

  const ranked =
    query === ""
      ? [tabs, spaces, shell, closed]
      : [
          matching(tabs),
          matching(spaces),
          matching(shell),
          matching(extensions),
          typed,
          matching(web),
          matchingBookmarks(sources.bookmarks, matches),
          matching(history),
          matching(closed),
        ];

  return Array.dedupeWith(
    Array.flatMap(ranked, (entries) => Array.fromIterable(Iterable.take(entries, perGroup))),
    (a, b) => a.key === b.key,
  );
}
