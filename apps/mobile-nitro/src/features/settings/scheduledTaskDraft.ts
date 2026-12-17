import {
  DEFAULT_SERVER_SETTINGS,
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskSendMode,
  type ScheduledTaskThreadMode,
  type ServerConfig,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import { webhookFilterDraftsChanged } from "@t3tools/client-runtime/scheduled-task-webhook";
import { withImplicitFastModeDefault } from "@t3tools/shared/model";
import {
  resolveProjectSettings,
  type LegacyProjectSettingsFields,
} from "@t3tools/shared/projectSettings";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { buildModelOptions, isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { DEFAULT_SCHEDULE, scheduleDraftForTask, type ScheduleDraft } from "./scheduledTaskForm.ts";

export type ScheduledTaskWorkspace = "worktree" | "root" | "existing_worktree";

export type ScheduledTaskDraft = {
  readonly task: ScheduledTask | null;
  readonly title: string;
  readonly prompt: string;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly modelSelection: ModelSelection | null;
  readonly modelSelectionIsExplicit: boolean;
  readonly schedule: ScheduleDraft;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly sendMode: ScheduledTaskSendMode;
  readonly workspace: ScheduledTaskWorkspace;
  readonly baseRef: string;
  readonly checkoutPath: string;
  readonly enabled: boolean;
  readonly startFromOrigin: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly gateScript: string;
};

export type ScheduledTaskEditorSession = {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly draft: ScheduledTaskDraft;
  /** Per field, what the server last sent while the draft still matched it. */
  readonly base: ScheduledTaskDraft;
};

export const scheduledTaskEditorAtom = Atom.make<ScheduledTaskEditorSession | null>(null).pipe(
  Atom.keepAlive,
);

export function setScheduledTaskEditorSession(session: ScheduledTaskEditorSession | null): void {
  appAtomRegistry.set(scheduledTaskEditorAtom, session);
}

export function updateScheduledTaskEditorDraft(
  update: (current: ScheduledTaskDraft) => ScheduledTaskDraft,
): void {
  const session = appAtomRegistry.get(scheduledTaskEditorAtom);
  if (session === null) return;
  appAtomRegistry.set(scheduledTaskEditorAtom, {
    ...session,
    draft: update(session.draft),
  });
}

export function readScheduledTaskEditorSession(): ScheduledTaskEditorSession | null {
  return appAtomRegistry.get(scheduledTaskEditorAtom);
}

/** Spells out the Fast off the picker shows, or a provider such as Cursor applies its own default. */
export function withImplicitFastModeSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }>,
): ModelSelection {
  const capabilities = providers
    .find((provider) => provider.instanceId === selection.instanceId)
    ?.models.find((model) => model.slug === selection.model)?.capabilities;
  const options = capabilities
    ? withImplicitFastModeDefault(capabilities, selection.options)
    : selection.options;
  return options === selection.options ? selection : { ...selection, options };
}

function defaultableSelection(
  config: ServerConfig | null,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
): ModelSelection | null {
  if (!selection) return null;
  return isModelSelectionUnavailable(config, selection, projectId) ? null : selection;
}

export function scheduledTaskDefaultModel(
  config: ServerConfig | null,
  project: (LegacyProjectSettingsFields & { readonly id: ProjectId }) | null,
): ModelSelection | null {
  const settings = config?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectId = project?.id ?? null;
  const configured = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  const preferred =
    defaultableSelection(config, configured, projectId) ??
    defaultableSelection(config, settings.defaultModelSelection, projectId);
  if (preferred) return preferred;
  const options = buildModelOptions(config, null, projectId);
  return options.find((option) => option.isDefault)?.selection ?? options[0]?.selection ?? null;
}

export function resolveWorktreeBranchLabel(
  input: {
    readonly branchName: string | null;
    readonly startFromOrigin: boolean;
  },
  resolve: MessageResolver,
): string {
  const branch = input.branchName?.trim() ?? "";
  if (!branch) return resolve(msg("Loading…"));
  return input.startFromOrigin ? resolve(msg`${{ branch }} · from origin`) : branch;
}

function draftSignature(draft: ScheduledTaskDraft): string {
  return JSON.stringify([
    draft.title,
    draft.prompt,
    draft.projectId,
    draft.threadId,
    draft.modelSelection?.instanceId,
    draft.modelSelection?.model,
    [...(draft.modelSelection?.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    draft.schedule.mode,
    draft.schedule.timeOfDay,
    draft.schedule.runAt,
    [...draft.schedule.weekdays].sort((a, b) => a - b),
    draft.schedule.intervalMinutes,
    draft.schedule.maxDeliveryAgeMinutes,
    draft.schedule.replayKey,
    draft.schedule.coalesceKey,
    draft.schedule.coalesceWindowSeconds,
    draft.schedule.filters.map(({ path, op, value }) => [path, op, value]),
    draft.threadMode,
    draft.sendMode,
    draft.workspace,
    draft.baseRef,
    draft.checkoutPath,
    draft.enabled,
    draft.startFromOrigin,
    draft.runtimeMode,
    draft.gateScript,
  ]);
}

export function hasScheduledTaskDraftChanges(
  initial: ScheduledTaskDraft,
  current: ScheduledTaskDraft,
): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

/** Leaves the thread but keeps the mode. Matches MCP: new threads stay out of the shared checkout. */
export function unbindDraftFromThread(draft: ScheduledTaskDraft): ScheduledTaskDraft {
  if (draft.threadId === null) return draft;
  return {
    ...draft,
    threadId: null,
    ...(draft.workspace === "root"
      ? { workspace: "worktree" as const, startFromOrigin: true }
      : {}),
  };
}

function workspaceDraft(strategy: ScheduledTask["workspaceStrategy"]) {
  return {
    workspace: strategy.type,
    baseRef: strategy.type === "worktree" ? strategy.baseRef : "",
    checkoutPath: strategy.type === "existing_worktree" ? strategy.worktreePath : "",
    startFromOrigin: strategy.type === "worktree" ? (strategy.startFromOrigin ?? false) : true,
  } satisfies Partial<ScheduledTaskDraft>;
}

/** Back in the task's own project, its saved thread and workspace return; a read-only picker can't offer them. */
export function changeDraftProject(
  draft: ScheduledTaskDraft,
  projectId: ProjectId,
): ScheduledTaskDraft {
  if (projectId === draft.projectId) return draft;
  const saved = draft.task;
  if (saved && projectId === saved.projectId) {
    const restored = {
      ...draft,
      ...workspaceDraft(saved.workspaceStrategy),
      projectId,
      threadId: saved.threadId,
    };
    return draft.threadMode === "new_thread" ? unbindDraftFromThread(restored) : restored;
  }
  return { ...unbindDraftFromThread(draft), projectId, baseRef: "", checkoutPath: "" };
}

export function createDraft(
  projectId: ProjectId | null,
  modelSelection: ModelSelection | null,
): ScheduledTaskDraft {
  return {
    task: null,
    title: "",
    prompt: "",
    projectId,
    threadId: null,
    modelSelection,
    modelSelectionIsExplicit: false,
    schedule: DEFAULT_SCHEDULE,
    threadMode: "new_thread",
    sendMode: "queue",
    workspace: "worktree",
    baseRef: "",
    checkoutPath: "",
    enabled: true,
    startFromOrigin: true,
    runtimeMode: "full-access",
    gateScript: "",
  };
}

export function editDraft(task: ScheduledTask): ScheduledTaskDraft {
  return {
    task,
    title: task.title,
    prompt: task.prompt,
    projectId: task.projectId,
    threadId: task.threadId,
    modelSelection: task.modelSelection,
    modelSelectionIsExplicit: true,
    schedule: scheduleDraftForTask(task),
    threadMode: scheduledTaskThreadMode(task),
    sendMode: task.sendMode,
    ...workspaceDraft(task.workspaceStrategy),
    enabled: task.enabled,
    runtimeMode: task.runtimeMode,
    gateScript: task.gateScript ?? "",
  };
}

type FieldGroups<T> = ReadonlyArray<ReadonlyArray<keyof T>>;

const DRAFT_FIELD_GROUPS: FieldGroups<ScheduledTaskDraft> = [
  ["title"],
  ["prompt"],
  ["enabled"],
  ["runtimeMode"],
  ["sendMode"],
  ["gateScript"],
  ["modelSelection", "modelSelectionIsExplicit"],
];
const DESTINATION_FIELDS = ["projectId", "threadId", "threadMode"] as const;
const WORKSPACE_FIELDS = ["workspace", "baseRef", "checkoutPath", "startFromOrigin"] as const;

const SCHEDULE_FIELD_GROUPS: FieldGroups<ScheduleDraft> = [
  ["timeOfDay"],
  ["runAt"],
  ["weekdays"],
  ["intervalMinutes"],
  ["signature"],
  ["maxDeliveryAgeMinutes"],
  ["replayKey", "savedReplayKey"],
  ["coalesceKey", "savedCoalesceKey"],
  ["coalesceWindowSeconds", "savedCoalesceWindowSeconds"],
  ["filters", "savedFilters"],
];

const sameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

type Rebased<T> = { readonly base: T; readonly local: T };

/**
 * A group follows the server until the user changes one of its editable fields. Its base stays behind from
 * then on, so a later server value that happens to match the user's does not release the group.
 * A kept group's `saved*` field still follows the server: it decides what the save sends.
 */
function rebaseFields<T extends object>(
  groups: FieldGroups<T>,
  base: T,
  local: T,
  remote: T,
): Rebased<T> {
  let rebased = { base, local };
  for (const keys of groups) {
    const baseline = keys.find((key) => String(key).startsWith("saved"));
    if (keys.some((key) => key !== baseline && !sameValue(base[key], local[key]))) {
      if (baseline !== undefined) {
        rebased = { base: rebased.base, local: { ...rebased.local, [baseline]: remote[baseline] } };
      }
      continue;
    }
    if (
      keys.every((key) => sameValue(base[key], remote[key]) && sameValue(local[key], remote[key]))
    )
      continue;
    for (const key of keys) {
      rebased = {
        base: { ...rebased.base, [key]: remote[key] },
        local: { ...rebased.local, [key]: remote[key] },
      };
    }
  }
  return rebased;
}

function rebaseSchedule(
  base: ScheduleDraft,
  local: ScheduleDraft,
  task: ScheduleDraft,
): Rebased<ScheduleDraft> {
  // Unchanged filters keep their rows, so their ids and inputs survive the update.
  const remote = webhookFilterDraftsChanged(base.savedFilters, task.savedFilters)
    ? task
    : { ...task, filters: base.filters, savedFilters: base.savedFilters };
  if (base.mode === local.mode && local.mode === remote.mode) {
    return rebaseFields(SCHEDULE_FIELD_GROUPS, base, local, remote);
  }
  // Fields of different schedule types do not combine, so a type change moves the schedule whole.
  // A kept draft's `saved*` fields still follow the server: they decide what the save sends, so
  // they are not user edits and do not keep the draft.
  if (sameValue(withSavedFrom(base, local), local)) return { base: remote, local: remote };
  return { base, local: withSavedFrom(local, remote) };
}

function withSavedFrom(draft: ScheduleDraft, source: ScheduleDraft): ScheduleDraft {
  const { savedReplayKey, savedCoalesceKey, savedCoalesceWindowSeconds, savedFilters } = source;
  return { ...draft, savedReplayKey, savedCoalesceKey, savedCoalesceWindowSeconds, savedFilters };
}

/** Takes a live update of the task being edited: what the user changed stays, the rest follows. */
export function rebaseScheduledTaskEditorSession(
  session: ScheduledTaskEditorSession,
  task: ScheduledTask,
): ScheduledTaskEditorSession {
  const remote = editDraft(task);
  // A workspace belongs to its project, so a project changed on either side takes it along.
  const destinationGroups: FieldGroups<ScheduledTaskDraft> =
    remote.projectId === session.base.projectId &&
    session.draft.projectId === session.base.projectId
      ? [DESTINATION_FIELDS, WORKSPACE_FIELDS]
      : [[...DESTINATION_FIELDS, ...WORKSPACE_FIELDS]];
  const fields = rebaseFields(
    [...DRAFT_FIELD_GROUPS, ...destinationGroups],
    session.base,
    session.draft,
    remote,
  );
  const schedule = rebaseSchedule(session.base.schedule, session.draft.schedule, remote.schedule);
  return {
    ...session,
    base: { ...fields.base, task, schedule: schedule.base },
    draft: { ...fields.local, task, schedule: schedule.local },
  };
}
