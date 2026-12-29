import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { collectLimitPools, type LimitAccount } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import {
  ALL_LIMIT_ACCOUNTS,
  distinctLimitAccounts,
  limitAccountView,
  refreshUsage,
  refreshUsageLimits,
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

describe("limits of one account", () => {
  const now = Date.parse("2026-09-05T12:00:00Z");
  const account = (
    key: string,
    driver: string,
    displayName: string | null,
    usedPercent: number,
    resetsAt: string,
  ): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make(driver),
    displayName,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: {
      checkedAt: "2026-09-05T12:00:00Z",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "Session",
          usedPercent,
          windowDurationMins: 300,
          resetsAt,
        },
      ],
    },
  });
  const accounts = distinctLimitAccounts([
    account("a", "codex", null, 100, "2026-09-05T16:00:00Z"),
    account("b", "codex", "Work", 20, "2026-09-05T15:00:00Z"),
    account("c", "codex", null, 40, "2026-09-05T14:00:00Z"),
    account("d", "claudeAgent", null, 0, "2026-09-05T14:00:00Z"),
  ]);
  const [codex, claude] = collectLimitPools(accounts, now);

  it("numbers only the accounts of one provider that share a name", () => {
    expect(accounts.map(({ displayName }) => displayName)).toEqual([
      "Codex 1",
      "Work",
      "Codex 2",
      null,
    ]);
  });

  it("skips a number that another account already uses in its name", () => {
    const named = (key: string, name: string) => ({ ...accounts[1]!, key, displayName: name });
    expect(
      distinctLimitAccounts([named("a", "Work"), named("b", "Work"), named("c", "Work 1")]).map(
        ({ displayName }) => displayName,
      ),
    ).toEqual(["Work 2", "Work 3", "Work 1"]);
  });

  it("offers a hub account by its email initials, like its rows", () => {
    const hub = (email: string) => ({ ...accounts[1]!, key: email, displayName: null, email });
    const pair = distinctLimitAccounts([hub("ana@example.test"), hub("bo@example.test")]);
    expect(pair.map(({ displayName }) => displayName)).toEqual([null, null]);
    const names = (list: readonly LimitAccount[]) =>
      limitAccountView({ pool: codex!, accounts: list, picked: "", now }).options.map(
        ({ name }) => name,
      );
    expect(names(pair)).toEqual(["AE", "BE"]);
    const alike = distinctLimitAccounts([hub("ana@example.test"), hub("al@example.test")]);
    expect(names(alike)).toEqual(["AE 1", "AE 2"]);
  });

  it("narrows the pool to the picked account and keeps the options in account order", () => {
    const view = limitAccountView({ pool: codex!, accounts, picked: "c", now });
    expect(view.options.map(({ name }) => name)).toEqual(["Codex 1", "Work", "Codex 2"]);
    expect(view.account?.key).toBe("c");
    expect(view.pool.windows.map(({ remainingPercent }) => remainingPercent)).toEqual([60]);
  });

  it("shows every account by default and after the picked one is gone", () => {
    for (const picked of [ALL_LIMIT_ACCOUNTS, "signed-out"]) {
      const view = limitAccountView({ pool: codex!, accounts, picked, now });
      expect(view.account).toBeUndefined();
      expect(view.pool).toBe(codex);
    }
  });

  it("offers nothing to pick with one account", () => {
    expect(limitAccountView({ pool: claude!, accounts, picked: "d", now })).toEqual({
      account: undefined,
      pool: claude,
      options: [],
    });
  });
});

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
