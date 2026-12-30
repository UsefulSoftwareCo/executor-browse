import { Array, String as Str } from "effect";
import { Shell } from "@squishy/shell";
import type { View } from "effect/ui";
import { Popover, Tabs, VirtualList } from "effect/ui/kit";
import { HtmlKeyboard, type Html } from "effect/ui/html";
import {
  action,
  PanelEvent,
  PanelMsg as Msg,
  type PanelMessage,
  type PanelProps,
  type SpacePanel,
  SpaceChange,
} from "./panel-message.ts";
import { contextColor, defaultContextId, spaceOf } from "./tabs.ts";
import { spaceIconChoices } from "./space-icons.ts";
import { SpaceName } from "./space-name.ts";
import { automaticIcon, icon, spaceIcon, spaceSymbol } from "./view.ts";

const colors = ["#8b6cf6", "#3b82f6", "#22b07d", "#e29234", "#da5570", "#748091"];

export const blankSpace = { label: "", color: colors[0] };

type H = Html.H<PanelMessage>;

export function spacesPopover(
  h: H,
  props: PanelProps,
  model: typeof SpacePanel.Type,
  initialFocus: View.Part<string, []>,
) {
  const { draft, removing, choosingIcon, emoji, query } = model;
  const send = (change: typeof SpaceChange.Type) => action(PanelEvent.Space({ change }));
  const creating = props.newSpace === true;
  const id = props.contextId;
  const current = spaceOf(id, props.spaces);
  const inUse = Array.some(props.tabs, (tab) => tab.contextId === id);

  if (removing) {
    return h.div.class("clear-confirm").children(
      h.span("Delete " + current.label + " from this workspace?"),
      h.button.on("click", Msg.RemoveSpace({ confirm: false })).children("Cancel"),
      h.button
        .class("danger")
        .on("click", send(SpaceChange.cases.DeleteSpace.make({ id })))
        .children("Delete"),
    );
  }

  const preview = creating ? { id: "", label: Str.trim(draft.label) } : current;
  const selected = creating ? draft.icon : props.spaceIcons?.[id];
  const shown = selected ?? automaticIcon(preview);

  const choose = (value?: string) =>
    creating
      ? Msg.ChooseDraftIcon({ icon: value })
      : send(SpaceChange.cases.SetSpaceIcon.make({ id, icon: value ?? null }));

  const color = creating ? draft.color : contextColor(id, props.spaces);

  const recolor = (color: string) =>
    !creating
      ? send(SpaceChange.cases.RecolorSpace.make({ id, color }))
      : Msg.EditSpace({ draft: { ...draft, color } });

  const swatches = h.div.class("space-colors").children(
    Array.map(colors, (value, i) =>
      h.button
        .key(value)
        .style({ "--context": value })
        .attr("aria-label", ["Purple", "Blue", "Green", "Orange", "Pink", "Gray"][i])
        .attr("aria-pressed", color === value ? "true" : "false")
        .on("click", recolor(value))
        .children(h.i.class("space-dot")),
    ),
  );

  const create = Msg.CreateSpace();

  const picker = (focus: View.Part<string, []>) => {
    const choices = spaceIconChoices(emoji, query);
    const first = choices[0];
    const category = emoji ? "Emoji" : "Icons";

    const enter = HtmlKeyboard.shortcuts([
      { key: "Enter", whileTyping: true, message: first === undefined ? undefined : choose(first.value) },
    ]);

    return Tabs(h, {
      props: { value: category, tabs: [{ value: "Icons" }, { value: "Emoji" }] },
      onEmit: { Selected: ({ value }) => Msg.IconCategory({ emoji: value === "Emoji" }) },
      view: (tabs) =>
        tabs.root(h.div.class("icon-picker")).children(
          tabs
            .list(h.div.class("icon-categories"))
            .attr("aria-label", "Icon type")
            .children(
              tabs.tab({ element: h.button, value: "Icons" }).children("Icons"),
              tabs.tab({ element: h.button, value: "Emoji" }).children("Emoji"),
            ),
          h.label.class("icon-search").children(
            icon(h, "search"),
            focus(h.input)
              .attr("aria-label", "Search Space icons")
              .attr("placeholder", emoji ? "Search or paste emoji" : "Search icons or paste emoji")
              .attr("type", "search")
              .attr("maxlength", "96")
              .value(query)
              .on("input", ({ value }) => Msg.IconSearch({ query: value }))
              .on("keydown", enter, { preventDefault: true }),
          ),
          VirtualList(h, {
            key: category + query,
            props: { count: choices.length, itemSize: 34, measure: false, overscan: 14 },
            view: (list) =>
              list.viewport(h.div.class("icon-viewport")).children(
                choices.length === 0 && h.small.attr("role", "status").children("No matches"),
                list
                  .list(h.div.class("space-icons"))
                  .attr("aria-label", category)
                  .children(
                    Array.map(list.items, (index) => {
                      const { value, label } = choices[index];

                      return list.item({ index, element: h.div.key(value) }).children(
                        h.button
                          .attr("aria-label", label)
                          .attr("title", label)
                          .attr("aria-pressed", shown === value ? "true" : "false")
                          .on("click", choose(value))
                          .children(spaceSymbol(h, value)),
                      );
                    }),
                  ),
              ),
          }),
        ),
    });
  };

  const reset =
    selected !== undefined && h.button.class("panel-link").on("click", choose()).children("Reset icon");

  return h.div.children(
    creating && [
      h.h3("New Space"),
      h.div
        .class("space-draft")
        .style({ "--context": color })
        .children(
          Popover(h, {
            props: {
              open: choosingIcon,
              positionMethod: "fixed",
              anchor: "new-space-panel",
              side: "top",
              align: "start",
              sideOffset: 6,
              collisionPadding: 8,
            },
            onEmit: {
              RequestedOpen: () => Msg.IconPicker({ open: true }),
              RequestedClose: () => Msg.IconPicker({ open: false }),
              Settled: () => undefined,
            },
            view: (popover) =>
              h.div.children(
                popover
                  .trigger({ element: h.button.class("draft-icon") })
                  .attr("aria-label", "Change Space icon and color")
                  .attr("title", "Change Space icon and color")
                  .children(spaceIcon(h, preview, selected)),
                popover.portal(h.div)?.children(
                  popover.positioner(h.div).children(
                    popover
                      .popup(h.div)
                      .attr("aria-label", "Choose Space icon and color")
                      .children(
                        Shell.overlay(h, { open: choosingIcon })
                          .class("browser-panel", "icon-popup")
                          .children(swatches, picker(popover.initialFocus), reset),
                      ),
                  ),
                ),
              ),
          }),
          initialFocus(h.input)
            .attr("aria-label", "Space name")
            .attr("maxlength", "96")
            .attr("placeholder", "Space name")
            .value(draft.label)
            .on("input", ({ value }) => Msg.EditSpace({ draft: { ...draft, label: value } }))
            .on("keydown", HtmlKeyboard.shortcuts([{ key: "Enter", whileTyping: true, message: create }]), {
              preventDefault: true,
            }),
        ),
    ],

    !creating
      ? [
          h.div
            .class("space-title")
            .style({ "--context": color })
            .children(
              spaceIcon(h, current, selected),
              SpaceName(h, {
                key: id,
                props: { label: current.label, disabled: false },
                onEmit: {
                  Renamed: ({ label }) => send(SpaceChange.cases.RenameSpace.make({ ...current, label })),
                },
              }),
            ),
          swatches,
          picker(initialFocus),
          reset,
          id !== defaultContextId && h.hr,
          id !== defaultContextId &&
            h.button
              .class("panel-link", "delete-space")
              .attr("aria-label", "Delete " + current.label)
              .attr(
                "title",
                inUse ? "Move or close tabs before deleting this Space" : "Delete " + current.label,
              )
              .disabled(inUse)
              .on("click", Msg.RemoveSpace({ confirm: true }))
              .children("Delete Space"),
        ]
      : h.div.class("panel-actions").children(
          h.button.on("click", action(PanelEvent.Close())).children("Cancel"),
          h.button
            .disabled(Str.trim(draft.label) === "")
            .on("click", create)
            .children("Create Space"),
        ),
  );
}
