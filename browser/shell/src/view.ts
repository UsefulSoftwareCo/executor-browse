import { Array, Option, String as Str } from "effect";
import type { Html } from "effect/ui/html";
import type { Shell } from "@squishy/shell";
import { type Message } from "./model.ts";
import type { WorkspaceSpace } from "./workspace.ts";
import { drawing } from "./space-icons.ts";
import { defaultContextId, initial, tabTitle } from "./tabs.ts";

export type H = Html.H<Message>;

const paths = {
  speaker: "M4 9v6h4l5 4V5L8 9Zm12.5-.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12",
  muted: "M4 9v6h4l5 4V5L8 9Zm12 1 5 5m0-5-5 5",
  globe:
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3 12h18M12 3c2.5 2.6 3.5 5.6 3.5 9s-1 6.4-3.5 9c-2.5-2.6-3.5-5.6-3.5-9s1-6.4 3.5-9Z",
  puzzle:
    "M4.5 5.5h3.5v-1a2.5 2.5 0 0 1 5 0v1h3.5a2 2 0 0 1 2 2V11h1a2.5 2.5 0 0 1 0 5h-1v3.5a2 2 0 0 1-2 2H13v-1a2.5 2.5 0 0 0-5 0v1H4.5a2 2 0 0 1-2-2V16h1a2.5 2.5 0 0 0 0-5h-1V7.5a2 2 0 0 1 2-2Z",
  home: "m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-5v-7h-4v7H5a2 2 0 0 1-2-2Z",
  briefcase:
    "M4 7h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2Zm4 0V5q0-2 2-2h4q2 0 2 2v2M2 12q10 4 20 0M12 12v3",
  person: "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4 21a8 6 0 0 1 16 0Z",
  plus: "M12 5v14M5 12h14",
  back: "M20 12H4m7-7-7 7 7 7",
  forward: "M4 12h16m-7-7 7 7-7 7",
  reload: "M19 12a7 7 0 1 1-2.05-4.95L19 9m0-4.5V9h-4.5",
  close: "m6 6 12 12M18 6 6 18",
  minimize: "M4 12h16",
  maximize: "M5 5h14v14H5Z",
  unmaximize: "M4 8h12v12H4ZM8 8V4h12v12h-4",
  sidebar: "M5 5h14q1 0 1 1v12q0 1-1 1H5q-1 0-1-1V6q0-1 1-1Zm4.5 0v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6",
  sync: "M3 10a9 9 0 0 1 15-4l3 3M21 4v5h-5M21 14a9 9 0 0 1-15 4l-3-3M3 20v-5h5",
  appearance:
    "M3 7h5m4 0h9M3 17h10m4 0h4M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm5 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  more: "M12 5h.01M12 12h.01M12 19h.01",
  external: "M5 19 19 5M7 5h12v12",
  play: "M8 5v14l11-7Z",
  pause: "M8 5v14m8-14v14",
  download: "M12 4v11m-5-5 5 5 5-5M5 20h14",
  pin: "M9 4h6l-1 6 3 3H7l3-3Zm3 9v7",
  window: "M4 6h11v9H4Zm5 4h11v9H9Z",
  split: "M3 5h18v14H3ZM12 5v14",
  pointer: "m5 3 14 7-6 2.5L10 19Z",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6Z",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-5v-5m0-3h.01",
  tab: "M4 5h16v14H4ZM4 9h16",
  history: "M12 7v5l3 2M3.5 12a8.5 8.5 0 1 0 2.5-6M3 4v4h4",
  star: "M12 2.7l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3.1-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9Z",
  folder: "M3 7V5h7l2 2h9v12H3Z",
  bookmark: "M7 4h10v16l-5-4-5 4Z",
  restore: "M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
  command: "M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3Z",
  dot: "M12 12h.01",
  up: "m6 15 6-6 6 6",
  down: "m6 9 6 6 6-6",
  zoom: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6M10 7v6M7 10h6",
};

export type IconName = keyof typeof paths;

function vector<Msg>(h: Html.H<Msg>) {
  return h.svg.attrs({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.9",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
}

export function icon<Msg>(h: Html.H<Msg>, name: IconName) {
  return vector(h).children(h.path.attr("d", paths[name]));
}

const graphemes = new Intl.Segmenter();

export function automaticIcon({ id, label }: WorkspaceSpace) {
  if (id === defaultContextId) {
    return "icon:home";
  }

  if (label === "Work") {
    return "icon:briefcase";
  }

  return label === "Personal" ? "icon:person" : undefined;
}

export function spaceSymbol<Msg>(h: Html.H<Msg>, value: string) {
  if (value === "icon:home") {
    return icon(h, "home");
  }

  if (value === "icon:briefcase") {
    return icon(h, "briefcase");
  }

  if (value === "icon:person") {
    return icon(h, "person");
  }

  if (Str.startsWith(value, "lucide:")) {
    const parts = drawing(Str.slice(value, 7));

    return parts !== undefined
      ? vector(h).children(Array.map(parts, ([tag, attrs]) => h[tag].attrs(attrs)))
      : icon(h, "folder");
  }

  return value;
}

export function spaceIcon<Msg>(h: Html.H<Msg>, space: WorkspaceSpace, value?: string) {
  const chosen = value ?? automaticIcon(space);

  return h.span
    .class("space-icon")
    .attr("aria-hidden", "true")
    .children(
      chosen === undefined
        ? (graphemes.segment(space.label).containing(0)?.segment ?? icon(h, "folder"))
        : spaceSymbol(h, chosen),
    );
}

export function iconButton(h: H, name: IconName, label: string, message: Message, shortcut?: string) {
  return h.button
    .class("icon")
    .attr("aria-label", label)
    .attr("title", shortcut === undefined ? label : label + " (" + shortcut + ")")
    .on("click", message)
    .children(icon(h, name));
}

const hueOf = (title: string) =>
  Array.reduce(
    Array.fromIterable(title),
    120,
    (n, ch) => (n * 31 + Option.getOrElse(Str.charCodeAt(ch, 0), () => 0)) % 360,
  );

export function extensionIcon<Msg>(h: Html.H<Msg>, ext: Shell.Extension) {
  return ext.iconDataUrl === ""
    ? h.span.class("extension-initial").attr("aria-hidden", "true").children(ext.name[0])
    : h.img.attr("src", ext.iconDataUrl).attr("alt", "");
}

export function favicon(h: H, tab: Shell.Tab) {
  return tab.favicon === undefined
    ? h.span
        .class("favicon", "letter")
        .style({ "--hue": String(hueOf(tabTitle(tab))) })
        .attr("aria-hidden", "true")
        .children(initial(tab))
    : h.img.class("favicon").attr("src", tab.favicon).attr("alt", "");
}

export function contextDot(h: H, contextId: string, color: string) {
  return h.i.class("context-dot").style({ "--context": color }).attr("title", contextId);
}
