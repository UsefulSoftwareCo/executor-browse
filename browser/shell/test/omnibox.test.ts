import { expect, it } from "@effect/vitest";
import { fallbackRow, formatOmniboxMatch, highlightParts, uniqueMatches } from "../src/omnibox.ts";

const site = {
  contents: "www.example.org/",
  destinationUrl: "https://www.example.org/",
  description: "Example",
  type: "history",
  relevance: 200,
};

const search = {
  contents: "example maps",
  destinationUrl: "https://search.example/search?q=example+maps&sourceid=chrome",
  description: "",
  type: "search",
  relevance: 150,
  isSearch: true,
};

it("keeps the first ranked destination across canonical URLs and search tracking parameters", () => {
  const other = { ...search, destinationUrl: "https://search.example/search?q=example" };

  expect(
    uniqueMatches([
      site,
      search,
      { ...site, destinationUrl: "https://WWW.example.org:443" },
      { ...search, destinationUrl: "https://search.example/search?oq=ex&q=example%20maps" },
      other,
    ]),
  ).toEqual([site, search, other]);
});

it("keeps the internal settings address out of autocomplete", () => {
  const internal = { ...site, destinationUrl: "about:blank#squishy-settings" };
  expect(uniqueMatches([internal, site])).toEqual([site]);
});

it("shows a search label without exposing provider URLs or favicons", () => {
  expect(formatOmniboxMatch({ ...search, faviconDataUrl: "icon" }, [])).toMatchObject({
    primary: "example maps",
    secondary: "Google Search",
    search: true,
    favicon: undefined,
  });
  expect(formatOmniboxMatch({ ...search, description: "Provider" }, []).secondary).toBe("Provider");
});

it("puts the title first and renders untitled addresses only once", () => {
  expect(formatOmniboxMatch(site, [])).toMatchObject({
    primary: "Example",
    secondary: "example.org",
    search: false,
    favicon: undefined,
  });
  expect(formatOmniboxMatch({ ...site, description: "" }, [])).toMatchObject({
    primary: "example.org",
    secondary: "",
  });
  expect(
    formatOmniboxMatch(
      { ...site, contents: "", description: "", destinationUrl: "https://www.example.org/docs/" },
      [],
    ).primary,
  ).toBe("example.org/docs");
});

it("prefers match icons, then exact tabs and finally same-origin tabs", () => {
  const origin = { url: "https://www.example.org/docs", favicon: "docs" };
  const exact = { url: site.destinationUrl, favicon: "home" };

  expect(formatOmniboxMatch({ ...site, faviconDataUrl: "match" }, [exact]).favicon).toBe("match");
  expect(formatOmniboxMatch(site, [origin, exact]).favicon).toBe("home");
  expect(formatOmniboxMatch(site, [origin]).favicon).toBe("docs");
  expect(formatOmniboxMatch(site, [{ ...origin, url: "http://www.example.org" }]).favicon).toBeUndefined();
});

it("splits literal highlights case-insensitively without treating markup as HTML", () => {
  expect(highlightParts("Go <b>gO</b> a+b", "go  a+b")).toEqual(["", "Go", " <b>", "gO", "</b> ", "a+b", ""]);
  expect(highlightParts("No query", " ")).toEqual(["No query"]);
});

it("uses the typed destination only for the fallback row", () => {
  expect(fallbackRow("example.org")).toMatchObject({ destinationUrl: "https://example.org", search: false });
  expect(fallbackRow("example maps")).toMatchObject({ search: true, secondary: "Search the web" });
});
