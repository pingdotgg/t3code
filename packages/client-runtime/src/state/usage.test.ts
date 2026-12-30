import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { tokenmaxxingDays } from "./tokenmaxxing.ts";
import { refreshUsage, refreshUsageLimits } from "./usage.ts";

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
      holdUsageSummary: (_registry, _target, run) => run(() => {}),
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
  it("waits for the rescan after a pricing success", async () => {
    const {
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    entry.rates.resolve(AsyncResult.success(pricing));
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
});

describe("limits refresh cooldown", () => {
  it("runs a manual refresh after an automatic one and shares it with later refreshes", async () => {
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true);
    const newCheck = vi.fn(async () => "new limits");
    const manual = refreshUsageLimits(id, newCheck);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual);
    expect(await refreshUsageLimits(id, newCheck, true)).toBeUndefined();
    expect(newCheck).not.toHaveBeenCalled();
    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();
  });
});

it("reports only daily totals through one host, counting each physical source and output token once", () => {
  const host = (id: string, physicalSourceId: string) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    isPending: false,
    isConnected: true,
    canReadDiagnostics: true,
    accessRequests: [],
    error: null,
    summary: {
      ...summary,
      sources: [
        {
          fingerprint: {
            hostId: id,
            provider: "codex" as const,
            volumeId: id,
            resolvedHomePath: "/private/logs/" + id,
            physicalSourceId,
          },
          status: "ok" as const,
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
        },
      ],
      buckets: [
        {
          day: input.sinceDay,
          provider: "codex" as const,
          model: "gpt-5",
          sourcePath: "/private/logs/" + id,
          totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 50,
            cacheCreationTokens: 1,
            outputTokens: 20,
            reasoningTokens: 12,
          },
          costUsd: 0.15,
          cacheSavingsUsd: 0,
          costSource: "modelPriced" as const,
          records: 1,
          unpricedRecords: 0,
          sessions: 1,
        },
      ],
    },
  });
  const laptop = host("laptop", "a");
  const desktop = host("desktop", "b");
  const usage = {
    window: input,
    selectedEnvironments: [laptop, desktop, host("wsl", "b")],
    hiddenProviders: new Set<never>(),
  };
  expect(tokenmaxxingDays(usage)).toEqual([
    {
      date: input.sinceDay,
      source: "codex",
      model: "gpt-5",
      inputTokens: 200,
      cacheReadTokens: 100,
      cacheCreationTokens: 2,
      outputTokens: 40,
      totalTokens: 342,
      costUsd: 0.3,
    },
  ]);
  expect(tokenmaxxingDays({ ...usage, hiddenProviders: new Set(["codex"]) })).toEqual([]);
  expect(
    tokenmaxxingDays({
      ...usage,
      selectedEnvironments: [laptop, { ...desktop, isConnected: false }],
    }),
  ).toBe("incomplete");
  expect(
    tokenmaxxingDays({
      ...usage,
      window: { ...input, sinceDay: UsageDay.make("2026-09-04"), resolution: "hour" },
    }),
  ).toBe("hourly");
});
