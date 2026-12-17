import { Array, Effect, Order, Queue, Schema as S, Stream, String as Str } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Shell } from "@squishy/shell";
import type { BookmarksBarMode, SetupStep } from "./workspace.ts";
import type { Live } from "./layouts.ts";
import { bookmarkDrop, bookmarkMime, marker, clearMarker, dragOver } from "./tab-reorder.ts";
import { Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import { Bus } from "./bus.ts";
import { barItems, shortcutLabel, siteIcon } from "./bookmarks.ts";
import { icon, spaceSymbol } from "./view.ts";
import { keyHints } from "./shortcuts.ts";
import { bookmarkOverflow, bookmarkRef, type Message, type Model, Msg } from "./model.ts";
import type { H } from "./view.ts";

interface Shortcut {
  readonly url: string;
  readonly title: string;
  readonly profileIcons?: boolean;
}

function webUrl(url: string) {
  const parsed = URL.parse(url);

  return (parsed?.protocol === "https:" || parsed?.protocol === "http:") &&
    parsed.username === "" &&
    parsed.password === ""
    ? parsed
    : undefined;
}

const byVisits = Order.combine(
  Order.mapInput(Order.Number, (item: Shell.HistoryItem) => -item.visitCount),
  Order.mapInput(Order.Number, (item: Shell.HistoryItem) => -item.lastVisitTime),
);

/** Rank origins by total visits and link to the most visited page on each. */
export function topSites(history: readonly Shell.HistoryItem[]) {
  const sites = new Map<string, Shell.HistoryItem>();

  for (const item of Array.sort(history, byVisits)) {
    const origin = webUrl(item.url)?.origin;

    if (origin !== undefined && item.visitCount > 0) {
      const site = sites.get(origin);
      sites.set(
        origin,
        site === undefined
          ? item
          : {
              ...site,
              visitCount: site.visitCount + item.visitCount,
              lastVisitTime: Math.max(site.lastVisitTime, item.lastVisitTime),
            },
      );
    }
  }

  return Array.take(Array.sort([...sites.values()], byVisits), 8);
}

const ProfileIcon = Html.component({
  name: "ProfileIcon",
  props: S.Struct({ url: S.String, initial: S.String }),
  model: S.Null,
  message: S.Never,
  queries: {
    image: {
      query: Shell.BookmarkFavicon,
      args: ({ props }) => ({ url: props.url }),
      dropPrevious: true,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const image = h.queries.image;

    return AsyncResult.isSuccess(image) && image.value !== null
      ? h.img.attr("src", image.value).attr("alt", "")
      : h.span(h.props.initial);
  },
});

export function shortcutIcon<M>(
  h: Html.H<M>,
  tabs: readonly Shell.Tab[],
  node: Shell.Bookmark | Shortcut,
  visible = true,
) {
  if (node.url === undefined) {
    return icon(h, "folder");
  }

  const favicon = siteIcon(tabs, node.url);
  const host = Str.replace(URL.parse(node.url)?.hostname ?? node.title, /^www\./, "");
  const initial = Str.toUpperCase(Str.slice(host, 0, 1));

  return h.span
    .class("shortcut-icon")
    .attr("aria-hidden", "true")
    .children(
      favicon !== undefined
        ? h.img.attr("src", favicon).attr("alt", "")
        : visible && node.profileIcons === true
          ? ProfileIcon(h, {
              key: "id" in node ? node.id : node.url,
              props: { url: node.url, initial },
            })
          : initial,
    );
}

function link(
  h: H,
  tabId: string,
  live: Live,
  target: Shortcut | { bookmark: Shell.Bookmark; mode: BookmarksBarMode },
  visible = true,
) {
  const node = "bookmark" in target ? target.bookmark : target;
  const label = shortcutLabel(node);

  const open = (background: boolean) =>
    "bookmark" in target && node.url === undefined
      ? Msg.ShowFolder({ tabId, node: target.bookmark, mode: target.mode })
      : Msg.OpenShortcut({ tabId, url: node.url ?? "", background });

  const button = h.button
    .attr("title", node.url ?? label)
    .attr("aria-label", label)
    .on("click", ({ meta, ctrl }) => open(meta || ctrl))
    .on("mouseup", ({ button }) => (button === 1 ? open(true) : undefined), { preventDefault: true });

  const item =
    "bookmark" in target
      ? button
          .key(target.bookmark.id)
          .ref(bookmarkRef(target.bookmark.id))
          .on(
            "contextmenu",
            ({ x, y }) =>
              Msg.ShowOverlay({
                message: Bus.cases.BookmarkMenu.make({
                  node: target.bookmark,
                  tabId,
                  mode: target.mode,
                  x,
                  y,
                }),
              }),
            { preventDefault: true },
          )
      : button;

  return item.children(
    shortcutIcon(h, live.tabs, node, visible),
    h.span.class("shortcut-title").children(label),
  );
}

// Measure the natural row, including the items beyond the clip, so resizing can bring them back.
export const watchBar = Mount.makeStream("shell/BookmarkWidths", {}, (bar: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const row = bar.firstElementChild;

        const observer = new ResizeObserver(() => {
          if (row === null) {
            return;
          }

          const right = bar.getBoundingClientRect().right - 8;

          const count =
            row.getBoundingClientRect().right <= right
              ? row.childElementCount
              : Array.takeWhile(
                  [...row.children],
                  (child) => child.getBoundingClientRect().right <= right - 30,
                ).length;

          Queue.offerUnsafe(queue, count);
        });

        observer.observe(bar);

        if (row !== null) {
          observer.observe(row);
        }

        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ),
  ),
);

export function bookmarksBar(
  h: H,
  model: Model,
  tabId: string,
  mode: BookmarksBarMode,
  live: Live,
  capacity: Model["bookmarkCapacity"],
  height: number,
) {
  const items = barItems(live.bookmarks);
  const count = capacity ?? items.length;

  return h.nav
    .class("bookmark-bar")
    .attr("aria-label", "Bookmarks Bar")
    .style({ height: height + "px" })
    .on(
      "contextmenu",
      ({ x, y }) =>
        Msg.ShowOverlay({ message: Bus.cases.BookmarkMenu.make({ node: null, tabId, mode, x, y }) }),
      { preventDefault: true },
    )
    .onMount(watchBar({}).pipe(Mount.map((count) => Msg.BookmarkCapacity({ count }))))
    .children(
      h.div.class("bookmark-items").children(
        Array.map(items, (node, index) =>
          link(h, tabId, live, { bookmark: node, mode }, capacity !== null && index < capacity)
            .draggable({ [bookmarkMime]: node.id }, { effectAllowed: "move" })
            .dropTarget({ accepts: [bookmarkMime], dropEffect: "move" })
            .attr(
              "data-insert",
              model.dragMarker?.id === "bookmark:" + node.id ? model.dragMarker.edge : undefined,
            )
            .on("dragover", dragOver(model, marker("bookmark:" + node.id, "x", node.url === undefined)))
            .on("dragleave", clearMarker)
            .on("dragend", clearMarker)
            .on("drop", bookmarkDrop(items, node, index))
            .style({
              visibility: index < count ? "visible" : "hidden",
            }),
        ),
      ),
      items.length === 0 &&
        h.span.class("bookmark-hint").children("Save a page here with ", h.kbd(keyHints.bookmark)),
      count < items.length &&
        h.button
          .ref(bookmarkOverflow)
          .class("bookmark-overflow")
          .attr("aria-label", "More bookmarks")
          .on("click", Msg.ShowFolder({ node: { overflow: Array.drop(items, count) }, tabId, mode }))
          .children("»"),
    );
}

function welcome(h: H, live: Live, completed: readonly (typeof SetupStep.Type)[]) {
  const task = (step: typeof SetupStep.Type, label: string, action: Message, automatic = false) => {
    const checked = automatic || Array.contains(completed, step);

    return h.li
      .class(checked && "complete")
      .children(
        h.input
          .attr("type", "checkbox")
          .attr("aria-label", label)
          .checked(checked)
          .disabled(automatic)
          .on("change", Msg.ToggleSetup({ step })),
        h.button.on("click", action).children(
          step === "agent" ? spaceSymbol(h, "lucide:bot") : icon(h, step === "sync" ? "sync" : "download"),
          label,
          icon(h, "forward"),
        ),
      );
  };

  return h.div.class("welcome").children(
    h.h1("Welcome to Squishy"),
    h.p.class("welcome-hint").children("Start browsing or choose a shortcut."),
    h.ul
      .class("welcome-setup")
      .attr("aria-label", "Set up Squishy")
      .children(
        task("import", "Import from another browser", Msg.OpenImport()),
        task("agent", "Connect an agent", Msg.OpenAgentSettings(), live.agentConnected),
        task("sync", "Sync devices", Msg.OpenSyncSettings(), live.devicePaired),
      ),
  );
}

export function newTabPage(h: H, tabId: string, live: Live, model: Model) {
  const sites = live.incognito === false ? topSites(live.history) : [];

  return [
    sites.length === 0 && h.img.class("new-tab-pip").attr("src", "/mark.svg").attr("alt", "Pip"),
    sites.length > 0 &&
      h.nav
        .class("top-sites")
        .attr("aria-label", "Top sites")
        .children(Array.map(sites, (node) => link(h, tabId, live, node))),
    live.incognito === false && model.preferences === "ready" && welcome(h, live, model.completedSetup ?? []),
  ];
}
