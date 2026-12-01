import {
  runMessageDelivery,
  runMessageRefusal,
  type PluginCardId,
  type PluginLiveDecision,
  type PluginLiveState,
  type PluginRun,
  type PluginRunAttention,
  type PluginRunFlag,
  type PluginRunMessage,
  type PluginRunMessageReason,
  type PluginRunMessageRefusal,
  type PluginRunMessageStatus,
  type PluginRunRole,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export type RunConnection =
  | { readonly kind: "connected" }
  | { readonly kind: "reconnecting" }
  | { readonly kind: "offline"; readonly lastSeenAt: string | null };

export interface RunViewContext {
  readonly now: number;
  readonly connection: RunConnection;
  readonly claudeProvider: ServerProvider | null;
}

export type RunStatusKind =
  | "running"
  | "needs-you"
  | "degraded"
  | "maintenance"
  | "rate-limited"
  | "offline"
  | "reconnecting"
  | "done"
  | "closed";

export interface RunStatus {
  readonly kind: RunStatusKind;
  readonly flagCount: number;
  readonly resumesAt: string | null;
  readonly lastSeenAt: string | null;
  readonly stale: boolean;
}

function runRecordStatus(run: PluginRun) {
  if (run.state === "closed") return "closed";
  if (run.done) return "done";
  if (run.flags.some((flag) => flag.kind === "needs-person")) return "needs-you";
  if (run.state === "degraded") return "degraded";
  return null;
}

function usageResumesAt(provider: ServerProvider | null, now: number): string | null {
  const usageLimits = provider?.usageLimits;
  if (provider === null || usageLimits === undefined) return null;
  // An exhausted window without a valid reset can otherwise mask a later window.
  const windows = usageLimits.windows.filter(
    (window) => window.resetsAt !== undefined && Number.isFinite(Date.parse(window.resetsAt)),
  );
  return (
    exhaustedUsageWindow({ ...provider, usageLimits: { ...usageLimits, windows } }, now)
      ?.resetsAt ?? null
  );
}

export function runStatus(run: PluginRun, context: RunViewContext): RunStatus {
  const { connection } = context;
  const flagCount = run.flags.filter((flag) => flag.kind !== "run-done").length;
  if (connection.kind === "offline") {
    return {
      kind: "offline",
      flagCount,
      resumesAt: null,
      lastSeenAt: connection.lastSeenAt,
      stale: true,
    };
  }
  if (connection.kind === "reconnecting") {
    return { kind: "reconnecting", flagCount, resumesAt: null, lastSeenAt: null, stale: true };
  }

  const recordStatus = runRecordStatus(run);
  const resumesAt =
    recordStatus === null ? usageResumesAt(context.claudeProvider, context.now) : null;
  const kind =
    recordStatus ??
    (resumesAt !== null ? "rate-limited" : run.state === "maintenance" ? "maintenance" : "running");
  return { kind, flagCount, resumesAt, lastSeenAt: null, stale: false };
}

export interface RunRoleRow {
  readonly role: PluginRunRole;
  readonly threadId: ThreadId | null;
  readonly activity:
    | { readonly kind: "part"; readonly part: string; readonly phase: string | null }
    | { readonly kind: "check-in"; readonly text: string }
    | null;
  readonly incarnations: number;
  readonly attachCommand: string | null;
}

export function runRoleRows(
  run: PluginRun,
  live: PluginLiveState,
): readonly [RunRoleRow, RunRoleRow] {
  const { driver, supervisor } = run.roles;
  const runningPart = live.children.find(
    (child) => child.initiative === run.slug && child.state === "running",
  );
  return [
    {
      role: "driver",
      threadId: driver.threadId,
      activity: runningPart
        ? { kind: "part", part: runningPart.part, phase: runningPart.phase }
        : null,
      incarnations: driver.incarnations,
      attachCommand: driver.attachCommand,
    },
    {
      role: "supervisor",
      threadId: supervisor.threadId,
      activity: run.lastCheckIn ? { kind: "check-in", text: run.lastCheckIn.text } : null,
      incarnations: supervisor.incarnations,
      attachCommand: supervisor.attachCommand,
    },
  ];
}

export type RunAttentionItem =
  | {
      readonly kind: "decision";
      readonly cardId: PluginCardId;
      readonly question: string;
      readonly threadId: ThreadId | null;
      readonly raisedAt: string;
    }
  | { readonly kind: "flag"; readonly flag: PluginRunFlag };

export function runAttentionItems(
  run: PluginRun,
  live: PluginLiveState,
): ReadonlyArray<RunAttentionItem> {
  const decisions = live.decisions
    .filter((decision) => decision.initiative === run.slug && decision.needsPerson)
    .sort((left, right) => Date.parse(right.raisedAt) - Date.parse(left.raisedAt));
  const items: RunAttentionItem[] = decisions.map(({ cardId, question, threadId, raisedAt }) => ({
    kind: "decision",
    cardId,
    question,
    threadId,
    raisedAt,
  }));
  for (const flag of run.flags) {
    if (flag.kind !== "run-done") items.push({ kind: "flag", flag });
  }
  return items;
}

export function runTitle(run: PluginRun, live: PluginLiveState): string {
  return live.initiatives.find((initiative) => initiative.slug === run.slug)?.title ?? run.slug;
}

export function findRunForThread(
  runs: ReadonlyArray<PluginRun>,
  threadId: ThreadId,
): { readonly run: PluginRun; readonly role: PluginRunRole } | null {
  for (const run of runs) {
    if (run.roles.driver.threadIds.includes(threadId)) return { run, role: "driver" };
    if (run.roles.supervisor.threadIds.includes(threadId)) return { run, role: "supervisor" };
  }
  return null;
}

export function runThreadIds(runs: ReadonlyArray<PluginRun>): ReadonlySet<ThreadId> {
  const threadIds = new Set<ThreadId>();
  for (const { roles } of runs) {
    for (const threadId of roles.driver.threadIds) threadIds.add(threadId);
    for (const threadId of roles.supervisor.threadIds) threadIds.add(threadId);
  }
  return threadIds;
}

export const DEFAULT_RUN_RECIPIENT: PluginRunRole = "supervisor";

export interface RunMessageDraft {
  readonly sendable: boolean;
  readonly refusal: PluginRunMessageRefusal | null;
  readonly delivery: ReturnType<typeof runMessageDelivery>;
  readonly driverBypassesSupervisor: boolean;
}

export function runMessageDraft(input: {
  readonly text: string;
  readonly to: PluginRunRole;
  readonly attachmentSizes: ReadonlyArray<number>;
}): RunMessageDraft {
  const { text, to, attachmentSizes } = input;
  const refusal = runMessageRefusal(text, attachmentSizes);
  return {
    sendable: refusal === null,
    refusal,
    delivery: runMessageDelivery(text, attachmentSizes.length),
    driverBypassesSupervisor: to === "driver",
  };
}

export interface RunMessageView {
  readonly status: PluginRunMessageStatus;
  readonly reason: PluginRunMessageReason | null;
  readonly canCancel: boolean;
  readonly canRetry: boolean;
  readonly wayOut: "retry" | "restart-session" | "cancel" | null;
}

export function runMessageView(message: PluginRunMessage): RunMessageView {
  const { status, reason } = message;
  const canCancel = status === "queued" || status === "stuck";
  const canRetry = status === "failed" || status === "unconfirmed" || status === "stuck";
  const wayOut =
    status === "stuck" ? "restart-session" : canRetry ? "retry" : canCancel ? "cancel" : null;
  return { status, reason, canCancel, canRetry, wayOut };
}

export interface RunSpendView {
  readonly usd: number | null;
  readonly ceilingUsd: number | null;
  readonly approximate: boolean;
  readonly nearCeiling: boolean;
  readonly asOf: string | null;
}

export function runSpendView(run: PluginRun): RunSpendView {
  const { usd, ceilingUsd, state, asOf } = run.spend;
  return {
    usd,
    ceilingUsd,
    approximate: state !== "exact",
    nearCeiling: usd !== null && ceilingUsd !== null && usd >= 0.8 * ceilingUsd,
    asOf,
  };
}

export function replyQuote(question: string): string {
  return (
    question
      .split(/\r\n|[\r\n]/)
      .map((line) => `> ${line}`)
      .join("\n") + "\n\n"
  );
}

export type RunsAvailability =
  | { readonly kind: "unsupported" }
  | {
      readonly kind: "unavailable";
      readonly reason: "dp-missing" | "dp-incompatible" | "dp-failed" | "claude-signed-out";
    }
  | {
      readonly kind: "ready";
      readonly steering: boolean;
      readonly steeringReason: PluginRunMessageReason | null;
    };

export function runsAvailability(
  live: PluginLiveState,
  claudeProvider: ServerProvider | null,
): RunsAvailability {
  if (live.runs === undefined) return { kind: "unsupported" };
  const dpStatus = live.dispatch?.dp.status;
  if (dpStatus === "missing" || dpStatus === "incompatible" || dpStatus === "failed") {
    return { kind: "unavailable", reason: `dp-${dpStatus}` };
  }
  if (claudeProvider?.auth.status === "unauthenticated") {
    return { kind: "unavailable", reason: "claude-signed-out" };
  }
  return {
    kind: "ready",
    steering: live.dispatch?.steering.available ?? false,
    steeringReason: live.dispatch?.steering.reason ?? null,
  };
}

export function runAttentionChanges(
  previous: ReadonlyArray<PluginRun>,
  next: ReadonlyArray<PluginRun>,
): ReadonlyArray<PluginRunAttention> {
  const previousStatuses = new Map(previous.map((run) => [run.slug, runRecordStatus(run)]));
  const changes: PluginRunAttention[] = [];
  for (const run of next) {
    const kind = runRecordStatus(run);
    if (kind !== "needs-you" && kind !== "degraded") continue;
    if (previousStatuses.get(run.slug) === kind) continue;
    changes.push({
      slug: run.slug,
      kind,
      threadId: run.roles.supervisor.threadId,
      at: (kind === "needs-you" ? run.flagsAt : run.stateAt) ?? run.updatedAt,
    });
  }
  return changes;
}

/** A dispatch decision that waits on a person and can be answered in one thread. */
export interface ThreadDispatchDecision {
  readonly cardId: PluginCardId;
  readonly decisionId: string;
  readonly initiative: string | null;
  readonly question: string;
  readonly raisedAt: string;
  /** Further waiting decisions answerable in the same thread. */
  readonly moreCount: number;
}

export interface DispatchAttention {
  /** Oldest waiting decision per thread, keyed by the thread that can answer it. */
  readonly decisionByThreadId: ReadonlyMap<ThreadId, ThreadDispatchDecision>;
  /** Waiting decisions that no thread can answer; drives the Board entry's dot. */
  readonly unthreadedDecisionCount: number;
}

export const EMPTY_DISPATCH_ATTENTION: DispatchAttention = {
  decisionByThreadId: new Map(),
  unthreadedDecisionCount: 0,
};

// A server from before the field existed sent only the inputs it was computed from.
const decisionWaits = (decision: PluginLiveDecision) =>
  decision.waitsOnPerson ?? (decision.needsPerson || decision.applyAfter === null);

function isOlder(left: PluginLiveDecision, right: PluginLiveDecision): boolean {
  const leftAt = Date.parse(left.raisedAt);
  const rightAt = Date.parse(right.raisedAt);
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
    return leftAt < rightAt;
  }
  return left.cardId < right.cardId;
}

export function deriveDispatchAttention(
  state: PluginLiveState | null | undefined,
): DispatchAttention {
  if (state === null || state === undefined) return EMPTY_DISPATCH_ATTENTION;
  const byThread = new Map<ThreadId, { oldest: PluginLiveDecision; count: number }>();
  let unthreaded = 0;
  for (const decision of state.decisions) {
    if (!decisionWaits(decision)) continue;
    if (decision.threadId === null) {
      unthreaded++;
      continue;
    }
    const entry = byThread.get(decision.threadId);
    if (entry === undefined) {
      byThread.set(decision.threadId, { oldest: decision, count: 1 });
    } else {
      entry.count++;
      if (isOlder(decision, entry.oldest)) entry.oldest = decision;
    }
  }
  if (byThread.size === 0 && unthreaded === 0) return EMPTY_DISPATCH_ATTENTION;
  const decisionByThreadId = new Map<ThreadId, ThreadDispatchDecision>();
  for (const [threadId, { oldest, count }] of byThread) {
    decisionByThreadId.set(threadId, {
      cardId: oldest.cardId,
      decisionId: oldest.decisionId,
      initiative: oldest.initiative,
      question: oldest.question,
      raisedAt: oldest.raisedAt,
      moreCount: count - 1,
    });
  }
  return { decisionByThreadId, unthreadedDecisionCount: unthreaded };
}
