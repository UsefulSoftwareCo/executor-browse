import { Schema as S } from "effect";
import { UiSchema } from "effect/ui";
import { Methods, Rect, TabSnapshot } from "@squishy/shell/protocol";
import { Preferences, WorkspaceSpace } from "./workspace.ts";

export const PanelKind = S.Literals(["site", "downloads", "more", "reload", "spaces"]);

export type PanelKind = typeof PanelKind.Type;

export const BrowserPage = S.Literals(["downloads", "history", "bookmarks", "settings", "extensions"]);

export const SpaceDraft = S.Struct({
  label: S.String,
  color: S.String,
  icon: S.optional(S.String),
});

export const SpacePanel = S.Struct({
  draft: SpaceDraft,
  choosingIcon: S.Boolean,
  query: S.String,
  emoji: S.Boolean,
  removing: S.Boolean,
});

const edits = {
  CreateSpace: { ...WorkspaceSpace.fields, icon: SpaceDraft.fields.icon },
  RenameSpace: WorkspaceSpace.fields,
  RecolorSpace: { id: S.String, color: S.String },
  DeleteSpace: { id: S.String },
};

export const SpaceEdit = S.TaggedUnion(edits);

export const SpaceChange = S.TaggedUnion({
  SelectSpace: { contextId: S.String },
  SetSpaceIcon: { id: S.String, icon: S.NullOr(S.String) },
  ...edits,
});

export const panelFields = {
  kind: PanelKind,
  newSpace: S.optionalKey(S.Boolean),
  spaceIcons: Preferences.fields.spaceIcons,
  ...Rect.fields,
  tabId: S.optional(S.String),
  contextId: S.String,
};

export const PanelEvent = UiSchema.TaggedEnum({
  Close: {},
  SquishySettings: {},
  Find: {},
  NewTab: {},
  DevTools: {},
  Page: { page: BrowserPage },
  Window: Methods["window.runCommand"].args.fields,
  Reload: Methods["tabs.reload"].args.fields,
  Space: { change: SpaceChange },
  Success: { text: S.String },
  Error: { text: S.String },
});

export const PanelMsg = UiSchema.TaggedEnum({
  Action: { event: PanelEvent },
  ConfirmClear: { confirm: S.Boolean },
  SetPermission: Methods["siteInfo.setPermission"].args.fields,
  ClearData: Methods["siteInfo.clearData"].args.fields,
  Settings: Methods["siteInfo.openSettings"].args.fields,
  Download: Methods["downloads.action"].args.fields,
  RefreshDownloads: {},
  Zoom: Methods["tabs.setZoom"].args.fields,
  EditSpace: { draft: SpaceDraft },
  ChooseDraftIcon: { icon: SpaceDraft.fields.icon },
  IconPicker: { open: S.Boolean },
  IconSearch: { query: S.String },
  IconCategory: { emoji: S.Boolean },
  RemoveSpace: { confirm: S.Boolean },
  CreateSpace: {},
});

export type PanelMessage = typeof PanelMsg.Type;

export const PanelProps = S.Struct({
  ...panelFields,
  tab: S.optional(TabSnapshot),
  spaces: S.Array(WorkspaceSpace),
  tabs: S.Array(TabSnapshot),
});

export type PanelProps = typeof PanelProps.Type;

export const action = (event: typeof PanelEvent.Type) => PanelMsg.Action({ event });
