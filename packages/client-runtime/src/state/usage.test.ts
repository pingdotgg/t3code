import {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSetupError,
  ThreadId,
  type UsageBucket,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
  type UsageThreadScope,
} from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  environmentIdsKey,
  makeTurnEndRefresh,
  refreshUsage,
  refreshUsageLimits,
  resolveThreadCost,
  resetCreditFailureText,
  threadCostActivityMs,
  threadCostActivityForActiveThreads,
  threadUsageSummaryInput,
} from "./usage.ts";

const input = {
  sinceDay: UsageDay.make("2026-09-05"),
  untilDay: UsageDay.make("2026-09-05"),
  timeZone: "UTC",
};
const pricing = { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 };
const summary: UsageSummary = {
  ...input,
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-09-05T12:00:00Z",
  buckets: [],
  sources: [],
  pricing,
  scanDurationMs: 1,
};
const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function harness(ids = ["a"], modelFilters: Record<string, UsageModelFilter> = {}) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const environments = ids.map((id) => {
    const environmentId = EnvironmentId.make(id);
    const rates = Promise.withResolvers<
      AsyncResult.Success<typeof pricing> | AsyncResult.Failure<never, Error>
    >();
    const scan = Promise.withResolvers<UsageSummary>();
    const scanStarted = Promise.withResolvers<void>();
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.promise(() => {
        scanStarted.resolve();
        return scan.promise;
      }),
    );
    return { environmentId, rates, scan, scanStarted, presentation, query };
  });
  function get(environmentId: EnvironmentId) {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    if (!environment) throw new Error(`Unknown environment: ${environmentId}`);
    return environment;
  }
  const requested: { environmentId: EnvironmentId; input: UsageSummaryInput }[] = [];
  const options = {
    registry,
    environmentIds: environments.map((entry) => entry.environmentId),
    input,
    server: {
      usageSummary: (target: { environmentId: EnvironmentId; input: UsageSummaryInput }) => {
        requested.push(target);
        return get(target.environmentId).query;
      },
      usageModelFilterAtom: (environmentId: EnvironmentId) =>
        Atom.make<UsageModelFilter | undefined>(modelFilters[environmentId]),
      refreshUsageRates: {
        label: "test:rates",
        requiredScopes: () => [],
        permissionAtom: () => Atom.make(true),
        run: (
          _registry: AtomRegistry.AtomRegistry,
          { environmentId }: { environmentId: EnvironmentId },
        ) =>
          Effect.promise(() => get(environmentId).rates.promise).pipe(
            Effect.flatMap((result) =>
              AsyncResult.isSuccess(result)
                ? Effect.succeed(result.value)
                : Effect.failCause(result.cause),
            ),
          ),
      },
    },
    presentations: {
      presentationAtom: (environmentId: EnvironmentId) => get(environmentId).presentation,
    },
  } satisfies Parameters<typeof refreshUsage>[0];
  return { registry, environments, requested, refresh: () => refreshUsage(options) };
}

describe("manual usage refresh", () => {
  it.each(["success", "failure"])("waits for the rescan after a pricing %s", async (result) => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    expect(finished).toBe(false);
    entry.rates.resolve(
      result === "success"
        ? AsyncResult.success(pricing)
        : AsyncResult.fail(new Error("Pricing offline")),
    );
    await entry.scanStarted.promise;
    expect(finished).toBe(false);
    entry.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("rescans each environment with its own configured model filter", async () => {
    const modelFilter = { include: [{ provider: "claude" as const, model: "orbit-1" }] };
    const { environments, requested, refresh } = harness(["filtered", "plain"], {
      filtered: modelFilter,
    });
    const refreshing = refresh();
    for (const entry of environments) {
      entry.rates.resolve(AsyncResult.success(pricing));
      entry.scan.resolve(summary);
    }
    await refreshing;
    expect(requested).toEqual([
      { environmentId: "filtered", input: { ...input, modelFilter } },
      { environmentId: "plain", input },
    ]);
  });

  it("settles when an environment disconnects during the rescan", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await entry.scanStarted.promise;
    registry.set(entry.presentation, null);
    await refreshing;
  });

  it("waits for healthy environments without waiting for a recovering environment", async () => {
    const { registry, environments, refresh } = harness(["healthy", "recovering"]);
    const [healthy, recovering] = environments;
    registry.set(recovering!.presentation, null);
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    for (const entry of environments) entry.rates.resolve(AsyncResult.success(pricing));
    await healthy!.scanStarted.promise;
    expect(finished).toBe(false);
    healthy!.scan.resolve(summary);
    await refreshing;
    expect(finished).toBe(true);
  });

  it("replaces a scan that started before pricing was refreshed", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let reads = 0;
    const rescanned = Promise.withResolvers<void>();
    const query = Atom.make(
      Effect.promise(() => {
        reads += 1;
        if (reads > 1) {
          rescanned.resolve();
          return Promise.resolve(summary);
        }
        return new Promise<UsageSummary>(() => {});
      }),
    );
    entry.query = query;
    const unmount = registry.mount(query);
    expect(reads).toBe(1);
    const refreshing = refresh();
    entry.rates.resolve(AsyncResult.success(pricing));
    await rescanned.promise;
    await refreshing;
    expect(reads).toBe(2);
    unmount();
  });
});

it("keeps an environment id containing a comma apart from two environments", () => {
  expect(environmentIdsKey([EnvironmentId.make("a,b")])).not.toBe(
    environmentIdsKey([EnvironmentId.make("b"), EnvironmentId.make("a")]),
  );
});

describe("limits refresh cooldown", () => {
  it("shares an in-flight check and skips duplicate automatic refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("old limits");
    expect(newCheck).not.toHaveBeenCalled();
  });
});

describe("reset credit failure text", () => {
  it("shows the server's reason, falling back only when there is none", () => {
    const refused = new ProviderSetupError({
      instanceId: ProviderInstanceId.make("claude"),
      operation: "consume-reset-credit",
      detail: "This provider is disabled.",
    });
    expect(resetCreditFailureText(AsyncResult.failure(Cause.fail(refused)))).toBe(
      "This provider is disabled.",
    );
    expect(resetCreditFailureText(AsyncResult.failure(Cause.die("Socket closed")))).toBe(
      "Socket closed",
    );
    for (const cause of [Cause.fail({}), Cause.interrupt()]) {
      expect(resetCreditFailureText(AsyncResult.failure(cause))).toBe(
        "Could not use the reset credit.",
      );
    }
  });
});

describe("threadUsageSummaryInput", () => {
  const previousTimeZone = process.env.TZ;
  const threadId = ThreadId.make("thread-1");
  const capabilities = { usageThreadFilter: true };
  const createdAt = DateTime.makeUnsafe("2026-09-03T08:15:00.000Z");
  const now = DateTime.makeUnsafe("2026-09-05T12:00:00Z");

  beforeAll(() => {
    process.env.TZ = "UTC";
  });

  afterAll(() => {
    if (previousTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimeZone;
  });

  it("asks for the thread's usage from the day it was created", () => {
    expect(threadUsageSummaryInput({ threadId, createdAt, capabilities, now })).toMatchObject({
      sinceDay: "2026-09-03",
      untilDay: "2026-09-05",
      threadId,
    });
  });

  it("asks nothing of a server that would answer with every thread's usage", () => {
    expect(threadUsageSummaryInput({ threadId, createdAt, capabilities: {}, now })).toBeNull();
    expect(
      threadUsageSummaryInput({ threadId, createdAt, capabilities: undefined, now }),
    ).toBeNull();
  });

  it("keeps the creation day in the window when the viewer's clock trails the server's", () => {
    expect(
      threadUsageSummaryInput({
        threadId,
        createdAt,
        capabilities,
        now: DateTime.makeUnsafe("2026-09-01T12:00:00Z"),
      }),
    ).toMatchObject({ sinceDay: "2026-09-03", untilDay: "2026-09-03" });
  });
});

describe("makeTurnEndRefresh", () => {
  it("reads again when a turn ends after the answer in hand", () => {
    const shouldRefresh = makeTurnEndRefresh();
    expect(shouldRefresh(100, true)).toBe(false);
    expect(shouldRefresh(100, false)).toBe(false);
    expect(shouldRefresh(200, false)).toBe(true);
    expect(shouldRefresh(200, true)).toBe(false);
    expect(shouldRefresh(200, false)).toBe(false);
  });

  it("follows a read that a turn end overtook with one more", () => {
    const shouldRefresh = makeTurnEndRefresh();
    expect(shouldRefresh(100, true)).toBe(false);
    // The turn ends while the first read is still scanning.
    expect(shouldRefresh(200, true)).toBe(false);
    expect(shouldRefresh(200, false)).toBe(true);
    expect(shouldRefresh(200, false)).toBe(false);
  });
});

describe("resolveThreadCost", () => {
  const scope: UsageThreadScope = {
    threads: 1,
    remoteTasks: 0,
    inferredTasks: 0,
    activeThreadIds: [],
    unreadThreads: 0,
  };
  const usageFor = (buckets: readonly UsageBucket[]) =>
    mergeUsage(
      [
        {
          environmentId: EnvironmentId.make("thread-cost"),
          label: "",
          summary: {
            ...summary,
            buckets,
            sources: [
              {
                fingerprint: {
                  hostId: "thread-cost",
                  provider: "claude",
                  resolvedHomePath: "/thread-cost",
                  volumeId: "thread-cost-volume",
                },
                status: "ok",
                scannedFiles: 1,
                skippedFiles: 0,
                malformedRecords: 0,
                distinctSessions: 1,
                message: null,
              },
            ],
          },
        },
      ],
      USAGE_CONTRACT_VERSION,
    );
  const bucket = (overrides: Partial<UsageBucket> = {}): UsageBucket => ({
    day: UsageDay.make("2026-09-05"),
    provider: "claude",
    model: "claude-test",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 10,
      reasoningTokens: 0,
    },
    costUsd: 1,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  });

  it("marks a missing scope unsupported", () => {
    expect(resolveThreadCost(usageFor([bucket()]), undefined)).toEqual({
      status: "unavailable",
      reason: "unsupportedServer",
    });
  });

  it("marks an empty thread as having no usage", () => {
    expect(resolveThreadCost(usageFor([]), scope)).toEqual({
      status: "unavailable",
      reason: "noUsage",
    });
  });

  it("marks wholly unpriced usage unavailable", () => {
    expect(
      resolveThreadCost(
        usageFor([bucket({ costUsd: 0, costSource: "unpriced", unpricedRecords: 1 })]),
        scope,
      ),
    ).toEqual({ status: "unavailable", reason: "unpriced" });
  });

  it("reports full coverage when all usage is priced and scoped", () => {
    const usage = usageFor([bucket()]);
    expect(resolveThreadCost(usage, scope)).toEqual({
      status: "complete",
      usage,
      scope,
      gaps: [],
      unpricedShare: 0,
    });
  });

  it("reports remote task coverage gaps", () => {
    expect(resolveThreadCost(usageFor([bucket()]), { ...scope, remoteTasks: 1 })).toMatchObject({
      status: "partial",
      gaps: ["remoteTasks"],
    });
  });

  it("reports inferred task coverage gaps", () => {
    expect(resolveThreadCost(usageFor([bucket()]), { ...scope, inferredTasks: 1 })).toMatchObject({
      status: "partial",
      gaps: ["inferredTasks"],
    });
  });

  it("reports unread threads as a coverage gap", () => {
    expect(resolveThreadCost(usageFor([bucket()]), { ...scope, unreadThreads: 1 })).toMatchObject({
      status: "partial",
      gaps: ["unreadThreads"],
    });
  });

  it("reports unread threads as unavailable when no usage was read", () => {
    expect(resolveThreadCost(usageFor([]), { ...scope, unreadThreads: 1 })).toEqual({
      status: "unavailable",
      reason: "unreadable",
    });
  });

  it("reports a partial unpriced share", () => {
    const usage = usageFor([
      bucket(),
      bucket({ costUsd: 0, costSource: "unpriced", unpricedRecords: 1 }),
    ]);
    expect(resolveThreadCost(usage, scope)).toMatchObject({
      status: "partial",
      gaps: ["unpriced"],
      unpricedShare: 0.5,
    });
  });
});

describe("threadCostActivityMs", () => {
  const projection = {
    providerTurns: [],
    subagents: [],
  } as const;

  it("uses completed timestamps from active thread runs", () => {
    const startedAt = "2026-09-05T12:00:00.000Z";
    const completedAt = "2026-09-05T12:01:00.000Z";
    expect(threadCostActivityMs(projection, [{ startedAt, completedAt: null }])).toBe(
      Date.parse(startedAt),
    );
    const completedActivityMs = threadCostActivityMs(projection, [{ startedAt, completedAt }]);
    expect(completedActivityMs).toBe(Date.parse(completedAt));
    expect(threadCostActivityMs(projection, [{ startedAt, completedAt }])).toBe(
      completedActivityMs,
    );
  });

  it("ignores missing or invalid active run timestamps", () => {
    expect(threadCostActivityMs(projection, [null, { startedAt: null, completedAt: "bad" }])).toBe(
      0,
    );
  });
});

it("refreshes thread cost when an active managed thread's latest run completes", () => {
  const projection = { providerTurns: [], subagents: [] } as const;
  const target = ThreadId.make("managed-target");
  let latestRun: { runId: string; startedAt: string | null; completedAt: string | null } | null = {
    runId: "managed-run",
    startedAt: "2026-09-05T12:00:00.000Z",
    completedAt: null,
  };
  const activity = () =>
    threadCostActivityForActiveThreads(projection, [target], (threadId) =>
      threadId === target ? latestRun : null,
    );
  const shouldRefresh = makeTurnEndRefresh();

  expect(shouldRefresh(activity(), false)).toBe(false);
  latestRun = {
    runId: "managed-run",
    startedAt: "2026-09-05T12:00:00.000Z",
    completedAt: "2026-09-05T12:01:00.000Z",
  };
  expect(shouldRefresh(activity(), false)).toBe(true);
});

it("refreshes when a child run completes at the root activity timestamp", () => {
  const completedAt = "2026-09-05T12:01:00.000Z";
  const projection = {
    providerTurns: [{ completedAt: DateTime.makeUnsafe(completedAt) }],
    subagents: [],
  } as never;
  const target = ThreadId.make("managed-target");
  let latestRun: { runId: string; startedAt: string | null; completedAt: string | null } | null = {
    runId: "managed-child-run",
    startedAt: "2026-09-05T12:00:00.000Z",
    completedAt: null,
  };
  const activity = () => threadCostActivityForActiveThreads(projection, [target], () => latestRun);
  const shouldRefresh = makeTurnEndRefresh();
  const beforeCompletion = JSON.parse(activity()) as { readonly activityMs: number };
  expect(beforeCompletion.activityMs).toBe(Date.parse(completedAt));

  expect(shouldRefresh(activity(), false)).toBe(false);
  latestRun = { ...latestRun!, completedAt };
  const afterCompletion = JSON.parse(activity()) as { readonly activityMs: number };
  expect(afterCompletion.activityMs).toBe(beforeCompletion.activityMs);
  expect(shouldRefresh(activity(), true)).toBe(false);
  expect(shouldRefresh(activity(), false)).toBe(true);
});
