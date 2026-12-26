import * as UiSchema from "effect/ui/UiSchema";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectIconOverride } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SidebarProjectGroupingMode } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import {
  DataArchiveSnapshot,
  DataModelOption,
  DataProjectRemoval,
  DataServerSettings,
  resolveAutomaticModel,
} from "../../services/SettingsDataApi.ts";
import { scopeProjectKey } from "./CoreScopeSentence.ts";
import { PendingPatches } from "./dataServerSettings.ts";
import {
  buildDataProjectGroups,
  type DataProjectGroup,
  type DataProjectMember,
} from "./DataProjectGroups.ts";
import type { DataModelOptionValue } from "./DataModelPicker.ts";
import { projectScopeMembers, scopedDataSettings } from "./DataProjectScope.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { ConfirmDialog } from "../../ui/index.ts";

// The Projects page's state: apps/web's ProjectsSettings chooser and ProjectSettingsPanel share it.

export const ProjectUpdate = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  title: Schema.optionalKey(Schema.String),
  projectIcon: Schema.optionalKey(Schema.NullOr(ProjectIconOverride)),
  faviconPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pinned: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type ProjectUpdate = typeof ProjectUpdate.Type;

const ModelOptionValue = Schema.Struct({
  id: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
});

const Grouping = Schema.Struct({
  mode: SidebarProjectGroupingMode,
  overrides: Schema.Record(Schema.String, SidebarProjectGroupingMode),
});
type Grouping = typeof Grouping.Type;

const GroupingSelection = Schema.Literals(["inherit", "repository", "repository_path", "separate"]);

/** What a removal confirm counts from one environment's shell, read as it opens. */
export const RemovalShell = Schema.Struct({
  environmentId: EnvironmentId,
  snapshotSequence: Schema.optional(Schema.Number),
  /** `listed`: shown in thread lists; side chats and subagents go with their parent uncounted. */
  threads: Schema.Array(
    Schema.Struct({ id: ThreadId, projectId: ProjectId, listed: Schema.Boolean }),
  ),
  /** Older settled threads the shell left out, by `projectKey`. */
  unloaded: Schema.Record(Schema.String, Schema.Number),
});
export type RemovalShell = typeof RemovalShell.Type;

const ProjectDialog = Schema.Literals(["none", "icon", "file"]);

export const ProjectsSettingsModel = Schema.Struct({
  archive: Schema.NullOr(DataArchiveSnapshot),
  models: Schema.Array(DataModelOption),
  /** The environment's settings; the page's project defaults are overrides inside them. */
  settings: Schema.NullOr(DataServerSettings),
  /** Project-default writes the server has not answered, shown over each settings it sends. */
  pendingPatches: PendingPatches,
  grouping: Grouping,
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  nameDraft: Schema.NullOr(Schema.String),
  dialog: ProjectDialog,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /**
   * The open group's checkouts while a change can regroup them (a grouping rule, a tracked
   * folder), so the page follows them to their new group as apps/web's ProjectSettingsPanel does.
   */
  followMembers: Schema.Array(ProjectId),
  /** Checkouts whose removal is waiting on the confirm dialog. */
  confirming: ConfirmDialog.State(
    Schema.Struct({
      projects: Schema.Array(DataProjectRemoval),
      /** Every checkout of the project, the removed ones included: where their drafts can move. */
      checkouts: Schema.Array(ScopedProjectRef),
      /** The open `?project=` when the removal takes the whole group, so it can leave it. */
      leftScope: Schema.NullOr(Schema.String),
    }),
  ),
});
export type ProjectsSettingsModel = typeof ProjectsSettingsModel.Type;

export const ProjectsSettingsMessage = UiSchema.TaggedEnum({
  SucceededFetchProjects: { archive: DataArchiveSnapshot },
  FailedFetchProjects: { message: Schema.String },
  SucceededFetchProviderModels: { models: Schema.Array(DataModelOption) },
  FailedFetchProviderModels: {},
  CompletedFetchFavicons: {
    favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
  ReceivedSettings: { settings: DataServerSettings },
  SucceededUpdateDataSettings: { settings: DataServerSettings },
  FailedUpdateDataSettings: { message: Schema.String },
  ReceivedGrouping: { grouping: Grouping },
  PressedProjectGroup: { scopeKey: Schema.String },
  PressedAddProject: {},
  PickedProjectModel: { instanceId: ProviderInstanceId, model: Schema.String },
  ChangedProjectModelOptions: { options: Schema.Array(ModelOptionValue) },
  PressedResetModel: {},
  PressedResetWorkspace: {},
  UpdatedNameDraft: { value: Schema.String },
  CancelledNameDraft: {},
  CommittedName: { value: Schema.String },
  ToggledPinned: {},
  PressedArchiveProject: {},
  SelectedWorkspace: { mode: Schema.Literals(["local", "worktree"]) },
  PressedChooseIcon: {},
  PickedIcon: { icon: ProjectIconOverride },
  CancelledIconPicker: {},
  PressedChooseFile: {},
  PickedFaviconFile: { path: Schema.String },
  CancelledFilePicker: {},
  PressedResetIcon: {},
  SelectedGroupingRule: { overrideKey: Schema.String, selection: GroupingSelection },
  /** `groupKey` names a group from the project list; null is the open project's. */
  PressedRemoveMembers: {
    memberIds: Schema.Array(ProjectId),
    groupKey: Schema.NullOr(Schema.String),
  },
  ReadRemovalShells: {
    memberIds: Schema.Array(ProjectId),
    groupKey: Schema.NullOr(Schema.String),
    shells: Schema.Array(RemovalShell),
  },
  PressedConfirmRemoveMembers: {},
  CancelledRemoveMembers: {},
  SucceededRemoveMembers: { leftScope: Schema.NullOr(Schema.String) },
  SucceededProjectChange: {},
  FollowedRegroupedProject: { scopeKey: Schema.String },
  FailedProjectChange: { message: Schema.String },
});
export type ProjectsSettingsMessage = typeof ProjectsSettingsMessage.Type;

export const ProjectsSettingsEvents = UiSchema.TaggedEnum({
  /** apps/web's "Add project": the command palette's add-project flow. */
  RequestedAddProject: {},
});
export type ProjectsSettingsEvents = typeof ProjectsSettingsEvents.Type;

export const DEFAULT_GROUPING: Grouping = { mode: "repository", overrides: {} };

export const traitValues = (
  selection: ModelSelection | null,
): ReadonlyArray<DataModelOptionValue> =>
  (selection?.options ?? []).map(({ id, value }) => ({ id, value }));

/** The page's own environment, once its server summary arrives. */
export const primaryEnvironmentOf = (props: SettingsSectionProps) =>
  props.serverSummary?.environmentId ?? null;

export function groupsOf(
  model: ProjectsSettingsModel,
  props: SettingsSectionProps,
): ReadonlyArray<DataProjectGroup> {
  return buildDataProjectGroups({
    projects: model.archive?.projects ?? [],
    items: props.projects,
    settings: {
      sidebarProjectGroupingMode: model.grouping.mode,
      sidebarProjectGroupingOverrides: model.grouping.overrides,
    },
    defaultEnvironmentId: props.environmentId ?? primaryEnvironmentOf(props),
    defaultEnvironmentLabel: props.serverSummary?.environmentLabel ?? null,
  });
}

/** The scope key of a checkout, as SettingsView's scope sentence and `?project=` name it. */
function memberScopeKey(
  member: Pick<DataProjectMember, "environmentId" | "id" | "workspaceRoot">,
  props: SettingsSectionProps,
): string {
  const item = props.projects.find(
    (project) => project.environmentId === member.environmentId && project.id === member.id,
  );
  return item === undefined ? member.workspaceRoot : scopeProjectKey(item);
}

export const groupScopeKey = (group: DataProjectGroup, props: SettingsSectionProps) =>
  memberScopeKey(group.representative, props);

/** The group `?project=` names: one whose checkouts carry that scope key. */
export function selectedGroup(
  model: ProjectsSettingsModel,
  props: SettingsSectionProps,
): DataProjectGroup | null {
  const scope = props.projectScope ?? null;
  if (scope === null) return null;
  return (
    groupsOf(model, props).find((group) =>
      group.members.some((member) => memberScopeKey(member, props) === scope),
    ) ?? null
  );
}

/** The group a removal is for: one from the project list by key, or the open project's. */
export const removalGroup = (
  model: ProjectsSettingsModel,
  props: SettingsSectionProps,
  groupKey: string | null,
): DataProjectGroup | null =>
  groupKey === null
    ? selectedGroup(model, props)
    : (groupsOf(model, props).find((group) => group.projectKey === groupKey) ?? null);

/** The project defaults the page shows: the scope's first checkout's overrides over the environment. */
export const projectSettings = (model: ProjectsSettingsModel, props: SettingsSectionProps) =>
  model.settings === null ? null : scopedDataSettings(model.settings, projectScopeMembers(props));

/** apps/web shows the model new threads get: the project's, the environment's, else automatic. */
export function effectiveModel(
  model: ProjectsSettingsModel,
  props: SettingsSectionProps,
): ModelSelection | null {
  const automatic = resolveAutomaticModel(model.models);
  return projectSettings(model, props)?.defaultModelSelection ?? automatic;
}

/** The scope key of the group the followed checkouts moved to, once the open one is gone. */
export function regroupedScopeKey(
  model: ProjectsSettingsModel,
  props: SettingsSectionProps,
): string | null {
  if (
    model.followMembers.length === 0 ||
    (props.projectScope ?? null) === null ||
    selectedGroup(model, props) !== null
  ) {
    return null;
  }
  const successor = groupsOf(model, props).find((group) =>
    group.members.some((member) => model.followMembers.includes(member.id)),
  );
  return successor === undefined ? null : groupScopeKey(successor, props);
}
