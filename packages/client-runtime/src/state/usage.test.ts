import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { refreshUsage, refreshUsageLimits } from "./usage.ts";
import { usageCoverage, usageProgress } from "./usageProgress.ts";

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

function presentation(
  id: string,
  phase: EnvironmentPresentation["connection"]["phase"],
  { enabled = true, alwaysOn = true } = {},
) {
  return {
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId: EnvironmentId.make(id),
        label: id,
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
      }),
      profile: Option.none(),
      enabled,
    },
    connection: { phase, error: null, traceId: null },
    serverConfig: { environment: { alwaysOn } },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentation;
}

it("distinguishes zero usage from missing or incompatible reports without hiding partial totals", () => {
  const laptop = {
    environmentId: EnvironmentId.make("laptop"),
    label: "Laptop",
    isConnected: true,
    isPending: false,
    error: null,
    summary,
    presentation: presentation("laptop", "connected"),
  };
  const desktop = {
    ...laptop,
    environmentId: EnvironmentId.make("desktop"),
    label: "Desktop",
    isConnected: false,
    summary: null,
    presentation: presentation("desktop", "reconnecting"),
  };
  const coverage = (
    environments: Parameters<typeof usageCoverage>[0],
    merged: Parameters<typeof usageCoverage>[1],
    selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null = null,
  ) => usageCoverage(environments, merged, { selectedEnvironmentIds });
  const empty = mergeUsage([laptop], USAGE_CONTRACT_VERSION);
  expect(coverage([laptop], empty).unavailable).toBeNull();
  expect(coverage([laptop, { ...desktop, summary }], empty).unavailable).toBeNull();

  const missing = coverage([laptop, desktop], empty);
  expect(missing.unavailable).toContain("Desktop");
  const partial = coverage([laptop, desktop], { ...empty, records: 1 });
  expect(partial.unavailable).toBeNull();
  expect(partial.messages).toContain(missing.unavailable);
  expect(coverage([laptop, { ...desktop, isPending: true }], empty).unavailable).toBe(
    "Connecting to Desktop…",
  );
  const asleep = {
    ...desktop,
    isPending: true,
    presentation: presentation("desktop", "reconnecting", { alwaysOn: false }),
  };
  const switchedOff = {
    ...desktop,
    error: "This environment is not connected.",
    presentation: presentation("desktop", "available", { enabled: false }),
  };
  for (const quiet of [asleep, switchedOff]) {
    expect(coverage([laptop, quiet], empty)).toEqual({ messages: [], unavailable: null });
    const selected = new Set([laptop.environmentId, quiet.environmentId]);
    expect(coverage([laptop, quiet], empty, selected).unavailable).toContain("Desktop");
  }
  const denied = { ...desktop, error: "Access denied" };
  const other = { ...denied, environmentId: EnvironmentId.make("other") };
  expect(coverage([laptop, denied, other], empty).messages).toEqual(["Desktop: Access denied"]);

  const connecting = {
    ...laptop,
    isConnected: false,
    isPending: true,
    summary: null,
    presentation: presentation("laptop", "connecting"),
  };
  const scanning = { selectedEnvironmentIds: null, isPending: true };
  expect(usageCoverage([connecting], empty, scanning).unavailable).toBeNull();
  expect(usageCoverage([connecting, denied], empty, scanning).messages).toEqual([
    "Desktop: Access denied",
    "Connecting to Laptop…",
  ]);

  const refreshing = [{ ...laptop, isPending: true }, denied];
  const progress = usageProgress(refreshing, { providerLabel: (provider) => provider, records: 0 });
  expect(
    usageCoverage(refreshing, empty, {
      selectedEnvironmentIds: null,
      progressLabel: progress.label,
    }).unavailable,
  ).toBe("Desktop: Access denied\nUpdating Laptop…");

  for (const [contractVersion, reason] of [
    [USAGE_MERGE_COMPATIBLE_SINCE - 1, "Desktop runs an older server version"],
    [USAGE_CONTRACT_VERSION + 1, "This client is older than the server on Desktop"],
  ] as const) {
    const reports = [
      laptop,
      { ...desktop, isConnected: true, summary: { ...summary, contractVersion } },
    ];
    const merged = mergeUsage(reports, USAGE_CONTRACT_VERSION);
    expect(coverage(reports, merged).unavailable).toContain(reason);
  }
});
