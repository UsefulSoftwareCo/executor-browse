import { Array, Option } from "effect";
import type { Html } from "effect/ui/html";
import type { Shell } from "@squishy/shell";
import { Msg, type Model } from "./model.ts";

export const bookmarkMime = "application/x-malleable-bookmark";

export function marker(id: string, axis: "x" | "y", folder = false) {
  return ({ x, y, width, height }: Html.DragOverPayload) => {
    const position = axis === "x" ? x / width : y / height;

    return {
      id,
      edge:
        folder && position > 0.2 && position < 0.8
          ? ("inside" as const)
          : position >= 0.5
            ? ("after" as const)
            : ("before" as const),
    };
  };
}

export const clearMarker = Msg.DragMarker({ marker: null });

export const dragOver =
  (model: Pick<Model, "dragMarker">, at: ReturnType<typeof marker>) => (event: Html.DragOverPayload) => {
    const next = at(event);

    return model.dragMarker?.id === next.id && model.dragMarker.edge === next.edge
      ? undefined
      : Msg.DragMarker({ marker: next });
  };

export function bookmarkDrop(items: readonly Shell.Bookmark[], target: Shell.Bookmark, index: number) {
  return (event: Html.DropPayload) => {
    const id = event.data[bookmarkMime];

    if (id === undefined || id === target.id) {
      return clearMarker;
    }

    const { edge } = marker(target.id, "x", target.url === undefined)(event);
    const from = Array.findFirstIndex(items, (item) => item.id === id);

    if (Option.isNone(from)) {
      return clearMarker;
    }

    if (edge === "inside") {
      return Msg.MoveBookmark({ id, parentId: target.id });
    }

    const at = index + (edge === "after" ? 1 : 0);

    return at === from.value || at === from.value + 1 || target.parentId === undefined
      ? clearMarker
      : Msg.MoveBookmark({ id, parentId: target.parentId, index: at });
  };
}
