import { Schema as S } from "effect";
import type { Html } from "effect/ui/html";
import { Shell } from "@squishy/shell";
import { OverlayMsg, type Message } from "./overlay-message.ts";

export const Target = S.Struct({ tabId: S.String, url: S.String, right: S.Boolean });

export function statusPill(h: Html.H<Message>, stage: Shell.Rect, target: typeof Target.Type) {
  if (stage.width <= 0 || stage.height <= 0) {
    return null;
  }

  return Shell.overlay(h, { open: true })
    .class("status-pill")
    .style({
      top: stage.y + stage.height + "px",
      left: stage.x + (target.right ? stage.width : 0) + "px",
      transform: target.right ? "translate(-100%, -100%)" : "translateY(-100%)",
      maxWidth: stage.width * 0.48 + "px",
    })
    .on("pointerenter", OverlayMsg.FlipStatus())
    .children(target.url);
}
