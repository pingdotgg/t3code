import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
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
import {
  expiringResetCredit,
  refreshUsage,
  refreshUsageLimits,
  resetCreditReminders,
  resetCreditReminderText,
  threadExpiringResetCredit,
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

describe("resetCreditReminders", () => {
  const now = Date.parse("2026-12-25T07:00:00.000Z");
  const config = (
    resetCreditReminder: ServerSettings["resetCreditReminder"],
    nextExpiresAt: string,
    enabled = true,
  ) => ({
    entry: { target: { label: "Laptop" } },
    serverConfig: {
      settings: { ...DEFAULT_SERVER_SETTINGS, resetCreditReminder },
      providers: [
        {
          instanceId: ProviderInstanceId.make("claude"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          enabled,
          installed: true,
          auth: { status: "authenticated" },
          usageLimits: {
            checkedAt: "2026-12-25T06:00:00.000Z",
            windows: [],
            resetCredits: { availableCount: 1, nextExpiresAt },
          },
        } as unknown as ServerProvider,
      ],
    },
  });

  it("reminds the chosen lead before a live credit expires, soonest first", () => {
    const reminders = resetCreditReminders(
      new Map([
        [EnvironmentId.make("a"), config("24h", "2026-12-26T08:59:00.000Z")],
        [EnvironmentId.make("b"), config("1h", "2026-12-25T08:59:00.000Z")],
        [EnvironmentId.make("off"), config("off", "2026-12-25T08:59:00.000Z")],
        [EnvironmentId.make("expired"), config("24h", "2026-12-25T06:59:00.000Z")],
        [EnvironmentId.make("disabled"), config("24h", "2026-12-25T08:59:00.000Z", false)],
      ]),
      now,
    );
    expect(reminders.map(({ environmentIds, remindAt }) => [environmentIds, remindAt])).toEqual([
      [["b"], Date.parse("2026-12-25T07:59:00.000Z")],
      [["a"], Date.parse("2026-12-25T08:59:00.000Z")],
    ]);
    expect(resetCreditReminderText(reminders[0]!, now).body).toBe(
      "Your Claude reset credit expires in 1h 59m. Use it the next time you hit a limit.",
    );
  });

  it("reminds once about a hub credit, at the longest lead any reporting environment asks", () => {
    const withHub = (lead: ServerSettings["resetCreditReminder"]) => {
      const hub = config(lead, "2026-12-25T06:00:00.000Z");
      return {
        ...hub,
        serverConfig: {
          ...hub.serverConfig,
          usageLimitSources: [
            {
              id: "cliproxy",
              kind: "cliproxy",
              label: "CLIProxyAPI",
              checkedAt: "2026-12-25T06:00:00.000Z",
              accounts: [
                {
                  id: "codex-1",
                  driver: ProviderDriverKind.make("codex"),
                  usageLimits: {
                    checkedAt: "2026-12-25T06:00:00.000Z",
                    windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 40 }],
                    resetCredits: {
                      availableCount: 1,
                      nextCreditId: "credit-1",
                      nextExpiresAt: "2026-12-25T10:00:00.000Z",
                    },
                  },
                },
              ],
            },
          ] as never,
        },
      };
    };
    const reminders = resetCreditReminders(
      new Map([
        [EnvironmentId.make("a"), withHub("off")],
        [EnvironmentId.make("b"), withHub("6h")],
      ]),
      now,
    );
    expect(reminders).toMatchObject([
      {
        environmentIds: ["a", "b"],
        providerName: "Codex",
        remindAt: Date.parse("2026-12-25T04:00:00.000Z"),
      },
    ]);
  });

  it("warns a thread about its provider's credit inside the lead", () => {
    const { serverConfig } = config("24h", "2026-12-25T10:00:00.000Z");
    const selection = { instanceId: ProviderInstanceId.make("claude"), model: null };
    expect(threadExpiringResetCredit(serverConfig, selection, now)).toEqual({
      providerName: "Claude",
      availableCount: 1,
      expiresAt: Date.parse("2026-12-25T10:00:00.000Z"),
    });
    expect(
      threadExpiringResetCredit(
        config("1h", "2026-12-25T10:00:00.000Z").serverConfig,
        selection,
        now,
      ),
    ).toBeNull();
    // Another login's credit is not this thread's to spend.
    const own = {
      ...serverConfig.providers[0]!,
      auth: { status: "authenticated", email: "a@example.com" },
      usageLimits: { checkedAt: "2026-12-25T06:00:00.000Z", windows: [] },
    } as unknown as ServerProvider;
    const other = {
      ...serverConfig.providers[0]!,
      instanceId: ProviderInstanceId.make("claude-b"),
      auth: { status: "authenticated", email: "b@example.com" },
    } as unknown as ServerProvider;
    expect(
      threadExpiringResetCredit({ ...serverConfig, providers: [own, other] }, selection, now),
    ).toBeNull();
  });

  it("warns only about credits inside the lead, picking the soonest", () => {
    const credits = [
      { availableCount: 2, nextExpiresAt: "2026-12-25T20:00:00.000Z" },
      { availableCount: 1, nextExpiresAt: "2026-12-25T09:00:00.000Z" },
      { availableCount: 1, nextExpiresAt: "2026-12-25T06:00:00.000Z" },
      undefined,
    ].map((resetCredits, index) => ({ providerName: `Account ${index}`, resetCredits }));
    expect(expiringResetCredit(credits, "24h", now)).toEqual({
      providerName: "Account 1",
      availableCount: 1,
      expiresAt: Date.parse("2026-12-25T09:00:00.000Z"),
    });
    expect(expiringResetCredit(credits, "1h", now)).toBeNull();
    expect(expiringResetCredit(credits, "off", now)).toBeNull();
  });
});
