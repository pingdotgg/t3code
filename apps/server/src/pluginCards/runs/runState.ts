import type {
  PluginRun,
  PluginRunAttention,
  PluginRunCheckIn,
  PluginRunFlag,
  PluginRunMessage,
  PluginRunRole,
  PluginRunRoleState,
  PluginSpendState,
  ThreadId,
} from "@t3tools/contracts";
import { runNeedsAttention } from "@t3tools/shared/agentAwareness";

import type { PairRecord } from "./pairStatus.ts";

/** The sidebar folds a role's threads by this list; older incarnations page through History. */
const MAX_ROLE_THREAD_IDS = 200;

export interface BuildPluginRunInput {
  readonly record: PairRecord;
  readonly flags: { readonly flags: ReadonlyArray<PluginRunFlag>; readonly at: string } | null;
  readonly registry: {
    readonly reportedCostUsd: number | null;
    readonly costState: PluginSpendState;
    readonly touched: string | null;
  } | null;
  readonly lastCheckIn: PluginRunCheckIn | null;
  readonly threadForSession: (sessionId: string) => ThreadId | null;
  readonly messages: ReadonlyArray<PluginRunMessage>;
}

/** Current incarnation first, then every previous one, newest first. */
export function roleSessions(
  record: PairRecord,
  role: PluginRunRole,
): ReadonlyArray<{ incarnation: number; sessionId: string; endedAt: string | null }> {
  const state = record.roles[role];
  const current =
    state.sessionId === null
      ? []
      : [{ incarnation: state.incarnation, sessionId: state.sessionId, endedAt: null }];
  const previous = state.previous
    .map(({ incarnation, sessionId, endedAt }) => ({ incarnation, sessionId, endedAt }))
    .toSorted((left, right) => right.incarnation - left.incarnation);
  return [...current, ...previous];
}

const SHELL_SAFE = /^[\w./%:@+=,-]+$/;
const shellWord = (word: string) =>
  SHELL_SAFE.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

const roleState = (
  record: PairRecord,
  role: PluginRunRole,
  threadForSession: (sessionId: string) => ThreadId | null,
): PluginRunRoleState => {
  const state = record.roles[role];
  const threadIds = new Set<ThreadId>();
  for (const session of roleSessions(record, role)) {
    if (threadIds.size >= MAX_ROLE_THREAD_IDS) break;
    const threadId = threadForSession(session.sessionId);
    if (threadId !== null) threadIds.add(threadId);
  }
  return {
    role,
    sessionId: state.sessionId,
    threadId: state.sessionId === null ? null : threadForSession(state.sessionId),
    incarnation: state.incarnation,
    incarnations: state.previous.length + 1,
    threadIds: [...threadIds],
    model: state.model,
    name: state.name,
    paneId: state.paneId,
    attachCommand:
      state.socket !== null && state.paneId !== null
        ? `tmux -S ${shellWord(state.socket)} attach -t ${shellWord(state.paneId)}`
        : null,
  };
};

const needsPersonCount = (flags: ReadonlyArray<PluginRunFlag>) => {
  const flag = flags.find((entry) => entry.kind === "needs-person");
  if (flag === undefined) return 0;
  const count = Number(flag.raw.slice("needs-person-".length));
  // The flag alone means someone is needed, even if its count is unreadable.
  return Number.isInteger(count) && count > 0 ? count : 1;
};

export function buildPluginRun(input: BuildPluginRunInput): PluginRun {
  const { record, registry } = input;
  const flags = input.flags?.flags ?? [];
  return {
    slug: record.slug,
    dir: record.dir,
    state: record.state,
    stateReason: record.stateReason,
    stateAt: record.stateAt,
    admission: record.admission,
    done: flags.some((flag) => flag.kind === "run-done"),
    needsPersonCount: needsPersonCount(flags),
    flags,
    flagsAt: input.flags?.at ?? null,
    lastCheckIn: input.lastCheckIn,
    spend: {
      usd: registry?.reportedCostUsd ?? null,
      ceilingUsd: record.spendCeilingUsd,
      state: registry?.costState ?? "unknown",
      asOf: registry?.touched ?? null,
    },
    roles: {
      driver: roleState(record, "driver", input.threadForSession),
      supervisor: roleState(record, "supervisor", input.threadForSession),
    },
    messages: input.messages,
    updatedAt: record.updatedAt,
    closedAt: record.closedAt,
  };
}

/** A slug absent from `previous` counts as starting from no attention, so its live conditions fire. */
export function runAttentionTransitions(
  previous: ReadonlyArray<PluginRun>,
  next: ReadonlyArray<PluginRun>,
  at: string,
): ReadonlyArray<PluginRunAttention> {
  const before = new Map(previous.map((run) => [run.slug, run]));
  return next.flatMap((run) => {
    const prior = before.get(run.slug);
    const attention = (kind: PluginRunAttention["kind"]): PluginRunAttention => ({
      slug: run.slug,
      kind,
      threadId: run.roles.supervisor.threadId,
      at,
    });
    const needsAttention = runNeedsAttention(run);
    return [
      ...(needsAttention && run.needsPersonCount > 0 && (prior?.needsPersonCount ?? 0) === 0
        ? [attention("needs-you")]
        : []),
      ...(needsAttention && run.state === "degraded" && prior?.state !== "degraded"
        ? [attention("degraded")]
        : []),
      ...(run.done && prior?.done !== true ? [attention("done")] : []),
    ];
  });
}
