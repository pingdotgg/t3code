import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  BOT_THREAD_TAG_PREFIX,
  type Bot,
  type BotId,
  type EnvironmentId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ThreadId,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { readWorkflowQuestion } from "../workflows.ts";

export type InFlightStatus = "needs-you" | "running" | "waiting";
export type InFlightItemKind = "thread" | "workflow" | "scheduled-task";

export interface InFlightThreadInput {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: OrchestrationV2ThreadShell["status"];
  readonly activityRunStatus?: OrchestrationV2ThreadShell["activityRunStatus"] | undefined;
  readonly activityRunStartedAt?: OrchestrationV2ThreadShell["activityRunStartedAt"] | undefined;
  readonly latestRunStartedAt?: OrchestrationV2ThreadShell["latestRunStartedAt"] | undefined;
  readonly latestRunRequestedAt?: OrchestrationV2ThreadShell["latestRunRequestedAt"] | undefined;
  readonly updatedAt: OrchestrationV2ThreadShell["updatedAt"];
  readonly archivedAt: OrchestrationV2ThreadShell["archivedAt"];
  readonly deletedAt: OrchestrationV2ThreadShell["deletedAt"];
  readonly tags?: OrchestrationV2ThreadShell["tags"] | undefined;
  readonly workflowRun?: OrchestrationV2ThreadShell["workflowRun"] | undefined;
  readonly pendingRuntimeRequest: OrchestrationV2ThreadShell["pendingRuntimeRequest"];
  readonly pendingGuestMessageCount?:
    | OrchestrationV2ThreadShell["pendingGuestMessageCount"]
    | undefined;
  readonly hasActionableProposedPlan: boolean;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly pendingBackgroundTasks?:
    | OrchestrationV2ThreadShell["pendingBackgroundTasks"]
    | undefined;
}

export interface InFlightEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projects?: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "title">>;
  readonly bots?: ReadonlyArray<Pick<Bot, "id" | "name" | "projectId" | "threadTag">>;
  readonly threads?: ReadonlyArray<InFlightThreadInput>;
  readonly workflowSnapshot?: WorkflowRunsSnapshot | null;
  readonly scheduledTasks?: ReadonlyArray<ScheduledTask>;
}

export interface InFlightItem {
  readonly key: string;
  readonly signature: string;
  readonly kind: InFlightItemKind;
  readonly entityId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly botId: BotId | null;
  readonly botName: string | null;
  readonly title: string;
  readonly status: InFlightStatus;
  readonly reason: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly elapsedMs: number | null;
  readonly threadId: ThreadId | null;
  readonly workflowRunId: string | null;
  readonly scheduledTaskId: ScheduledTaskId | null;
}

export interface InFlightBotGroup {
  readonly key: string;
  readonly botId: BotId | null;
  readonly botName: string | null;
  readonly items: ReadonlyArray<InFlightItem>;
}

export interface InFlightProjectGroup {
  readonly key: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly bots: ReadonlyArray<InFlightBotGroup>;
  readonly count: number;
}

export interface InFlightEnvironmentGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projects: ReadonlyArray<InFlightProjectGroup>;
  readonly count: number;
}

export interface InFlightSnapshot {
  readonly groups: ReadonlyArray<InFlightEnvironmentGroup>;
  readonly items: ReadonlyArray<InFlightItem>;
  readonly clearedItems: ReadonlyArray<InFlightItem>;
  readonly counts: {
    readonly total: number;
    readonly needsYou: number;
    readonly running: number;
    readonly waiting: number;
    readonly cleared: number;
  };
}

export interface SelectInFlightOptions {
  readonly nowMs: number;
  readonly clearedSignatures?: Readonly<Record<string, string>>;
  readonly resolve?: MFunctionType;
}

const STATUS_RANK: Record<InFlightStatus, number> = {
  "needs-you": 0,
  running: 1,
  waiting: 2,
};

function isoFromUtc(value: DateTime.Utc | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return DateTime.formatIso(value);
}

function parseIsoMs(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function elapsedFrom(startedAt: string | null, nowMs: number): number | null {
  const startMs = parseIsoMs(startedAt);
  if (startMs === null) return null;
  const elapsed = nowMs - startMs;
  return elapsed < 0 ? null : elapsed;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function botForTag(
  tags: ReadonlyArray<string> | undefined,
  bots: ReadonlyArray<Pick<Bot, "id" | "name" | "projectId" | "threadTag">>,
): { readonly botId: BotId | null; readonly botName: string | null } {
  const tag = tags?.find((candidate) => candidate.startsWith(BOT_THREAD_TAG_PREFIX));
  if (tag === undefined) return { botId: null, botName: null };
  const taggedId = tag.slice(BOT_THREAD_TAG_PREFIX.length);
  const bot =
    bots.find((candidate) => candidate.threadTag === tag) ??
    bots.find((candidate) => candidate.id === taggedId);
  if (bot !== undefined) return { botId: bot.id, botName: bot.name };
  return { botId: taggedId as BotId, botName: taggedId };
}

interface ClassifiedThread {
  readonly status: InFlightStatus;
  readonly reason: string | null;
}

function classifyThread(
  thread: InFlightThreadInput,
  resolve: MFunctionType,
): ClassifiedThread | null {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "user_input" && request.kind !== "auth_refresh") {
    return { status: "needs-you", reason: resolve(msg("Approval required")) };
  }
  if (request?.kind === "user_input") {
    return { status: "needs-you", reason: resolve(msg("Waiting for your input")) };
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return { status: "needs-you", reason: resolve(msg("Guest message waiting")) };
  }
  if (thread.hasActionableProposedPlan) {
    return { status: "needs-you", reason: resolve(msg("Plan waiting for review")) };
  }
  const effective = thread.activityRunStatus ?? thread.status;
  switch (effective) {
    case "preparing":
      return { status: "running", reason: resolve(msg("Preparing workspace")) };
    case "queued":
      return { status: "running", reason: resolve(msg("Queued")) };
    case "starting":
      return { status: "running", reason: resolve(msg("Starting provider")) };
    case "running":
      return { status: "running", reason: resolve(msg("Running")) };
  }
  if (thread.blockedOnThreadWait === true) {
    return { status: "waiting", reason: resolve(msg("Waiting on another thread")) };
  }
  if (
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) &&
    thread.status !== "failed"
  ) {
    return { status: "waiting", reason: resolve(msg("Waiting on background work")) };
  }
  if (effective === "waiting") {
    return { status: "waiting", reason: null };
  }
  return null;
}

function signatureOf(
  status: InFlightStatus,
  reason: string | null,
  updatedAt: string | null,
): string {
  return `${status}|${reason ?? ""}|${updatedAt ?? ""}`;
}

function makeItem(input: {
  readonly kind: InFlightItemKind;
  readonly entityId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly botId: BotId | null;
  readonly botName: string | null;
  readonly title: string;
  readonly status: InFlightStatus;
  readonly reason: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly threadId: ThreadId | null;
  readonly workflowRunId: string | null;
  readonly scheduledTaskId: ScheduledTaskId | null;
  readonly nowMs: number;
}): InFlightItem {
  return {
    key: `${input.environmentId}:${input.kind}:${input.entityId}`,
    signature: signatureOf(input.status, input.reason, input.updatedAt),
    kind: input.kind,
    entityId: input.entityId,
    environmentId: input.environmentId,
    environmentLabel: input.environmentLabel,
    projectId: input.projectId,
    projectTitle: input.projectTitle,
    botId: input.botId,
    botName: input.botName,
    title: input.title,
    status: input.status,
    reason: input.reason,
    startedAt: input.startedAt,
    updatedAt: input.updatedAt,
    elapsedMs: elapsedFrom(input.startedAt, input.nowMs),
    threadId: input.threadId,
    workflowRunId: input.workflowRunId,
    scheduledTaskId: input.scheduledTaskId,
  };
}

function compareItems(a: InFlightItem, b: InFlightItem): number {
  const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
  if (rank !== 0) return rank;
  const elapsed = (b.elapsedMs ?? -1) - (a.elapsedMs ?? -1);
  if (elapsed !== 0) return elapsed;
  const updated = (parseIsoMs(b.updatedAt) ?? 0) - (parseIsoMs(a.updatedAt) ?? 0);
  if (updated !== 0) return updated;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function groupUrgency(items: ReadonlyArray<InFlightItem>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const item of items) best = Math.min(best, STATUS_RANK[item.status]);
  return best;
}

/**
 * Reads running, waiting, and needs-you work out of state the client already holds. Pure and
 * deterministic: `nowMs` is the only clock, and every reason label goes through `resolve`.
 */
export function selectInFlightSnapshot(
  environments: ReadonlyArray<InFlightEnvironmentInput>,
  options: SelectInFlightOptions,
): InFlightSnapshot {
  const resolve = options.resolve ?? mFallback;
  const clearedSignatures = options.clearedSignatures ?? {};
  const allItems: InFlightItem[] = [];
  const seenKeys = new Set<string>();

  const push = (item: InFlightItem): boolean => {
    if (seenKeys.has(item.key)) return false;
    seenKeys.add(item.key);
    allItems.push(item);
    return true;
  };

  for (const environment of environments) {
    const bots = environment.bots ?? [];
    const projects = environment.projects ?? [];
    const projectTitle = (projectId: ProjectId | null): string | null =>
      projectId === null
        ? null
        : (projects.find((project) => project.id === projectId)?.title ?? null);

    const workflowItems = new Map<string, InFlightItem>();
    const snapshot = environment.workflowSnapshot ?? null;
    if (snapshot !== null) {
      for (const run of snapshot.runs) {
        if (run.endedAt !== null) continue;
        if (run.status !== "running" && run.status !== "waiting" && run.status !== "paused") {
          continue;
        }
        const questions = snapshot.questions.filter((question) => question.runId === run.runId);
        const detail = nonEmpty(run.detail);
        let status: InFlightStatus;
        let reason: string | null;
        if (questions.length > 0) {
          status = "needs-you";
          const first = questions[0];
          reason = first === undefined ? null : nonEmpty(readWorkflowQuestion(first).title);
        } else if (run.status === "paused") {
          status = "needs-you";
          reason = detail;
        } else if (run.status === "running") {
          status = "running";
          reason = detail;
        } else {
          status = "waiting";
          reason = detail;
        }
        const startedAt = parseIsoMs(run.startedAt) === null ? null : run.startedAt;
        const item = makeItem({
          kind: "workflow",
          entityId: run.runId,
          environmentId: environment.environmentId,
          environmentLabel: environment.label,
          projectId: null,
          projectTitle: null,
          botId: null,
          botName: null,
          title: run.title,
          status,
          reason,
          startedAt,
          updatedAt: parseIsoMs(run.updatedAt) === null ? null : run.updatedAt,
          threadId: null,
          workflowRunId: run.runId,
          scheduledTaskId: null,
          nowMs: options.nowMs,
        });
        if (push(item)) workflowItems.set(run.runId, item);
      }
    }

    const threadItems = new Map<string, InFlightItem>();
    for (const thread of environment.threads ?? []) {
      if (thread.archivedAt !== null || thread.deletedAt !== null) continue;
      const classified = classifyThread(thread, resolve);
      if (classified === null) continue;
      const { botId, botName } = botForTag(thread.tags, bots);
      const startedAt = isoFromUtc(
        thread.activityRunStartedAt ??
          thread.latestRunStartedAt ??
          thread.latestRunRequestedAt ??
          null,
      );
      const workflowRunId = thread.workflowRun?.runId ?? null;
      const merged = workflowRunId !== null ? (workflowItems.get(workflowRunId) ?? null) : null;
      if (merged !== null) {
        const promote = classified.status === "needs-you" && merged.status !== "needs-you";
        const replacement: InFlightItem = {
          ...merged,
          threadId: thread.id,
          projectId: merged.projectId ?? thread.projectId,
          projectTitle: merged.projectTitle ?? projectTitle(thread.projectId),
          botId: merged.botId ?? botId,
          botName: merged.botName ?? botName,
          status: promote ? "needs-you" : merged.status,
          reason: promote ? classified.reason : merged.reason,
        };
        const signed: InFlightItem = {
          ...replacement,
          signature: signatureOf(replacement.status, replacement.reason, replacement.updatedAt),
        };
        const index = allItems.findIndex((candidate) => candidate.key === merged.key);
        if (index !== -1) allItems[index] = signed;
        if (workflowRunId !== null) workflowItems.set(workflowRunId, signed);
        continue;
      }
      const item = makeItem({
        kind: "thread",
        entityId: thread.id,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        projectId: thread.projectId,
        projectTitle: projectTitle(thread.projectId),
        botId,
        botName,
        title: thread.title,
        status: classified.status,
        reason: classified.reason,
        startedAt,
        updatedAt: isoFromUtc(thread.updatedAt),
        threadId: thread.id,
        workflowRunId,
        scheduledTaskId: null,
        nowMs: options.nowMs,
      });
      if (push(item)) threadItems.set(thread.id, item);
    }

    for (const task of environment.scheduledTasks ?? []) {
      if (task.lastRunStatus !== "running") continue;
      const key = `${environment.environmentId}:scheduled-task:${task.id}`;
      if (seenKeys.has(key)) continue;
      const boundThread = task.threadId !== null ? (threadItems.get(task.threadId) ?? null) : null;
      if (boundThread !== null) {
        const replacement: InFlightItem = {
          ...boundThread,
          scheduledTaskId: task.id,
        };
        const index = allItems.findIndex((candidate) => candidate.key === boundThread.key);
        if (index !== -1) allItems[index] = replacement;
        if (boundThread.threadId !== null) threadItems.set(boundThread.threadId, replacement);
        continue;
      }
      const bot =
        task.botId === undefined
          ? undefined
          : bots.find((candidate) => candidate.id === task.botId);
      const startedAt =
        task.lastRunAt !== null && parseIsoMs(task.lastRunAt) !== null ? task.lastRunAt : null;
      const item = makeItem({
        kind: "scheduled-task",
        entityId: task.id,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        projectId: task.projectId,
        projectTitle: projectTitle(task.projectId),
        botId: task.botId ?? null,
        botName: bot?.name ?? task.botId ?? null,
        title: task.title,
        status: "running",
        reason: null,
        startedAt,
        updatedAt: parseIsoMs(task.updatedAt) === null ? null : task.updatedAt,
        threadId: null,
        workflowRunId: null,
        scheduledTaskId: task.id,
        nowMs: options.nowMs,
      });
      push(item);
    }
  }

  const visible: InFlightItem[] = [];
  const clearedItems: InFlightItem[] = [];
  for (const item of allItems) {
    if (clearedSignatures[item.key] === item.signature) clearedItems.push(item);
    else visible.push(item);
  }
  visible.sort(compareItems);

  const groups: InFlightEnvironmentGroup[] = [];
  for (const environment of environments) {
    const environmentItems = visible.filter(
      (item) => item.environmentId === environment.environmentId,
    );
    if (environmentItems.length === 0) continue;
    const projectBuckets = new Map<string, InFlightItem[]>();
    for (const item of environmentItems) {
      const projectKey = item.projectId ?? "";
      const bucket = projectBuckets.get(projectKey) ?? [];
      bucket.push(item);
      projectBuckets.set(projectKey, bucket);
    }
    const projects: InFlightProjectGroup[] = [];
    for (const [projectKey, items] of projectBuckets) {
      const botBuckets = new Map<string, InFlightItem[]>();
      for (const item of items) {
        const botKey = item.botId ?? "";
        const bucket = botBuckets.get(botKey) ?? [];
        bucket.push(item);
        botBuckets.set(botKey, bucket);
      }
      const bots: InFlightBotGroup[] = [];
      for (const [botKey, botItems] of botBuckets) {
        botItems.sort(compareItems);
        const first = botItems[0];
        bots.push({
          key: `${environment.environmentId}:${projectKey}:${botKey}`,
          botId: first?.botId ?? null,
          botName: first?.botName ?? null,
          items: botItems,
        });
      }
      bots.sort((a, b) => {
        if (a.botId === null && b.botId !== null) return 1;
        if (a.botId !== null && b.botId === null) return -1;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });
      const first = items[0];
      projects.push({
        key: `${environment.environmentId}:${projectKey}`,
        projectId: first?.projectId ?? null,
        projectTitle: first?.projectTitle ?? null,
        bots,
        count: items.length,
      });
    }
    projects.sort((a, b) => {
      const urgency =
        groupUrgency(a.bots.flatMap((bot) => bot.items)) -
        groupUrgency(b.bots.flatMap((bot) => bot.items));
      if (urgency !== 0) return urgency;
      if (a.count !== b.count) return b.count - a.count;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    groups.push({
      environmentId: environment.environmentId,
      label: environment.label,
      projects,
      count: environmentItems.length,
    });
  }

  return {
    groups,
    items: visible,
    clearedItems,
    counts: {
      total: visible.length,
      needsYou: visible.filter((item) => item.status === "needs-you").length,
      running: visible.filter((item) => item.status === "running").length,
      waiting: visible.filter((item) => item.status === "waiting").length,
      cleared: clearedItems.length,
    },
  };
}

/** Marks one item cleared; it resurfaces on its own when its status, reason, or update time moves. */
export function clearInFlightItem(
  cleared: Readonly<Record<string, string>>,
  item: InFlightItem,
): Record<string, string> {
  return { ...cleared, [item.key]: item.signature };
}

export function clearAllInFlightItems(
  cleared: Readonly<Record<string, string>>,
  items: ReadonlyArray<InFlightItem>,
): Record<string, string> {
  const next: Record<string, string> = { ...cleared };
  for (const item of items) next[item.key] = item.signature;
  return next;
}

export function restoreClearedInFlightItems(): Record<string, string> {
  return {};
}

/** Compact elapsed label. Missing, invalid, or future starts read as unknown rather than a guess. */
export function formatInFlightElapsed(
  elapsedMs: number | null,
  resolve: MFunctionType = mFallback,
): string {
  if (elapsedMs === null || elapsedMs < 0) return resolve(msg("Unknown"));
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}
