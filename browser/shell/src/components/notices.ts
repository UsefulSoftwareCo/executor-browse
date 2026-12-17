import { Array, Effect, Layer, Schema } from "effect";
import { Command, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Toaster, ToasterRelay, ToastProvider } from "effect/ui/kit";
import { Shell } from "@squishy/shell";

class PostNotice extends Command.Service<PostNotice>()("shell/Notice", {
  args: {
    text: Schema.String,
    type: Schema.Literals(["message", "error", "success"]),
  },
  success: Schema.Void,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;

      return ({ text, type }) =>
        toaster.add({
          id: type === "error" ? "shell-error" : text,
          title: text,
          type,
          timeout: { error: 0, success: 1600, message: 6000 }[type],
        });
    }),
  );
}

export const noticeLayer = PostNotice.layer.pipe(Layer.provideMerge(Toaster.layer));

export const notify = (text: string, error = false) =>
  PostNotice.make({ text, type: error ? "error" : "message" }).pipe(Command.asNoop);

export const notifySuccess = (text: string) =>
  PostNotice.make({ text, type: "success" }).pipe(Command.asNoop);

export function notices<M>(h: Html.H<M>, persistent?: View.Children<M, never>) {
  return ToastProvider(h, {
    props: { topLayer: false },
    view: (provider) => {
      const viewport = provider.viewport(h.div.class("notice-stack")).children(
        ToasterRelay(h, {}),
        Array.map(provider.toasts, (toast) =>
          provider
            .root({ element: h.div.class("toast", "message", "glass"), toast })
            .children(
              provider
                .title({ element: h.span.attr("role", toast.type === "error" ? "alert" : "status"), toast })
                .children(toast.title),
              provider
                .close({ element: h.button.class("icon").attr("aria-label", "Dismiss"), toast })
                .children("×"),
            ),
        ),
      );

      const status =
        persistent?.length === 0 && provider.toasts.length === 1 && provider.toasts[0]?.type === "success";

      return persistent === undefined
        ? viewport
        : Shell.overlay(h, { open: persistent.length > 0 || provider.toasts.length > 0 })
            .class("toasts", status && "confirmation")
            .style({ top: status ? "auto" : "14px" })
            .attr("aria-live", "polite")
            .children(...persistent, viewport);
    },
  });
}
