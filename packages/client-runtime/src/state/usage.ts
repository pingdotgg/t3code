import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  ThreadId,
  UsageModelFilter,
  UsageSource,
  UsageSummaryInput,
  UsageThreadScope,
} from "@t3tools/contracts";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type { AtomRegistry } from "effect/reactivity";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { ThreadStructure } from "./models.ts";
import type { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

export type ThreadCostUnavailableReason =
  | "noAccess"
  | "unsupportedServer"
  | "readFailed"
  | "noUsage"
  | "unreadable"
  | "unpriced";
export type ThreadCostGap =
  | "remoteTasks"
  | "inferredTasks"
  | "unreadThreads"
  | "unreadSources"
  | "unpriced";
export type ThreadCost =
  | { readonly status: "unavailable"; readonly reason: ThreadCostUnavailableReason }
  | {
      readonly status: "complete" | "partial";
      readonly usage: MergedUsage;
      readonly scope: UsageThreadScope;
      readonly gaps: ReadonlyArray<ThreadCostGap>;
      readonly unpricedShare: number;
    };

export function resolveThreadCost(
  usage: MergedUsage,
  scope: UsageThreadScope | undefined,
  sources: ReadonlyArray<UsageSource>,
): ThreadCost {
  if (scope === undefined) return { status: "unavailable", reason: "unsupportedServer" };
  const hasUnreadSources = sources.some(
    (source) => source.status === "partial" || source.status === "failed",
  );
  if (usage.records === 0 && (scope.unreadThreads > 0 || hasUnreadSources)) {
    return { status: "unavailable", reason: "unreadable" };
  }
  if (usage.records === 0) return { status: "unavailable", reason: "noUsage" };
  const unpricedShare = usage.costQuality.unpricedShare;
  if (unpricedShare >= 1) return { status: "unavailable", reason: "unpriced" };
  const gaps: ThreadCostGap[] = [];
  if (scope.remoteTasks > 0) gaps.push("remoteTasks");
  if (scope.inferredTasks > 0) gaps.push("inferredTasks");
  if (scope.unreadThreads > 0) gaps.push("unreadThreads");
  if (hasUnreadSources) gaps.push("unreadSources");
  if (unpricedShare > 0) gaps.push("unpriced");
  return {
    status: gaps.length > 0 ? "partial" : "complete",
    usage,
    scope,
    gaps,
    unpricedShare,
  };
}

export function threadCostActivityMs(
  projection: Pick<ThreadStructure, "providerTurns" | "subagents">,
  activeRuns: ReadonlyArray<{
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null>,
): number {
  return Math.max(
    projection.providerTurns.reduce(
      (latest, turn) =>
        turn.completedAt === null
          ? latest
          : Math.max(latest, DateTime.toEpochMillis(turn.completedAt)),
      0,
    ),
    projection.subagents.reduce(
      (latest, subagent) =>
        subagent.origin === "app_owned" && subagent.completedAt !== null
          ? Math.max(latest, DateTime.toEpochMillis(subagent.completedAt))
          : latest,
      0,
    ),
    ...activeRuns.flatMap((run) =>
      run === null
        ? []
        : [run.startedAt, run.completedAt].flatMap((timestamp) => {
            if (timestamp === null) return [];
            const milliseconds = Date.parse(timestamp);
            return Number.isNaN(milliseconds) ? [] : [milliseconds];
          }),
    ),
  );
}

export function threadCostActivityForActiveThreads(
  projection: Pick<ThreadStructure, "providerTurns" | "subagents">,
  activeThreadIds: ReadonlyArray<ThreadId>,
  latestRunOf: (threadId: ThreadId) => {
    readonly runId: string;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
  } | null,
): string {
  const activeRuns = activeThreadIds.flatMap((threadId) => {
    const run = latestRunOf(threadId);
    return run === null ? [] : [{ threadId, ...run }];
  });
  activeRuns.sort((left, right) => left.threadId.localeCompare(right.threadId));
  return JSON.stringify({
    activityMs: threadCostActivityMs(projection, activeRuns),
    activeRuns: activeRuns.map(({ threadId, runId, startedAt, completedAt }) => [
      threadId,
      runId,
      startedAt,
      completedAt,
    ]),
  });
}

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mFallback,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

/**
 * The usage query for one thread, from the day it was created. Null for a server that would
 * ignore `threadId` and answer with every thread's usage.
 */
export function threadUsageSummaryInput(input: {
  readonly threadId: ThreadId;
  readonly createdAt: DateTime.Utc;
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "usageThreadFilter"> | undefined;
  readonly now?: DateTime.Utc;
}): UsageSummaryInput | null {
  if (input.capabilities?.usageThreadFilter !== true) return null;
  const { untilDay: today, timeZone } = makeWindow(
    1,
    input.now === undefined ? undefined : DateTime.toDateUtc(input.now),
  );
  const createdDay = makeWindow(1, DateTime.toDateUtc(input.createdAt)).untilDay;
  return {
    sinceDay: createdDay,
    // A viewer whose clock trails the server's can see a thread created "tomorrow".
    untilDay: createdDay < today ? today : createdDay,
    timeZone,
    threadId: input.threadId,
  };
}

/**
 * Decides when to read a thread's usage again. A turn's last records reach the transcript as it
 * ends, and a read in flight at that moment may have scanned before them, so that read's answer
 * is followed by another.
 */
export function makeTurnEndRefresh(): (activity: number | string, waiting: boolean) => boolean {
  // The latest activity that the read in flight, or the answer in hand, began after.
  let readAfter: number | string | null = null;
  return (activity, waiting) => {
    if (readAfter === null) {
      readAfter = activity;
      return false;
    }
    if (waiting || readAfter === activity) return false;
    readAfter = activity;
    return true;
  };
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  { readonly done: Promise<unknown>; readonly automatic: boolean }
>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined && (automatic || !pending.automatic)) {
    return automatic ? undefined : ((await pending.done) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // @effect-diagnostics-next-line globalDate:off
  if (automatic && Date.now() < refreshAfter) return;
  // A manual refresh asks providers to read again, so it runs after an automatic one, not with it.
  const entry = {
    done: (pending?.done.catch(() => undefined) ?? Promise.resolve()).then(refresh),
    automatic,
  };
  limitsRefreshes.set(environmentId, entry);
  try {
    return await entry.done;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
    // @effect-diagnostics-next-line globalDate:off
    limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
  }
}

export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: Pick<ReturnType<typeof createEnvironmentPresentationAtoms>, "presentationAtom">;
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map(async (environmentId) => {
      const query = server.usageSummary({
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      });
      const presentation = presentations.presentationAtom(environmentId);
      const controller = new AbortController();
      const abortWhenDisconnected = () => {
        if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
      };
      const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
      abortWhenDisconnected();
      try {
        const ratesResult = await runAtomCommand(
          registry,
          server.refreshUsageRates,
          { environmentId, input: {} },
          { reportFailure: false },
        );
        const sessionUnavailable =
          ratesResult._tag === "Failure" &&
          isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
        registry.refresh(query);
        if (sessionUnavailable || controller.signal.aborted) return;
        await executeAtomQuery(registry, query, {
          reportFailure: false,
          signal: controller.signal,
        });
      } finally {
        unsubscribe();
      }
    }),
  );
}
