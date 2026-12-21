import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import {
  COMPOSER_USAGE_CACHE_TTL_MS,
  collectProviderWeeklyUsage,
  forgetComposerUsage,
  recallComposerUsage,
  rememberComposerUsage,
  resetComposerUsageCacheForTests,
  resolveComposerContextUsage,
} from "./ProviderWeeklyUsage.logic";

const checkedAt = "2026-10-28T00:00:00.000Z";
const weekly: ServerProviderUsageWindow = {
  id: "secondary",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 32,
};

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows: [weekly] },
    ...overrides,
  };
}

function summarize(...providers: ServerProvider[]) {
  return collectProviderWeeklyUsage(deriveProviderInstanceEntries(providers));
}

describe("provider weekly usage", () => {
  it("uses only explicitly bound HTTP quotas, including daily and monthly windows", () => {
    const daily = {
      id: "daily",
      kind: "other" as const,
      label: "Daily",
      labels: { "zh-CN": "日额度" },
      usedPercent: 68.3,
    };
    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("http-quota"),
        kind: "http",
        label: "Quotas",
        checkedAt,
        accounts: [],
        quotaAccounts: [
          { id: "unbound", label: "Codex", windows: [{ ...daily, usedPercent: 99 }] },
          {
            id: "other",
            label: "Codex",
            providerInstanceId: ProviderInstanceId.make("other"),
            windows: [{ ...daily, usedPercent: 99 }],
          },
          {
            id: "bound",
            label: "API account",
            providerInstanceId: ProviderInstanceId.make("codex"),
            windows: [
              daily,
              { ...daily, id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 20 },
            ],
          },
        ],
      },
    ];
    const entries = deriveProviderInstanceEntries([provider({ usageLimits: undefined })]);
    expect(collectProviderWeeklyUsage(entries, sources)[0]).toMatchObject({
      remaining: 32,
      quotaWindow: daily,
    });
    expect(
      collectProviderWeeklyUsage(entries, [{ ...sources[0]!, error: "Offline" }])[0]?.remaining,
    ).toBeNull();
    expect(
      collectProviderWeeklyUsage(entries, [
        { ...sources[0]!, quotaAccounts: sources[0]!.quotaAccounts!.slice(0, 2) },
      ])[0]?.remaining,
    ).toBeNull();
    for (const usedPercent of [0, 100]) {
      const monthly = {
        ...daily,
        id: "monthly",
        kind: "monthly" as const,
        label: "Monthly",
        usedPercent,
      };
      expect(
        collectProviderWeeklyUsage(entries, [
          {
            ...sources[0]!,
            quotaAccounts: [
              {
                id: "bound",
                label: "API account",
                providerInstanceId: ProviderInstanceId.make("codex"),
                windows: [monthly],
              },
            ],
          },
        ])[0],
      ).toMatchObject({ remaining: 100 - usedPercent, quotaWindow: monthly });
    }
  });

  it("keeps enabled instances and their display names separate", () => {
    const items = summarize(
      provider({ displayName: "Work Codex", accentColor: "#506ad6" }),
      provider({
        instanceId: ProviderInstanceId.make("personal"),
        displayName: "Personal Codex",
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 18 }] },
      }),
      provider({ instanceId: ProviderInstanceId.make("disabled"), enabled: false }),
    );
    expect(items).toEqual([
      {
        instanceId: "codex",
        displayName: "Work Codex",
        accentColor: "#506ad6",
        remaining: 68,
      },
      {
        instanceId: "personal",
        displayName: "Personal Codex",
        accentColor: undefined,
        remaining: 82,
      },
    ]);
  });

  it("honors project enablement overrides", () => {
    const id = ProjectId.make("project");
    const entries = applyProviderInstanceSettings(
      deriveProviderInstanceEntries([provider()]),
      {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: {
          [id]: {
            providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
          },
        },
      },
      id,
    );
    expect(collectProviderWeeklyUsage(entries)).toEqual([]);
  });

  it("prefers overall Codex and Claude weekly quotas to session and model quotas", () => {
    for (const id of ["secondary", "seven_day"]) {
      expect(
        summarize(
          provider({
            usageLimits: {
              checkedAt,
              windows: [
                { ...weekly, id: "primary", kind: "session", usedPercent: 99 },
                { ...weekly, id: "seven_day_fable", usedPercent: 90 },
                { ...weekly, id, usedPercent: 32 },
              ],
            },
          }),
        )[0]?.remaining,
      ).toBe(68);
    }
  });

  it("uses the most constrained weekly quota when no overall window exists", () => {
    expect(
      summarize(
        provider({
          usageLimits: {
            checkedAt,
            windows: [
              { ...weekly, id: "model-a", usedPercent: 12.5 },
              { ...weekly, id: "model-b", usedPercent: 83.6 },
            ],
          },
        }),
      )[0]?.remaining,
    ).toBe(16);
  });

  it("keeps missing, unavailable and non-weekly quotas unknown", () => {
    for (const usageLimits of [
      undefined,
      { checkedAt, windows: [] },
      { checkedAt, windows: [{ ...weekly, kind: "session" as const }] },
      { checkedAt, windows: [{ ...weekly, kind: "monthly" as const }] },
      { checkedAt, windows: [weekly], unavailable: { reason: "unsupported" as const } },
      { checkedAt, windows: [weekly], unavailable: { reason: "probeFailed" as const } },
      {
        checkedAt,
        windows: [{ ...weekly, usedPercent: 100 }],
        unavailable: { reason: "probeFailed" as const },
      },
    ]) {
      expect(summarize(provider({ usageLimits }))[0]?.remaining).toBeNull();
    }
  });

  it("preserves zero and fully remaining quotas after a successful probe", () => {
    expect(
      summarize(
        provider({
          usageLimits: {
            checkedAt,
            windows: [{ ...weekly, usedPercent: 100 }],
          },
        }),
      )[0]?.remaining,
    ).toBe(0);
    expect(
      summarize(
        provider({ usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 0 }] } }),
      )[0]?.remaining,
    ).toBe(100);
  });
});

describe("composer context usage cache", () => {
  it("remembers, recalls within TTL, expires, and forgets per-provider usage", () => {
    resetComposerUsageCacheForTests();
    const envId = EnvironmentId.make("env-1");
    const instanceId = ProviderInstanceId.make("codex");
    const baseTime = 1_700_000_000_000;

    expect(recallComposerUsage(envId, instanceId, baseTime)).toBeNull();

    rememberComposerUsage(envId, instanceId, { remaining: 79, quotaWindow: weekly }, baseTime);
    expect(recallComposerUsage(envId, instanceId, baseTime + 1000)).toEqual({
      remaining: 79,
      quotaWindow: weekly,
      savedAt: baseTime,
    });

    // Expires after TTL.
    expect(
      recallComposerUsage(envId, instanceId, baseTime + COMPOSER_USAGE_CACHE_TTL_MS + 1),
    ).toBeNull();

    // Explicit forget removes entry immediately.
    rememberComposerUsage(envId, instanceId, { remaining: 64 }, baseTime);
    forgetComposerUsage(envId, instanceId);
    expect(recallComposerUsage(envId, instanceId, baseTime + 1)).toBeNull();
    resetComposerUsageCacheForTests();
  });

  it("shows cached usage while config is not live or refresh is pending, and drops it once settled empty", () => {
    const remembered = { remaining: 79, quotaWindow: weekly, savedAt: 1_700_000_000_000 };

    expect(
      resolveComposerContextUsage({
        live: { remaining: 82, quotaWindow: weekly },
        remembered,
        configIsLive: true,
        refreshPending: false,
      }),
    ).toEqual({ remaining: 82, quotaWindow: weekly, fromCache: false });

    expect(
      resolveComposerContextUsage({
        live: null,
        remembered,
        configIsLive: false,
        refreshPending: false,
      }),
    ).toEqual({ remaining: 79, quotaWindow: weekly, fromCache: true });

    expect(
      resolveComposerContextUsage({
        live: null,
        remembered,
        configIsLive: true,
        refreshPending: true,
      }),
    ).toEqual({ remaining: 79, quotaWindow: weekly, fromCache: true });

    expect(
      resolveComposerContextUsage({
        live: null,
        remembered,
        configIsLive: true,
        refreshPending: false,
      }),
    ).toBeNull();
  });
});
