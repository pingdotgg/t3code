import {
  DEFAULT_SERVER_SETTINGS,
  scheduledTaskThreadMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskThreadMode,
  type ServerConfig,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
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

export function moveDraftToThread(
  draft: ScheduledTaskDraft,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
): ScheduledTaskDraft {
  return {
    ...draft,
    threadId: thread.id,
    projectId: thread.projectId,
    threadMode: draft.threadMode === "new_thread" ? "continue" : draft.threadMode,
  };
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
    ...workspaceDraft(task.workspaceStrategy),
    enabled: task.enabled,
    runtimeMode: task.runtimeMode,
    gateScript: task.gateScript ?? "",
  };
}

// Fields that only make sense together rebase as one, so a remote move never splits project and thread.
const REBASE_GROUPS: ReadonlyArray<ReadonlyArray<keyof ScheduledTaskDraft>> = [
  [
    "projectId",
    "threadId",
    "threadMode",
    "workspace",
    "baseRef",
    "checkoutPath",
    "startFromOrigin",
  ],
  ["modelSelection", "modelSelectionIsExplicit"],
  ["title"],
  ["prompt"],
  ["schedule"],
  ["enabled"],
  ["runtimeMode"],
  ["gateScript"],
];

// Filter rows get fresh ids on every editDraft; compare their content only.
function rebaseSignature(draft: ScheduledTaskDraft, key: keyof ScheduledTaskDraft): string {
  if (key !== "schedule") return JSON.stringify(draft[key]);
  const withoutIds = (filters: ScheduleDraft["filters"]) => filters.map(({ id: _, ...row }) => row);
  return JSON.stringify({
    ...draft.schedule,
    filters: withoutIds(draft.schedule.filters),
    savedFilters: withoutIds(draft.schedule.savedFilters),
  });
}

// Groups still as opened take the live task's value, so saving keeps other clients' changes.
export function rebaseDraftOnTask(
  draft: ScheduledTaskDraft,
  task: ScheduledTask,
): ScheduledTaskDraft {
  const opened = draft.task;
  if (opened === null || opened === task) return draft;
  const before = editDraft(opened);
  const after = editDraft(task);
  const rebased: Record<string, unknown> = { ...draft, task };
  for (const group of REBASE_GROUPS) {
    if (group.every((key) => rebaseSignature(draft, key) === rebaseSignature(before, key))) {
      for (const key of group) rebased[key] = after[key];
    }
  }
  // An untouched thread follows a binding made meanwhile; keeping null would save as an unbind.
  if (
    draft.threadId === before.threadId &&
    draft.threadMode !== "new_thread" &&
    rebased.projectId === task.projectId
  ) {
    rebased.threadId = task.threadId;
  }
  return rebased as ScheduledTaskDraft;
}
