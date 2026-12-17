import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  EnvironmentConnectionPhase,
  EnvironmentPresentation,
} from "../connection/presentation.ts";
import type { EnvironmentPresentationWithProviders } from "./presentation.ts";
import {
  collectUsageLimitAccounts,
  limitAccountRouteKey,
  refreshUsage,
  refreshUsageLimits,
  selectEnvironmentsForUsageLimits,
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
  it.each(["success"])("waits for the rescan after a pricing %s", async (result) => {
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

describe("usage limits environments", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const limits = (checkedAt: string) => ({
    checkedAt,
    windows: [{ id: "five_hour", kind: "session" as const, label: "Session", usedPercent: 40 }],
  });
  const native = (phase: EnvironmentConnectionPhase, checkedAt: string, workspaceId?: string) =>
    ({
      connection: { phase },
      entry: { target: { label: phase } },
      serverConfig: {
        providers: [
          {
            instanceId: ProviderInstanceId.make("claude"),
            driver: claude,
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated", email: "same@example.com", workspaceId },
            checkedAt,
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: limits(checkedAt),
          },
        ],
      },
    }) as unknown as EnvironmentPresentationWithProviders;
  const hub = (checkedAt: string) =>
    ({
      connection: { phase: "connected" },
      entry: { target: { label: "hub" } },
      serverConfig: {
        providers: [],
        usageLimitSources: [
          {
            id: UsageLimitSourceId.make("hub"),
            label: "Hub",
            endpoint: "https://hub.example.com",
            accounts: [
              {
                id: "claude-same@example.com.json",
                driver: claude,
                email: "same@example.com",
                usageLimits: limits(checkedAt),
              },
            ],
          },
        ],
      },
    }) as unknown as EnvironmentPresentationWithProviders;
  const a = EnvironmentId.make("a");
  const b = EnvironmentId.make("b");
  const routeKeys = (
    presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
  ) => collectUsageLimitAccounts(presentations).map(limitAccountRouteKey);

  it("pools only connected environments and falls back to saved readings when none are", () => {
    const presentations = new Map([
      [a, native("offline", "2026-09-05T10:00:00Z")],
      [b, native("connected", "2026-09-05T12:00:00Z")],
    ]);
    expect([...selectEnvironmentsForUsageLimits(presentations).keys()]).toEqual([b]);
    expect([...selectEnvironmentsForUsageLimits(presentations, new Set([a])).keys()]).toEqual([a]);
  });

  it("keeps an open account's route key when the host naming its workspace goes offline", () => {
    const opened = routeKeys(
      new Map([
        [a, native("connected", "2026-09-05T10:00:00Z", "org-a")],
        [b, hub("2026-09-05T12:00:00Z")],
      ]),
    );
    expect(opened).toHaveLength(1);
    expect(
      routeKeys(
        new Map([
          [a, native("offline", "2026-09-05T10:00:00Z", "org-a")],
          [b, hub("2026-09-05T12:00:00Z")],
        ]),
      ),
    ).toEqual(opened);
  });
});
