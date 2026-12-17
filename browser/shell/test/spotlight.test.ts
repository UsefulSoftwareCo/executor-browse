import { expect, it } from "@effect/vitest";
import { Array } from "effect";
import { spotlightEntries, type Sources } from "../src/spotlight.ts";
import { toUrl } from "../src/tabs.ts";

const sources: Sources = {
  tabs: [],
  spaces: [],
  extensions: [],
  bookmarks: [],
  closed: [],
  suggestions: [],
  history: [],
};

it("the command palette visits only as many bookmarks as it needs, even inside folders", () => {
  const visited: string[] = [];

  const bookmarks = Array.makeBy(20, (i) => ({
    id: "folder-" + i,
    title: "Folder " + i,
    children: Array.makeBy(10, (j) => ({
      id: i + "-" + j,
      get title() {
        visited.push(this.id);

        return j % 2 === 0 ? "Note " + this.id : "Travel " + this.id;
      },
      url: "https://example.test/" + i + "/" + j,
    })),
  }));

  const indexed = { ...sources, bookmarks };
  const empty = spotlightEntries("", indexed);
  expect(Array.some(empty, (entry) => entry.kind === "bookmark")).toBe(false);
  expect(visited).toEqual([]);
  const found = spotlightEntries("  NOTE ", indexed);
  expect(
    Array.map(
      Array.filter(found, (entry) => entry.kind === "bookmark"),
      (entry) => entry.key,
    ),
  ).toEqual(["bookmark:0-0", "bookmark:0-2", "bookmark:0-4", "bookmark:0-6", "bookmark:0-8", "bookmark:1-0"]);
  expect(visited).not.toContain("1-1");
  expect(spotlightEntries("19/9", indexed).at(-1)?.key).toBe("bookmark:19-9");
});

it("the omnibox and palette recognize host ports and query-only addresses before URL schemes", () => {
  for (const [input, url] of [
    ["localhost:3000", "http://localhost:3000"],
    ["localhost:5173/app?q=help", "http://localhost:5173/app?q=help"],
    ["127.0.0.1:8000", "http://127.0.0.1:8000"],
    ["[::1]:8080", "http://[::1]:8080"],
    ["[0:0:0:0:0:0:0:1]:41", "http://[0:0:0:0:0:0:0:1]:41"],
    ["[2001:db8::1]/docs", "https://[2001:db8::1]/docs"],
    ["localhost.example", "https://localhost.example"],
    ["example.org:8443/path", "https://example.org:8443/path"],
    ["bücher.example", "https://bücher.example"],
    ["example.org?query=hello", "https://example.org?query=hello"],
    ["example.org#intro", "https://example.org#intro"],
    ["https://localhost:4443/", "https://localhost:4443/"],
    ["chrome://settings", "chrome://settings"],
    ["mailto:hello@example.org", "mailto:hello@example.org"],
    ["my.app://welcome", "my.app://welcome"],
    ["/local/settings", "/local/settings"],
  ]) {
    expect(toUrl(input)).toBe(url);
    expect(spotlightEntries(input, sources)).toContainEqual(
      expect.objectContaining({
        key: "typed",
        detail: "Open address",
        action: expect.objectContaining({ url }),
      }),
    );
  }

  for (const text of ["find docs.example", "[a]", "example.org:70000", "123.456.789.345"]) {
    expect(toUrl(text)).toBe("https://www.google.com/search?q=" + encodeURIComponent(text));
  }
});
