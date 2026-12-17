import { Array, Option, Predicate, Record, String as Str } from "effect";
import type { SpaceEdit } from "./panel-message.ts";
import { defaultContextId, spaceOf } from "./tabs.ts";
import type { Preferences, WorkspaceSpace } from "./workspace.ts";

export function editSpace(state: Preferences, change: typeof SpaceEdit.Type): Preferences {
  const { id } = change;

  if (
    id === defaultContextId &&
    (Predicate.isTagged(change, "DeleteSpace") || Predicate.isTagged(change, "CreateSpace"))
  ) {
    return state;
  }

  const localSpaceIds = Array.dedupe(Array.append(state.localSpaceIds, id));

  if (Predicate.isTagged(change, "DeleteSpace")) {
    return {
      ...state,
      localSpaceIds,
      spaceIcons: Record.remove(state.spaceIcons ?? {}, id),
      spaces: Array.filter(state.spaces, (space) => space.id !== id),
      activeSpaceId: state.activeSpaceId === id ? defaultContextId : state.activeSpaceId,
    };
  }

  const current = Option.getOrUndefined(Array.findFirst(state.spaces, (space) => space.id === id));

  if (current === undefined && Array.contains(state.localSpaceIds, id)) {
    return state;
  }

  const label = Predicate.isTagged(change, "RecolorSpace")
    ? spaceOf(id, state.spaces).label
    : Str.trim(change.label);

  if (label === "" || label.length > 96) {
    return state;
  }

  const color =
    change.color ?? current?.color ?? (id === defaultContextId ? spaceOf(id, state.spaces).color : undefined);

  const saved: WorkspaceSpace = color === undefined ? { id, label } : { id, label, color };

  const spaces =
    current === undefined
      ? [...state.spaces, saved]
      : Array.map(state.spaces, (space) => (space.id === id ? saved : space));

  const next = { ...state, spaces, localSpaceIds };

  return Predicate.isTagged(change, "CreateSpace") && change.icon !== undefined
    ? { ...next, spaceIcons: { ...state.spaceIcons, [id]: change.icon } }
    : next;
}
