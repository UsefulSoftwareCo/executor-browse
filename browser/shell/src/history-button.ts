import { keyHints } from "./shortcuts.ts";
import { Duration, Effect, Option, Schema as S, Stream } from "effect";
import { Subscription, UiSchema } from "effect/ui";
import { Rect } from "@squishy/shell/protocol";
import { Html, HtmlCommand } from "effect/ui/html";
import { navRef } from "./model.ts";
import { icon } from "./view.ts";

const Msg = UiSchema.TaggedEnum({
  Down: {},
  Release: {},
  Hold: {},
  Click: {},
  Menu: {},
  Measured: { anchor: Rect },
});

const Events = UiSchema.TaggedEnum({ Navigate: {}, History: { anchor: Rect } });

const measure = (forward: boolean) =>
  HtmlCommand.measure(navRef(forward), (rect) =>
    Msg.Measured({ anchor: Option.getOrElse(rect, () => ({ x: 0, y: 0, width: 0, height: 0 })) }),
  );

export const HistoryButton = Html.component({
  name: "HistoryButton",
  props: S.Struct({ forward: S.Boolean, enabled: S.Boolean }),
  model: S.Struct({ pressed: S.Boolean, held: S.Boolean }),
  message: Msg,
  events: Events,
}).make({
  init: () => ({ pressed: false, held: false }),
  subscriptions: ({ model }) =>
    model.pressed
      ? [
          Subscription.make(
            "shell/history-hold",
            Duration.millis(350).pipe(Effect.sleep, Effect.as(Msg.Hold()), Stream.fromEffect),
          ),
        ]
      : [],
  update: {
    Down: () => ({ pressed: true, held: false }),
    Release: ($) => $.evolve({ pressed: false }),
    Hold: ($) =>
      $.model.pressed ? $.evolve({ pressed: false, held: true }).run(measure($.props.forward)) : $.model,
    Click: ($) => ($.model.held ? $.evolve({ held: false }) : $.emit(Events.Navigate())),
    Measured: ($, { anchor }) => $.emit(Events.History({ anchor })),
    Menu: ($) => $.evolve({ pressed: false }).run(measure($.props.forward)),
  },
  view: (h) => {
    const { forward, enabled } = h.props;

    return h.button
      .class("icon")
      .attr("aria-label", forward ? "Forward" : "Back")
      .attr("title", forward ? "Forward (" + keyHints.forward + ")" : "Back (" + keyHints.back + ")")
      .disabled(!enabled)
      .ref(navRef(forward))
      .on("pointerdown", ({ button }) => (button === 0 ? Msg.Down() : undefined))
      .on("pointerup", Msg.Release())
      .on("pointerleave", Msg.Release())
      .on("pointercancel", Msg.Release())
      .on("contextmenu", Msg.Menu(), { preventDefault: true })
      .on("click", Msg.Click())
      .children(icon(h, forward ? "forward" : "back"));
  },
});
