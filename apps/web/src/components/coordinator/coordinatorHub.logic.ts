import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
  type ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { isSubagentShellActive } from "@t3tools/client-runtime/state/thread-subagents";
import { subagentDetailPreview } from "@t3tools/client-runtime/state/subagent-display";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ScopedThreadRef,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  getDefaultProviderInstanceModel,
  isProviderInstancePickerReady,
  providerInstanceEntriesFor,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { CoordinatorBoardScope, StoredCoordinatorBinding } from "./coordinatorHubStore";

export const COORDINATOR_TITLE_PREFIX = "[Coordinator]";

export function decodeProjectKeyParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export type WorkerKanbanColumn = "needs_attention" | "running" | "completed" | "failed";

export interface CoordinatorWorkerCardModel {
  readonly id: string;
  readonly threadRef: ScopedThreadRef | null;
  readonly title: string;
  readonly column: WorkerKanbanColumn;
  readonly attentionKind: "approval" | "user_input" | null;
  readonly active: boolean;
  readonly isDelegatedByCoordinator: boolean;
  readonly providerInstanceId: string | null;
  readonly modelSlug: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly summary: string | null;
  readonly updatedAt: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly status: string;
  readonly hasDiffTarget: boolean;
  readonly pullRequestCount: number;
  readonly childShell: EnvironmentThreadShell | null;
  readonly subagent: OrchestrationV2Subagent | null;
}

export function isCoordinatorProviderEntry(
  entry: Pick<ProviderInstanceEntry, "instanceId" | "displayName">,
): boolean {
  return /coordinator/i.test(entry.instanceId) || /coordinator/i.test(entry.displayName);
}

export function isHardReadOnlyCoordinatorProvider(
  entry: Pick<ProviderInstanceEntry, "instanceId" | "displayName" | "driverKind"> | undefined,
): boolean {
  if (!entry) return false;
  return (
    (entry.driverKind === "antigravity" || entry.driverKind === "claudeAgent") &&
    isCoordinatorProviderEntry(entry)
  );
}

export function isCoordinatorThreadTitle(title: string): boolean {
  return title.trim().toLowerCase().startsWith(COORDINATOR_TITLE_PREFIX.toLowerCase());
}

type BackgroundTasks = EnvironmentThreadShell["pendingBackgroundTasks"];

export function backgroundTasksForBanner(tasks: BackgroundTasks, boardVisible: boolean) {
  // Stop interrupts the whole roster, so keep mixed work visible together.
  return boardVisible && tasks.every((task) => task.kind === "subagent") ? [] : tasks;
}

export function coordinatorRowRuntime(
  thread: EnvironmentThreadShell,
  bound: boolean,
  provider: Pick<ProviderInstanceEntry, "instanceId" | "displayName"> | undefined,
) {
  if (
    thread.runtime?.status === "idle" &&
    thread.runtime.activeRunId === null &&
    thread.pendingBackgroundTasks.length > 0 &&
    thread.pendingBackgroundTasks.every((task) => task.kind === "subagent") &&
    (bound ||
      isCoordinatorThreadTitle(thread.title) ||
      (provider && isCoordinatorProviderEntry(provider)))
  ) {
    return null;
  }
  return thread.runtime;
}

export function buildCoordinatorThreadTitle(projectName: string): string {
  const trimmed = projectName.trim();
  return trimmed.length > 0 ? `${COORDINATOR_TITLE_PREFIX} ${trimmed}` : COORDINATOR_TITLE_PREFIX;
}

export function stripCoordinatorTitlePrefix(title: string): string {
  const trimmed = title.trim();
  if (!isCoordinatorThreadTitle(trimmed)) return trimmed;
  return trimmed.slice(COORDINATOR_TITLE_PREFIX.length).trim() || trimmed;
}

export function resolveCoordinatorProviderCandidate(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId | null;
  readonly explicitInstanceId?: string | null;
  readonly preferredInstanceId: string | null;
}): {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly coordinatorEntry: ProviderInstanceEntry | null;
  readonly selectedEntry: ProviderInstanceEntry | null;
  readonly defaultModelSelection: ModelSelection | null;
  readonly isHardReadOnly: boolean;
} {
  const entries = providerInstanceEntriesFor(input.providers, input.settings, input.projectId);
  const selectable = entries.filter((entry) => entry.enabled && entry.isAvailable);
  const coordinatorEntry =
    selectable.find((entry) => isHardReadOnlyCoordinatorProvider(entry)) ??
    selectable.find((entry) => isCoordinatorProviderEntry(entry)) ??
    entries.find((entry) => isHardReadOnlyCoordinatorProvider(entry)) ??
    null;

  const projectDefault = input.projectId
    ? input.settings.projectSettingsOverrides[input.projectId]?.defaultModelSelection
    : null;
  const explicit = selectable.find((entry) => entry.instanceId === input.explicitInstanceId);
  const projectEntry = selectable.find((entry) => entry.instanceId === projectDefault?.instanceId);
  const preferred =
    input.preferredInstanceId !== null
      ? selectable.find((entry) => entry.instanceId === input.preferredInstanceId)
      : undefined;
  const readyCoordinator =
    coordinatorEntry !== null && coordinatorEntry.enabled && coordinatorEntry.isAvailable
      ? coordinatorEntry
      : undefined;
  const antigravityFallback = selectable.find((entry) => entry.driverKind === "antigravity");
  const claudeFallback = selectable.find((entry) => entry.driverKind === "claudeAgent");
  const healthyFallback =
    selectable.find(isProviderInstancePickerReady) ?? selectable[0] ?? undefined;

  const selectedEntry =
    explicit ??
    projectEntry ??
    preferred ??
    readyCoordinator ??
    antigravityFallback ??
    claudeFallback ??
    healthyFallback ??
    null;
  const defaultModel = selectedEntry
    ? getDefaultProviderInstanceModel(input.providers, selectedEntry.instanceId)
    : undefined;
  const defaultModelSelection =
    projectDefault && projectDefault.instanceId === selectedEntry?.instanceId
      ? projectDefault
      : selectedEntry && defaultModel
        ? { instanceId: selectedEntry.instanceId, model: defaultModel }
        : null;

  return {
    entries,
    coordinatorEntry,
    selectedEntry,
    defaultModelSelection,
    isHardReadOnly: isHardReadOnlyCoordinatorProvider(selectedEntry ?? undefined),
  };
}

export function isThreadInProjectMembers(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
  memberKeys: ReadonlySet<string>,
): boolean {
  return memberKeys.has(`${thread.environmentId}:${thread.projectId}`);
}

type CoordinatorProviders = ReadonlyMap<
  string,
  ReadonlyMap<string, Pick<ProviderInstanceEntry, "instanceId" | "displayName" | "enabled">>
>;

function isCoordinatorRoot(
  thread: EnvironmentThreadShell,
  binding: StoredCoordinatorBinding | null | undefined,
  providers: CoordinatorProviders,
) {
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.lineage.parentThreadId !== null ||
    thread.delegatedFrom != null
  )
    return false;
  const entry = providers.get(thread.environmentId)?.get(thread.modelSelection.instanceId);
  return (
    (binding?.environmentId === thread.environmentId && binding.threadId === thread.id) ||
    isCoordinatorThreadTitle(thread.title) ||
    (entry !== undefined && isCoordinatorProviderEntry(entry))
  );
}

export function resolveProjectCoordinatorThread(input: {
  readonly projectThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly storedBinding: StoredCoordinatorBinding | null | undefined;
  readonly providerEntriesByEnvironment: CoordinatorProviders;
}): EnvironmentThreadShell | null {
  const { storedBinding, providerEntriesByEnvironment } = input;
  let latest: EnvironmentThreadShell | null = null;
  for (const thread of input.projectThreads) {
    if (!isCoordinatorRoot(thread, storedBinding, providerEntriesByEnvironment)) continue;
    if (
      thread.environmentId === storedBinding?.environmentId &&
      thread.id === storedBinding.threadId
    )
      return thread;
    if (!latest || thread.updatedAt > latest.updatedAt) latest = thread;
  }
  return latest;
}

interface SidebarCoordinator {
  latest: EnvironmentThreadShell | null;
  attention: "attention" | "failed" | null;
}

export function sidebarCoordinators(
  groups: readonly Pick<
    SidebarProjectSnapshot,
    "projectKey" | "memberProjectRefs" | "archived" | "isScratch"
  >[],
  threads: readonly EnvironmentThreadShell[],
  bindings: Readonly<Record<string, StoredCoordinatorBinding>>,
  providers: CoordinatorProviders,
) {
  const enabledEnvironments = new Set<string>();
  for (const [id, entries] of providers) {
    if ([...entries.values()].some((entry) => entry.enabled && isCoordinatorProviderEntry(entry))) {
      enabledEnvironments.add(id);
    }
  }
  const keys = new Map<string, string>();
  const byProject = new Map<string, SidebarCoordinator>();
  for (const group of groups) {
    if (group.archived || group.isScratch) continue;
    for (const ref of group.memberProjectRefs) {
      keys.set(`${ref.environmentId}:${ref.projectId}`, group.projectKey);
    }
    const primary = group.memberProjectRefs[0];
    if (bindings[group.projectKey] || (primary && enabledEnvironments.has(primary.environmentId))) {
      byProject.set(group.projectKey, { latest: null, attention: null });
    }
  }
  const hidden: EnvironmentThreadShell[] = [];
  const listed = threads.filter((thread) => {
    const key = keys.get(`${thread.environmentId}:${thread.projectId}`);
    if (!key || !isCoordinatorRoot(thread, bindings[key], providers)) return true;
    hidden.push(thread);
    const project = byProject.get(key) ?? { latest: null, attention: null };
    if (!project.latest || thread.updatedAt > project.latest.updatedAt) project.latest = thread;
    const status = resolveThreadListStatus(thread);
    if (
      status === "approval" ||
      status === "input" ||
      status === "request" ||
      status === "limited"
    ) {
      project.attention = "attention";
    } else if (status === "failed" && !project.attention) {
      project.attention = "failed";
    }
    byProject.set(key, project);
    return false;
  });
  return { byProject, hidden, listed: hidden.length ? listed : threads };
}

function resolveShellAttention(
  shell: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
  > | null,
): "approval" | "user_input" | null {
  if (!shell) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return "user_input";
  }
  return null;
}

export function classifyWorkerKanbanColumn(input: {
  readonly status: string;
  readonly active: boolean;
  readonly attentionKind: "approval" | "user_input" | null;
}): WorkerKanbanColumn {
  if (input.attentionKind !== null) return "needs_attention";
  if (input.active) return "running";
  if (
    input.status === "failed" ||
    input.status === "cancelled" ||
    input.status === "interrupted" ||
    input.status === "rolled_back"
  ) {
    return "failed";
  }
  return "completed";
}

function cleanSnippet(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/[*`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length === 0) return null;
  return normalized.length > 160 ? `${normalized.slice(0, 159)}…` : normalized;
}

function extractRawShellTimestamp(value: DateTime.Utc | null | undefined): string | null {
  return value ? DateTime.formatIso(value) : null;
}

function isDescendantOfCoordinator(
  thread: Pick<EnvironmentThreadShell, "id" | "lineage" | "forkedFrom" | "delegatedFrom">,
  coordinatorThreadId: ThreadId,
): boolean {
  if (thread.id === coordinatorThreadId) return false;
  if (thread.lineage.rootThreadId === coordinatorThreadId) return true;
  if (thread.lineage.parentThreadId === coordinatorThreadId) return true;
  if (thread.delegatedFrom?.threadId === coordinatorThreadId) return true;
  if (thread.forkedFrom?.type === "run" && thread.forkedFrom.threadId === coordinatorThreadId) {
    return true;
  }
  return false;
}

const COLUMN_SORT_PRIORITY: Record<WorkerKanbanColumn, number> = {
  needs_attention: 0,
  running: 1,
  completed: 2,
  failed: 3,
};

export function deriveProjectWorkerCards(input: {
  readonly scope: CoordinatorBoardScope;
  readonly coordinatorThread: EnvironmentThreadShell | null;
  readonly coordinatorProjection: ThreadStructure | null;
  readonly descendantSubagents: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projectThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly allThreadShellByKey: ReadonlyMap<string, EnvironmentThreadShell>;
}): ReadonlyArray<CoordinatorWorkerCardModel> {
  const { coordinatorThread, coordinatorProjection } = input;
  const coordinatorKey = coordinatorThread
    ? scopedThreadKey(scopeThreadRef(coordinatorThread.environmentId, coordinatorThread.id))
    : null;
  const cardsById = new Map<string, CoordinatorWorkerCardModel>();
  const delegatedThreadKeys = new Set<string>();

  if (coordinatorThread !== null) {
    const envId: EnvironmentId = coordinatorThread.environmentId;
    const subagents = coordinatorProjection?.subagents ?? [];
    for (const subagent of subagents) {
      const targetEnvId = subagent.remoteChild?.environmentId ?? envId;
      const targetThreadId = subagent.childThreadId ?? subagent.remoteChild?.threadId ?? null;
      const targetRef = targetThreadId ? scopeThreadRef(targetEnvId, targetThreadId) : null;
      const targetKey = targetRef ? scopedThreadKey(targetRef) : null;
      const childShell = targetKey ? (input.allThreadShellByKey.get(targetKey) ?? null) : null;
      if (targetKey) delegatedThreadKeys.add(targetKey);

      const shellActive = childShell
        ? threadRuntimeIsActive(childShell.runtime) || childShell.remoteWorking === true
        : false;
      const active = shellActive || isOrchestrationV2WorkActive(subagent.status);
      const status = shellActive
        ? (childShell?.runtime?.status ?? subagent.status)
        : (childShell?.latestRun?.status ?? subagent.status);
      const attentionKind = resolveShellAttention(childShell);
      const column = classifyWorkerKanbanColumn({ status, active, attentionKind });
      const title =
        childShell?.title.trim() ||
        subagent.title?.trim() ||
        subagent.remoteChild?.title?.trim() ||
        subagent.prompt.trim().split("\n")[0]?.slice(0, 72) ||
        m(msg("Worker"));
      const summary = cleanSnippet(
        subagentDetailPreview(subagent) ??
          (childShell?.source.latestVisibleMessage?.role === "assistant"
            ? childShell.source.latestVisibleMessage.text
            : null) ??
          childShell?.runtime?.lastError,
      );
      const cardId = targetKey ?? `subagent:${subagent.id}`;
      const existing = cardsById.get(cardId);
      const updatedAt =
        childShell?.updatedAt ??
        extractRawShellTimestamp(subagent.completedAt) ??
        extractRawShellTimestamp(subagent.startedAt);
      if (existing && (existing.updatedAt ?? "") > (updatedAt ?? "")) continue;

      cardsById.set(cardId, {
        id: cardId,
        threadRef: targetRef,
        title,
        column,
        attentionKind,
        active,
        isDelegatedByCoordinator: true,
        providerInstanceId:
          childShell?.modelSelection.instanceId ?? subagent.providerInstanceId ?? null,
        modelSlug: childShell?.modelSelection.model ?? subagent.model ?? null,
        branch: childShell?.branch ?? null,
        worktreePath: childShell?.worktreePath ?? null,
        summary,
        updatedAt,
        startedAt:
          childShell?.runtime?.activityStartedAt ??
          childShell?.latestRun?.startedAt ??
          extractRawShellTimestamp(subagent.startedAt),
        completedAt:
          childShell?.latestRun?.completedAt ?? extractRawShellTimestamp(subagent.completedAt),
        status,
        hasDiffTarget: targetRef !== null,
        pullRequestCount: childShell?.pullRequests.length ?? 0,
        childShell,
        subagent,
      });
    }

    for (const rawShell of input.descendantSubagents) {
      const ref = scopeThreadRef(envId, rawShell.id);
      const key = scopedThreadKey(ref);
      delegatedThreadKeys.add(key);
      if (cardsById.has(key)) continue;
      const shell = input.allThreadShellByKey.get(key) ?? null;
      const active = shell ? threadRuntimeIsActive(shell.runtime) : isSubagentShellActive(rawShell);
      const status = shell?.runtime?.status ?? rawShell.activityRunStatus ?? rawShell.status;
      const attentionKind = resolveShellAttention(shell);
      cardsById.set(key, {
        id: key,
        threadRef: ref,
        title: shell?.title.trim() || rawShell.title.trim() || m(msg("Worker")),
        column: classifyWorkerKanbanColumn({ status, active, attentionKind }),
        attentionKind,
        active,
        isDelegatedByCoordinator: true,
        providerInstanceId: rawShell.modelSelection.instanceId,
        modelSlug: rawShell.modelSelection.model,
        branch: rawShell.branch,
        worktreePath: rawShell.worktreePath,
        summary: cleanSnippet(
          rawShell.latestVisibleMessage?.role === "assistant"
            ? rawShell.latestVisibleMessage.text
            : shell?.runtime?.lastError,
        ),
        updatedAt: shell?.updatedAt ?? extractRawShellTimestamp(rawShell.updatedAt),
        startedAt:
          shell?.runtime?.activityStartedAt ??
          extractRawShellTimestamp(rawShell.activityRunStartedAt ?? rawShell.latestRunStartedAt),
        completedAt:
          shell?.latestRun?.completedAt ?? extractRawShellTimestamp(rawShell.latestRunCompletedAt),
        status,
        hasDiffTarget: true,
        pullRequestCount: shell?.pullRequests.length ?? 0,
        childShell: shell,
        subagent: null,
      });
    }
  }

  for (const thread of input.projectThreads) {
    if (thread.deletedAt !== null || thread.archivedAt !== null) continue;
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const key = scopedThreadKey(ref);
    if (key === coordinatorKey || cardsById.has(key)) continue;

    const isDelegated =
      coordinatorThread !== null &&
      thread.environmentId === coordinatorThread.environmentId &&
      isDescendantOfCoordinator(thread, coordinatorThread.id);
    if (isDelegated) delegatedThreadKeys.add(key);
    if (input.scope === "coordinator" && !isDelegated && !delegatedThreadKeys.has(key)) {
      continue;
    }

    const active = threadRuntimeIsActive(thread.runtime) || thread.remoteWorking === true;
    const status = thread.runtime?.status ?? thread.latestRun?.status ?? "idle";
    const attentionKind = resolveShellAttention(thread);
    cardsById.set(key, {
      id: key,
      threadRef: ref,
      title: thread.title.trim() || m(msg("Task")),
      column: classifyWorkerKanbanColumn({ status, active, attentionKind }),
      attentionKind,
      active,
      isDelegatedByCoordinator: isDelegated || delegatedThreadKeys.has(key),
      providerInstanceId: thread.modelSelection.instanceId,
      modelSlug: thread.modelSelection.model,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      summary: cleanSnippet(
        (thread.source.latestVisibleMessage?.role === "assistant"
          ? thread.source.latestVisibleMessage.text
          : null) ?? thread.runtime?.lastError,
      ),
      updatedAt: thread.updatedAt,
      startedAt: thread.runtime?.activityStartedAt ?? thread.latestRun?.startedAt ?? null,
      completedAt: thread.latestRun?.completedAt ?? null,
      status,
      hasDiffTarget: true,
      pullRequestCount: thread.pullRequests.length,
      childShell: thread,
      subagent: null,
    });
  }

  return [...cardsById.values()].toSorted((left, right) => {
    const priorityDiff = COLUMN_SORT_PRIORITY[left.column] - COLUMN_SORT_PRIORITY[right.column];
    if (priorityDiff !== 0) return priorityDiff;
    return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
  });
}

export function groupWorkerCardsByColumn(cards: ReadonlyArray<CoordinatorWorkerCardModel>): {
  readonly needs_attention: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly running: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly completed: ReadonlyArray<CoordinatorWorkerCardModel>;
  readonly failed: ReadonlyArray<CoordinatorWorkerCardModel>;
} {
  const needs_attention: CoordinatorWorkerCardModel[] = [];
  const running: CoordinatorWorkerCardModel[] = [];
  const completed: CoordinatorWorkerCardModel[] = [];
  const failed: CoordinatorWorkerCardModel[] = [];
  for (const card of cards) {
    switch (card.column) {
      case "needs_attention":
        needs_attention.push(card);
        break;
      case "running":
        running.push(card);
        break;
      case "completed":
        completed.push(card);
        break;
      case "failed":
        failed.push(card);
        break;
    }
  }
  return { needs_attention, running, completed, failed };
}
