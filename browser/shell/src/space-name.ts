import { Schema as S, String as Str } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlKeyboard } from "effect/ui/html";

const input = Html.ref("space-name", "input");

const button = Html.ref("space-name-button", "button");

const Msg = UiSchema.TaggedEnum({
  Start: {},
  Input: { value: S.String },
  Finish: { cancel: S.Boolean, focus: S.Boolean },
});

const Events = UiSchema.TaggedEnum({ Renamed: { label: S.String } });

const finish = HtmlKeyboard.shortcuts([
  { key: "Enter", whileTyping: true, message: Msg.Finish({ cancel: false, focus: true }) },
  { key: "Escape", whileTyping: true, message: Msg.Finish({ cancel: true, focus: true }) },
]);

export const SpaceName = Html.component({
  name: "SpaceName",
  props: S.Struct({ label: S.String, disabled: S.Boolean }),
  model: S.Struct({ draft: S.NullOr(S.Struct({ original: S.String, value: S.String })) }),
  message: Msg,
  events: Events,
}).make({
  init: () => ({ draft: null }),
  update: {
    Start: ($) =>
      $.evolve({ draft: { original: $.props.label, value: $.props.label } }).run(
        HtmlCommand.focus(input, () => Component.noop),
        HtmlCommand.select(input, () => Component.noop),
      ),
    Input: ($, { value }) =>
      $.model.draft === null ? $.model : $.evolve({ draft: { ...$.model.draft, value } }),
    Finish: ($, { cancel, focus }) => {
      const { draft } = $.model;

      if (draft === null) {
        return $.model;
      }

      const label = Str.trim(draft.value);
      const done = $.evolve({ draft: null });
      const next = focus ? done.run(HtmlCommand.focus(button, () => Component.noop)) : done;

      return cancel || label === "" || label === draft.original ? next : next.emit(Events.Renamed({ label }));
    },
  },
  view: (h, { draft }) =>
    draft === null
      ? h.button
          .class("space-name")
          .ref(button)
          .disabled(h.props.disabled)
          .attr("aria-label", "Edit Space name")
          .attr("title", h.props.label)
          .on("click", Msg.Start())
          .children(h.span(h.props.label))
      : h.input
          .class("space-name")
          .ref(input)
          .attr("aria-label", "Space name")
          .attr("maxlength", "96")
          .value(draft.value)
          .on("input", ({ value }) => Msg.Input({ value }))
          .on("keydown", finish, { preventDefault: true })
          .on("blur", Msg.Finish({ cancel: false, focus: false })),
});
