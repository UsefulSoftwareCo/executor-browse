import { Schema as S, Struct } from "effect";
import { defaultSidebarWidth } from "./sidebar.ts";

export const WorkspaceSpace = S.Struct({ id: S.String, label: S.String, color: S.optionalKey(S.String) });

export type WorkspaceSpace = typeof WorkspaceSpace.Type;

export const Theme = S.Literals(["system", "light", "dark"]);

export const ExtensionPins = S.Record(S.String, S.Boolean);

export const BookmarksBarMode = S.Literals(["always", "new-tab", "never"]);

export type BookmarksBarMode = typeof BookmarksBarMode.Type;

export const SetupStep = S.Literals(["import", "agent", "sync"]);

export const Preferences = S.Struct({
  completedSetup: SetupStep.pipe(S.Array, S.optionalKey),
  setupDismissed: S.optionalKey(S.Boolean),
  /** Ctrl+Tab follows the sidebar instead of the tabs used most recently. */
  cycleInOrder: S.optionalKey(S.Boolean),
  sidebarWidth: S.Finite,
  sidebarCollapsed: S.Boolean,
  bookmarksBarMode: BookmarksBarMode,
  // Kept for workspace file compatibility. The shell follows the system color scheme.
  theme: Theme,
  pinnedExtensions: ExtensionPins,
  spaceIcons: S.optionalKey(S.Record(S.String, S.String)),
  spaces: S.Array(WorkspaceSpace),
  /** Local renames and deletions take precedence over hub metadata. */
  localSpaceIds: S.Array(S.String),
  activeSpaceId: S.String,
});

export type Preferences = typeof Preferences.Type;

/** Native Space and preference events own separate fields. Preview storage changes carry both. */
export const PreferenceUpdate = S.Union([
  Preferences,
  S.Struct(Struct.omit(Preferences.fields, ["spaces"])),
  S.Struct({ spaces: Preferences.fields.spaces }),
]);

export type PreferenceUpdate = typeof PreferenceUpdate.Type;

export const defaults: Preferences = {
  completedSetup: [],
  setupDismissed: false,
  cycleInOrder: false,
  sidebarWidth: defaultSidebarWidth,
  sidebarCollapsed: false,
  bookmarksBarMode: "new-tab",
  theme: "system",
  pinnedExtensions: {},
  spaceIcons: {},
  spaces: [],
  localSpaceIds: [],
  activeSpaceId: "default",
};

export const WorkspaceSnapshot = S.Struct({ ...Preferences.fields, updatedAt: S.Finite });

export type WorkspaceSnapshot = typeof WorkspaceSnapshot.Type;

export const WorkspaceSaved = S.Struct({ ok: S.Literal(true), updatedAt: S.Finite });
