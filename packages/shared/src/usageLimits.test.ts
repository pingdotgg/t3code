// @test-input ../../../apps/web/src/**/*.ts*
// @test-input ../../../apps/mobile/src/**/*.ts*
// @effect-diagnostics nodeBuiltinImport:off - scans the client sources for usage thresholds.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  accountFailoverStatus,
  displayLimitWindows,
  cursorUsageWindowDetails,
  describeAccountFailover,
  collectProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectLimitAccounts,
  limitAccountWorkspaces,
  collectExternalUsageLinks,
  collectLimitPools,
  findLimitAccountWindow,
  elapsedShare,
  limitsFreshness,
  meterReadingShowsRoom,
  DEFAULT_SOFT_DRAIN_5H_PERCENT,
  DEFAULT_SOFT_DRAIN_WEEKLY_PERCENT,
  accountHeadroomPercent,
  compareAccountsByHeadroom,
  exhaustedUsageWindow,
  hasLiveUsageWindows,
  planCapacityExpiresBeforeApiCredit,
  softDrainingUsageWindow,
  paceOf,
  paceRemainingPercent,
  poolResetSummary,
  refusalScopeCoversModel,
  formatDuration,
  formatResetsIn,
  nearLimitWindow,
  tightestLimitWindow,
  usesChatGptSharing,
  resolveNewThreadModelSelection,
  showsRelativeLimitTimes,
  usageLimitTone,
} from "./usageLimits.ts";
import { collectLimitNotices } from "./usageLimitsCopy.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const listing = (slug: string) => [{ slug, name: slug, isCustom: false, capabilities: null }];
  const limited = provider({
    models: listing(selection.model),
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    models: listing(fallback.model),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each(["available", "exhausted"] as const)(
    "never uses pay-per-use as failover for a limited plan default when API credit is %s, while keeping an explicit pay-per-use default until exhausted",
    (balanceState) => {
      const claudePlan = {
        ...limited,
        instanceId: fallback.instanceId,
        driver: available.driver,
        models: listing(fallback.model),
      };
      const codexFallback = { ...limited, usageLimits: undefined };
      const api = provider({
        driver: available.driver,
        instanceId: ProviderInstanceId.make("claude-api"),
        billingKind: "payPerUse",
        models: listing(fallback.model),
        auth: { status: "authenticated", type: "apiKey" },
        payPerUse: {
          linkedPlanInstanceId: ProviderInstanceId.make("claude_plan"),
          grantUsd: 50,
          meteringStartedAt: "2026-09-01T00:00:00.000Z",
          unpricedUsage: false,
          cycleStart: "2026-09-01T00:00:00.000Z",
          cycleEnd: "2026-12-01T00:00:00.000Z",
          estimatedRemainingUsd: 48,
          balanceState,
          checkedAt: "2026-09-03T11:00:00.000Z",
          spendUsd: 2,
          spendSource: "metered",
        },
      });
      const explicitApiSelection = { instanceId: api.instanceId, model: fallback.model };
      for (const failoverLimitedThreads of [false, true]) {
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          failoverLimitedThreads,
          providerInstances: Object.fromEntries(
            [claudePlan, api, codexFallback].map((entry) => [
              entry.instanceId,
              { driver: entry.driver, enabled: true, config: {} },
            ]),
          ),
        };
        // A limited plan default falls back to the cross-provider plan fallback rather than counting
        // a pay-per-use account as a same-driver failover target.
        expect(
          resolveNewThreadModelSelection({
            ...defaults,
            defaultSelection: fallback,
            fallbackSelection: selection,
            settings,
            providers: [claudePlan, api, codexFallback],
          }).selection,
        ).toEqual(selection);
        // An explicit pay-per-use default stays while API credit is available and falls back once exhausted.
        expect(
          resolveNewThreadModelSelection({
            ...defaults,
            defaultSelection: explicitApiSelection,
            fallbackSelection: selection,
            settings,
            providers: [claudePlan, api, codexFallback],
          }).selection,
        ).toEqual(balanceState === "available" ? explicitApiSelection : selection);
      }
    },
  );
  it.each([
    ["exhausted default", {}, fallback],
    [
      "quota-aware Auto with an exhausted placeholder",
      { defaultSelection: { ...selection, quotaAwareAuto: true } },
      { ...selection, quotaAwareAuto: true },
    ],
    ["explicit selection", { explicitSelection: selection }, selection],
    [
      "quota-aware fallback with a full placeholder",
      { fallbackSelection: { ...fallback, quotaAwareAuto: true }, providers: [limited] },
      { ...fallback, quotaAwareAuto: true },
    ],
    ["missing default", { defaultSelection: null }, null],
    ["no fallback", { fallbackSelection: null }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { installed: false },
    { auth: { status: "unauthenticated" as const } },
    { availability: "unavailable" as const },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  it("resolves a disabled or removed fallback account to another usable account of the same provider", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agDisabled = ProviderInstanceId.make("antigravity");
    const agEnabled = ProviderInstanceId.make("antigravity_akucheri");
    const agModel = {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            label: "Thinking Level",
            type: "select" as const,
            options: [{ id: "xhigh", label: "Extra high" }],
          },
        ],
      },
    };
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        fallbackSelection: {
          instanceId: agDisabled,
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "xhigh" }],
        },
        providers: [
          limited,
          provider({ instanceId: agDisabled, driver: antigravity, enabled: false }),
          provider({
            instanceId: agEnabled,
            driver: antigravity,
            enabled: true,
            models: [agModel],
          }),
        ],
      }).selection,
    ).toEqual({
      instanceId: agEnabled,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "xhigh" }],
    });
  });
  it("translates legacy thinking_level to thought_level when the named fallback account itself is usable", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agEnabled = ProviderInstanceId.make("antigravity");
    const agModel = {
      slug: "gemini-4-neon",
      name: "Gemini 4 Neon",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            label: "Thinking Level",
            type: "select" as const,
            options: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      },
    };
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        fallbackSelection: {
          instanceId: agEnabled,
          model: "gemini-4-neon",
          options: [{ id: "thinking_level", value: "high" }],
        },
        providers: [
          limited,
          provider({
            instanceId: agEnabled,
            driver: antigravity,
            enabled: true,
            models: [agModel],
          }),
        ],
      }).selection,
    ).toEqual({
      instanceId: agEnabled,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });
  });
  it("excludes allowBackground: false instances for background thread launches while keeping them for interactive launches", () => {
    const reservedSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [selection.instanceId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          allowBackground: false,
        },
        [fallback.instanceId]: {
          driver: available.driver,
          enabled: true,
        },
      },
    };
    const codexHealthy = provider({
      instanceId: selection.instanceId,
      models: listing(selection.model),
    });

    // Interactive keeps the reserved default selection.
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        settings: reservedSettings,
        providers: [codexHealthy, available],
      }).selection,
    ).toEqual(selection);

    // Background launch fails over off the reserved default to the background-allowed fallback.
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        settings: reservedSettings,
        providers: [codexHealthy, available],
        background: true,
      }).selection,
    ).toEqual(fallback);

    // Background launch refuses to fall back onto a reserved fallback even when the default is limited.
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: {
              driver: available.driver,
              enabled: true,
              allowBackground: false,
            },
          },
        },
        providers: [limited, available],
        background: true,
      }).selection,
    ).toEqual(selection);
  });
  it.each([
    ["takes the default's effort", undefined, "xhigh", [{ id: "effort", value: "xhigh" }]],
    [
      "keeps its own effort",
      [{ id: "effort", value: "low" }],
      "xhigh",
      [{ id: "effort", value: "low" }],
    ],
    ["skips an effort its model lacks", undefined, "ultra", undefined],
  ] as const)("fallback %s", (_name, fallbackOptions, defaultEffort, expected) => {
    const fallbackModel = {
      slug: fallback.model,
      name: "Fable",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select" as const,
            options: [
              { id: "low", label: "Low" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      },
    };
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        defaultSelection: {
          ...selection,
          options: [{ id: "reasoningEffort", value: defaultEffort }],
        },
        fallbackSelection: {
          ...fallback,
          ...(fallbackOptions ? { options: fallbackOptions } : {}),
        },
        providers: [limited, { ...available, models: [fallbackModel] }],
      }).selection?.options,
    ).toEqual(expected);
  });
  it("fallback takes the effort of reasoning options whose ids are not listed", () => {
    const withReasoning = (slug: string, id: string) => [
      {
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id,
              label: "Thinking",
              type: "select" as const,
              role: "reasoning" as const,
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      },
    ];
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        defaultSelection: { ...selection, options: [{ id: "thinking", value: "high" }] },
        providers: [
          { ...limited, models: withReasoning(selection.model, "thinking") },
          { ...available, models: withReasoning(fallback.model, "depth") },
        ],
      }).selection?.options,
    ).toEqual([{ id: "depth", value: "high" }]);
  });
  it.each([
    [
      "carries a saved legacy effort id onto the live reasoning option",
      { id: "thought_level", role: "reasoning" as const },
      [{ id: "thinking_level", value: "high" }],
      [{ id: "effort", value: "high" }],
    ],
    [
      "does not take a session mode for effort",
      { id: "variant", role: "mode" as const },
      [{ id: "variant", value: "high" }],
      undefined,
    ],
  ])("fallback %s", (_name, sourceOption, defaultOptions, expected) => {
    const levels = [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ];
    const sourceModel = {
      slug: selection.model,
      name: selection.model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { ...sourceOption, label: "Option", type: "select" as const, options: levels },
        ],
      },
    };
    const fallbackModel = {
      slug: fallback.model,
      name: fallback.model,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { id: "effort", label: "Effort", type: "select" as const, options: levels },
        ],
      },
    };
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        defaultSelection: { ...selection, options: defaultOptions },
        providers: [
          { ...limited, models: [sourceModel] },
          { ...available, models: [fallbackModel] },
        ],
      }).selection?.options,
    ).toEqual(expected);
  });
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 70,
    windowDurationMins: 10_080,
    resetsAt: "2026-09-08T12:00:00.000Z",
  } as const;
  it.each([
    { answer: true, windows: [{ ...window, usedPercent: 100 }], held: undefined },
    // A no with room left holds the account until its fullest window resets.
    { answer: false, windows: [window, weekly], held: weekly },
  ])("believes the provider's answer $answer over its percentages", ({ answer, windows, held }) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: { checkedAt: limited.checkedAt, windows, usageAllowed: answer },
        }),
        now,
      ),
    ).toEqual(held);
  });
  it.each([undefined, "invalid"])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });
  it.each([
    ["within its hold from the check", "2026-09-03T11:00:00.000Z", undefined, true],
    ["past its hold from the check", "2026-09-03T06:00:00.000Z", undefined, false],
    [
      "past its hold from when it was first seen used up",
      "2026-09-03T11:30:00.000Z",
      "2026-09-03T06:00:00.000Z",
      false,
    ],
  ] as const)(
    "a used-up window without a reset limits %s",
    (_name, checkedAt, exhaustedSince, held) => {
      const noReset = provider({
        usageLimits: {
          checkedAt,
          windows: [
            {
              ...window,
              usedPercent: 100,
              resetsAt: undefined,
              ...(exhaustedSince ? { exhaustedSince } : {}),
            },
          ],
        },
      });
      expect(exhaustedUsageWindow(noReset, now, selection.model) !== undefined).toBe(held);
      expect(
        resolveNewThreadModelSelection({ ...defaults, providers: [noReset, available] }).selection,
      ).toEqual(held ? fallback : selection);
    },
  );
  it.each([
    ["both have resets", "2026-09-03T14:00:00.000Z", "2026-09-03T11:00:00.000Z"],
    ["the session window has none", undefined, "2026-09-03T11:00:00.000Z"],
    ["the session window has none and its hold is over", undefined, "2026-09-03T06:00:00.000Z"],
  ] as const)(
    "holds a model until its last used-up window resets when %s",
    (_name, sessionResetsAt, checkedAt) => {
      const weeklyResetsAt = "2026-09-06T12:00:00.000Z";
      expect(
        exhaustedUsageWindow(
          provider({
            driver: ProviderDriverKind.make("claudeAgent"),
            usageLimits: {
              checkedAt,
              windows: [
                { ...window, usedPercent: 100, resetsAt: sessionResetsAt },
                {
                  ...window,
                  id: "seven_day",
                  kind: "weekly",
                  usedPercent: 100,
                  windowDurationMins: 10_080,
                  resetsAt: weeklyResetsAt,
                },
              ],
            },
          }),
          now,
          "claude-opus-5-5",
        )?.resetsAt,
      ).toBe(weeklyResetsAt);
    },
  );
  it.each([
    ["claudeAgent", ["seven_day_fable"], "claude-opus-5-5", false, undefined, undefined],
    ["claudeAgent", ["seven_day_fable"], "claude-fable-5-1", true, undefined, undefined],
    ["claudeAgent", ["seven_day"], "claude-opus-5-5", true, undefined, undefined],
    // Fable's weekly meter is a share of the weekly allowance, so a spent week holds Fable too.
    ["claudeAgent", ["seven_day"], "claude-fable-5-2", true, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "claude-opus-5-5", false, undefined, undefined],
    ["antigravity", ["3p-weekly"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "antigravity-default", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "gemini-4-neon", true, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "gemini-4-argon-high", false, undefined, undefined],
    ["antigravity", ["gemini-argon-wtu-weekly"], "gemini-4-neon", false, undefined, undefined],
    ["antigravity", ["gemini-argon-wtu-weekly"], "gemini-4-argon-high", true, undefined, undefined],
    ["antigravity", ["3p-weekly"], "gpt-6.2-astra", true, undefined, undefined],
    ["antigravity", ["3p-weekly"], "unknown-model", false, undefined, undefined],
    ["antigravity", ["gemini-weekly"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["gemini-carbon-weekly"], "gemini-4-carbon", true, undefined, undefined],
    ["antigravity", ["gemini-carbon-weekly"], "gemini-4-neon", false, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_set"],
      "other/model",
      false,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    [
      "opencode",
      ["budget_set"],
      "opencode/second",
      true,
      ["opencode/limited", "opencode/second"],
      undefined,
    ],
    ["opencode", ["budget_empty"], "opencode/other", false, [], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    [
      "opencode",
      ["budget_all"],
      "opencode-go/model",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
    [
      "opencode",
      ["budget_all"],
      "console-custom/model",
      true,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", false, undefined, []],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(id === "gemini-weekly" ? { scope: "gemini-default" as const } : {}),
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

it.each([
  ["claudeAgent", ["seven_day_opus"], false],
  ["claudeAgent", ["seven_day"], true],
  ["claudeAgent", ["monthly_spend"], false],
  ["codex", ["5h"], true],
  ["codex", ["individual"], false],
  ["cursor", ["apiPercentUsed"], false],
  ["cursor", ["apiPercentUsed", "autoPercentUsed"], true],
  ["antigravity", ["gemini-weekly"], false],
  ["opencode", ["go_weekly"], false],
] as const)("reports only account-wide exhaustion for %s pools %s", (driver, ids, limited) => {
  expect(
    exhaustedUsageWindow(
      provider({
        driver: ProviderDriverKind.make(driver),
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00Z",
          windows: ids.map((id) => ({ ...window, id, usedPercent: 100 })),
        },
      }),
      now,
      null,
    ) !== undefined,
  ).toBe(limited);
});

it.each([
  { driver: "antigravity", id: "gemini-weekly", model: "gemini-4-neon", applies: false },
  { driver: "antigravity", id: "unclassified-quota", model: "gemini-4-neon", applies: false },
  { driver: "antigravity", id: "gemini-5h", model: "opaque-model", applies: true },
  { driver: "antigravity", id: "gemini-argon-5h", model: "opaque-model", applies: false },
  { driver: "example-adapter", id: "model-quota", model: "example/model-a", applies: true },
  { driver: "example-adapter", id: "model-quota", model: "example/model-b", applies: false },
  { driver: "example-adapter", id: "shared-pool", model: "example/model-a", applies: true },
  { driver: "example-adapter", id: "shared-pool", model: "example/model-b", applies: true },
  { driver: "example-adapter", id: "shared-pool", model: "example/model-c", applies: false },
] as const)("uses scope evidence for $driver $id on $model", ({ driver, id, model, applies }) => {
  const live = provider({
    driver: ProviderDriverKind.make(driver),
    models: [
      {
        slug: "opaque-model",
        name: "My Argon alias",
        nativeModelFamily: "gemini-4-neon",
        isCustom: false,
        capabilities: null,
      },
    ],
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00Z",
      windows: [
        {
          ...window,
          id,
          usedPercent: 100,
          ...(id === "model-quota" ? { model: "example/model-a" } : {}),
          ...(id === "shared-pool"
            ? { scope: { models: ["example/model-a", "example/model-b"] as const } }
            : {}),
        },
      ],
    },
  });
  expect(exhaustedUsageWindow(live, now, model) !== undefined).toBe(applies);
  expect(exhaustedUsageWindow(live, now, null)).toBeUndefined();
});

it.each(["gemini-argon", "gemini-carbon"] as const)(
  "matches %s refusals to the reported Gemini pool and respects a separate allowance",
  (scope) => {
    const shared = provider({
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        source: "antigravity-acp",
        checkedAt: "2026-09-03T11:00:00Z",
        windows: [
          {
            ...window,
            id: "gemini-5h",
            scope: "gemini-default",
            observedAt: "2026-09-03T11:00:00Z",
          },
        ],
      },
    });
    const separate = {
      ...shared,
      usageLimits: {
        ...shared.usageLimits!,
        windows: [...shared.usageLimits!.windows, { ...window, id: `${scope}-5h`, scope }],
      },
    };
    expect(refusalScopeCoversModel(shared, scope, "gemini-4-neon")).toBe(true);
    expect(refusalScopeCoversModel(shared, scope, "claude-opus-5-5")).toBe(false);
    expect(refusalScopeCoversModel(separate, scope, "gemini-4-neon")).toBe(false);
    expect(meterReadingShowsRoom(shared, scope, "2026-09-03T10:30:00Z")).toBe(false);
    expect(meterReadingShowsRoom(shared, scope, "2026-09-03T09:00:00Z")).toBe(true);
    expect(meterReadingShowsRoom(separate, scope, "2026-09-03T09:00:00Z")).toBe(false);
  },
);

// A refusal holds, and work lifts it, only on the quota its scope names.
it.each([
  { driver: "antigravity", scope: "third-party", model: "claude-opus-5-5", covers: true },
  { driver: "antigravity", scope: "third-party", model: "gpt-oss-120b", covers: true },
  { driver: "antigravity", scope: "third-party", model: "gemini-4-neon", covers: false },
  { driver: "antigravity", scope: "gemini-default", model: "gemini-4-neon", covers: true },
  { driver: "antigravity", scope: "gemini-default", model: "antigravity-default", covers: true },
  { driver: "antigravity", scope: "gemini-default", model: "opaque-model", covers: true },
  { driver: "antigravity", scope: "gemini-default", model: "gemini-4-argon", covers: false },
  { driver: "antigravity", scope: "gemini-argon", model: "gemini-4-argon", covers: true },
  { driver: "antigravity", scope: "gemini-argon", model: "gemini-4-neon", covers: false },
  { driver: "claudeAgent", scope: "opus", model: "claude-opus-5-5", covers: true },
  { driver: "claudeAgent", scope: "opus", model: "claude-sonnet-5-5", covers: false },
] as const)(
  "a $driver refusal on $scope covers $model: $covers",
  ({ driver, scope, model, covers }) => {
    const live = provider({
      driver: ProviderDriverKind.make(driver),
      models: [
        {
          slug: "opaque-model",
          name: "My Neon alias",
          nativeModelFamily: "gemini-4-neon",
          isCustom: false,
          capabilities: null,
        },
      ],
    });
    expect(refusalScopeCoversModel(live, scope, model)).toBe(covers);
  },
);

describe("pace", () => {
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };
  const onMachines = (readings: readonly ServerProvider[]) =>
    new Map(
      readings.map((reading, i) => [
        EnvironmentId.make(`env-${i}`),
        { ...laptop, serverConfig: { providers: [reading] } },
      ]),
    );

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                usageLimits: {
                  accountKey: "account-a",
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "claudeAgent:account:account-a",
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it.each([undefined, "oauth-token:0123456789abcdef"])(
    "counts a Claude subscription once when two machines report its account ID without an email (profile %s)",
    (profileId) => {
      const login = (
        accountKey: string,
        usedPercent: number,
        auth: Partial<ServerProvider["auth"]> = {},
      ) =>
        provider({
          driver: claude,
          instanceId: ProviderInstanceId.make("claude-work"),
          displayName: "Work",
          auth: {
            status: "authenticated",
            workspaceId: "org",
            ...auth,
          },
          usageLimits: {
            checkedAt: `2026-09-03T11:${usedPercent}:00.000Z`,
            accountKey,
            windows: [{ ...weekly, usedPercent }],
          },
        });
      const readings = [
        login("account-a", 53, { profileId }),
        login("account-a", 54, { profileId }),
        login("account-a", 55, { email: "same@example.com", profileId: "claude.ai:/home/main" }),
        login("account-b", 15),
      ];
      const accounts = collectLimitAccounts(onMachines(readings));
      expect(accounts).toHaveLength(2);
      expect(accounts.find((account) => account.email === "same@example.com")).toMatchObject({
        environments: [0, 1, 2].map((i) => ({ environmentId: `env-${i}`, label: "Laptop" })),
        limits: { windows: [{ usedPercent: 55 }] },
      });
      expect(collectLimitPools(accounts, now)[0]?.windows[0]?.remainingPercent).toBe(65);
    },
  );

  it("counts one Claude setup token once when only older machines report an account ID", () => {
    const profileId = "oauth-token:0123456789abcdef";
    const older = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("work"),
      displayName: "Work",
      auth: { status: "authenticated", profileId, workspaceId: "org" },
      usageLimits: { checkedAt, accountKey: "member", windows: [{ ...weekly, usedPercent: 1 }] },
    });
    const latest = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("remote"),
      displayName: "Work remote",
      auth: { status: "authenticated", profileId },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...weekly, usedPercent: 2 }],
      },
    });
    const other = provider({
      ...latest,
      auth: { status: "authenticated", profileId: "oauth-token:fedcba9876543210" },
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 100 }] },
    });
    const readings = [
      older,
      { ...older, instanceId: ProviderInstanceId.make("mirror") },
      latest,
      other,
    ];
    for (const order of [readings, readings.toReversed()]) {
      const accounts = collectLimitAccounts(onMachines(order));
      expect(accounts).toHaveLength(2);
      expect(accounts.find((account) => account.environments.length === 3)?.limits).toEqual(
        latest.usageLimits,
      );
      expect(collectLimitPools(accounts, now)[0]?.windows[0]?.remainingPercent).toBe(49);
    }
  });

  it.each([
    ["email", { email: "same@example.com" }],
    ["setup token", { profileId: "oauth-token:0123456789abcdef" }],
  ] as const)("keeps Claude workspaces and ambiguous %s readings separate", (_, auth) => {
    const reading = (accountKey?: string, workspaceId?: string) =>
      provider({
        driver: claude,
        auth: { status: "authenticated", ...auth, workspaceId },
        usageLimits: { checkedAt, windows: [window], accountKey },
      });
    const reports = [
      reading("a", "personal"),
      reading("a", "team"),
      reading("b", "team"),
      reading(undefined, "team"),
      reading(undefined, "personal"),
      reading(),
    ];
    expect(
      collectLimitAccounts(onMachines(reports)).map(({ environments }) =>
        environments.map(({ environmentId }) => environmentId),
      ),
    ).toEqual([["env-0", "env-4"], ["env-1"], ["env-2"], ["env-3"], ["env-5"]]);
  });

  const token = { profileId: "oauth-token:0123456789abcdef", workspaceId: "org" };
  const secondToken = { profileId: "oauth-token:fedcba9876543210", workspaceId: "org" };
  it.each([
    ["different tokens", [token, secondToken]],
    ["a missing workspace", [{ profileId: token.profileId }, secondToken]],
    ["a conflicting email", [{ ...token, email: "other@example.com" }]],
    [
      "conflicting token emails",
      [
        { ...token, email: "first@example.com" },
        { ...token, email: "second@example.com" },
      ],
    ],
  ] as const)("keeps reset credits separate for a legacy Claude ID with %s", (_, tokens) => {
    const reports = tokens.map((auth, index) =>
      provider({
        driver: claude,
        instanceId: ProviderInstanceId.make(`token-${index}`),
        auth: { status: "authenticated", ...auth },
        usageLimits: { checkedAt, accountKey: "browser", windows: [window] },
      }),
    );
    reports.push(
      provider({
        driver: claude,
        instanceId: ProviderInstanceId.make("browser"),
        auth: {
          status: "authenticated",
          email: "browser@example.com",
          workspaceId: "org",
          profileId: "claude.ai:/home/main",
        },
        usageLimits: {
          checkedAt,
          accountKey: "browser",
          windows: [window],
          resetCredits: { availableCount: 2 },
        },
      }),
    );
    const accounts = collectLimitAccounts(onMachines(reports));
    const command = collectProviderUsageLimits(reports[0]!.instanceId, reports, [], now);
    for (const rows of [accounts, command?.accounts]) {
      expect(rows?.map(({ limits }) => limits.resetCredits?.availableCount)).toEqual(
        reports.map(({ usageLimits }) => usageLimits?.resetCredits?.availableCount),
      );
    }
    const targets = reports.map(({ instanceId }) => ({ instanceId }));
    expect(accounts.map((account) => account.redeem?.input)).toEqual(targets);
    expect(command?.accounts.map((account) => account.resetCreditInput)).toEqual(targets);
  });

  it("uses a Claude setup token's own workspace when its email also belongs to another workspace", () => {
    const profileId = "oauth-token:0123456789abcdef";
    const email = "same@example.com";
    const reading = (auth: Partial<ServerProvider["auth"]>) =>
      provider({
        driver: claude,
        auth: { status: "authenticated", ...auth },
        usageLimits: { checkedAt, windows: [window] },
      });
    const reports = [
      reading({ profileId, email, workspaceId: "personal" }),
      reading({ email, workspaceId: "team" }),
      reading({ profileId }),
    ];
    const accounts = collectLimitAccounts(onMachines(reports));
    expect(accounts.map(({ environments }) => environments.length)).toEqual([2, 1]);
  });

  it("drops the previous Claude setup token's login when the replacement probe fails", () => {
    const profileId = "oauth-token:0123456789abcdef";
    const first = provider({
      driver: claude,
      auth: { status: "authenticated", profileId, email: "work@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const replacement = provider({
      driver: claude,
      auth: { status: "authenticated", profileId: "oauth-token:fedcba9876543210" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    const known = limitAccountWorkspaces(onMachines([first]));
    const reports = onMachines([
      replacement,
      { ...first, auth: { status: "authenticated", profileId } },
      { ...first, auth: { status: "authenticated", email: "work@example.com" } },
    ]);
    const warm = collectLimitAccounts(reports, limitAccountWorkspaces(reports, known));
    expect(warm).toHaveLength(2);
    expect(warm).toEqual(collectLimitAccounts(reports));
  });

  it.each([
    ["claudeAgent", "oauth-token:0123456789abcdex"],
    ["claudeAgent", "oauth-token:0123456789abcdef-extra"],
    ["codex", "oauth-token:0123456789abcdef"],
  ])("keeps unrelated %s profiles named %s local", (driver, profileId) => {
    const reading = provider({
      driver: ProviderDriverKind.make(driver),
      auth: { status: "authenticated", profileId },
      usageLimits: { checkedAt, windows: [window] },
    });
    expect(collectLimitAccounts(onMachines([reading, reading]))).toHaveLength(2);
  });

  it("keeps a disconnected environment's last reading apart from the live check time", () => {
    const shared = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "shared@example.com" },
      usageLimits: { checkedAt: "2026-09-03T11:30:00.000Z", windows: [window] },
    });
    const solo = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude_solo"),
      auth: { status: "authenticated", email: "solo@example.com" },
      usageLimits: { checkedAt: "2026-09-03T06:00:00.000Z", windows: [window] },
    });
    const stale = { ...shared, usageLimits: { ...shared.usageLimits!, checkedAt } };
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, connection: { phase: "connected" }, serverConfig: { providers: [shared] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          connection: { phase: "reconnecting" },
          serverConfig: {
            providers: [stale, solo],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "hub-only.json",
                    driver: claude,
                    email: "hub@example.com",
                    usageLimits: { checkedAt: "2026-09-03T05:00:00.000Z", windows: [window] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => [account.email, account.offline])).toEqual([
      ["shared@example.com", false],
      ["solo@example.com", true],
      ["hub@example.com", true],
    ]);
    expect(limitsFreshness(accounts)).toEqual({
      checkedAt: "2026-09-03T11:30:00.000Z",
      offline: [
        { label: "Desktop", checkedAt: "2026-09-03T06:00:00.000Z" },
        { label: "Desktop · hub", checkedAt: "2026-09-03T05:00:00.000Z" },
      ],
    });
  });

  it("keeps relative times ticking for a pool that has no countdown", () => {
    const untimed = provider({
      auth: { status: "authenticated", email: "untimed@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [{ ...window, resetsAt: undefined }],
      },
    });
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, connection: { phase: "connected" }, serverConfig: { providers: [untimed] } },
        ],
      ]),
    );
    const [pool] = collectLimitPools(accounts, now);
    expect(pool?.windows.flatMap(({ resets }) => resets).some(({ at }) => at > now)).toBe(false);
    expect(limitsFreshness(pool!.accounts).checkedAt).toBe("2026-09-03T11:00:00.000Z");
    expect(showsRelativeLimitTimes(accounts)).toBe(true);
    expect(showsRelativeLimitTimes([])).toBe(false);
  });

  it("uses the freshest reported plan even when the newest quota has no plan", () => {
    const snapshot = (label: string | undefined, checkedAt: string, usedPercent: number) =>
      provider({
        driver: claude,
        auth: { status: "authenticated", email: "same@example.com", label },
        usageLimits: { checkedAt, windows: [{ ...window, usedPercent }] },
      });
    const stale = snapshot("Claude Team Subscription", checkedAt, 40);
    const fresh = snapshot("Claude Max Subscription", "2026-09-03T11:30:00.000Z", 7);
    const newest = snapshot(undefined, "2026-09-03T12:00:00.000Z", 5);
    for (const [reports, plan, usedPercent] of [
      [[stale, fresh], "Claude Max Subscription", 7],
      [[stale, newest], "Claude Team Subscription", 5],
      [[stale, fresh, newest], "Claude Max Subscription", 5],
    ] as const) {
      for (const order of reports.length === 2
        ? [reports, reports.toReversed()]
        : [
            [stale, fresh, newest],
            [stale, newest, fresh],
            [fresh, stale, newest],
            [fresh, newest, stale],
            [newest, stale, fresh],
            [newest, fresh, stale],
          ]) {
        const accounts = collectLimitAccounts(
          new Map(
            order.map((entry, index) => [
              EnvironmentId.make(`env-${index}`),
              { ...laptop, serverConfig: { providers: [entry] } },
            ]),
          ),
        );
        expect(accounts).toHaveLength(1);
        expect(accounts[0]?.plan).toBe(plan);
        expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(usedPercent);
      }
    }
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("merges a local Antigravity login with its hub account by Google account fingerprint", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const local = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 20 }],
      },
    });
    const hubAccount = {
      id: "antigravity-g@example.com.json",
      driver: antigravity,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 30 }],
      },
    };
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [local],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]),
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(30);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems through the hub when it holds a credit, even with a fresher native read", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 55 }],
                      resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.redeem).toEqual({
      environmentId: "env-a",
      input: { sourceId: "hub", accountId: "claude-same@example.com.json", creditId: "hub-credit" },
    });
    expect(account?.limits.resetCredits?.availableCount).toBe(3);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps distinct hub accounts redeemable through their own source", () => {
    const hubAccounts = ["first", "second"].map((id) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: `${id}@example.com`,
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 2, nextCreditId: `${id}-credit` },
      },
    }));
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: hubAccounts }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(input).map((account) => account.redeem)).toEqual(
      hubAccounts.map((account) => ({
        environmentId: "env-a",
        input: { sourceId: "hub", accountId: account.id, creditId: `${account.id}-credit` },
      })),
    );
  });

  it("does not give old credits the timestamp of a newer window-only read", () => {
    const snapshots = [
      { checkedAt, windows: [window], resetCredits: { availableCount: 2 } },
      { checkedAt: "2026-09-03T12:00:00.000Z", windows: [window] },
      {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 1 },
      },
    ];
    const input = new Map(
      snapshots.map((usageLimits, i) => [
        EnvironmentId.make(`env-${i}`),
        {
          ...laptop,
          serverConfig: {
            providers: [
              provider({
                auth: { status: "authenticated", email: "same@example.com" },
                usageLimits,
              }),
            ],
          },
        },
      ]),
    );
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.checkedAt).toBe("2026-09-03T12:00:00.000Z");
    expect(account?.limits.resetCredits?.availableCount).toBe(1);
    expect(account?.redeem?.environmentId).toBe("env-2");
  });

  it("keeps a login's column and detail key when its first reporter fails", () => {
    const login = (displayName: string, email: string) =>
      provider({
        displayName,
        auth: { status: "authenticated", email, workspaceId: "work" },
        usageLimits: { checkedAt, accountKey: "shared-codex-workspace", windows: [window] },
      });
    const alpha = login("Alpha", "a@example.com");
    const input = (first: ServerProvider) =>
      new Map([
        [EnvironmentId.make("alpha"), { ...laptop, serverConfig: { providers: [first] } }],
        [
          EnvironmentId.make("zulu"),
          { ...laptop, serverConfig: { providers: [login("Zulu", "a@example.com")] } },
        ],
        [
          EnvironmentId.make("beta"),
          { ...laptop, serverConfig: { providers: [login("Beta", "b@example.com")] } },
        ],
      ]);
    const keys = (presentations: ReturnType<typeof input>) =>
      collectLimitPools(
        collectLimitAccounts(presentations),
        Date.parse(checkedAt),
      )[0]?.accounts.map(({ key }) => key);

    const healthy = keys(input(alpha));
    const failed = keys(
      input({
        ...alpha,
        usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      }),
    );

    expect(healthy).toEqual(["codex:a@example.com:work", "codex:b@example.com:work"]);
    expect(failed).toEqual(healthy);
  });

  it("keeps the same account lookup key when either native or hub loses its reading", () => {
    const native = provider({
      auth: { status: "authenticated", email: "a@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hub = {
      id: "a.json",
      email: "A@example.com",
      workspaceId: "work",
      driver: native.driver,
      usageLimits: native.usageLimits!,
    };
    const reports = (providers: ServerProvider[], accounts: (typeof hub)[], error?: string) =>
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            ...laptop,
            serverConfig: {
              providers,
              usageLimitSources: [{ ...source, accounts, ...(error ? { error } : {}) }],
            },
          },
        ],
      ]);
    const both = reports([native], [hub]);
    const known = limitAccountWorkspaces(both);
    const work = "codex:a@example.com:work";
    const lookup = (live: typeof both, key = work) =>
      findLimitAccountWindow(
        collectLimitPools(collectLimitAccounts(live, limitAccountWorkspaces(live, known)), now),
        key,
        window.id,
        window.kind,
      );
    expect(lookup(both)?.account.key).toBe(work);
    expect(lookup(reports([native], [], "Hub temporarily unavailable"))?.account.key).toBe(work);
    expect(lookup(reports([], [hub]))?.account.key).toBe(work);
    // A successful snapshot replaces the hub's evidence. An absent hub retires it too.
    const personal = { ...hub, id: "personal.json", workspaceId: "personal" };
    expect(lookup(reports([native], [personal]))).toBeNull();
    expect(lookup(reports([native], [personal]), "codex:a@example.com:personal")?.account.key).toBe(
      "codex:a@example.com:personal",
    );
    expect(lookup(reports([native], []))).toBeNull();
    expect(lookup(reports([native], []), "codex:a@example.com")?.account.key).toBe(
      "codex:a@example.com",
    );
  });

  it("keeps a mobile account lookup through a native timeout and retires disabled or removed readers", () => {
    const reader = provider({
      auth: { status: "authenticated", email: "a@example.com", workspaceId: "work" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hub = {
      id: "a.json",
      email: "a@example.com",
      driver: reader.driver,
      usageLimits: { checkedAt, windows: [window] },
    };
    const presentations = (providers: readonly ServerProvider[]) =>
      new Map([
        [
          EnvironmentId.make("desk"),
          {
            ...laptop,
            serverConfig: { providers, usageLimitSources: [{ ...source, accounts: [hub] }] },
          },
        ],
      ]);
    const ready = presentations([reader]);
    const known = limitAccountWorkspaces(ready);
    const timeout: ServerProvider = {
      ...reader,
      auth: { status: "unknown" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    };
    const stale = presentations([timeout]);
    const saved = limitAccountWorkspaces(stale, known);
    const key = "codex:a@example.com:work";
    const lookup = (live: typeof ready, evidence: typeof known) =>
      findLimitAccountWindow(
        collectLimitPools(collectLimitAccounts(live, evidence), now),
        key,
        window.id,
        window.kind,
      );
    expect(lookup(stale, saved)?.account.key).toBe(key);
    for (const changed of [
      presentations([{ ...timeout, enabled: false }]),
      presentations([]),
      presentations([
        {
          ...reader,
          auth: { status: "authenticated", email: "a@example.com", workspaceId: "personal" },
        },
      ]),
    ]) {
      expect(lookup(changed, limitAccountWorkspaces(changed, saved))).toBeNull();
    }
  });

  it("keeps workspace keys when one workspace stops reporting for a shared email", () => {
    const login = (workspaceId: string) =>
      provider({
        instanceId: ProviderInstanceId.make(workspaceId),
        auth: { status: "authenticated", email: "a@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [window] },
      });
    const presentations = (providers: ServerProvider[]) =>
      new Map([[EnvironmentId.make("desk"), { ...laptop, serverConfig: { providers } }]]);
    const work = login("work");
    const personal = login("personal");
    const known = limitAccountWorkspaces(presentations([work, personal]));
    for (const active of [work, personal]) {
      const live = presentations([active]);
      expect(
        collectLimitAccounts(live, limitAccountWorkspaces(live, known)).map(({ key }) => key),
      ).toEqual([`codex:a@example.com:${active.auth.workspaceId}`]);
    }
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "codex:same@example.com:ws-business",
      "codex:same@example.com:ws-plus",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "claudeAgent:same@example.com:org-a",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "claudeAgent:same@example.com:org-a",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "two remote hubs under paths of one origin",
      "https://proxy.example/team-a",
      "hub-b",
      "https://proxy.example/team-b",
      2,
    ],
    [
      "a shared IPv6 tailnet hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      "hub",
      "http://[fd7a:115c:a1e0::1]:8317",
      1,
    ],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
    ["each machine's own IPv6 loopback hub", "http://[::1]:8317", "hub", "http://[::1]:8317", 2],
    [
      "each machine's own localhost subdomain hub",
      "http://hub.localhost:8317",
      "hub",
      "http://hub.localhost:8317",
      2,
    ],
    [
      "each machine's own trailing-dot localhost subdomain hub",
      "http://hub.localhost.:8317",
      "hub",
      "http://hub.localhost.:8317",
      2,
    ],
    [
      "each machine's own mapped IPv4 loopback hub",
      "http://[::ffff:7f00:1]:8317",
      "hub",
      "http://[::ffff:7f00:1]:8317",
      2,
    ],
    ["each machine's own wildcard hub", "http://0.0.0.0:8317", "hub", "http://0.0.0.0:8317", 2],
    ["hubs that report no endpoint", undefined, "hub", undefined, 2],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it("keeps public keys apart for different logins in one hub file", () => {
    const hubAt = (id: string, email: string, usedPercent: number) => ({
      ...source,
      id: UsageLimitSourceId.make(id),
      origin: "https://hub.test",
      endpoint: "https://hub.test",
      accounts: [
        {
          id: "seat.json",
          driver: claude,
          email,
          usageLimits: { checkedAt, windows: [{ ...window, usedPercent }] },
        },
      ],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [hubAt("first", "old@example.com", 10)],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [],
            usageLimitSources: [hubAt("second", "new@example.com", 80)],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "claudeAgent:old@example.com",
      "claudeAgent:new@example.com",
    ]);
    const columns = collectLimitPools(accounts, Date.parse(checkedAt))[0]?.windows[0]?.columns;
    expect(columns?.map((column) => [column.account.email, column.window?.usedPercent])).toEqual([
      ["new@example.com", 80],
      ["old@example.com", 10],
    ]);
  });

  it("labels a default-named instance merged with a hub account by e-mail, keeping a chosen name", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "a@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const named = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude-work"),
      displayName: "Work",
      auth: { status: "authenticated", email: "b@example.com" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = (email: string) => ({
      id: `claude-${email}.json`,
      driver: claude,
      email,
      usageLimits: { checkedAt, windows: [window] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native, named],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  hubAccount("a@example.com"),
                  hubAccount("b@example.com"),
                  hubAccount("c@example.com"),
                ],
              },
            ],
          },
        },
      ],
    ]);
    expect(
      collectLimitAccounts(input).map(({ displayName, email }) => ({ displayName, email })),
    ).toEqual([
      { displayName: null, email: "a@example.com" },
      { displayName: "Work", email: "b@example.com" },
      { displayName: null, email: "c@example.com" },
    ]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.remainingShares.map(({ account, percent }) => [account.email, percent]),
    ).toEqual(
      expect.arrayContaining([
        ["plus@example.com", 100 / 21],
        ["pro@example.com", 0],
      ]),
    );
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          offline: false,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            offline: false,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    offline: false,
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });
  const keys = (pool: ReturnType<typeof collectLimitPools>[number]) =>
    pool.windows.map((row) =>
      row.columns.map((member) => (member.window ? member.account.key : null)),
    );

  it("names one account's own reset, and for several the next reset that hands quota back", () => {
    const solo = account("solo", [window]);
    const [alone] = collectLimitPools([solo], now)[0]!.windows;
    expect(poolResetSummary(alone!, now)).toEqual({
      text: "Resets in 2h 0m",
      resetsAt: window.resetsAt,
    });
    const later = account("later", [{ ...window, resetsAt: "2026-09-03T16:00:00.000Z" }]);
    const [shared] = collectLimitPools([later, solo], now)[0]!.windows;
    expect(poolResetSummary(shared!, now)).toEqual({ text: "+20% back in 2h 0m", resetsAt: null });
  });

  it.each([
    {
      reports: [
        [14, 14],
        [14, 14],
      ],
      ids: ["autoPercentUsed"],
      remaining: [86],
      label: null,
    },
    {
      reports: [
        [14, 14],
        [80, 70],
      ],
      ids: ["totalPercentUsed", "autoPercentUsed"],
      remaining: [53, 58],
      label: "Cursor Models",
    },
    {
      reports: [[undefined, 14]],
      ids: ["autoPercentUsed"],
      remaining: [86],
      label: "Cursor Models",
    },
    { reports: [[14, undefined]], ids: ["totalPercentUsed"], remaining: [86], label: null },
  ])("preserves Cursor totals and scope for $reports", ({ reports, ids, remaining, label }) => {
    const accounts = reports.map(([total, auto], index) => ({
      ...account(String(index), [
        ...(total === undefined ? [] : [{ ...weekly, id: "totalPercentUsed", usedPercent: total }]),
        ...(auto === undefined ? [] : [{ ...weekly, id: "autoPercentUsed", usedPercent: auto }]),
      ]),
      driver: ProviderDriverKind.make("cursor"),
    }));
    const pool = collectLimitPools(accounts, now)[0]!;
    const visible = displayLimitWindows(pool);
    expect(visible.map((window) => window.id)).toEqual(ids);
    expect(visible.map((window) => window.remainingPercent)).toEqual(remaining);
    expect(cursorUsageWindowDetails(ids.at(-1)!, pool)?.label).toBe(label);
  });

  it("advances the multi-account refill summary past elapsed deadlines", () => {
    const before = account("before", [
      { ...window, usedPercent: 100, resetsAt: "2026-09-03T12:00:30Z" },
    ]);
    const after = account("after", [
      { ...window, usedPercent: 20, resetsAt: "2026-09-03T12:02:00Z" },
    ]);
    const pool = collectLimitPools([before, after], now)[0]!.windows[0]!;
    expect(poolResetSummary(pool, now)?.text).toBe("+50% back in <1m");
    expect(poolResetSummary(pool, now + 60_000)?.text).toBe("+10% back in 1m");
    expect(poolResetSummary(pool, now + 120_000)).toBeNull();
  });

  it("words a reset under a minute away to fit each form", () => {
    const soon = { ...window, resetsAt: "2026-09-03T12:00:30.000Z" };
    expect(
      (["full", "sentence", "after", "arrow", "duration"] as const).map((form) =>
        formatResetsIn(soon, now, form),
      ),
    ).toEqual(["resets in <1m", "Resets in <1m", "in <1m", "↻ <1m", "<1m"]);
  });

  it("formats a time left under a minute as <1m, not 0m", () => {
    expect([formatDuration(30_000), formatDuration(59_999), formatDuration(60_000)]).toEqual([
      "<1m",
      "<1m",
      "1m",
    ]);
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["codex", "14:00", 100, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
    ["muse", "13:00", 40, "14:00", 100],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "muse", driver: ProviderDriverKind.make("muse") },
      {
        ...account("antigravity", [
          { ...window, id: "gemini-5h" },
          { ...weekly, id: "gemini-weekly", usedPercent: 100 },
        ]),
        key: "antigravity",
        driver: ProviderDriverKind.make("antigravity"),
      },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, muse, antigravity] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(muse?.windows.map((row) => row.remainingPercent)).toEqual([0, 0, 80]);
    expect.soft(antigravity?.windows.map((row) => row.remainingPercent)).toEqual([60, 0]);
    expect(accounts).toEqual(snapshot);
  });

  it("keeps account columns across rows with opposite reset and usage orders", () => {
    const accounts = [
      account("a", [
        { ...weekly, usedPercent: 80, resetsAt: "2026-09-05T12:00:00.000Z" },
        { ...window, usedPercent: 10, resetsAt: "2026-09-03T15:00:00.000Z" },
      ]),
      account("b", [
        { ...weekly, usedPercent: 20, resetsAt: "2026-09-06T12:00:00.000Z" },
        { ...window, usedPercent: 90, resetsAt: "2026-09-03T13:00:00.000Z" },
      ]),
    ];
    const [pool] = collectLimitPools(accounts, now);
    expect(pool!.accounts.map((account) => account.key)).toEqual(["a", "b"]);
    expect(keys(pool!)).toEqual([
      ["a", "b"],
      ["a", "b"],
    ]);
    expect(pool!.windows[1]!.resets.map((reset) => reset.member.account.key)).toEqual(["a", "b"]);
    expect(pool!.windows[1]!.remainingPercent).toBe(50);
    expect(keys(collectLimitPools(accounts.toReversed(), now)[0]!)).toEqual(keys(pool!));
  });

  it.each([
    [undefined, 40, 30],
    ["invalid", 40, 30],
    ["2026-09-03T11:30:00.000Z", 40, 50],
    [undefined, 100, null],
  ] as const)(
    "refills a blocked session (clock %s, %i percent spent) at the weekly reset, never without a weekly clock",
    (resetsAt, usedPercent, restoresPercent) => {
      const [pool] = collectLimitPools(
        [
          account("session-clock", [
            { ...window, usedPercent, resetsAt },
            { ...weekly, usedPercent: 100 },
          ]),
          account("weekly-clock", [window, { ...weekly, usedPercent: 100, resetsAt }]),
        ],
        now,
      );
      expect(pool!.windows[0]).toMatchObject({ remainingPercent: 0, pace: null });
      expect(
        pool!.windows[0]!.resets.map((reset) => [
          reset.member.account.key,
          reset.at,
          reset.restoresPercent,
        ]),
      ).toEqual(
        restoresPercent === null
          ? []
          : [["session-clock", Date.parse(weekly.resetsAt), restoresPercent]],
      );
    },
  );

  it("keeps account order when a fresh weekly reading clears session suppression", () => {
    const blocked = account("blocked", [
      { ...window, resetsAt: "2026-09-03T13:00:00.000Z" },
      { ...weekly, usedPercent: 100, resetsAt: "2026-09-03T15:00:00.000Z" },
    ]);
    const available = account("available", [window]);
    const [before] = collectLimitPools([blocked, available], now);
    expect(before!.accounts.map((account) => account.key)).toEqual(["available", "blocked"]);
    expect(before!.windows[0]!.remainingPercent).toBe(30);
    const refreshed = {
      ...blocked,
      limits: {
        checkedAt: "2026-09-03T12:00:00.000Z",
        windows: [blocked.limits.windows[0]!, { ...weekly, usedPercent: 10 }],
      },
    };
    const [after] = collectLimitPools([refreshed, available], now);
    expect(after!.accounts.map((account) => account.key)).toEqual(["available", "blocked"]);
    expect(after!.windows[0]!.remainingPercent).toBe(60);
    expect(after!.windows[0]!.resets[0]).toMatchObject({
      at: Date.parse("2026-09-03T13:00:00.000Z"),
      restoresPercent: 20,
    });
  });

  it("preserves gaps without counting missing windows toward pooled quota", () => {
    const [pool] = collectLimitPools(
      [
        account("a", [window]),
        account("b", [
          { ...window, resetsAt: "2026-09-03T15:00:00.000Z" },
          { ...weekly, usedPercent: 80 },
        ]),
        account("c", [weekly]),
      ],
      now,
    );
    expect(keys(pool!)).toEqual([
      ["a", "b", null],
      [null, "b", "c"],
    ]);
    expect(pool!.windows[1]!.members.map((member) => member.account.key)).toEqual(["b", "c"]);
    expect(pool!.windows[1]!.remainingPercent).toBe(40);
    expect(pool!.windows[1]!.resets.map((reset) => reset.restoresPercent)).toEqual([40, 20]);
  });

  it.each([
    [50, "claude:Weekly"],
    [70, "cursor:Total"],
  ])(
    "headlines the tightest session or weekly window, or other kinds without one (cursor %i%% used)",
    (cursorUsed, expected) => {
      const claude = account("claude", [
        { ...window, usedPercent: 30 },
        { ...weekly, usedPercent: 60 },
        { id: "monthly_spend", kind: "monthly", label: "Monthly spend", usedPercent: 100 },
      ]);
      const cursor = {
        ...account("cursor", [
          { id: "totalPercentUsed", kind: "monthly", label: "Total", usedPercent: cursorUsed },
        ]),
        driver: ProviderDriverKind.make("cursor"),
      };
      const tightest = tightestLimitWindow(collectLimitPools([claude, cursor], now));
      expect(`${tightest?.pool.accounts[0]?.key}:${tightest?.window.label}`).toBe(expected);
    },
  );

  it.each([
    [74, null],
    [75, "a:Session"],
    [95, "a:Session"],
  ])("shows a quota meter only near its limit (%i%% used)", (used, expected) => {
    const near = nearLimitWindow(
      collectLimitPools([account("a", [{ ...window, usedPercent: used }])], now),
      now,
    );
    expect(near && `${near.pool.accounts[0]?.key}:${near.window.label}`).toBe(expected);
  });

  it("keeps weekly-only accounts in name order, with reset times still chronological", () => {
    const [pool] = collectLimitPools(
      [
        account("a", [{ ...weekly, resetsAt: "2026-09-06T12:00:00.000Z" }]),
        account("b", [{ ...weekly, resetsAt: "2026-09-05T12:00:00.000Z" }]),
      ],
      now,
    );
    expect(keys(pool!)).toEqual([["a", "b"]]);
    expect(pool!.windows[0]!.resets.map((reset) => reset.member.account.key)).toEqual(["b", "a"]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("recognizes a portable Claude login even when only one report supplies its email", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const profileId = "oauth-token:0123456789abcdef";
    const reading = (id: string, profileId: string, email?: string) =>
      provider({
        driver: claude,
        instanceId: ProviderInstanceId.make(id),
        auth: { status: "authenticated", profileId, email },
        usageLimits: limits,
      });
    const accounts = [
      reading("token", profileId),
      reading("linked", profileId, "Same@example.com"),
      reading("browser", "claude.ai:/home/main", "same@example.com"),
      reading("another", "oauth-token:fedcba9876543210"),
      {
        ...reading("mirror", "oauth-token:fedcba9876543210"),
        usageLimits: { ...limits, credentialFingerprint: "machine-local-fingerprint" },
      },
      reading("local-a", "claude.ai:/home/shared"),
      reading("local-b", "claude.ai:/home/shared"),
    ];
    const report = collectProviderUsageLimits(accounts[0]!.instanceId, accounts, [], now);
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "token",
      "another",
      "local-a",
      "local-b",
    ]);
  });

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("gives a hub credit to no native row when its email is signed in to two workspaces", () => {
    const workspaces = ["ws-a", "ws-b"].map((workspaceId) =>
      provider({
        instanceId: ProviderInstanceId.make(workspaceId),
        usageLimits: limits,
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
      }),
    );
    const hub = [
      {
        ...sources[0]!,
        accounts: [
          {
            id: "duplicate",
            driver: selected.driver,
            email: "same@example.com",
            usageLimits: { ...limits, resetCredits: { availableCount: 2, nextCreditId: "c" } },
          },
        ],
      },
    ];
    const report = collectProviderUsageLimits(workspaces[0]!.instanceId, workspaces, hub, now);
    expect(report?.accounts.map((account) => account.resetCreditInput)).toEqual([
      { instanceId: "ws-a" },
      { instanceId: "ws-b" },
      { sourceId: "hub", accountId: "duplicate", creditId: "c" },
    ]);
  });

  it("redeems a native duplicate through the hub even when the native snapshot is fresher", () => {
    const fresher = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 3, nextCreditId: "native-credit" },
      },
      auth: { status: "authenticated", email: "same@example.com" },
    });
    const stale = [
      {
        id: UsageLimitSourceId.make("hub"),
        kind: "cliproxy" as const,
        label: "Accounts",
        checkedAt: limits.checkedAt,
        accounts: [
          {
            id: "duplicate",
            driver: fresher.driver,
            email: "SAME@example.com",
            usageLimits: {
              ...limits,
              resetCredits: { availableCount: 2, nextCreditId: "hub-credit" },
            },
          },
        ],
      },
    ];
    const report = collectProviderUsageLimits(fresher.instanceId, [fresher], stale, now);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "hub-credit",
    });
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(3);
  });

  it("labels hub rows by account id without .json", () => {
    const hub = [
      {
        ...sources[0]!,
        label: "CLIProxyAPI",
        accounts: [
          {
            id: "claude-b@example.com.json",
            driver: selected.driver,
            email: "b@example.com",
            usageLimits: limits,
          },
          { id: "team-seat.json", driver: selected.driver, usageLimits: limits },
        ],
      },
    ];
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hub, now);
    expect(
      report?.accounts.filter((account) => account.sourceLabel).map((account) => account.label),
    ).toEqual(["CLIProxyAPI · claude-b@example.com", "CLIProxyAPI · team-seat"]);
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("shows a proxied instance the hub accounts its model routes to, of any driver", () => {
    const routed = [
      {
        ...sources[0]!,
        accounts: sources[0]!.accounts.map((account) =>
          account.id === "oss" ? { ...account, models: ["gpt-5.6-sol"] } : account,
        ),
      },
    ];
    const proxy = provider({
      instanceId: ProviderInstanceId.make("claudex"),
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://hub:8317" },
    });
    // regression: #30778 a local login the hub does not route to is not this thread's account
    const unrelated = provider({
      instanceId: ProviderInstanceId.make("codex-personal"),
      usageLimits: limits,
      auth: { status: "authenticated", email: "personal@example.com" },
    });
    const ids = (instance: ServerProvider, model: string | null) =>
      collectProviderUsageLimits(
        instance.instanceId,
        [selected, proxy, unrelated],
        routed,
        now,
        model,
      )?.accounts.map((account) => account.id);
    expect(ids(proxy, "gpt-5.6-sol[1m]")).toEqual(["codex", "hub:oss"]);
    // regression: #30778 another hub's model list does not decide this hub's routing
    const other = {
      ...routed[0]!,
      id: UsageLimitSourceId.make("other"),
      origin: "http://other:8317",
      accounts: [
        {
          id: "x",
          driver: ProviderDriverKind.make("grok"),
          models: ["gpt-5.6-sol"],
          usageLimits: limits,
        },
      ],
    };
    expect(
      collectProviderUsageLimits(
        proxy.instanceId,
        [selected, proxy],
        [other, ...routed],
        now,
        "gpt-5.6-sol",
      )?.accounts.map((account) => account.id),
    ).toEqual(["codex", "hub:oss"]);
    // regression: #30778 a custom endpoint other than the hub does not follow the hub's routing
    const elsewhere = { ...proxy, auth: { ...proxy.auth, endpoint: "http://other:8317" } };
    expect(
      collectProviderUsageLimits(
        proxy.instanceId,
        [selected, elsewhere],
        routed,
        now,
        "gpt-5.6-sol",
      ),
    ).toBeNull();
    expect(ids(selected, "gpt-5.6-sol")).toEqual(["codex", "codex-personal", "hub:oss"]);
  });

  it("keeps the freshest usable native duplicate and the freshest native credits in either order", () => {
    const failed = provider({
      auth: selected.auth,
      usageLimits: {
        ...limits,
        checkedAt: "2026-09-03T11:40:00.000Z",
        unavailable: { reason: "probeFailed" },
      },
    });
    const credited = provider({
      instanceId: ProviderInstanceId.make("codex-credit"),
      auth: selected.auth,
      usageLimits: {
        checkedAt: "2026-09-03T11:20:00.000Z",
        windows: [{ ...window, usedPercent: 50 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const staleCredit = provider({
      ...credited,
      instanceId: ProviderInstanceId.make("codex-stale-credit"),
      usageLimits: { ...limits, resetCredits: { availableCount: 3 } },
    });
    const freshest = provider({
      instanceId: ProviderInstanceId.make("codex-fresh"),
      auth: selected.auth,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...window, usedPercent: 55 }],
      },
    });
    const duplicates = [failed, staleCredit, credited, freshest];
    for (const providers of [duplicates, duplicates.toReversed()]) {
      const report = collectProviderUsageLimits(failed.instanceId, providers, sources, now);
      expect(report?.accounts.map((account) => account.id)).toEqual(["codex-fresh", "hub:oss"]);
      expect(report?.accounts[0]).toMatchObject({
        limits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          windows: [{ usedPercent: 55 }],
          resetCredits: { availableCount: 2 },
        },
        resetCreditInput: { instanceId: "codex-credit" },
      });
      expect(report?.accounts[0]?.limits.unavailable).toBeUndefined();
    }
  });

  it("merges native workspace duplicates only while the workspace evidence is unambiguous", () => {
    const known = provider({
      ...selected,
      instanceId: ProviderInstanceId.make("workspace-a"),
      auth: { ...selected.auth, workspaceId: "ws-a" },
    });
    const fresh = provider({
      ...known,
      instanceId: ProviderInstanceId.make("workspace-a-fresh"),
      usageLimits: { ...limits, checkedAt: "2026-09-03T11:30:00.000Z" },
    });
    const natives = [known, fresh, selected];
    expect(
      collectProviderUsageLimits(selected.instanceId, natives, [], now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["workspace-a-fresh"]);

    const unreadable = provider({
      instanceId: ProviderInstanceId.make("workspace-b"),
      auth: { ...selected.auth, workspaceId: "ws-b" },
    });
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [...natives, unreadable],
        [],
        now,
      )?.accounts.map((account) => account.id),
    ).toEqual(["workspace-a-fresh", "codex"]);
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [...natives, { ...unreadable, usageLimits: limits }],
        [],
        now,
      )?.accounts.map((account) => account.id),
    ).toEqual(["workspace-a-fresh", "codex", "workspace-b"]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("surfaces source errors only for sources that carry the selected driver", () => {
    const failing = { ...sources[0]!, error: "token expired" };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [failing], now)?.notices,
    ).toEqual(["Accounts: token expired"]);
    const claudeOnly = { ...failing, accounts: failing.accounts.slice(2) };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [claudeOnly], now)?.notices,
    ).toEqual([]);
    const unreadable = { ...failing, accounts: [] };
    expect(
      collectProviderUsageLimits(selected.instanceId, [selected], [unreadable], now)?.notices,
    ).toEqual(["Accounts: token expired"]);
    const sourceOnly = collectProviderUsageLimits(
      selected.instanceId,
      [provider({})],
      [unreadable],
      now,
    );
    expect(sourceOnly?.accounts).toEqual([]);
    expect(sourceOnly?.notices).toEqual(["Accounts: token expired"]);
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
  it("treats a failed read as a change in coverage, in both directions", () => {
    const empty = [{ ...base, accounts: [] }];
    const failed = [{ ...base, accounts: [], error: "token expired" }];
    expect(sameUsageLimitCommandCoverage(empty, failed)).toBe(false);
    expect(sameUsageLimitCommandCoverage(failed, empty)).toBe(false);
    expect(
      sameUsageLimitCommandCoverage(failed, [{ ...base, accounts: [], error: "still down" }]),
    ).toBe(true);
  });
});

describe("external usage settings", () => {
  it("lists each login once with every environment it is on, without inventing quota pools", () => {
    const managed = provider({
      auth: { status: "authenticated", email: "Work@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
        externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
      },
    });
    const personal = {
      ...managed,
      instanceId: ProviderInstanceId.make("personal"),
      auth: { status: "authenticated" as const },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        {
          entry: { target: { label: "A" } },
          serverConfig: { providers: [managed, personal] },
        },
      ],
      [
        EnvironmentId.make("b"),
        {
          entry: { target: { label: "B" } },
          serverConfig: {
            providers: [
              {
                ...managed,
                displayName: "Work",
                auth: { ...managed.auth, email: "work@example.com" },
              },
              personal,
            ],
          },
        },
      ],
    ]);
    expect(collectExternalUsageLinks(presentations)).toEqual([
      {
        ...managed.usageLimits!.externalUsage,
        driver: managed.driver,
        message: "Track usage in ChatGPT.",
        accounts: [
          {
            key: "codex:work@example.com",
            names: [String(managed.instanceId), "Work"],
            email: "Work@example.com",
            environments: ["A", "B"],
            signIns: [],
          },
          {
            key: "a:personal",
            names: ["personal"],
            email: undefined,
            environments: ["A"],
            signIns: [],
          },
          {
            key: "b:personal",
            names: ["personal"],
            email: undefined,
            environments: ["B"],
            signIns: [],
          },
        ],
      },
    ]);
    expect(collectLimitAccounts(presentations)).toEqual([]);
    expect(collectLimitNotices(presentations)).toEqual([]);
  });

  it("leaves out a login whose limits another environment reads, unless it can sign in here", () => {
    const managed = provider({
      auth: { status: "authenticated", email: "work@example.com" },
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
        externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
      },
    });
    const other = {
      ...managed,
      auth: { status: "authenticated" as const, email: "a@example.com" },
    };
    const cli = provider({
      auth: { status: "authenticated", email: "Work@example.com" },
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        { entry: { target: { label: "A" } }, serverConfig: { providers: [managed, other] } },
      ],
      [
        EnvironmentId.make("b"),
        { entry: { target: { label: "B" } }, serverConfig: { providers: [cli] } },
      ],
    ]);
    expect(
      collectExternalUsageLinks(presentations).flatMap((link) => link.accounts.map((a) => a.key)),
    ).toEqual(["codex:a@example.com"]);

    const signable = {
      ...managed,
      usageLimits: { ...managed.usageLimits!, limitsSignIn: true },
    };
    const withSignIn = new Map([
      ...presentations,
      [
        EnvironmentId.make("a"),
        { entry: { target: { label: "A" } }, serverConfig: { providers: [signable] } },
      ],
    ]);
    expect(
      collectExternalUsageLinks(withSignIn).flatMap((link) =>
        link.accounts.map((account) => [account.key, account.signIns]),
      ),
    ).toEqual([
      [
        "codex:work@example.com",
        [
          {
            environmentId: EnvironmentId.make("a"),
            environmentLabel: "A",
            instanceId: signable.instanceId,
          },
        ],
      ],
    ]);
  });

  it("shows a notice once when environments with one label report the same failure", () => {
    const failing = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const host = { entry: { target: { label: "Host" } }, serverConfig: { providers: [failing] } };
    const presentations = new Map([
      [EnvironmentId.make("a"), host],
      [EnvironmentId.make("b"), host],
      [EnvironmentId.make("c"), host],
    ]);
    expect(collectLimitNotices(presentations)).toEqual(["Host · codex: Could not read limits."]);
  });

  it("shows the reason an account's limits are unsupported, but not a bare unsupported", () => {
    const unsupported = (message?: string) =>
      provider({
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported", ...(message ? { message } : {}) },
        },
      });
    const notices = (limited: ServerProvider) =>
      collectLimitNotices(
        new Map([
          [
            EnvironmentId.make("a"),
            { entry: { target: { label: "Host" } }, serverConfig: { providers: [limited] } },
          ],
        ]),
      );
    expect(notices(unsupported("Sign in with Google to see Antigravity limits."))).toEqual([
      "codex: Sign in with Google to see Antigravity limits.",
    ]);
    expect(notices(unsupported())).toEqual([]);
  });

  it("names a hub account whose read failed unless another environment read it", () => {
    const checkedAt = "2026-09-03T11:00:00.000Z";
    const account = {
      id: "claude-tg@example.com.json",
      driver: ProviderDriverKind.make("claudeAgent"),
      email: "tg@example.com",
    };
    const failed = {
      ...account,
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed" as const,
          message: "The provider refused the hub request (HTTP 429).",
        },
      },
    };
    const read = {
      ...account,
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
    };
    const hub = (accounts: readonly UsageLimitSourceAccount[]) => ({
      providers: [],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "hub",
          checkedAt,
          accounts,
        },
      ],
    });
    const desktop = { entry: { target: { label: "Desktop" } }, serverConfig: hub([failed]) };
    expect(collectLimitNotices(new Map([[EnvironmentId.make("a"), desktop]]))).toEqual([
      "hub · tg@example.com: The provider refused the hub request (HTTP 429).",
    ]);
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), desktop],
          [
            EnvironmentId.make("b"),
            { entry: { target: { label: "WSL" } }, serverConfig: hub([read]) },
          ],
        ]),
      ),
    ).toEqual([]);
    // The row resolves an omitted workspace to the only one known, so the notice must too.
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), desktop],
          [
            EnvironmentId.make("b"),
            {
              entry: { target: { label: "WSL" } },
              serverConfig: hub([{ ...read, workspaceId: "ws-1" }]),
            },
          ],
        ]),
      ),
    ).toEqual([]);
    // Without an email, same-named auth files on two environment-local hubs are different accounts.
    const { email: _failedEmail, ...anonymousFailed } = failed;
    const { email: _readEmail, ...anonymousRead } = read;
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), { ...desktop, serverConfig: hub([anonymousFailed]) }],
          [
            EnvironmentId.make("b"),
            { entry: { target: { label: "WSL" } }, serverConfig: hub([anonymousRead]) },
          ],
        ]),
      ),
    ).toEqual([
      "Desktop · hub · claude-tg@example.com: The provider refused the hub request (HTTP 429).",
    ]);
  });
});

describe("ChatGPT sharing presentation", () => {
  it("requires verified sharing metadata rather than the Codex driver or login type", () => {
    const codex = provider({ auth: { status: "authenticated", type: "chatgpt" } });
    expect(usesChatGptSharing(codex)).toBe(false);
    expect(
      usesChatGptSharing({ ...codex, auth: { ...codex.auth, subscriptionSharing: true } }),
    ).toBe(true);
    expect(
      usesChatGptSharing({
        ...codex,
        auth: { status: "unauthenticated", subscriptionSharing: true },
      }),
    ).toBe(false);
  });
});

describe("accountFailoverStatus", () => {
  const codex = ProviderDriverKind.make("codex");
  const account = (id: string, overrides: Partial<ServerProvider> = {}) =>
    provider({
      instanceId: ProviderInstanceId.make(id),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] },
      ...overrides,
    });
  const limitedUntil = (resetsAt: string | undefined, id = "five_hour") => ({
    checkedAt: "2026-09-03T11:00:00.000Z",
    windows: [{ ...window, id, usedPercent: 100, resetsAt }],
  });
  const apiAccount = (id: string, cycleEnd: string, overrides: Partial<ServerProvider> = {}) =>
    account(id, {
      driver: ProviderDriverKind.make("claudeAgent"),
      billingKind: "payPerUse",
      auth: { status: "authenticated", type: "apiKey" },
      payPerUse: {
        linkedPlanInstanceId: ProviderInstanceId.make("plan"),
        grantUsd: 50,
        meteringStartedAt: "2026-09-01T00:00:00.000Z",
        unpricedUsage: false,
        cycleStart: "2026-09-01T00:00:00.000Z",
        cycleEnd,
        estimatedRemainingUsd: 48,
        balanceState: "available",
        checkedAt: "2026-09-03T11:00:00.000Z",
        spendUsd: 2,
        spendSource: "metered",
      },
      ...overrides,
    });
  const resettingPlan = (id: string, resetsAt: string) =>
    account(id, {
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [{ ...window, resetsAt }] },
    });
  const signedOutApi = apiAccount("api", "2026-12-01T00:00:00.000Z", {
    auth: { status: "unauthenticated", type: "apiKey" },
  });
  const status = (
    providers: readonly ServerProvider[],
    settings: { failoverLimitedThreads?: boolean; order?: readonly string[] } = {},
  ) =>
    accountFailoverStatus({
      driver: providers[0]?.driver ?? codex,
      providers,
      settings: {
        failoverLimitedThreads: settings.failoverLimitedThreads ?? true,
        providerInstanceFailoverOrder: (settings.order ?? []).map((id) =>
          ProviderInstanceId.make(id),
        ),
      },
      now,
    });
  const ids = (result: ReturnType<typeof status>) =>
    result === null
      ? null
      : {
          kind: result.kind,
          ...("expiryOrder" in result ? { expiryOrder: result.expiryOrder } : {}),
          ...("active" in result ? { active: result.active.instanceId } : {}),
          ...("limited" in result
            ? { limited: result.limited.map((entry) => entry.instanceId) }
            : {}),
          ...("until" in result ? { until: result.until } : {}),
        };

  it("never reports a pay-per-use account as a switching target", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    expect(
      status([apiAccount("api", "2026-09-03T13:00:00.000Z"), account("plan", { driver })]),
    ).toBeNull();
    expect(
      ids(
        status([
          apiAccount("api", "2026-09-03T13:00:00.000Z"),
          resettingPlan("later", "2026-09-03T15:00:00.000Z"),
          resettingPlan("sooner", "2026-09-03T14:00:00.000Z"),
        ]),
      ),
    ).toEqual({ kind: "ready", active: "sooner" });
  });

  it.each([
    ["one account has nothing to switch to", [account("a")], {}, null],
    [
      "an API-key account never takes over",
      [account("a"), account("b", { auth: { status: "authenticated", type: "apiKey" } })],
      {},
      null,
    ],
    [
      "switching off beside an API account names no destination",
      [
        apiAccount("a", "2026-12-01T00:00:00.000Z"),
        account("b", { driver: ProviderDriverKind.make("claudeAgent") }),
      ],
      { failoverLimitedThreads: false },
      { kind: "off", expiryOrder: true },
    ],
    [
      "an API account that cannot run leaves the plan order alone",
      [
        resettingPlan("b", "2026-09-03T15:00:00.000Z"),
        resettingPlan("c", "2026-09-03T13:00:00.000Z"),
        signedOutApi,
      ],
      {},
      { kind: "ready", active: "b" },
    ],
    [
      "switching off beside an API account that cannot run returns null",
      [resettingPlan("b", "2026-09-03T15:00:00.000Z"), signedOutApi],
      { failoverLimitedThreads: false },
      null,
    ],
    [
      "switching off",
      [account("a"), account("b")],
      { failoverLimitedThreads: false },
      { kind: "off", expiryOrder: false },
    ],
    [
      "the saved order picks the first account",
      [account("a"), account("b")],
      { order: ["b"] },
      { kind: "ready", active: "b" },
    ],
    [
      "a signed-out account is passed over, not counted as limited",
      [account("a", { auth: { status: "unauthenticated" } }), account("b")],
      {},
      { kind: "ready", active: "b" },
    ],
    [
      "a window past its reset no longer limits",
      [account("a", { usageLimits: limitedUntil("2026-09-03T11:30:00.000Z") }), account("b")],
      {},
      { kind: "ready", active: "a" },
    ],
    [
      "a limited first account sends threads to the next one",
      [account("a", { usageLimits: limitedUntil("2026-09-03T14:00:00.000Z") }), account("b")],
      {},
      { kind: "switched", active: "b", limited: ["a"], until: "2026-09-03T14:00:00.000Z" },
    ],
    [
      "every account limited reports the first reset",
      [
        account("a", { usageLimits: limitedUntil("2026-09-03T16:00:00.000Z") }),
        account("b", { usageLimits: limitedUntil("2026-09-03T14:00:00.000Z") }),
      ],
      {},
      { kind: "exhausted", until: "2026-09-03T14:00:00.000Z" },
    ],
    [
      "an unknown reset limits until the hold ends",
      [account("a", { usageLimits: limitedUntil(undefined) }), account("b")],
      {},
      { kind: "switched", active: "b", limited: ["a"], until: "2026-09-03T16:00:00.000Z" },
    ],
    [
      "an unknown reset past its hold no longer limits",
      [
        account("a", {
          usageLimits: { ...limitedUntil(undefined), checkedAt: "2026-09-03T06:00:00.000Z" },
        }),
        account("b"),
      ],
      {},
      { kind: "ready", active: "a" },
    ],
  ] as const)("%s", (_name, providers, settings, expected) => {
    expect(ids(status(providers, settings))).toEqual(expected);
  });

  it.each([
    [false, "Switching accounts at usage limits is off, so a limited thread waits for its reset."],
    [
      true,
      "Switching accounts at usage limits is off, so a thread on a plan account you picked waits for its reset. New turns on a pay-per-use account still use the plan limit or API credit that expires first.",
    ],
  ])("says which threads still move with switching off (expiry order: %s)", (expiryOrder, text) => {
    expect(
      describeAccountFailover(
        { kind: "off", expiryOrder },
        { accountName: (entry) => entry.instanceId, time: (iso) => iso },
      ),
    ).toBe(text);
  });

  it("leaves a Claude account usable when only one model's weekly cap is spent", () => {
    const claude = (id: string, usageLimits?: ServerProvider["usageLimits"]) =>
      account(id, {
        driver: ProviderDriverKind.make("claudeAgent"),
        ...(usageLimits ? { usageLimits } : {}),
      });
    expect(
      ids(
        accountFailoverStatus({
          driver: ProviderDriverKind.make("claudeAgent"),
          providers: [
            claude("a", limitedUntil("2026-09-05T00:00:00.000Z", "seven_day_opus")),
            claude("b"),
          ],
          settings: { failoverLimitedThreads: true, providerInstanceFailoverOrder: [] },
          now,
        }),
      ),
    ).toEqual({ kind: "ready", active: "a" });
  });

  it("treats an Antigravity account as ready while any quota pool has room, and switches once all live pools are exhausted", () => {
    const ag = (
      id: string,
      windows: ReadonlyArray<{ id: string; usedPercent: number; resetsAt: string }>,
    ) =>
      account(id, {
        driver: ProviderDriverKind.make("antigravity"),
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          windows: windows.map((entry) => ({
            ...window,
            ...entry,
          })),
        },
      });
    const check = (providers: readonly ServerProvider[]) =>
      ids(
        accountFailoverStatus({
          driver: ProviderDriverKind.make("antigravity"),
          providers,
          settings: { failoverLimitedThreads: true, providerInstanceFailoverOrder: [] },
          now,
        }),
      );

    // Third-party pool exhausted, Gemini pool still has room -> account remains ready.
    expect(
      check([
        ag("a", [
          { id: "gemini-5h", usedPercent: 10, resetsAt: "2026-09-03T14:00:00.000Z" },
          { id: "3p-5h", usedPercent: 100, resetsAt: "2026-09-03T16:00:00.000Z" },
        ]),
        ag("b", [{ id: "gemini-5h", usedPercent: 0, resetsAt: "2026-09-03T14:00:00.000Z" }]),
      ]),
    ).toEqual({ kind: "ready", active: "a" });

    // Every live pool on `a` exhausted -> switches to `b`, reporting earliest pool reset.
    expect(
      check([
        ag("a", [
          { id: "gemini-5h", usedPercent: 100, resetsAt: "2026-09-03T14:00:00.000Z" },
          { id: "3p-5h", usedPercent: 100, resetsAt: "2026-09-03T16:00:00.000Z" },
        ]),
        ag("b", [{ id: "gemini-5h", usedPercent: 0, resetsAt: "2026-09-03T14:00:00.000Z" }]),
      ]),
    ).toEqual({ kind: "switched", active: "b", limited: ["a"], until: "2026-09-03T14:00:00.000Z" });
  });
});

describe("softDrainingUsageWindow", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const sessionWindow = {
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    windowDurationMins: 300,
    resetsAt: "2026-09-03T14:00:00.000Z",
  };
  const weeklyWindow = {
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    windowDurationMins: 10_080,
    resetsAt: "2026-09-08T12:00:00.000Z",
  };

  it("exports the expected default thresholds", () => {
    expect(DEFAULT_SOFT_DRAIN_5H_PERCENT).toBe(88);
    expect(DEFAULT_SOFT_DRAIN_WEEKLY_PERCENT).toBe(92);
  });

  it("returns undefined when provider or usageLimits is absent", () => {
    expect(softDrainingUsageWindow(undefined, now, "gpt-5.4")).toBeUndefined();
    expect(softDrainingUsageWindow(provider({}), now, "gpt-5.4")).toBeUndefined();
  });

  it("triggers at and above default thresholds before hitting 100%", () => {
    const below = provider({
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 87 },
          { ...weeklyWindow, usedPercent: 91 },
        ],
      },
    });
    expect(softDrainingUsageWindow(below, now, "gpt-5.4")).toBeUndefined();

    const sessionDraining = provider({
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 88 },
          { ...weeklyWindow, usedPercent: 40 },
        ],
      },
    });
    expect(softDrainingUsageWindow(sessionDraining, now, "gpt-5.4")?.id).toBe("five_hour");
    expect(exhaustedUsageWindow(sessionDraining, now, "gpt-5.4")).toBeUndefined();

    const weeklyDraining = provider({
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 40 },
          { ...weeklyWindow, usedPercent: 92 },
        ],
      },
    });
    expect(softDrainingUsageWindow(weeklyDraining, now, "gpt-5.4")?.id).toBe("seven_day");
    expect(exhaustedUsageWindow(weeklyDraining, now, "gpt-5.4")).toBeUndefined();
  });

  it("supports custom thresholds", () => {
    const mid = provider({
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 75 },
          { ...weeklyWindow, usedPercent: 80 },
        ],
      },
    });
    expect(softDrainingUsageWindow(mid, now, "gpt-5.4")).toBeUndefined();
    expect(
      softDrainingUsageWindow(mid, now, "gpt-5.4", { sessionPercent: 75, weeklyPercent: 95 })?.id,
    ).toBe("five_hour");
    expect(
      softDrainingUsageWindow(mid, now, "gpt-5.4", { sessionPercent: 90, weeklyPercent: 80 })?.id,
    ).toBe("seven_day");
  });

  it("ignores expired, spending-cap, and unknown windows", () => {
    const ignored = provider({
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 99, resetsAt: "2026-09-03T11:30:00.000Z" },
          { ...weeklyWindow, id: "monthly_spend", usedPercent: 99 },
          { ...weeklyWindow, id: "other_unknown", scope: "unknown", usedPercent: 99 },
        ],
      },
    });
    expect(softDrainingUsageWindow(ignored, now, "claude-opus-4-6")).toBeUndefined();
  });

  it("respects model scoping and returns the latest-ending draining window", () => {
    const claude = provider({
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 60 },
          { ...weeklyWindow, id: "seven_day_opus", usedPercent: 94 },
        ],
      },
    });
    expect(softDrainingUsageWindow(claude, now, "claude-sonnet-4-6")).toBeUndefined();
    expect(softDrainingUsageWindow(claude, now, null)).toBeUndefined();
    expect(softDrainingUsageWindow(claude, now, "claude-opus-4-6")?.id).toBe("seven_day_opus");
    expect(softDrainingUsageWindow(claude, now)?.id).toBe("seven_day_opus");
  });

  it("honors usageAllowed=true unless a newer soft-drain/exhaustion reading exists", () => {
    const allowedNoNewer = provider({
      usageLimits: {
        checkedAt,
        usageAllowed: true,
        windows: [{ ...sessionWindow, usedPercent: 95 }],
      },
    });
    expect(softDrainingUsageWindow(allowedNoNewer, now, "gpt-5.4")).toBeUndefined();

    const allowedWithNewer = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        accountReadAt: "2026-09-03T11:00:00.000Z",
        usageAllowed: true,
        windows: [{ ...sessionWindow, usedPercent: 90, observedAt: "2026-09-03T11:30:00.000Z" }],
      },
    });
    expect(softDrainingUsageWindow(allowedWithNewer, now, "gpt-5.4")?.id).toBe("five_hour");
  });

  it("treats usageAllowed=false as draining even when percentages are below threshold", () => {
    const blocked = provider({
      usageLimits: {
        checkedAt,
        usageAllowed: false,
        windows: [
          { ...sessionWindow, usedPercent: 40 },
          { ...weeklyWindow, usedPercent: 70 },
        ],
      },
    });
    expect(softDrainingUsageWindow(blocked, now, "gpt-5.4")?.id).toBe("seven_day");
  });

  it("handles Cursor dual-pool fallback consistently with exhaustedUsageWindow", () => {
    const autoDrainingOnly = provider({
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, id: "autoPercentUsed", usedPercent: 95 },
          { ...sessionWindow, id: "apiPercentUsed", usedPercent: 30 },
        ],
      },
    });
    expect(softDrainingUsageWindow(autoDrainingOnly, now, "composer-2.5")).toBeUndefined();
    expect(softDrainingUsageWindow(autoDrainingOnly, now, "claude-opus-4-6")).toBeUndefined();

    const bothDraining = provider({
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            ...sessionWindow,
            id: "autoPercentUsed",
            usedPercent: 95,
            resetsAt: "2026-09-03T14:00:00.000Z",
          },
          {
            ...sessionWindow,
            id: "apiPercentUsed",
            usedPercent: 92,
            resetsAt: "2026-09-03T16:00:00.000Z",
          },
        ],
      },
    });
    expect(softDrainingUsageWindow(bothDraining, now, "composer-2.5")?.id).toBe("autoPercentUsed");
    expect(softDrainingUsageWindow(bothDraining, now, "claude-opus-4-6")?.id).toBe(
      "apiPercentUsed",
    );
  });
});

describe("accountHeadroomPercent", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const sessionWindow = {
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    windowDurationMins: 300,
    resetsAt: "2026-09-03T14:00:00.000Z",
  };
  const weeklyWindow = {
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    windowDurationMins: 10_080,
    resetsAt: "2026-09-08T12:00:00.000Z",
  };

  it("discounts older weekly headroom without erasing it at the refresh threshold", () => {
    const account = provider({
      usageLimits: { checkedAt, windows: [{ ...weeklyWindow, usedPercent: 72 }] },
    });
    const remaining = (age: number) =>
      accountHeadroomPercent(account, Date.parse(checkedAt) + age * 60_000, "gpt-5.4");
    expect(remaining(11)).toBe(28);
    expect(remaining(60)).toBe(28);
    expect(remaining(120)).toBeLessThan(28);
    expect(remaining(180)).toBeLessThan(remaining(120));
    expect(remaining(180)).toBeGreaterThan(0);
  });

  it("returns 100 when no live applicable windows are reported", () => {
    expect(accountHeadroomPercent(undefined, now, "gpt-5.4")).toBe(100);
    expect(accountHeadroomPercent(provider({}), now, "gpt-5.4")).toBe(100);
    expect(
      accountHeadroomPercent(
        provider({
          usageLimits: {
            checkedAt,
            windows: [
              { ...sessionWindow, usedPercent: 90, resetsAt: "2026-09-03T11:30:00.000Z" },
              { ...weeklyWindow, id: "individual", usedPercent: 95 },
            ],
          },
        }),
        now,
        "gpt-5.4",
      ),
    ).toBe(100);
  });

  it("does not let a skewed Cursor pool hide the usable pool", () => {
    const cursor = provider({
      driver: ProviderDriverKind.make("cursor"),
      usageLimits: {
        checkedAt: "2026-09-03T11:59:00.000Z",
        windows: [
          { ...sessionWindow, id: "autoPercentUsed", usedPercent: 30 },
          {
            ...sessionWindow,
            id: "apiPercentUsed",
            usedPercent: 5,
            observedAt: "2026-09-03T12:03:00.000Z",
          },
        ],
      },
    });
    expect(accountHeadroomPercent(cursor, now, "auto")).toBe(70);
  });

  it("returns remaining headroom from the fullest live applicable window", () => {
    const account = provider({
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 35 },
          { ...weeklyWindow, usedPercent: 72 },
        ],
      },
    });
    expect(accountHeadroomPercent(account, now, "gpt-5.4")).toBe(28);
  });

  it("returns 0 when usageAllowed is false or any applicable window is >= 100", () => {
    expect(
      accountHeadroomPercent(
        provider({
          usageLimits: {
            checkedAt,
            usageAllowed: false,
            windows: [{ ...sessionWindow, usedPercent: 20 }],
          },
        }),
        now,
        "gpt-5.4",
      ),
    ).toBe(0);
    expect(
      accountHeadroomPercent(
        provider({
          usageLimits: {
            checkedAt,
            windows: [{ ...sessionWindow, usedPercent: 105 }],
          },
        }),
        now,
        "gpt-5.4",
      ),
    ).toBe(0);
  });

  it("scopes headroom to windows that apply to the requested model", () => {
    const claude = provider({
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          { ...sessionWindow, usedPercent: 25 },
          { ...weeklyWindow, id: "seven_day_opus", usedPercent: 96 },
        ],
      },
    });
    expect(accountHeadroomPercent(claude, now, "claude-opus-4-6")).toBe(4);
    // Only the session applies to Sonnet. After 30 minutes of trust its estimate burns 10 points.
    expect(accountHeadroomPercent(claude, now - 30 * 60_000, "claude-sonnet-4-6")).toBe(75);
    expect(accountHeadroomPercent(claude, now, "claude-sonnet-4-6")).toBe(65);
  });

  it("does not return 0 when usageAllowed is false and every window has expired", () => {
    const expired = provider({
      usageLimits: {
        checkedAt,
        usageAllowed: false,
        windows: [
          {
            ...sessionWindow,
            usedPercent: 100,
            resetsAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
    });
    expect(exhaustedUsageWindow(expired, now, "gpt-5.4")).toBeUndefined();
    expect(softDrainingUsageWindow(expired, now, "gpt-5.4")).toBeUndefined();
    expect(accountHeadroomPercent(expired, now, "gpt-5.4")).toBe(100);
  });

  it("ignores stale 100% readings predating accountReadAt when usageAllowed is true", () => {
    const allowedAfterReset = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        accountReadAt: "2026-09-03T11:30:00.000Z",
        usageAllowed: true,
        windows: [
          {
            ...sessionWindow,
            usedPercent: 100,
            observedAt: "2026-09-03T11:00:00.000Z",
          },
          {
            ...weeklyWindow,
            usedPercent: 35,
            observedAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
    });
    expect(exhaustedUsageWindow(allowedAfterReset, now, "gpt-5.4")).toBeUndefined();
    expect(softDrainingUsageWindow(allowedAfterReset, now, "gpt-5.4")).toBeUndefined();
    expect(accountHeadroomPercent(allowedAfterReset, now, "gpt-5.4")).toBe(65);

    const onlyStaleExhausted = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        accountReadAt: "2026-09-03T11:30:00.000Z",
        usageAllowed: true,
        windows: [
          {
            ...sessionWindow,
            usedPercent: 100,
            exhaustedSince: "2026-09-03T11:00:00.000Z",
          },
        ],
      },
    });
    expect(accountHeadroomPercent(onlyStaleExhausted, now, "gpt-5.4")).toBe(100);
  });
});

describe("compareAccountsByHeadroom", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const makeAccount = (
    id: string,
    opts: {
      readonly sessionUsed: number;
      readonly weeklyUsed?: number;
      readonly weeklyResetsAt?: string;
    },
  ) =>
    provider({
      instanceId: ProviderInstanceId.make(id),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: opts.sessionUsed,
            windowDurationMins: 300,
            resetsAt: "2026-09-03T14:00:00.000Z",
          },
          ...(opts.weeklyUsed === undefined
            ? []
            : [
                {
                  id: "seven_day",
                  kind: "weekly" as const,
                  label: "Weekly",
                  usedPercent: opts.weeklyUsed,
                  windowDurationMins: 10_080,
                  resetsAt: opts.weeklyResetsAt ?? "2026-09-08T12:00:00.000Z",
                },
              ]),
        ],
      },
    });

  it("strictly prefers non-soft-draining accounts over soft-draining accounts", () => {
    const healthyBusy = {
      provider: makeAccount("healthy", { sessionUsed: 85 }),
      activeRuns: 10,
      model: "gpt-5.4",
    };
    const drainingIdle = {
      provider: makeAccount("draining", { sessionUsed: 88 }),
      activeRuns: 0,
      model: "gpt-5.4",
    };
    expect(compareAccountsByHeadroom(healthyBusy, drainingIdle, now)).toBeLessThan(0);
    expect(compareAccountsByHeadroom(drainingIdle, healthyBusy, now)).toBeGreaterThan(0);
  });

  it("prefers higher effective headroom and penalizes active concurrent runs by 6 per run", () => {
    // Account A: 80% headroom - 3 * 6 = 62 effective
    // Account B: 70% headroom - 0 * 6 = 70 effective -> B wins
    const busyA = {
      provider: makeAccount("a", { sessionUsed: 20 }),
      activeRuns: 3,
      model: "gpt-5.4",
    };
    const idleB = {
      provider: makeAccount("b", { sessionUsed: 30 }),
      activeRuns: 0,
      model: "gpt-5.4",
    };
    expect(compareAccountsByHeadroom(busyA, idleB, now)).toBeGreaterThan(0);
    expect(compareAccountsByHeadroom(idleB, busyA, now)).toBeLessThan(0);
  });

  it("breaks effective-headroom ties by soonest weekly reset", () => {
    const sooner = {
      provider: makeAccount("sooner", {
        sessionUsed: 40,
        weeklyUsed: 40,
        weeklyResetsAt: "2026-09-05T12:00:00.000Z",
      }),
      activeRuns: 1,
      model: "gpt-5.4",
    };
    const later = {
      provider: makeAccount("later", {
        sessionUsed: 40,
        weeklyUsed: 40,
        weeklyResetsAt: "2026-09-09T12:00:00.000Z",
      }),
      activeRuns: 1,
      model: "gpt-5.4",
    };
    const noReset = {
      provider: makeAccount("no-reset", { sessionUsed: 40 }),
      activeRuns: 1,
      model: "gpt-5.4",
    };
    expect(compareAccountsByHeadroom(sooner, later, now)).toBeLessThan(0);
    expect(compareAccountsByHeadroom(later, sooner, now)).toBeGreaterThan(0);
    expect(compareAccountsByHeadroom(later, noReset, now)).toBeLessThan(0);
    expect(compareAccountsByHeadroom(noReset, noReset, now)).toBe(0);
  });

  it("spreads accounts in expected priority order when sorting a fleet", () => {
    const fleet = [
      { provider: makeAccount("draining", { sessionUsed: 90 }), activeRuns: 0, model: "gpt-5.4" },
      {
        provider: makeAccount("busy-high", {
          sessionUsed: 20,
          weeklyUsed: 20,
          weeklyResetsAt: "2026-09-09T12:00:00.000Z",
        }),
        activeRuns: 4, // 80 - 24 = 56
        model: "gpt-5.4",
      },
      {
        provider: makeAccount("tie-later", {
          sessionUsed: 30,
          weeklyUsed: 30,
          weeklyResetsAt: "2026-09-08T12:00:00.000Z",
        }),
        activeRuns: 0, // 70
        model: "gpt-5.4",
      },
      {
        provider: makeAccount("tie-sooner", {
          sessionUsed: 30,
          weeklyUsed: 30,
          weeklyResetsAt: "2026-09-04T12:00:00.000Z",
        }),
        activeRuns: 0, // 70, resets sooner
        model: "gpt-5.4",
      },
    ];
    const sorted = fleet
      .toSorted((a, b) => compareAccountsByHeadroom(a, b, now))
      .map((entry) => entry.provider.instanceId);
    expect(sorted).toEqual(["tie-sooner", "tie-later", "busy-high", "draining"]);
  });
});

describe("hasLiveUsageWindows", () => {
  const checkedAt = "2026-09-03T11:55:00.000Z";

  it("counts only usable observations when ranking an account as known healthy", () => {
    const canRank = (observedAt: string) =>
      hasLiveUsageWindows(
        provider({
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "quota",
                label: "Quota",
                kind: "other",
                observedAt,
                usedPercent: 80,
                resetsAt: "2026-09-03T14:00:00.000Z",
              },
            ],
          },
        }),
        now,
      );
    expect(canRank("2026-09-03T12:02:00.000Z")).toBe(true);
    expect(canRank("2026-09-03T12:02:00.001Z")).toBe(false);
    expect(canRank("2026-09-03T11:49:59.999Z")).toBe(false);
  });

  it("returns false for undefined, missing limits, empty, expired, or non-rate windows", () => {
    expect(hasLiveUsageWindows(undefined, now, "claude-opus-5-5")).toBe(false);
    expect(hasLiveUsageWindows(provider({}), now, "claude-opus-5-5")).toBe(false);
    expect(
      hasLiveUsageWindows(
        provider({ usageLimits: { checkedAt, windows: [] } }),
        now,
        "claude-opus-5-5",
      ),
    ).toBe(false);
    expect(
      hasLiveUsageWindows(
        provider({
          driver: ProviderDriverKind.make("claudeAgent"),
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 20,
                resetsAt: "2026-09-03T11:59:00.000Z",
              },
              {
                id: "monthly_spend",
                kind: "monthly",
                label: "Spend",
                usedPercent: 10,
                resetsAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          },
        }),
        now,
        "claude-opus-5-5",
      ),
    ).toBe(false);
    expect(
      hasLiveUsageWindows(
        provider({
          driver: ProviderDriverKind.make("antigravity"),
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "unclassified_meter",
                kind: "other",
                label: "Unknown",
                usedPercent: 10,
                resetsAt: "2026-09-03T14:00:00.000Z",
              },
            ],
          },
        }),
        now,
        "gemini-4-neon",
      ),
    ).toBe(false);
  });

  it("respects model scope when model is provided and matches any live window when omitted", () => {
    const fableOnly = provider({
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Fable",
            usedPercent: 30,
            resetsAt: "2026-09-08T12:00:00.000Z",
          },
        ],
      },
    });
    expect(hasLiveUsageWindows(fableOnly, now)).toBe(true);
    expect(hasLiveUsageWindows(fableOnly, now, "claude-fable-5-1")).toBe(true);
    expect(hasLiveUsageWindows(fableOnly, now, "claude-opus-5-5")).toBe(false);
  });
});

describe("planCapacityExpiresBeforeApiCredit", () => {
  const checkedAt = "2026-09-03T11:55:00.000Z";
  const claude = ProviderDriverKind.make("claudeAgent");
  const planAt = (
    instanceId: string,
    usedPercent: number,
    resetsAt: string,
    overrides: Partial<ServerProvider> = {},
  ) =>
    provider({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: claude,
      usageLimits: {
        checkedAt,
        usageAllowed: usedPercent < 100,
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent, resetsAt }],
      },
      ...overrides,
    });

  it("blocks checks while an enabled available plan with room expires at or before cycleEnd", () => {
    const cycleEnd = Date.parse("2026-09-12T00:00:00.000Z");
    const earlierPlan = planAt("claude_a", 10, "2026-09-10T00:00:00.000Z");
    const laterPlan = planAt("claude_b", 10, "2026-09-15T00:00:00.000Z");
    const exhaustedPlan = planAt("claude_c", 100, "2026-09-08T00:00:00.000Z");
    const disabledPlan = planAt("claude_d", 10, "2026-09-08T00:00:00.000Z", { enabled: false });
    const unavailablePlan = planAt("claude_e", 10, "2026-09-08T00:00:00.000Z", {
      availability: "unavailable",
    });

    expect(planCapacityExpiresBeforeApiCredit([earlierPlan], claude, cycleEnd, now)).toBe(true);
    expect(
      planCapacityExpiresBeforeApiCredit(
        [laterPlan, exhaustedPlan, disabledPlan, unavailablePlan],
        claude,
        cycleEnd,
        now,
      ),
    ).toBe(false);
  });
});

describe("usageLimitTone", () => {
  it("reads every surface's quota warning from one threshold", () => {
    expect([100, 26, 25, 21, 20, 11, 10, 0].map(usageLimitTone)).toEqual([
      null,
      null,
      "warning",
      "warning",
      "warning",
      "warning",
      "error",
      "error",
    ]);
  });

  it("is the only quota threshold any web or mobile renderer applies", () => {
    const repo = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../..",
    );
    const renderers: string[] = [];
    const ownThresholds: string[] = [];
    for (const root of ["apps/web/src", "apps/mobile/src"]) {
      for (const entry of NodeFS.readdirSync(NodePath.join(repo, root), { recursive: true })) {
        const file = `${root}/${String(entry).split(NodePath.sep).join("/")}`;
        if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
        const source = NodeFS.readFileSync(NodePath.join(repo, file), "utf8");
        // Components handed a percentage through props count as well as those that import it.
        if (
          !/from "(?:@t3tools\/shared\/usageLimits|\.\/subscriptionUsageSnapshot)"|\b(?:remaining|used)Percent\b/.test(
            source,
          )
        ) {
          continue;
        }
        if (/\busageLimitTone\(|\.tone === "error"/.test(source)) renderers.push(file);
        // A remaining share compared with its own percentage drifts from the shared threshold.
        if (/\b(?:remaining\w*|left|percent)\s*[<>]=?\s*[1-9]\d?\b(?!\.)/.test(source))
          ownThresholds.push(file);
      }
    }
    expect(ownThresholds).toEqual([]);
    expect(renderers).toEqual(
      expect.arrayContaining([
        "apps/mobile/src/features/usage/ApiCredits.tsx",
        "apps/mobile/src/features/usage/UsageLimitsSection.tsx",
        "apps/mobile/src/widgets/SubscriptionUsage.android.tsx",
        "apps/mobile/src/widgets/SubscriptionUsage.tsx",
        "apps/mobile/src/widgets/subscriptionUsageSnapshot.ts",
        "apps/web/src/components/chat/ThreadDetailsUsage.tsx",
        "apps/web/src/components/usage/ApiCredits.tsx",
        "apps/web/src/components/usage/UsageLimitsGlance.tsx",
        "apps/web/src/components/usage/UsageLimitsPooled.tsx",
      ]),
    );
  });
});
