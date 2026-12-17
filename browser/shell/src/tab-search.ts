import { Array, Option, String as Str } from "effect";
import type { Shell } from "@squishy/shell";
import { Action, type Entry, type Results } from "./spotlight.ts";
import { displayUrl, tabDetail, tabTitle } from "./tabs.ts";
import type { WorkspaceSpace } from "./workspace.ts";

const matches = (query: string, title: string, url: string) =>
  Str.includes(Str.toLowerCase(title + " " + url), query);

const openTabs = (query: string, tabs: readonly Shell.Tab[]) =>
  query === "" ? tabs : Array.filter(tabs, (tab) => matches(query, tabTitle(tab), tab.url));

const recentTabs = (query: string, tabs: readonly Shell.ClosedTab[]) =>
  query === "" ? tabs : Array.filter(tabs, (tab) => matches(query, tabTitle(tab), tab.url ?? ""));

/** Keep the highlighted page when tabs move. Closing the last open result selects its neighbor. */
export function tabSearchCursor(
  text: string,
  cursor: number,
  previous: readonly Shell.Tab[],
  incoming: readonly Shell.Tab[],
  closed: readonly Shell.ClosedTab[],
) {
  const query = Str.toLowerCase(Str.trim(text));
  const before = openTabs(query, previous);
  const after = openTabs(query, incoming);
  const selected = before[cursor];

  if (selected === undefined) {
    const recent = cursor - before.length;

    return recentTabs(query, closed)[recent] === undefined ? cursor : after.length + recent;
  }

  if (after[cursor]?.id === selected.id) {
    return cursor;
  }

  return Option.getOrElse(
    Array.findFirstIndex(after, (tab) => tab.id === selected.id),
    () => Math.max(0, Math.min(cursor, after.length - 1)),
  );
}

export function tabSearch(
  text: string,
  tabs: readonly Shell.Tab[],
  closed: readonly Shell.ClosedTab[],
  spaces: readonly WorkspaceSpace[],
): Results {
  const query = Str.toLowerCase(Str.trim(text));
  const open = openTabs(query, tabs);
  const recent = recentTabs(query, closed);

  const keys = [
    ...Array.map(open, (tab) => "open:" + tab.id),
    ...Array.map(recent, (tab) => "closed:" + tab.sessionId),
  ];

  const metadata = (tab: Shell.Tab | Shell.ClosedTab): Pick<Entry, "audio" | "favicon"> => {
    const image = tab.favicon === undefined ? {} : { favicon: tab.favicon };

    if (!("muted" in tab) || (!tab.muted && !tab.audible)) {
      return image;
    }

    return { ...image, audio: tab.muted ? "muted" : "speaker" };
  };

  return {
    keys,
    startsGroup: (index) => index === 0 || index === open.length,
    at: (index) => {
      if (index < open.length) {
        const tab = open[index];

        return {
          kind: "tab",
          key: keys[index],
          group: "Open tabs",
          label: tabTitle(tab),
          detail: tabDetail(tab, spaces),
          ...metadata(tab),
          action: Action.cases.FocusTab.make({ tabId: tab.id }),
        };
      }

      const tab = recent[index - open.length];

      return {
        kind: "closed",
        key: keys[index],
        group: "Recently closed",
        label: tabTitle(tab),
        detail: displayUrl(tab.url ?? ""),
        ...metadata(tab),
        action: Action.cases.Restore.make({ sessionId: tab.sessionId }),
      };
    },
  };
}
