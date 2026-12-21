import type {
  OrchestrationV2DelegatedTaskUsage,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
  OrchestrationV2UsageLimits,
  ProviderInstanceId,
  ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";

type Registry = Pick<ProviderRegistry["Service"], "getProviders" | "refreshUsageLimits">;
type Limits = OrchestrationV2UsageLimits;
type Usage = OrchestrationV2DelegatedTaskUsage;

// Registry snapshots also contain credential identifiers, links and raw probe errors.
export function accountUsageLimits(limits: ServerProviderUsageLimits): Limits {
  const available = !limits.unavailable && !limits.needsUsageAccess;
  return {
    checkedAt: limits.checkedAt,
    windows: limits.windows.map(({ id, label, kind, usedPercent, resetsAt, modelIds }) => ({
      id,
      label,
      kind,
      ...(modelIds === undefined ? {} : { modelIds }),
      status: available ? "available" : "unavailable",
      usedPercent: available ? usedPercent : null,
      resetAt: resetsAt ?? null,
    })),
  };
}

export const cachedUsageLimits = Effect.fn("DelegatedTaskUsage.cachedUsageLimits")(
  function* (registry: Registry | undefined, instanceId: ProviderInstanceId) {
    if (registry === undefined) return;
    const provider = (yield* registry.getProviders).find((row) => row.instanceId === instanceId);
    return provider?.usageLimits === undefined
      ? undefined
      : accountUsageLimits(provider.usageLimits);
  },
  Effect.catchCause(() => Effect.undefined),
);

export const refreshUsageLimits = Effect.fn("DelegatedTaskUsage.refreshUsageLimits")(function* (
  registry: Registry,
  instanceId?: ProviderInstanceId,
) {
  // A timeout on the probe itself waits for its finalizers. Bound the join instead.
  const probe = yield* Effect.forkDetach(
    Effect.suspend(() =>
      instanceId === undefined
        ? registry.refreshUsageLimits(undefined, { fresh: true })
        : registry.refreshUsageLimits(instanceId),
    ),
  );
  const result = yield* Fiber.await(probe).pipe(
    Effect.timeoutOption(instanceId === undefined ? "5 seconds" : "750 millis"),
    Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(probe)))),
  );
  if (Option.isNone(result)) yield* Effect.forkDetach(Fiber.interrupt(probe));
});

export const terminalUsageLimits = Effect.fn("DelegatedTaskUsage.terminalUsageLimits")(function* (
  registry: Registry | undefined,
  instanceId: ProviderInstanceId,
  startedAt: DateTime.Utc | null,
) {
  const cached = yield* cachedUsageLimits(registry, instanceId);
  if (!registry) return cached;
  const checkedAt = Date.parse(cached?.checkedAt ?? "");
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  if (
    checkedAt > now - 60_000 &&
    (startedAt === null || checkedAt > DateTime.toEpochMillis(startedAt))
  )
    return cached;
  yield* refreshUsageLimits(registry, instanceId);
  const updated = yield* cachedUsageLimits(registry, instanceId);
  return updated ?? cached;
});

export function subscriptionUsage(
  providerInstanceId: ProviderInstanceId,
  before: Limits | undefined,
  after: Limits | undefined,
): Usage["subscription"] {
  const previous = new Map(before?.windows.map((w) => [w.id, w]));
  const current = new Map(after?.windows.map((w) => [w.id, w]));
  return {
    scope: "account",
    providerInstanceId,
    windows: Array.from(new Map([...previous, ...current]), ([id, window]) => {
      const first = previous.get(id);
      const last = current.get(id);
      const beforeUsedPercent = first?.usedPercent ?? null;
      const afterUsedPercent = last?.usedPercent ?? null;
      const beforeCheckedAt = first && before ? before.checkedAt : null;
      const afterCheckedAt = last && after ? after.checkedAt : null;
      let status: Usage["subscription"]["windows"][number]["status"] = "unavailable";
      let observedDeltaPercentagePoints: number | null = null;
      if (
        first?.status === "available" &&
        last?.status === "available" &&
        beforeUsedPercent !== null &&
        afterUsedPercent !== null &&
        beforeCheckedAt !== null &&
        afterCheckedAt !== null
      ) {
        const checkedAt = Date.parse(afterCheckedAt);
        if (first.resetAt === null || last.resetAt === null) {
          status = "unavailable";
        } else if (first.resetAt !== last.resetAt) {
          status = "reset";
        } else if (
          !(checkedAt > Date.parse(beforeCheckedAt)) ||
          Date.parse(last.resetAt) <= checkedAt
        ) {
          status = "stale";
        } else {
          status = "available";
          observedDeltaPercentagePoints = Number(
            (afterUsedPercent - beforeUsedPercent).toFixed(10),
          );
        }
      }
      return {
        id,
        label: window.label,
        kind: window.kind,
        ...(window.modelIds === undefined ? {} : { modelIds: window.modelIds }),
        status,
        resetAt: window.resetAt,
        beforeUsedPercent,
        afterUsedPercent,
        beforeCheckedAt,
        afterCheckedAt,
        observedDeltaPercentagePoints,
      };
    }),
  };
}

type Attempt = Pick<OrchestrationV2RunAttempt, "id" | "providerThreadId" | "providerTurnId">;
type Turn = Pick<
  OrchestrationV2ProviderTurn,
  "id" | "providerThreadId" | "runAttemptId" | "status" | "turnTokenUsage"
>;

// An active attempt can already own completed turns. Count those without
// treating its current, unfinished turn as a missing token report.
export function threadTokens(
  attempts: ReadonlyArray<Attempt & Pick<OrchestrationV2RunAttempt, "status">>,
  turns: ReadonlyArray<Turn>,
) {
  return delegatedTokens(
    attempts.map((attempt) =>
      attempt.status === "running" || attempt.status === "pending"
        ? { ...attempt, providerTurnId: null }
        : attempt,
    ),
    turns,
  );
}

export function delegatedTokens(
  attempts: ReadonlyArray<Attempt>,
  turns: ReadonlyArray<Turn>,
): Usage["tokens"] {
  const owners = new Map(attempts.map((attempt) => [attempt.id, attempt.providerThreadId]));
  // A steer can reference a turn started by another attempt. Native children have
  // a different provider thread even when their turn carries the root attempt id.
  const references = new Map(
    attempts.map((attempt) => [attempt.providerTurnId, attempt.providerThreadId]),
  );
  const unique = new Map<Turn["id"], Turn["turnTokenUsage"]>();
  for (const turn of turns) {
    if (turn.status === "running" || turn.status === "pending") continue;
    if (
      (turn.runAttemptId !== null && owners.get(turn.runAttemptId) === turn.providerThreadId) ||
      references.get(turn.id) === turn.providerThreadId
    )
      unique.set(turn.id, turn.turnTokenUsage);
  }
  let complete =
    unique.size > 0 &&
    attempts.every(
      (attempt) => attempt.providerTurnId === null || unique.has(attempt.providerTurnId),
    );
  let measured = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;
  let otherUsage: { inputTokens: number; outputTokens: number } | undefined;
  const models = new Set<string>();
  for (const usage of unique.values()) {
    if (usage?.usageStatus !== "complete") complete = false;
    if (usage === undefined) continue;
    measured ||= usage.inputTokens !== undefined || usage.outputTokens !== undefined;
    inputTokens += usage.inputTokens ?? 0;
    outputTokens += usage.outputTokens ?? 0;
    cachedInputTokens += usage.cachedInputTokens ?? 0;
    cacheCreationTokens += usage.cacheCreationTokens ?? 0;
    reasoningTokens += usage.reasoningTokens ?? 0;
    if (usage.otherUsage) {
      otherUsage ??= { inputTokens: 0, outputTokens: 0 };
      otherUsage.inputTokens += usage.otherUsage.inputTokens;
      otherUsage.outputTokens += usage.otherUsage.outputTokens;
    }
    for (const model of usage.models ?? []) models.add(model);
  }
  return {
    status: complete ? "complete" : measured ? "partial" : "unavailable",
    inputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens,
    ...(otherUsage === undefined ? {} : { otherUsage }),
    ...(models.size === 0 ? {} : { models: [...models] }),
  };
}

export function usageSummary({ tokens, subscription }: Usage): string {
  const counts =
    tokens.status === "unavailable"
      ? "Tokens unavailable"
      : `Tokens ${tokens.totalTokens} (${tokens.inputTokens} in, ${tokens.outputTokens} out${tokens.status === "partial" ? ", partial" : ""})`;
  const windows = subscription.windows;
  if (windows.length === 0) return counts;
  const quota = windows
    .slice(0, 3)
    .map(({ label, afterUsedPercent, status, observedDeltaPercentagePoints: delta }) => {
      const used = afterUsedPercent === null ? "" : `${afterUsedPercent}% `;
      const change = delta === null ? status : `${delta >= 0 ? "+" : ""}${delta} pp`;
      return `${label.replace(/\s+/gu, " ").slice(0, 32)} ${used}(${change})`;
    });
  if (windows.length > quota.length)
    quota.push(`${windows.length - quota.length} more in task_status`);
  return `${counts}. Account usage: ${quota.join(", ")}`;
}
