import { Array, Record } from "effect";

/** The part of a supervised process record that `processTarget` reads: its named service URLs. */
export interface VisibleProcess {
  readonly urls: { readonly [name: string]: string };
}

/** Resolve a process's web endpoint: its `web` or `http` URL first, then any other HTTP(S) URL. */
export function processTarget(p: VisibleProcess) {
  for (const input of [p.urls.web, p.urls.http, ...Record.values(p.urls)]) {
    const url = input === undefined ? null : URL.parse(input);

    if (
      url !== null &&
      Array.contains(["http:", "https:"], url.protocol) &&
      url.username === "" &&
      url.password === ""
    ) {
      return { url: url.href };
    }
  }
}
