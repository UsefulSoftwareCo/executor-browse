import { Array, Option, String as Str, Struct } from "effect";
import { Shell } from "@squishy/shell";
import type { WorkspaceSpace } from "./workspace.ts";

type Tab = Shell.Tab;

/** The browser's own partition, outside every context. Every shell has its space. */
export const defaultContextId = "default";

const defaultSpace: WorkspaceSpace = { id: defaultContextId, label: "Default", color: "#8b6cf6" };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hue = (text: string) =>
  Array.reduce(
    Array.fromIterable(text),
    7,
    (n, ch) => (n * 31 + Option.getOrElse(Str.charCodeAt(ch, 0), () => 0)) % 360,
  );

/** The space `contextId` belongs to: a saved one, the default one, or one named after the id. */
export function spaceOf(contextId: string, saved: readonly WorkspaceSpace[]): WorkspaceSpace {
  const named = Array.findFirst(saved, (space) => space.id === contextId);

  if (Option.isSome(named)) {
    return named.value;
  }

  if (contextId === defaultContextId) {
    return defaultSpace;
  }

  return {
    id: contextId,
    // A context the workspace doesn't name, such as one another device made, by its UUID's start.
    label: uuidPattern.test(contextId)
      ? "Space " + Str.slice(contextId, 0, 8)
      : Str.capitalize(Str.replaceAll(contextId, /[-_]+/g, " ")),
    color: "hsl(" + hue(contextId) + " 70% 55%)",
  };
}

export function contextColor(contextId: string, saved: readonly WorkspaceSpace[]) {
  return spaceOf(contextId, saved).color ?? "hsl(" + hue(contextId) + " 70% 55%)";
}

export function contextLabel(contextId: string, saved: readonly WorkspaceSpace[]) {
  return spaceOf(contextId, saved).label;
}

/** Every space to show: the default one, the saved spaces and any other context a tab uses, in that order. */
export function spaceList(tabs: readonly Tab[], saved: readonly WorkspaceSpace[]): WorkspaceSpace[] {
  const spaces = new Map([[defaultContextId, spaceOf(defaultContextId, saved)]]);

  for (const space of saved) {
    if (!spaces.has(space.id)) {
      spaces.set(space.id, space);
    }
  }

  for (const { contextId } of tabs) {
    if (!spaces.has(contextId)) {
      spaces.set(contextId, spaceOf(contextId, []));
    }
  }

  return Array.fromIterable(spaces.values());
}

export function activeTab(tabs: readonly Tab[]) {
  return Array.findFirst(tabs, (tab) => tab.active);
}

/** The highlighted tab can lead the browser's active page while a switch is in flight. */
export function pendingTab(tabs: readonly Tab[], contextId?: string, id?: string) {
  return id === undefined
    ? undefined
    : Option.getOrUndefined(Array.findFirst(tabs, (tab) => tab.id === id && tab.contextId === contextId));
}

/** Hide closing rows immediately, including while the native strip still contains them. */
export function withoutClosingTabs(tabs: readonly Tab[], closing: readonly string[]) {
  if (closing.length === 0) {
    return tabs;
  }

  const hidden = new Set(closing);

  return Array.filter(tabs, (tab) => !hidden.has(tab.id));
}

// Chromium keeps the tab and its history, while the trusted shell draws the page.
export const settingsPageTitle = "Executor Browse Settings";
export const settingsUrl = "about:blank#squishy-settings";

export const isBlankUrl = (url: string) =>
  url === "" || url === "about:blank" || Str.startsWith("chrome://newtab")(url);

export function tabTitle(tab: Pick<Shell.ClosedTab, "title" | "url" | "kind">) {
  if (tab.url === undefined) {
    return tab.title || "Closed " + (tab.kind ?? "tab");
  }

  if (tab.url === settingsUrl) {
    return settingsPageTitle;
  }

  if (
    tab.title !== undefined &&
    Str.isNonEmpty(tab.title) &&
    tab.title !== "about:blank" &&
    tab.title !== tab.url
  ) {
    return tab.title;
  }

  return isBlankUrl(tab.url) ? "New Tab" : tab.url;
}

export function initial(tab: Tab) {
  const host = Option.getOrUndefined(Option.fromNullishOr(URL.parse(tab.url)))?.hostname;

  return Str.toUpperCase(Str.slice(Str.replace(host ?? tabTitle(tab), /^www\./, ""), 0, 1));
}

const searchUrl = "https://www.google.com/search?q=";

const address =
  /^(?:localhost|[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)+|\[[a-f\d:.]+\])(?::\d+)?(?:[/?#]\S*)?$/iu;

/** What the omnibox opens for typed text: a URL as is, a bare host over HTTPS, a shell path, or a search. */
export function toUrl(text: string) {
  const input = Str.trim(text);

  // A host and port like localhost:3000 is also a syntactically valid custom scheme.
  if (address.test(input)) {
    const parsed = URL.parse("https://" + input);

    if (parsed === null) {
      return searchUrl + encodeURIComponent(input);
    }

    const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(parsed.hostname);

    return (local ? "http://" : "https://") + input;
  }

  if (/^[a-z][a-z\d+.-]*:/i.test(input) && URL.canParse(input)) {
    return input;
  }

  if (Str.startsWith("/")(input)) {
    return input;
  }

  return searchUrl + encodeURIComponent(input);
}

export const isSearch = (url: string) => Str.startsWith(searchUrl)(url);

/** The address the omnibox shows at rest: no scheme, no `www.`, no lone trailing slash, nothing for a blank tab. */
export function displayUrl(url: string) {
  if (url === settingsUrl || isBlankUrl(url)) {
    return "";
  }

  return Option.match(Option.fromNullishOr(URL.parse(url)), {
    onNone: () => url,
    onSome: (parsed) =>
      parsed.protocol === "http:" || parsed.protocol === "https:"
        ? Str.replace(parsed.host, /^www\./, "") +
          (parsed.pathname === "/" ? "" : parsed.pathname) +
          parsed.search +
          parsed.hash
        : url,
  });
}

export function closedTabDetail(tab: Shell.ClosedTab) {
  if (tab.url === undefined) {
    return tab.tabCount === undefined ? "" : String(tab.tabCount) + " tabs";
  }

  return tab.url === settingsUrl || isBlankUrl(tab.url) ? "" : tab.url;
}

export function tabDetail(tab: Tab, spaces: readonly WorkspaceSpace[]) {
  const space = contextLabel(tab.contextId, spaces);
  const url = displayUrl(tab.url);

  return url === "" ? space : space + " · " + url;
}

/** Whether the tab is listed under Agents. One the person pins is theirs from then on. */
export const isAgentTab = (tab: Tab) => tab.agent === "opened" && !tab.pinned;

/** The sidebar and shortcuts share the strip order within each group, with the agents' tabs last. */
export function orderedTabs(tabs: readonly Tab[], contextId: string): Tab[] {
  const regular: Tab[] = [];
  const pinned: Tab[] = [];
  const agents: Tab[] = [];

  for (const tab of tabs) {
    if (tab.contextId === contextId) {
      (tab.pinned ? pinned : isAgentTab(tab) ? agents : regular).push(tab);
    }
  }

  return [...pinned, ...regular, ...agents];
}

/** Where Ctrl+Tab goes: an agent's tab joins once the person has had it in front. */
export const visitedTabs = (tabs: readonly Tab[], contextId: string) =>
  Array.filter(orderedTabs(tabs, contextId), (tab) => !isAgentTab(tab) || tab.active || tab.lastActiveAt > 0);

/** `agent-browse` puts this before the title of a page only the person can continue, such as a passkey. */
const needsYouMark = "🔑 Needs you: ";

export const needsYou = (tab: Tab) => isAgentTab(tab) && Str.startsWith(needsYouMark)(tab.title);

/** Chrome's zoom levels, which ⌘= and ⌘- step through. */
export const zoomLevels = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** The next zoom level up (`1`) or down (`-1`) from `current`, staying at the ends. */
export function stepZoom(current: number, direction: 1 | -1) {
  const next =
    direction === 1
      ? Array.findFirst(zoomLevels, (level) => level > current + 0.001)
      : Array.findLast(zoomLevels, (level) => level < current - 0.001);

  return Option.getOrElse(next, () => current);
}

export const zoomPercent = (factor: number) => Math.round(factor * 100) + "%";

const tabFields = Struct.keys(Shell.Tab.fields);

const sameTab = (a: Tab, b: Tab) => a === b || Array.every(tabFields, (key) => a[key] === b[key]);

/** Host snapshots contain fresh objects even for rows that haven't changed. */
export function reconcileTabs(previous: readonly Tab[], incoming: readonly Tab[]) {
  if (previous === incoming || previous.length === 0) {
    return incoming;
  }

  let changed = previous.length !== incoming.length;

  const next = Array.map(incoming, (tab, index) => {
    const old = previous[index];

    if (old !== undefined && sameTab(old, tab)) {
      return old;
    }

    changed = true;

    return tab;
  });

  return changed ? next : previous;
}

/** A metadata notification can contain strip state from before the latest activation. */
export function patchMetadata(tabs: readonly Tab[], tab: Tab) {
  const at = Array.findFirstIndex(tabs, (item) => item.id === tab.id);

  if (Option.isNone(at)) {
    return tabs;
  }

  const current = tabs[at.value];

  const next = {
    ...tab,
    active: current.active,
    contextId: current.contextId,
    windowId: current.windowId,
    pinned: current.pinned,
    openerTabId: current.openerTabId,
    index: current.index,
  };

  return sameTab(current, next) ? tabs : tabs.with(at.value, next);
}
