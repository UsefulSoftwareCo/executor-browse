import { Array, Option, RegExp as Regex, String as Str } from "effect";
import type { Shell } from "@squishy/shell";
import { displayUrl, isSearch, settingsUrl, toUrl } from "./tabs.ts";

export function acceptsUpdate(
  event: typeof Shell.Event.cases.AutocompleteUpdated.Type,
  text: string,
  queryId?: number,
  initial?: number,
) {
  return (
    text !== "" &&
    event.input === text &&
    (queryId === undefined || event.queryId >= queryId) &&
    (initial === undefined || event.queryId >= initial)
  );
}

const searchMatch = (match: Shell.AutocompleteMatch) => match.isSearch ?? isSearch(match.destinationUrl);

function destinationKey(match: Shell.AutocompleteMatch) {
  const url = URL.parse(match.destinationUrl);

  if (url === null) {
    return match.destinationUrl;
  }

  const query = url.searchParams.get("q");

  if (searchMatch(match) && query !== null) {
    return url.origin + url.pathname + "?q=" + encodeURIComponent(query);
  }

  return url.href;
}

export function uniqueMatches(matches: readonly Shell.AutocompleteMatch[]) {
  const visible = Array.filter(matches, (match) => match.destinationUrl !== settingsUrl);
  return Array.dedupeWith(visible, (a, b) => destinationKey(a) === destinationKey(b));
}

export function highlightParts(primary: string, query: string) {
  const tokens = Array.map(Array.filter(Str.split(query, /\s+/), Str.isNonEmpty), Regex.escape);

  return tokens.length === 0
    ? [primary]
    : Str.split(primary, new RegExp("(" + Array.join(tokens, "|") + ")", "iu"));
}

type TabIcon = Pick<Shell.Tab, "url" | "favicon">;

function faviconFor(match: Shell.AutocompleteMatch, tabs: readonly TabIcon[]) {
  const origin = URL.parse(match.destinationUrl)?.origin;

  const find = (test: (url: string) => boolean) =>
    Option.getOrUndefined(Array.findFirst(tabs, (tab) => tab.favicon !== undefined && test(tab.url)))
      ?.favicon;

  return (
    match.faviconDataUrl ??
    find((url) => url === match.destinationUrl) ??
    (origin === undefined || origin === "null" ? undefined : find((url) => URL.parse(url)?.origin === origin))
  );
}

const clean = (url: string) => Str.replace(Str.replace(displayUrl(url), /^www\./i, ""), /\/$/, "");

export function formatOmniboxMatch(match: Shell.AutocompleteMatch, tabs: readonly TabIcon[]) {
  const search = searchMatch(match);
  const titled = match.description !== "" && match.description !== match.destinationUrl;

  return {
    destinationUrl: match.destinationUrl,
    search,
    favicon: search ? undefined : faviconFor(match, tabs),
    primary: search
      ? match.contents
      : titled
        ? match.description
        : clean(match.contents === "" ? match.destinationUrl : match.contents),
    secondary: search
      ? titled
        ? match.description
        : "Google Search"
      : titled
        ? clean(match.destinationUrl)
        : "",
  };
}

export function fallbackRow(text: string) {
  const destinationUrl = toUrl(text);
  const search = isSearch(destinationUrl);

  return {
    destinationUrl,
    search,
    favicon: undefined,
    primary: text,
    secondary: search ? "Search the web" : "",
  };
}
