import type {
  Bot,
  BotId,
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ScheduledTask,
  ScheduledTaskId,
  ThreadId,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import { BOT_THREAD_TAG_PREFIX } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { readWorkflowQuestion } from "../workflows.ts";

const COPY = {
  askingQuestion: msg("The bot is asking a question."),
  waitingApproval: msg("The bot is waiting for an approval."),
  proposedPlan: msg("The bot proposed a plan to review."),
  guestMessages: msg("Guest messages are waiting for review."),
  runFailed: msg("The bot run failed."),
  deliveredPullRequest: msg("The bot delivered a pull request."),
  linkedIssue: msg("The bot linked an issue."),
  workflowPaused: msg("The workflow is paused."),
  workflowStopped: msg("The workflow stopped with a failure."),
  workflowDelivered: msg("The workflow delivered a result."),
  taskFailed: msg("The scheduled run failed."),
} as const;

export type BotExceptionCategory = "waiting_on_person" | "failed" | "important_delivery";
export type BotExceptionSourceKind = "bot_thread" | "workflow_run" | "scheduled_task";

export interface BotExceptionItem {
  readonly key: string;
  readonly signature: string;
  readonly category: BotExceptionCategory;
  readonly sourceKind: BotExceptionSourceKind;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly botId: BotId | null;
  readonly botName: string | null;
  readonly title: string;
  readonly detail: string | null;
  readonly occurredAt: string | null;
  readonly threadId: ThreadId | null;
  readonly workflowRunId: string | null;
  readonly workflowQuestionName: string | null;
  readonly workflowQuestionChoices: ReadonlyArray<string>;
  readonly scheduledTaskId: ScheduledTaskId | null;
  readonly actions: {
    readonly canReply: boolean;
    readonly canResume: boolean;
    readonly canStop: boolean;
  };
}

export interface BotExceptionBotGroup {
  readonly key: string;
  readonly botId: BotId | null;
  readonly botName: string | null;
  readonly items: ReadonlyArray<BotExceptionItem>;
}

export interface BotExceptionProjectGroup {
  readonly key: string;
  readonly projectId: ProjectId | null;
  readonly projectTitle: string | null;
  readonly bots: ReadonlyArray<BotExceptionBotGroup>;
  readonly count: number;
}

export interface BotExceptionsInboxSnapshot {
  readonly groups: ReadonlyArray<BotExceptionProjectGroup>;
  readonly items: ReadonlyArray<BotExceptionItem>;
  readonly dismissedCount: number;
  readonly counts: {
    readonly total: number;
    readonly waitingOnPerson: number;
    readonly failed: number;
    readonly importantDelivery: number;
  };
}

export interface BotExceptionsInboxInput {
  readonly environmentId: EnvironmentId;
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly bots: ReadonlyArray<Pick<Bot, "id" | "name" | "threadTag">>;
  readonly tasks: ReadonlyArray<
    Pick<
      ScheduledTask,
      | "id"
      | "title"
      | "botId"
      | "threadId"
      | "lastRunStatus"
      | "lastRunError"
      | "lastRunAt"
      | "lastRunThreadId"
    >
  >;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
  readonly workflowSnapshot?: WorkflowRunsSnapshot | null;
  readonly dismissedSignatures?: Readonly<Record<string, string>>;
  readonly categoryFilter?: BotExceptionCategory | "all";
  readonly resolve?: MFunctionType;
}

const CATEGORY_ORDER: Readonly<Record<BotExceptionCategory, number>> = {
  waiting_on_person: 0,
  failed: 1,
  important_delivery: 2,
};

const iso = (value: unknown): string | null => {
  if (typeof value === "string" && value !== "") return value;
  if (DateTime.isDateTime(value)) return DateTime.formatIso(value);
  return null;
};

const makeItem = (item: Omit<BotExceptionItem, "signature"> & { readonly signature: string }) =>
  item;

/**
 * What changed since a dismiss, in one string: the signature carries the mutable facts of the
 * item, so a dismissal holds only while the exception stays exactly as it was. A new failure or a
 * newer delivery resurfaces instead of staying hidden.
 */
const signatureOf = (parts: ReadonlyArray<string | null>): string => parts.join("|");

function botThreadItems(input: BotExceptionsInboxInput): ReadonlyArray<BotExceptionItem> {
  const resolve = input.resolve ?? mFallback;
  const botByTag = new Map(input.bots.map((bot) => [bot.threadTag, bot] as const));
  const projectTitle = new Map(input.projects.map((project) => [project.id, project.title]));
  const items: BotExceptionItem[] = [];
  for (const shell of input.shells) {
    if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
    const tags = shell.tags ?? [];
    const botTag = tags.find((tag) => tag.startsWith(BOT_THREAD_TAG_PREFIX));
    if (botTag === undefined) continue;
    const bot = botByTag.get(botTag);
    const botId = bot?.id ?? null;
    const botName = bot?.name ?? null;
    const base = {
      environmentId: input.environmentId,
      projectId: shell.projectId,
      projectTitle: projectTitle.get(shell.projectId) ?? null,
      botId,
      botName,
      threadId: shell.id,
      workflowRunId: null,
      workflowQuestionName: null,
      workflowQuestionChoices: [] as ReadonlyArray<string>,
      scheduledTaskId: null,
    };
    const occurredAt =
      iso(shell.latestRunCompletedAt) ?? iso(shell.updatedAt) ?? iso(shell.createdAt);
    const pending = shell.pendingRuntimeRequest;
    const guestCount = shell.pendingGuestMessageCount ?? 0;
    const waiting =
      (pending !== null && pending.kind !== "auth_refresh") ||
      shell.hasActionableProposedPlan ||
      guestCount > 0;
    const failed = shell.status === "failed" || (shell.lastError ?? null) !== null;
    const hasPullRequest =
      (shell.linkedPullRequest ?? null) !== null ||
      (shell.branchPullRequest ?? null) !== null ||
      (shell.pullRequests?.length ?? 0) > 0;
    const hasIssues = (shell.issues?.length ?? 0) > 0;
    const delivery = shell.activeRunId === null && (hasPullRequest || hasIssues);
    if (waiting) {
      const reason =
        pending !== null && pending.kind !== "auth_refresh"
          ? pending.kind === "user_input"
            ? COPY.askingQuestion
            : COPY.waitingApproval
          : shell.hasActionableProposedPlan
            ? COPY.proposedPlan
            : COPY.guestMessages;
      items.push(
        makeItem({
          ...base,
          key: `bot_thread:${shell.id}:waiting`,
          // The pending request's own id is the exception's identity: a new
          // request resurfaces, unrelated thread movement does not.
          signature: signatureOf([
            shell.id,
            "waiting",
            pending?.id ?? (shell.hasActionableProposedPlan ? "plan" : null),
            String(guestCount),
          ]),
          category: "waiting_on_person",
          sourceKind: "bot_thread",
          title: shell.title,
          detail: resolve(reason),
          occurredAt,
          actions: {
            // A pending runtime request (approval or structured question) can
            // only be answered with the real response flow in the thread — an
            // inline reply would leave the exception open while looking done.
            canReply: pending === null,
            canResume: false,
            canStop: shell.activeRunId !== null,
          },
        }),
      );
    } else if (failed) {
      items.push(
        makeItem({
          ...base,
          key: `bot_thread:${shell.id}:failed`,
          // A newer run failing again IS a materially new exception; unrelated
          // thread updates between the two must not resurrect the old one.
          signature: signatureOf([
            shell.id,
            "failed",
            shell.lastError ?? null,
            iso(shell.latestRunCompletedAt),
          ]),
          category: "failed",
          sourceKind: "bot_thread",
          title: shell.title,
          detail: shell.lastError ?? null ?? resolve(COPY.runFailed),
          occurredAt,
          actions: { canReply: true, canResume: false, canStop: false },
        }),
      );
    } else if (delivery) {
      items.push(
        makeItem({
          ...base,
          key: `bot_thread:${shell.id}:delivery`,
          signature: signatureOf([shell.id, "delivery", iso(shell.latestRunCompletedAt)]),
          category: "important_delivery",
          sourceKind: "bot_thread",
          title: shell.title,
          detail: hasPullRequest ? resolve(COPY.deliveredPullRequest) : resolve(COPY.linkedIssue),
          occurredAt,
          actions: { canReply: true, canResume: false, canStop: false },
        }),
      );
    }
  }
  return items;
}

function workflowItems(input: BotExceptionsInboxInput): ReadonlyArray<BotExceptionItem> {
  const resolve = input.resolve ?? mFallback;
  const snapshot = input.workflowSnapshot;
  if (snapshot == null) return [];
  const items: BotExceptionItem[] = [];
  const base = {
    environmentId: input.environmentId,
    projectId: null,
    projectTitle: null,
    botId: null,
    botName: null,
    threadId: null,
    scheduledTaskId: null,
  };
  for (const question of snapshot.questions) {
    const run = snapshot.runs.find((candidate) => candidate.runId === question.runId);
    if (run === undefined || run.endedAt !== null) continue;
    const view = readWorkflowQuestion(question);
    items.push(
      makeItem({
        ...base,
        key: `workflow_run:${question.runId}:question:${question.name}`,
        signature: signatureOf([question.runId, question.name, question.askedAt]),
        category: "waiting_on_person",
        sourceKind: "workflow_run",
        title: `${run.title}: ${view.title}`,
        detail: view.body,
        occurredAt: question.askedAt,
        workflowRunId: question.runId,
        workflowQuestionName: question.name,
        workflowQuestionChoices: view.choices,
        actions: { canReply: true, canResume: false, canStop: true },
      }),
    );
  }
  for (const run of snapshot.runs) {
    if (run.status === "paused") {
      items.push(
        makeItem({
          ...base,
          key: `workflow_run:${run.runId}:paused`,
          signature: signatureOf([run.runId, "paused", run.updatedAt]),
          category: "waiting_on_person",
          sourceKind: "workflow_run",
          title: run.title,
          detail: run.detail ?? resolve(COPY.workflowPaused),
          occurredAt: run.updatedAt,
          workflowRunId: run.runId,
          workflowQuestionName: null,
          workflowQuestionChoices: [],
          actions: { canReply: false, canResume: true, canStop: true },
        }),
      );
    } else if (run.status === "stopped") {
      items.push(
        makeItem({
          ...base,
          key: `workflow_run:${run.runId}:stopped`,
          signature: signatureOf([run.runId, "stopped", run.updatedAt]),
          category: "failed",
          sourceKind: "workflow_run",
          title: run.title,
          detail: run.detail ?? resolve(COPY.workflowStopped),
          occurredAt: run.endedAt ?? run.updatedAt,
          workflowRunId: run.runId,
          workflowQuestionName: null,
          workflowQuestionChoices: [],
          actions: { canReply: false, canResume: false, canStop: false },
        }),
      );
    } else if (run.status === "completed" && run.result !== null) {
      const result = run.result as Readonly<Record<string, unknown>> | null;
      const skipped =
        typeof result === "object" &&
        result !== null &&
        (result.outcome === "nothing_new" || result.nothingNew === true);
      if (skipped) continue;
      items.push(
        makeItem({
          ...base,
          key: `workflow_run:${run.runId}:delivery`,
          signature: signatureOf([run.runId, "delivery", run.endedAt ?? run.updatedAt]),
          category: "important_delivery",
          sourceKind: "workflow_run",
          title: run.title,
          detail: run.detail ?? resolve(COPY.workflowDelivered),
          occurredAt: run.endedAt ?? run.updatedAt,
          workflowRunId: run.runId,
          workflowQuestionName: null,
          workflowQuestionChoices: [],
          actions: { canReply: false, canResume: false, canStop: false },
        }),
      );
    }
  }
  return items;
}

function scheduledTaskItems(
  input: BotExceptionsInboxInput,
  threadItems: ReadonlyArray<BotExceptionItem>,
): ReadonlyArray<BotExceptionItem> {
  const resolve = input.resolve ?? mFallback;
  const botName = new Map(input.bots.map((bot) => [bot.id, bot.name] as const));
  const failedThreadIds = new Set(
    threadItems
      .filter((item) => item.category === "failed")
      .map((item) => item.threadId)
      .filter((threadId) => threadId !== null),
  );
  const items: BotExceptionItem[] = [];
  for (const task of input.tasks) {
    if (task.botId === undefined || task.lastRunStatus !== "failed") continue;
    // The run's thread already reports the failure; a second row would say it
    // twice. `lastRunThreadId` covers new_thread tasks too, whose bound
    // `threadId` is null by design.
    const runThreadId = task.lastRunThreadId ?? task.threadId;
    if (runThreadId !== null && failedThreadIds.has(runThreadId)) continue;
    items.push(
      makeItem({
        environmentId: input.environmentId,
        projectId: null,
        projectTitle: null,
        botId: task.botId,
        botName: botName.get(task.botId) ?? null,
        key: `scheduled_task:${task.id}:failed`,
        // lastRunAt distinguishes two runs that failed with the same error, so
        // dismissing the first does not hide the recurrence.
        signature: signatureOf([task.id, "failed", task.lastRunError ?? null, task.lastRunAt]),
        category: "failed",
        sourceKind: "scheduled_task",
        title: task.title,
        detail: task.lastRunError ?? resolve(COPY.taskFailed),
        occurredAt: task.lastRunAt,
        threadId: runThreadId,
        workflowRunId: null,
        workflowQuestionName: null,
        workflowQuestionChoices: [],
        scheduledTaskId: task.id,
        actions: { canReply: false, canResume: true, canStop: false },
      }),
    );
  }
  return items;
}

/**
 * The shared exceptions inbox: everything across bots that waits on a person, failed, or
 * delivered something worth seeing, grouped project then bot. Mundane history never enters, and a
 * dismiss is local and reversible, holding only while the item stays exactly as it was.
 */
export function selectBotExceptionsInbox(
  input: BotExceptionsInboxInput,
): BotExceptionsInboxSnapshot {
  const threadItems = botThreadItems(input);
  const all = [...threadItems, ...workflowItems(input), ...scheduledTaskItems(input, threadItems)];
  const dismissed = input.dismissedSignatures ?? {};
  let dismissedCount = 0;
  const visible = all.filter((item) => {
    if (dismissed[item.key] === item.signature) {
      dismissedCount += 1;
      return false;
    }
    return true;
  });
  const filter = input.categoryFilter ?? "all";
  const filtered = filter === "all" ? visible : visible.filter((item) => item.category === filter);
  const sorted = filtered.slice().sort((left, right) => {
    const rank = CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category];
    if (rank !== 0) return rank;
    const time = (right.occurredAt ?? "").localeCompare(left.occurredAt ?? "");
    if (time !== 0) return time;
    return left.key.localeCompare(right.key);
  });

  const projectTitle = new Map(input.projects.map((project) => [project.id, project.title]));
  const projects = new Map<string, { projectId: ProjectId | null; items: BotExceptionItem[] }>();
  for (const item of sorted) {
    const projectKey = item.projectId ?? "none";
    const existing = projects.get(projectKey);
    if (existing) existing.items.push(item);
    else projects.set(projectKey, { projectId: item.projectId, items: [item] });
  }
  const groups: BotExceptionProjectGroup[] = [...projects.entries()]
    .sort(([left], [right]) => {
      if (left === "none") return 1;
      if (right === "none") return -1;
      return left.localeCompare(right);
    })
    .map(([projectKey, group]) => {
      const bots = new Map<
        string,
        { botId: BotId | null; botName: string | null; items: BotExceptionItem[] }
      >();
      for (const item of group.items) {
        const botKey = item.botId ?? "none";
        const existing = bots.get(botKey);
        if (existing) existing.items.push(item);
        else bots.set(botKey, { botId: item.botId, botName: item.botName, items: [item] });
      }
      const botGroups: BotExceptionBotGroup[] = [...bots.entries()]
        .sort(([left], [right]) => {
          if (left === "none") return 1;
          if (right === "none") return -1;
          return left.localeCompare(right);
        })
        .map(([botKey, bot]) => ({
          key: `${projectKey}/${botKey}`,
          botId: bot.botId,
          botName: bot.botName,
          items: bot.items,
        }));
      return {
        key: projectKey,
        projectId: group.projectId,
        projectTitle: group.projectId === null ? null : (projectTitle.get(group.projectId) ?? null),
        bots: botGroups,
        count: group.items.length,
      };
    });

  const counts = {
    total: visible.length,
    waitingOnPerson: visible.filter((item) => item.category === "waiting_on_person").length,
    failed: visible.filter((item) => item.category === "failed").length,
    importantDelivery: visible.filter((item) => item.category === "important_delivery").length,
  };
  return { groups, items: sorted, dismissedCount, counts };
}

/**
 * A dismiss records the item's exact signature, so it hides only while nothing about it moves.
 */
export function dismissExceptionItem(
  dismissed: Readonly<Record<string, string>>,
  item: Pick<BotExceptionItem, "key" | "signature">,
): Record<string, string> {
  return { ...dismissed, [item.key]: item.signature };
}

export function restoreDismissedExceptions(): Record<string, string> {
  return {};
}
