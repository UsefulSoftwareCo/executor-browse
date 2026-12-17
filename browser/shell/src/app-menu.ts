import { keyHints } from "./shortcuts.ts";
import { Array } from "effect";
import type { Html } from "effect/ui/html";
import { Menu } from "effect/ui/kit";
import {
  PanelEvent as Event,
  PanelMsg,
  action,
  type PanelProps,
  type PanelMessage,
} from "./panel-message.ts";
import { settingsPageTitle, stepZoom, zoomPercent } from "./tabs.ts";

type Item = readonly [string, string, typeof Event.Type];

const commands: readonly (readonly Item[])[] = [
  [
    ["New Tab", keyHints.newTab, Event.NewTab()],
    ["New Window", keyHints.newWindow, Event.Window({ command: "newWindow" })],
    ["New Incognito Window", keyHints.newIncognitoWindow, Event.Window({ command: "newIncognitoWindow" })],
  ],
  [
    ["History", keyHints.history, Event.Page({ page: "history" })],
    ["Downloads", keyHints.downloads, Event.Page({ page: "downloads" })],
    ["Bookmarks", keyHints.bookmarks, Event.Page({ page: "bookmarks" })],
    ["Extensions", "", Event.Page({ page: "extensions" })],
  ],
  [
    ["Print", keyHints.print, Event.Window({ command: "print" })],
    ["Save Page", keyHints.savePage, Event.Window({ command: "savePage" })],
    ["Find in Page", keyHints.find, Event.Find()],
    ["View Source", keyHints.viewSource, Event.Window({ command: "viewSource" })],
    ["Developer Tools", keyHints.devtools, Event.DevTools()],
  ],
  [
    [settingsPageTitle, "", Event.SquishySettings()],
    ["Browser Settings", keyHints.settings, Event.Page({ page: "settings" })],
  ],
];

export function appMenu(h: Html.H<PanelMessage>, { kind, tab, tabId }: PanelProps) {
  const reload = kind === "reload";

  const groups: readonly (readonly Item[])[] = reload
    ? [
        [
          ["Reload", keyHints.reload, Event.Reload({ tabId, bypassCache: false })],
          ["Hard Reload (Bypass Cache)", keyHints.hardReload, Event.Reload({ tabId, bypassCache: true })],
        ],
      ]
    : commands;

  const items = Array.flatten(groups);
  const factor = tab?.zoomFactor ?? 1;

  const zoom = (name: string, text: string, zoomFactor: number) =>
    h.button
      .attr("aria-label", name)
      .disabled(tabId === undefined || factor === zoomFactor)
      .on("click", PanelMsg.Zoom({ tabId: tabId ?? "", zoomFactor }))
      .children(text);

  return Menu(h, {
    props: {
      open: true,
      modal: false,
      topLayer: false,
      finalFocus: false,
      // Scrolling an item under a stationary pointer must not redirect Enter.
      highlightItemOnHover: false,
      items: Array.map(items, ([label]) => ({ label, value: label })),
    },
    onEmit: {
      RequestedClose: () => action(Event.Close()),
      RequestedOpen: () => undefined,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      Picked: ({ value }) => {
        for (const [label, , event] of items) {
          if (label === value) {
            return action(event);
          }
        }

        return undefined;
      },
    },
    view: (menu) =>
      menu
        .positioner(h.div)
        .style({ display: "contents" })
        .children(
          menu
            .popup(h.div)
            .attr("aria-label", reload ? "Reload options" : "More")
            .children(
              Array.flatMap(groups, (group, i) => [
                i > 0 && h.hr,
                i === 1 &&
                  h.div
                    .class("inline-zoom")
                    .children(
                      h.span("Zoom"),
                      zoom("Zoom out", "−", stepZoom(factor, -1)),
                      zoom("Reset zoom", zoomPercent(factor), 1),
                      zoom("Zoom in", "+", stepZoom(factor, 1)),
                    ),
                i === 1 && h.hr,
                ...Array.map(group, ([label, shortcut]) =>
                  menu
                    .item({ element: h.div, value: label, closeOnClick: false })
                    .class("chrome-item")
                    .attr("data-shortcut", shortcut)
                    .children(label),
                ),
              ]),
            ),
        ),
  });
}
