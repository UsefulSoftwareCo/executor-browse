import { Match, Effect, Schema as S, String as Str } from "effect";
import { SecureRandom } from "effect/crypto";
import { Command, Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog } from "effect/ui/kit";
import { Shell } from "@squishy/shell";
import { appMenu } from "./app-menu.ts";
import { siteInfo } from "./site-info.ts";
import { downloads } from "./downloads-popover.ts";
import { isEmoji } from "./space-icons.ts";
import { blankSpace, spacesPopover } from "./spaces-popover.ts";
import {
  PanelEvent,
  PanelMsg as Msg,
  PanelProps,
  SpaceChange,
  SpaceDraft,
  SpacePanel,
  action,
} from "./panel-message.ts";

const refresh = Command.make("shell/PanelDownloads", {}, () => Shell.Downloads.invalidate());

const newSpace = Command.make("shell/NewSpace", { args: SpaceDraft.fields }, (space) =>
  Effect.sync(() => ({ ...space, id: SecureRandom.uuidV4Unsafe() })),
);

const fail = (text: string) => action(PanelEvent.Error({ text }));

const close = () => action(PanelEvent.Close());

const report = <A, R>(command: Command.Unmatched<A, string, R, "Effect">) =>
  command.pipe(Command.match({ onFailure: fail, onSuccess: () => Component.noop }));

const save = (space: typeof SpaceDraft.Type & { readonly id: string }) =>
  action(PanelEvent.Space({ change: SpaceChange.cases.CreateSpace.make(space) }));

const titles = {
  site: "Site information",
  downloads: "Downloads",
  spaces: "Customize Space",
  more: "More",
  reload: "Reload options",
};

const widths = { site: 316, downloads: 362, spaces: 306, more: 300, reload: 300 };

export const BrowserPanel = Html.component({
  name: "BrowserPanel",
  props: PanelProps,
  model: S.Struct({
    confirm: S.Boolean,
    ...SpacePanel.fields,
  }),
  message: Msg,
  events: PanelEvent,
  queries: {
    info: {
      query: Shell.SiteInfo,
      dropPrevious: true,
      args: ({ props }) =>
        props.kind === "site" && props.tabId !== undefined ? { tabId: props.tabId } : undefined,
    },
    downloads: { query: Shell.Downloads, args: ({ props }) => (props.kind === "downloads" ? {} : undefined) },
  },
}).make({
  init: ($) => ({
    confirm: false,
    draft: blankSpace,
    choosingIcon: false,
    query: "",
    emoji: $.props.newSpace !== true && isEmoji($.props.spaceIcons?.[$.props.contextId] ?? ""),
    removing: false,
  }),
  subscriptions: ({ props }) =>
    props.kind === "downloads" ? [Shell.onDownload(() => Msg.RefreshDownloads())] : [],
  update: {
    Action: ($, { event }) => $.emit(event),
    ConfirmClear: ($, { confirm }) => $.evolve({ confirm }),
    ClearData: ($, { origin, tabId }) =>
      $.evolve({ confirm: false }).run(
        Shell.ClearSiteData.make({ origin, tabId }).pipe(
          Command.match({
            onFailure: fail,
            onSuccess: ({ ok }) =>
              ok
                ? action(PanelEvent.Success({ text: "Site data cleared" }))
                : fail("Could not clear site data"),
          }),
        ),
      ),
    Settings: ($, { origin, tabId }) =>
      $.run(
        Shell.SiteSettings.make({ origin, tabId }).pipe(
          Command.match({
            onFailure: fail,
            onSuccess: ({ ok }) => (ok ? close() : fail("Could not open site settings")),
          }),
        ),
      ),
    SetPermission: ($, { origin, tabId, type, setting }) =>
      $.run(
        Shell.SetPermission.make({ origin, tabId, type, setting }).pipe(
          Command.match({
            onFailure: fail,
            onSuccess: ({ ok }) => (ok ? Component.noop : fail("Could not update permission")),
          }),
        ),
      ),
    Download: ($, { id, action }) => $.run(report(Shell.DownloadAction.make({ id, action }))),
    RefreshDownloads: ($) => $.run(refresh.make().pipe(Command.asNoop)),
    Zoom: ($, { tabId, zoomFactor }) => $.run(report(Shell.SetZoom.make({ tabId, zoomFactor }))),
    EditSpace: ($, { draft }) => $.evolve({ draft }),
    ChooseDraftIcon: ($, { icon }) => $.evolve({ draft: { ...$.model.draft, icon }, choosingIcon: false }),
    IconPicker: ($, { open }) =>
      $.evolve({ choosingIcon: open, query: "", emoji: isEmoji($.model.draft.icon ?? "") }),
    IconSearch: ($, { query }) => $.evolve({ query }),
    IconCategory: ($, { emoji }) => $.evolve({ emoji, query: "" }),
    RemoveSpace: ($, { confirm }) => $.evolve({ removing: confirm }),
    CreateSpace: ($) => {
      const { draft } = $.model;

      if ($.props.newSpace !== true || Str.trim(draft.label) === "") {
        return $.model;
      }

      return $.run(newSpace.make({ ...draft, label: Str.trim(draft.label) }).pipe(Command.map(save)));
    },
  },
  view: (h, m) => {
    const props = h.props;
    const { kind, x, y, height, tab } = props;
    const end = kind === "more" || kind === "downloads";
    const above = kind === "spaces";
    const creating = above && props.newSpace === true;
    const width = widths[kind];
    const left = (above ? 7 : end ? x + props.width - width : x) + "px";

    const site = () =>
      tab === undefined ? h.small("Page closed") : siteInfo(h, h.queries.info, tab, m.confirm);

    const vertical = above
      ? { bottom: "calc(100vh - " + (y - 5) + "px)", maxHeight: Math.max(40, y - 12) + "px" }
      : { top: y + height + 5 + "px", maxHeight: "calc(100vh - " + (y + height + 12) + "px)" };

    const content =
      kind === "more" || kind === "reload"
        ? appMenu(h, props)
        : Dialog(h, {
            props: { open: true, topLayer: false, finalFocus: false, modal: false },
            onEmit: { RequestedClose: close, RequestedOpen: () => undefined, Settled: () => undefined },
            view: (dialog) =>
              h.div.children(
                dialog.portal(h.div)?.children(
                  dialog
                    .popup(h.div)
                    .attr("aria-label", creating ? "New Space" : titles[kind])
                    .children(
                      Match.value(kind).pipe(
                        Match.when("downloads", () => downloads(h, h.queries.downloads)),
                        Match.when("spaces", () => spacesPopover(h, props, m, dialog.initialFocus)),
                        Match.orElse(site),
                      ),
                    ),
                ),
              ),
          });

    return Shell.overlay(h, { open: true })
      .class("browser-panel", kind + "-panel")
      .attr("id", creating ? "new-space-panel" : undefined)
      .style({
        width: width + "px",
        left: "clamp(6px, " + left + ", 100vw - " + (width + 6) + "px)",
        ...vertical,
      })
      .on("overlay-dismiss", () => (m.choosingIcon ? undefined : close()))
      .children(content);
  },
});
