import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { Tabs, TabsEvents, TabsProps } from "effect/ui/kit";

export const SpaceTabs = Html.component({
  name: "SpaceTabs",
  props: TabsProps,
  model: Schema.Null,
  message: TabsEvents,
  events: TabsEvents,
}).make({
  init: () => null,
  update: ($, event) => $.emit(event),
  parts: (p) =>
    p.child(Tabs, {
      props: p.props,
      onEmit: (event) => event,
      parts: (tabs) => ({
        ...tabs,
        root: p.part(tabs.root, (b) => b.attr("class", "space-strip")),
        list: p.part(tabs.list, (b) => b.attr("class", "space-switcher").attr("aria-label", "Spaces")),
      }),
    }),
});
