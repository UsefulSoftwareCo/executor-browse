import { keyHints } from "./shortcuts.ts";
import { Array } from "effect";
import type { Shell } from "@squishy/shell";
import { Msg, panelRef } from "./model.ts";
import { icon, type H } from "./view.ts";
import { downloadProgress } from "./downloads-popover.ts";

export function pageBadges(h: H, tab: Shell.Tab) {
  const recording = Array.join(
    Array.filter(
      [
        tab.capturingCamera === true ? "Camera" : "",
        tab.capturingMicrophone === true ? "Microphone" : "",
        tab.capturingScreen === true ? "Screen" : "",
      ],
      (s) => s !== "",
    ),
    ", ",
  );

  const open = Msg.OpenPanel({ kind: "site", tabId: tab.id });

  return [
    recording !== "" &&
      h.button
        .class("capture-badge")
        .attr("aria-label", "Recording: " + recording)
        .attr("title", recording + " in use")
        .on("click", open)
        .children(h.i),
    (tab.blockedPopups ?? 0) > 0 &&
      h.button
        .class("blocked-popups")
        .attr("aria-label", "Blocked pop-ups")
        .attr("title", "Blocked pop-ups")
        .on("click", open)
        .children(icon(h, "window"), String(tab.blockedPopups)),
  ];
}

export function toolbarActions(h: H, downloads: readonly Shell.Download[], tabId?: string) {
  const value = downloadProgress(downloads);

  return [
    h.button
      .ref(panelRef("downloads"))
      .class("icon", "downloads-button")
      .attr("aria-label", "Downloads")
      .attr("title", "Downloads (" + keyHints.downloads + ")")
      .attr("aria-haspopup", "dialog")
      .on("click", Msg.OpenPanel({ kind: "downloads", tabId }))
      .children(
        icon(h, "download"),
        value !== undefined &&
          h.i
            .class("download-ring")
            .attr("role", "progressbar")
            .attr("aria-valuenow", String(Math.round(value * 100)))
            .style({ "--amount": value + "turn" }),
      ),
    h.button
      .ref(panelRef("more"))
      .class("icon", "more-button")
      .attr("aria-label", "More")
      .attr("title", "More")
      .attr("aria-haspopup", "menu")
      .on("click", Msg.OpenPanel({ kind: "more", tabId }))
      .children(icon(h, "more")),
  ];
}
