import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  createUsageLimitsRefreshAtoms,
  environmentIdsKey,
  refreshProviderInstanceLimits,
  refreshUsage,
  refreshUsageLimits,
} from "./usage.ts";
import {
  mergeAnsweredUsage,
  sameReadonlySet,
  selectNextRetainedUsage,
  type EnvironmentUsageStatus,
} from "./usageSelection.ts";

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
      AsyncResult.Success<UsagePricing> | AsyncResult.Failure<never, Error>
    >();
    const scans: Array<PromiseWithResolvers<UsageSummary>> = [];
    const scanStarted: Array<PromiseWithResolvers<void>> = [];
    const nextScan = () => {
      const index = scans.length;
      const scan = Promise.withResolvers<UsageSummary>();
      const started = Promise.withResolvers<void>();
      scans.push(scan);
      scanStarted.push(started);
      return { index, scan, started };
    };
    const first = nextScan();
    let scanCalls = 0;
    const presentation = Atom.make({
      connection: { phase: "connected" },
    } as EnvironmentPresentation | null);
    const query = Atom.make(
      Effect.suspend(() => {
        const currentIndex = scanCalls;
        scanCalls += 1;
        while (scans.length <= currentIndex) nextScan();
        scanStarted[currentIndex]!.resolve();
        return Effect.promise(() => scans[currentIndex]!.promise);
      }),
    );
    return {
      environmentId,
      rates,
      scan: first.scan,
      scanStarted: first.started,
      scans,
      scanStartedAll: scanStarted,
      scanCalls: () => scanCalls,
      nextScan,
      presentation,
      query,
    };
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
  it("starts and settles the rescan immediately without waiting on remote pricing", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    let finished = false;
    const refreshing = refresh().then(() => {
      finished = true;
    });
    const unmount = registry.mount(entry.query);
    try {
      await entry.scanStarted.promise;
      expect(finished).toBe(false);
      entry.scan.resolve(summary);
      await refreshing;
      expect(finished).toBe(true);
      expect(entry.scanCalls()).toBe(1);

      // Resolving unchanged rates afterwards does not trigger another scan.
      entry.rates.resolve(AsyncResult.success(pricing));
      await Promise.resolve();
      await Promise.resolve();
      expect(entry.scanCalls()).toBe(1);
    } finally {
      unmount();
    }
  });

  it("triggers one quiet refresh when background rates arrive with updated pricing", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const secondScan = entry.nextScan();
    const refreshing = refresh();
    const unmount = registry.mount(entry.query);
    try {
      await entry.scanStarted.promise;
      entry.scan.resolve(summary);
      await refreshing;
      expect(entry.scanCalls()).toBe(1);

      entry.rates.resolve(
        AsyncResult.success({
          ...pricing,
          fetchedAt: "2026-09-05T12:05:00Z",
          knownModels: 2,
        }),
      );
      await secondScan.started.promise;
      secondScan.scan.resolve(summary);
      expect(entry.scanCalls()).toBe(2);
    } finally {
      unmount();
    }
  });

  it("ignores background pricing refresh failures without extra scans", async () => {
    const {
      registry,
      environments: [environment],
      refresh,
    } = harness();
    const entry = environment!;
    const refreshing = refresh();
    const unmount = registry.mount(entry.query);
    try {
      await entry.scanStarted.promise;
      entry.scan.resolve(summary);
      await refreshing;
      entry.rates.resolve(AsyncResult.fail(new Error("Pricing offline")));
      await Promise.resolve();
      await Promise.resolve();
      expect(entry.scanCalls()).toBe(1);
    } finally {
      unmount();
    }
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
  it("starts a manual refresh immediately alongside an automatic one and coalesces concurrent manual refreshes", async () => {
    const registry = AtomRegistry.make();
    registries.push(registry);
    const id = EnvironmentId.make("limits-in-flight");
    const oldCheck = Promise.withResolvers<string>();
    const manualCheck = Promise.withResolvers<string>();
    const first = refreshUsageLimits(id, () => oldCheck.promise, true, registry);
    const newCheck = vi.fn(() => manualCheck.promise);
    const manual = refreshUsageLimits(id, newCheck, false, registry);
    const otherManual = vi.fn(async () => "other limits");
    const joined = refreshUsageLimits(id, otherManual, false, registry);
    expect(await refreshUsageLimits(id, newCheck, true, registry)).toBeUndefined();
    expect(newCheck).toHaveBeenCalledTimes(1);
    expect(otherManual).not.toHaveBeenCalled();

    manualCheck.resolve("new limits");
    expect(await manual).toBe("new limits");
    expect(await joined).toBe("new limits");

    oldCheck.resolve("old limits");
    expect(await first).toBe("old limits");
  });

  it("does not stamp the automatic cooldown on thrown errors or AtomCommandResult failures, and scopes state per registry", async () => {
    const registryA = AtomRegistry.make();
    const registryB = AtomRegistry.make();
    registries.push(registryA, registryB);
    const id = EnvironmentId.make("limits-error-cooldown");

    await expect(
      refreshUsageLimits(
        id,
        async () => {
          throw new Error("boom");
        },
        false,
        registryA,
      ),
    ).rejects.toThrow("boom");

    const afterThrow = vi.fn(async () => AsyncResult.failure(Cause.fail("offline")));
    const failedResult = await refreshUsageLimits(id, afterThrow, true, registryA);
    expect(afterThrow).toHaveBeenCalledTimes(1);
    expect(failedResult?._tag).toBe("Failure");

    const afterFailure = vi.fn(async () => AsyncResult.success("ok"));
    const succeeded = await refreshUsageLimits(id, afterFailure, true, registryA);
    expect(afterFailure).toHaveBeenCalledTimes(1);
    expect(succeeded?._tag).toBe("Success");

    // Cooldown now suppresses another automatic refresh in registryA, but not registryB.
    const throttledA = vi.fn(async () => "again");
    expect(await refreshUsageLimits(id, throttledA, true, registryA)).toBeUndefined();
    expect(throttledA).not.toHaveBeenCalled();

    const allowedB = vi.fn(async () => "separate-registry");
    expect(await refreshUsageLimits(id, allowedB, true, registryB)).toBe("separate-registry");
    expect(allowedB).toHaveBeenCalledTimes(1);
  });

  it("shares non-blocking limits refresh atoms, tracks per-env failures safely across races, and handles comma ids", async () => {
    const registry = AtomRegistry.make();
    registries.push(registry);
    const envComma = EnvironmentId.make("host,with,commas");
    const envOffline = EnvironmentId.make("host-offline");
    const calls: Array<{
      readonly environmentId: EnvironmentId;
      readonly input: Record<string, unknown>;
    }> = [];
    type RefreshProvidersReply =
      | AsyncResult.Success<{ providers: [] }, string>
      | AsyncResult.Failure<{ providers: [] }, string>;
    const responses: Array<Promise<RefreshProvidersReply>> = [];

    const refreshProviders = {
      label: "test:refresh-providers",
      requiredScopes: () => [],
      permissionAtom: () => Atom.make(true),
      run: (
        _registry: AtomRegistry.AtomRegistry,
        target: { readonly environmentId: EnvironmentId; readonly input: Record<string, unknown> },
      ) => {
        calls.push(target);
        const next = responses.shift() ?? Promise.resolve(AsyncResult.success({ providers: [] }));
        return Effect.promise(() => next).pipe(
          Effect.flatMap((result) =>
            result._tag === "Failure"
              ? Effect.failCause(result.cause)
              : Effect.succeed(result.value),
          ),
        );
      },
    };
    const presentations = {
      presentationAtom: (environmentId: EnvironmentId) =>
        Atom.make(
          environmentId === envOffline
            ? ({ connection: { phase: "offline" } } as EnvironmentPresentation)
            : ({ connection: { phase: "connected" } } as EnvironmentPresentation),
        ),
    };
    const controller = createUsageLimitsRefreshAtoms({
      server: { refreshProviders } as unknown as Parameters<
        typeof createUsageLimitsRefreshAtoms
      >[0]["server"],
      presentations,
      labelPrefix: "test",
    });

    const failuresAtom = controller.limitsRefreshFailuresAtom(
      environmentIdsKey([envComma, envOffline]),
    );
    const unmount = registry.mount(failuresAtom);
    try {
      // Offline environment is skipped cleanly.
      expect(await controller.refreshEnvironmentLimits(registry, envOffline)).toBeUndefined();
      expect(calls).toHaveLength(0);

      // An older automatic refresh resolving after a newer manual failure must not clear the failure.
      const slowAuto = Promise.withResolvers<RefreshProvidersReply>();
      responses.push(slowAuto.promise);
      responses.push(Promise.resolve(AsyncResult.failure(Cause.fail("offline"))));

      const autoPromise = controller.refreshEnvironmentLimits(registry, envComma, {
        automatic: true,
      });
      await controller.refreshEnvironmentLimits(registry, envComma);
      expect(registry.get(failuresAtom)).toEqual([envComma]);

      slowAuto.resolve(AsyncResult.success({ providers: [] }));
      await autoPromise;
      expect(registry.get(failuresAtom)).toEqual([envComma]);

      expect(calls).toEqual([
        {
          environmentId: envComma,
          input: { limitsOnly: true, fresh: false, nonBlocking: true, omitProviders: true },
        },
        {
          environmentId: envComma,
          input: { limitsOnly: true, fresh: true, nonBlocking: true, omitProviders: true },
        },
      ]);

      // An environment-wide cooldown suppresses automatic per-instance refreshes on that env.
      const claude = ProviderInstanceId.make("claudeAgent");
      const codex = ProviderInstanceId.make("codex");
      expect(
        await controller.refreshProviderInstanceLimits(registry, envComma, claude, {
          automatic: true,
        }),
      ).toBeUndefined();
      expect(calls).toHaveLength(2);

      // Per-instance refresh on a fresh environment passes instanceId and stays non-blocking.
      const envInstances = EnvironmentId.make("host-instances");
      await refreshProviderInstanceLimits({
        registry,
        server: { refreshProviders } as unknown as Parameters<
          typeof refreshProviderInstanceLimits
        >[0]["server"],
        presentations,
        environmentId: envInstances,
        instanceId: claude,
        automatic: true,
      });
      // Cooldown on claude does not block codex.
      await controller.refreshProviderInstanceLimits(registry, envInstances, codex, {
        automatic: true,
      });
      // Repeated automatic refresh on claude is throttled.
      await controller.refreshProviderInstanceLimits(registry, envInstances, claude, {
        automatic: true,
      });
      expect(calls.slice(2)).toEqual([
        {
          environmentId: envInstances,
          input: {
            limitsOnly: true,
            fresh: false,
            nonBlocking: true,
            omitProviders: true,
            instanceId: claude,
          },
        },
        {
          environmentId: envInstances,
          input: {
            limitsOnly: true,
            fresh: false,
            nonBlocking: true,
            omitProviders: true,
            instanceId: codex,
          },
        },
      ]);
    } finally {
      unmount();
    }
  });
});

describe("usage selection retention", () => {
  it("retains last answered snapshot across window rollovers and drops it when filters change", () => {
    const envA = EnvironmentId.make("a");
    const envB = EnvironmentId.make("b");
    const hiddenEmpty = new Set<"claude">();
    const hiddenClaude = new Set<"claude">(["claude"]);
    expect(sameReadonlySet(new Set([envA]), new Set([envA]))).toBe(true);
    expect(sameReadonlySet(new Set([envA]), new Set([envB]))).toBe(false);
    expect(sameReadonlySet(null, new Set([envA]))).toBe(false);

    const answeredEnv: EnvironmentUsageStatus = {
      environmentId: envA,
      label: "A",
      pinned: false,
      isPending: false,
      canReadDiagnostics: true,
      accessRequests: [],
      isConnected: true,
      error: null,
      summary,
    };
    const pendingEnv: EnvironmentUsageStatus = {
      ...answeredEnv,
      isPending: true,
      summary: null,
    };
    const nextWindow: UsageSummaryInput = {
      ...input,
      resolution: "hour",
      sinceTime: "2026-09-05T00:00:00Z",
      untilTime: "2026-09-05T12:00:00Z",
    };

    const answered = selectNextRetainedUsage({
      previous: null,
      window: input,
      merged: mergeAnsweredUsage([answeredEnv]),
      selectedEnvironments: [answeredEnv],
      selectedEnvironmentIds: null,
      hiddenProviders: hiddenEmpty,
    });
    expect(answered.isPending).toBe(false);
    expect(answered.isPartial).toBe(false);
    expect(answered.nextRetained).not.toBeNull();
    expect(answered.shown?.window).toBe(input);

    // Same filters during rollover: keeps showing the previous answered snapshot.
    const rolledOver = selectNextRetainedUsage({
      previous: answered.nextRetained,
      window: nextWindow,
      merged: mergeAnsweredUsage([pendingEnv]),
      selectedEnvironments: [pendingEnv],
      selectedEnvironmentIds: null,
      hiddenProviders: new Set(),
    });
    expect(rolledOver.isPending).toBe(true);
    expect(rolledOver.shown).toBe(answered.nextRetained);
    expect(rolledOver.nextRetained).toBe(answered.nextRetained);

    // Changing hidden providers or environment selection drops the retained snapshot immediately.
    const filterChanged = selectNextRetainedUsage({
      previous: answered.nextRetained,
      window: nextWindow,
      merged: mergeAnsweredUsage([pendingEnv]),
      selectedEnvironments: [pendingEnv],
      selectedEnvironmentIds: null,
      hiddenProviders: hiddenClaude,
    });
    expect(filterChanged.isPending).toBe(true);
    expect(filterChanged.shown).toBeNull();
  });
});
