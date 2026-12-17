import { Array, Order } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { Html } from "effect/ui/html";
import type { DownloadItem, Params } from "@squishy/shell";
import { action, PanelEvent, PanelMsg, type PanelMessage } from "./panel-message.ts";
import { icon, type IconName } from "./view.ts";

const byTime = Order.mapInput(Order.Number, (item: DownloadItem) => -(item.startTime ?? 0));

const progress = (item: DownloadItem) =>
  item.totalBytes > 0 ? Math.max(0, Math.min(1, item.receivedBytes / item.totalBytes)) : undefined;

export function downloadProgress(items: readonly DownloadItem[]) {
  const active = Array.filter(items, (item) => item.state === "inProgress" && !item.paused);

  return active.length === 0
    ? undefined
    : Math.max(0.05, Array.reduce(active, 0, (sum, item) => sum + (progress(item) ?? 0.12)) / active.length);
}

function size(bytes: number) {
  if (bytes < 1024) {
    return bytes + " B";
  }

  if (bytes < 1048576) {
    return Math.round(bytes / 1024) + " KB";
  }

  return (bytes / 1048576).toFixed(1) + " MB";
}

type H = Html.H<PanelMessage>;

function statusText(state: DownloadItem["state"], paused: boolean, available: boolean) {
  return paused
    ? "Paused"
    : state === "complete" && !available
      ? "File missing"
      : {
          inProgress: "Downloading",
          complete: "Complete",
          cancelled: "Cancelled",
          interrupted: "Interrupted",
          removed: "Removed",
          paused: "Paused",
        }[state];
}

function row(h: H, item: DownloadItem) {
  const { id, filename, state, receivedBytes, totalBytes } = item;
  const paused = state === "paused" || item.paused;
  const running = paused || state === "inProgress";
  const available = state === "complete" && item.exists !== false;
  const value = progress(item);

  const control = (action: Params<"downloads.action">["action"], name: IconName, label: string) =>
    h.button
      .class("icon")
      .attr("aria-label", label + " " + filename)
      .attr("title", label)
      .on("click", PanelMsg.Download({ id, action }))
      .children(icon(h, name));

  const bytes = size(receivedBytes) + (running && totalBytes > 0 ? " of " + size(totalBytes) : "");

  return h.div
    .key(id)
    .class("download")
    .children(
      h.div.class("download-text").children(
        h.b.attr("title", filename).children(filename),
        h.small(statusText(state, paused, available) + " · " + bytes),
        running &&
          h.progress
            .attr("aria-label", filename)
            .attr("max", "1")
            .attr("value", value === undefined ? undefined : String(value)),
      ),
      available && [
        control("open", "external", "Open file"),
        control("showInFolder", "folder", "Reveal in Finder"),
      ],
      running
        ? [
            paused ? control("resume", "play", "Resume") : control("pause", "pause", "Pause"),
            control("cancel", "close", "Cancel"),
          ]
        : [
            (state === "interrupted" || state === "cancelled") &&
              (item.canResume === true
                ? control("resume", "play", "Resume")
                : control("retry", "reload", "Retry")),
            control("remove", "close", "Remove"),
          ],
    );
}

export function downloads(h: H, result: AsyncResult.AsyncResult<readonly DownloadItem[], string>) {
  const items = AsyncResult.isSuccess(result)
    ? Array.sort(
        Array.filter(result.value, (item) => item.state !== "removed"),
        byTime,
      )
    : [];

  return [
    h.header(
      h.h3("Downloads"),
      h.button
        .disabled(!Array.some(items, (item) => item.state === "complete"))
        .on("click", PanelMsg.Download({ id: "", action: "clearCompleted" }))
        .children("Clear completed"),
    ),
    h.div.class("recent-downloads").children(
      items.length === 0 &&
        h.small(
          AsyncResult.isFailure(result)
            ? "Could not load downloads"
            : AsyncResult.isInitial(result)
              ? "Loading…"
              : "No recent downloads",
        ),
      Array.map(Array.take(items, 20), (item) => row(h, item)),
    ),
    h.hr,
    h.button
      .class("panel-link")
      .on("click", action(PanelEvent.Page({ page: "downloads" })))
      .children("Show all downloads", icon(h, "external")),
  ];
}
