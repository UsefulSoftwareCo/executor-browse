import { SettingsPage } from "./settings-page.ts";
import { BrowserPanel } from "./browser-panel.ts";
import { settingsPageTitle, settingsUrl, spaceList } from "./tabs.ts";
import type { WorkspaceSpace } from "./workspace.ts";
import { Array, Match, Option, Predicate } from "effect";
import { AsyncResult } from "effect/reactivity";
import { extensionIcon, icon } from "./view.ts";
import { type Html, HtmlKeyboard } from "effect/ui/html";
import { Dialog, Menu } from "effect/ui/kit";
import { Shell, type HistoryEntries } from "@squishy/shell";
import { bookmarkUrls, children, flattenBookmarks, shortcutLabel, validNewBookmark } from "./bookmarks.ts";
import { Bus } from "./bus-message.ts";
import { shortcutIcon } from "./new-tab.ts";
import {
  type AccessReview,
  type Editor,
  type Message,
  OverlayMsg as Msg,
  type Popup,
} from "./overlay-message.ts";
import type { Size } from "./model.ts";

type H = Html.H<Message>;

const dismiss = () => Msg.PopupClose();

function panel(h: H, viewport: Size, x: number, y: number, width: number, height: number) {
  const left = Math.max(6, Math.min(x, viewport.width - width - 6));
  const top = Math.max(6, Math.min(y, viewport.height - height - 6));

  return Shell.overlay(h, { open: true })
    .class("glass")
    .style({ left: left + "px", top: top + "px", width: width + "px" })
    .on("overlay-dismiss", dismiss);
}

function editor(
  h: H,
  popup: typeof Editor.Type,
  viewport: Size,
  star: Shell.Rect,
  bookmarks: readonly Shell.Bookmark[],
) {
  const { page, draft, original } = popup;
  const folder = draft.url === undefined;
  const editTitle = page ? "Bookmarked" : folder ? "Rename Folder" : "Edit Bookmark";
  const title = original === null ? (folder ? "Add Folder" : "Add Bookmark") : editTitle;
  const width = 320;
  const x = page ? (star.x > 0 ? star.x + star.width : viewport.width - 12) - width : popup.x;
  const y = page ? (star.y > 0 ? star.y + star.height + 6 : 44) : popup.y;
  const folders = Array.filter(flattenBookmarks(bookmarks), (node) => node.url === undefined);
  const enter = HtmlKeyboard.shortcuts([{ key: "Enter", whileTyping: true, message: Msg.BookmarkSave() }]);

  return Dialog(h, {
    key: "bookmark",
    props: { open: true, topLayer: false, finalFocus: false },
    onEmit: { RequestedClose: dismiss, RequestedOpen: () => undefined, Settled: () => undefined },
    view: (dialog) =>
      panel(h, viewport, x, y, width, folder ? 146 : page ? 190 : 234)
        .class("bookmark-editor")
        .children(
          dialog.portal(h.div)?.children(
            dialog
              .popup(h.div)
              .attr("aria-label", title)
              .children(
                h.h3(title),
                h.label(
                  "Title",
                  dialog
                    .initialFocus(h.input)
                    .attr("aria-label", "Title")
                    .value(draft.title)
                    .on("input", ({ value }) => Msg.BookmarkDraft({ field: "title", value }))
                    .on("keydown", enter, { preventDefault: true }),
                ),
                !page &&
                  draft.url !== undefined &&
                  h.label(
                    "URL",
                    h.input
                      .attr("aria-label", "URL")
                      .value(draft.url)
                      .on("input", ({ value }) => Msg.BookmarkDraft({ field: "url", value }))
                      .on("keydown", enter, { preventDefault: true }),
                  ),
                !folder &&
                  h.label(
                    "Folder",
                    h.select
                      .attr("aria-label", "Folder")
                      .on("change", ({ value }) => Msg.BookmarkDraft({ field: "parentId", value }))
                      .children(
                        Array.map(folders, (node) =>
                          h.option
                            .key(node.id)
                            .attr("value", node.id)
                            .selected(node.id === draft.parentId)
                            .children(node.title),
                        ),
                      ),
                  ),
                h.div.class("actions").children(
                  page && original !== null
                    ? h.button
                        .on("click", Msg.BookmarkAction({ node: original, action: "delete" }))
                        .children("Remove")
                    : h.button.on("click", Msg.PopupClose()).children("Cancel"),
                  h.button
                    .class("primary")
                    .disabled(original === null && !validNewBookmark(draft))
                    .on("click", Msg.BookmarkSave())
                    .children(page ? "Done" : "Save"),
                ),
              ),
          ),
        ),
  });
}

interface Item {
  readonly label: string;
  readonly pick: Message;
  readonly node?: Shell.Bookmark;
  readonly tooltip?: string;
  readonly separator?: boolean;
}

function itemsFor(
  popup: Exclude<
    Popup,
    | typeof AccessReview.Type
    | typeof Bus.cases.BrowserPanel.Type
    | typeof Editor.Type
    | typeof Bus.cases.Extensions.Type
  >,
  history: HistoryEntries,
): Item[] {
  if (Predicate.isTagged(popup, "ExtensionMenu")) {
    const { extensionId } = popup;

    return [
      { label: "Unpin", pick: Msg.SetExtensionPin({ extensionId, pinned: false }) },
      { label: "Manage extension", pick: Msg.ManageExtensions({ extensionId }) },
    ];
  }

  if (Predicate.isTagged(popup, "HistoryMenu")) {
    const entries = Array.filter(history.entries, (entry) =>
      popup.forward ? entry.index > history.currentIndex : entry.index < history.currentIndex,
    );

    return Array.map(popup.forward ? entries : Array.reverse(entries), (entry) => ({
      label: entry.url === settingsUrl ? settingsPageTitle : entry.title || entry.url,
      tooltip: entry.url === settingsUrl ? settingsPageTitle : entry.url,
      pick: Msg.HistoryPick({ tabId: popup.tabId, index: entry.index }),
    }));
  }

  if (Predicate.isTagged(popup, "BookmarkFolder")) {
    const { node } = popup;
    const rows = "overflow" in node ? node.overflow : children(node);

    return Array.map(rows, (item) => ({
      label: shortcutLabel(item),
      node: item,
      pick: Msg.BookmarkAction({ node: item, action: "open" }),
    }));
  }

  const actions = popup.node === null ? [] : bookmarkActions(popup.node);

  return [
    ...actions,
    { label: "Add Page…", pick: Msg.AddBookmark({ folder: false }), separator: actions.length > 0 },
    { label: "Add Folder…", pick: Msg.AddBookmark({ folder: true }) },
    {
      label: "Open bookmarks manager",
      pick: Msg.BookmarkCommand({ message: Bus.cases.OpenBookmarksManager.make({}) }),
      separator: true,
    },
  ];
}

function bookmarkActions(node: Shell.Bookmark): Item[] {
  const action = (label: string, action: typeof Msg.cases.BookmarkAction.Type.action, separator = false) => ({
    label,
    pick: Msg.BookmarkAction({ node, action }),
    separator,
  });

  if (node.url === undefined) {
    const count = bookmarkUrls(node).length;

    const edit = [action("Rename…", "edit", count > 0), action("Delete", "delete")];

    return count === 0 ? edit : [action("Open All (" + count + ")", "all"), ...edit];
  }

  return [
    action("Open in New Tab", "open"),
    action("Open in Background Tab", "background"),
    action("Copy URL", "copy"),
    action("Edit…", "edit", true),
    action("Delete", "delete"),
  ];
}

const barModes = [
  { value: "always", label: "Always" },
  { value: "new-tab", label: "Only on New Tab" },
  { value: "never", label: "Never" },
] as const;

export function popupView(
  h: H,
  popup: Popup,
  viewport: Size,
  star: Shell.Rect,
  tabs: readonly Shell.Tab[],
  bookmarks: readonly Shell.Bookmark[],
  extensions: AsyncResult.AsyncResult<readonly Shell.Extension[], string>,
  history: HistoryEntries,
  spaces: readonly WorkspaceSpace[],
) {
  if (Predicate.isTagged(popup, "AccessReview")) {
    return SettingsPage(h, {
      key: popup.requestId,
      props: { reviewRequestId: popup.requestId },
      onEmit: dismiss,
    });
  }

  if (Predicate.isTagged(popup, "BrowserPanel")) {
    return BrowserPanel(h, {
      key: popup.kind + ":" + (popup.newSpace === true ? "new" : popup.tabId),
      props: {
        ...popup,
        tabs,
        spaces: spaceList(tabs, spaces),
        tab: Option.getOrUndefined(Array.findFirst(tabs, (item) => item.id === popup.tabId)),
      },
      onEmit: (event) => Msg.PanelAction({ event }),
    });
  }

  if (Predicate.isTagged(popup, "Extensions")) {
    return extensionsPanel(h, popup, viewport, extensions);
  }

  if (Predicate.isTagged(popup, "Editor")) {
    return editor(h, popup, viewport, star, bookmarks);
  }

  const items = itemsFor(popup, history);

  const modes = Predicate.isTagged(popup, "BookmarkMenu")
    ? Array.map(barModes, ({ label, value }) => ({ label, value, checked: popup.mode === value }))
    : [];

  const name = Match.value(popup).pipe(
    Match.tagsExhaustive({
      ExtensionMenu: () => "Extension actions",
      HistoryMenu: () => "Navigation history",
      BookmarkMenu: () => "Bookmark actions",
      BookmarkFolder: ({ node }) => ("overflow" in node ? "More bookmarks" : node.title),
    }),
  );

  const width = Predicate.isTagged(popup, "ExtensionMenu")
    ? 220
    : Predicate.isTagged(popup, "BookmarkMenu")
      ? 236
      : 284;

  const height =
    Math.max(1, items.length) * 29 +
    16 +
    Array.filter(items, (item) => item.separator === true).length * 9 +
    (modes.length > 0 ? 32 + modes.length * 29 : 0);

  return Menu(h, {
    key: popup._tag,
    props: {
      open: true,
      modal: false,
      topLayer: false,
      finalFocus: false,
      highlightItemOnHover: false,
      items: [...Array.map(items, ({ label }, index) => ({ label, value: String(index) })), ...modes],
    },
    onEmit: {
      Picked: ({ value }) => {
        const mode = Option.getOrUndefined(Array.findFirst(modes, (item) => item.value === value));

        return mode === undefined
          ? items[Number(value)]?.pick
          : Msg.BookmarkCommand({ message: Bus.cases.SetBookmarksBar.make({ mode: mode.value }) });
      },
      RequestedClose: dismiss,
      RequestedOpen: () => undefined,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) => {
      const rows = Array.flatMap(items, ({ label, node, tooltip, separator }, index) => {
        const item = menu
          .item({ element: h.div, value: String(index), closeOnClick: false })
          .class("chrome-item")
          .attr("title", node?.url ?? tooltip);

        const row =
          node === undefined || !Predicate.isTagged(popup, "BookmarkFolder")
            ? item
            : item
                .on(
                  "contextmenu",
                  ({ x, y }) =>
                    Msg.Received({
                      message: Bus.cases.BookmarkMenu.make({
                        node,
                        tabId: popup.tabId,
                        mode: popup.mode,
                        x,
                        y,
                      }),
                    }),
                  { preventDefault: true },
                )
                .on(
                  "mouseup",
                  ({ button }) =>
                    button === 1 && node.url !== undefined
                      ? Msg.BookmarkAction({ node, action: "background" })
                      : undefined,
                  { preventDefault: true },
                );

        const content = [
          node !== undefined && shortcutIcon(h, tabs, node),
          h.span.class("shortcut-title").children(label),
          node !== undefined && node.url === undefined && h.span.class("next-folder").children("›"),
        ];

        // The innermost click handler owns the gesture. The Menu item still handles keyboard picks.
        const link =
          node?.url !== undefined
            ? h.span
                .class("bookmark-link")
                .on("click", ({ meta, ctrl }) =>
                  Msg.BookmarkAction({ node, action: meta || ctrl ? "background" : "open" }),
                )
                .children(...content)
            : content;

        return [separator === true && h.hr, row.children(link)];
      });

      const radioGroup =
        modes.length > 0 &&
        menu
          .radioGroup(h.div)
          .class("bar-modes")
          .attr("aria-label", "Show Bookmark Bar")
          .children(
            h.small("Show Bookmark Bar"),
            Array.map(modes, ({ label, value }) =>
              menu
                .radioItem({ element: h.div, value, closeOnClick: false })
                .class("chrome-item")
                .children(menu.radioItemIndicator({ element: h.span, value })?.children("✓"), label),
            ),
          );

      const list = menu
        .popup(h.div)
        .attr("aria-label", name)
        .children(
          items.length === 0 &&
            h.small(Predicate.isTagged(popup, "HistoryMenu") ? "No entries" : "Empty folder"),
          rows,
          modes.length > 0 && h.hr,
          radioGroup,
        );

      return panel(h, viewport, popup.x, popup.y, width, height)
        .class("menu-panel", "chrome-menu")
        .children(menu.positioner(h.div).style({ display: "contents" }).children(list));
    },
  });
}

function extensionsPanel(
  h: H,
  popup: typeof Bus.cases.Extensions.Type,
  viewport: Size,
  extensions: AsyncResult.AsyncResult<readonly Shell.Extension[], string>,
) {
  const width = 300;
  const top = popup.y + popup.height + 6;
  const count = AsyncResult.isSuccess(extensions) ? extensions.value.length : 0;
  const height = 96 + (count === 0 ? 46 : Math.min(11, count) * 36);

  const row = (ext: Shell.Extension) => {
    const extensionId = ext.id;
    const pinned = popup.pins[extensionId] ?? ext.pinned;
    const toggle = (pinned ? "Unpin " : "Pin ") + ext.name;
    const details = "Details for " + ext.name;

    return h.div
      .key(extensionId)
      .class("extension-row")
      .children(
        h.button
          .class("extension-action")
          .attr("aria-label", ext.name)
          .attr("title", ext.name)
          .disabled(!ext.enabled)
          .on("click", Msg.TriggerExtension({ extensionId }))
          .children(
            extensionIcon(h, ext),
            h.span.class("extension-name").children(ext.name),
            ext.badgeText !== "" &&
              h.span.class("extension-count").style({ background: ext.badgeColor }).children(ext.badgeText),
          ),
        ext.enabled &&
          h.button
            .class("extension-pin")
            .attr("aria-label", toggle)
            .attr("title", toggle)
            .attr("aria-pressed", pinned ? "true" : "false")
            .on("click", Msg.SetExtensionPin({ extensionId, pinned: !pinned }))
            .children(icon(h, "pin")),
        h.button
          .attr("aria-label", details)
          .attr("title", details)
          .on("click", Msg.ManageExtensions({ extensionId }))
          .children(icon(h, "more")),
      );
  };

  return Dialog(h, {
    key: "extensions",
    props: { open: true, topLayer: false, finalFocus: false },
    onEmit: { RequestedClose: dismiss, RequestedOpen: () => undefined, Settled: () => undefined },
    view: (dialog) =>
      panel(h, viewport, popup.x + popup.width - width, top, width, height)
        .class("extensions-panel")
        .children(
          dialog.portal(h.div)?.children(
            dialog
              .popup(h.div)
              .attr("aria-label", "Extensions")
              .children(
                h.h3("Extensions"),
                h.div.class("extension-list").children(
                  AsyncResult.match(extensions, {
                    onInitial: () => h.small("Loading extensions…"),
                    onFailure: () => h.small("Could not load extensions"),
                    onSuccess: ({ value }) => {
                      if (value.length === 0) {
                        return h.small("No extensions installed");
                      }

                      const enabled = Array.filter(value, (ext) => ext.enabled);
                      const disabled = Array.filter(value, (ext) => !ext.enabled);

                      return Array.map([...enabled, ...disabled], row);
                    },
                  }),
                ),
                h.hr,
                h.button
                  .class("manage-extensions")
                  .attr("aria-label", "Manage Extensions")
                  .on("click", Msg.ManageExtensions({}))
                  .children("Manage Extensions", icon(h, "external")),
              ),
          ),
        ),
  });
}
