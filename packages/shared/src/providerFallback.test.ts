import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  type ProviderFallbackPolicy,
} from "@t3tools/contracts/settings";

import {
  effectiveProviderFallbackPolicy,
  evaluateFallbackPlan,
  hasFreshQuotaRecovery,
  modelQuotaStatus,
} from "./providerFallback.ts";

const NOW = Date.parse("2026-12-26T20:00:00.000Z");
const FUTURE_RESET = "2026-12-26T23:00:00.000Z";
const CHECKED_AT = "2026-12-26T19:59:00.000Z";

function makeProvider(
  instanceId: string,
  driver: string,
  usedPercent: number | null,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    displayName: instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    slashCommands: [],
    skills: [],
    checkedAt: CHECKED_AT,
    ...(usedPercent === null
      ? {}
      : {
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: driver === "claudeAgent" ? "five_hour" : "primary",
                kind: "session",
                label: "5h",
                usedPercent,
                resetsAt: FUTURE_RESET,
              },
            ],
          },
        }),
    ...overrides,
  } as ServerProvider;
}

describe("providerFallback", () => {
  it("resolves device overrides before service defaults", () => {
    const globalPolicy: ProviderFallbackPolicy = {
      ...DEFAULT_PROVIDER_FALLBACK_POLICY,
      enabled: true,
      switchBelowPercent: 5,
    };
    const devicePolicy: ProviderFallbackPolicy = {
      ...DEFAULT_PROVIDER_FALLBACK_POLICY,
      enabled: false,
      switchBelowPercent: 10,
    };
    const settings = {
      providerFallback: globalPolicy,
      providerFallbackByDevice: { "dev-1": devicePolicy },
    };
    expect(effectiveProviderFallbackPolicy(settings, null)).toEqual(globalPolicy);
    expect(effectiveProviderFallbackPolicy(settings, "other")).toEqual(globalPolicy);
    expect(effectiveProviderFallbackPolicy(settings, "dev-1")).toEqual(devicePolicy);
  });

  it("keeps the current provider while healthy and switches below threshold to highest-ranked eligible model", () => {
    const codex = makeProvider("codex", "codex", 96); // 4% remaining (< 5%)
    const claude = makeProvider("claude", "claudeAgent", 90); // 10% remaining (< 15% min target)
    const antigravity = makeProvider("antigravity", "antigravity", 20); // 80% remaining

    const policy: ProviderFallbackPolicy = {
      enabled: true,
      order: [
        { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
        { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" },
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      ],
      switchBelowPercent: 5,
      minimumTargetPercent: 15,
      autoRedeem: true,
      includeMainThreads: false,
    };

    const plan = evaluateFallbackPlan({
      policy,
      providers: [codex, claude, antigravity],
      currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      now: NOW,
    });
    expect(plan.shouldSwitch).toBe(true);
    expect(plan.trigger).toBe("low_quota");
    expect(plan.selected).toEqual({
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    });

    // When healthy (20% remaining >= 5%), keeps current provider.
    const healthyCodex = makeProvider("codex", "codex", 80);
    const healthyPlan = evaluateFallbackPlan({
      policy,
      providers: [healthyCodex, claude, antigravity],
      currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      now: NOW,
    });
    expect(healthyPlan.shouldSwitch).toBe(false);
    expect(healthyPlan.selected).toBeNull();
  });

  it("returns to a higher-priority provider when the current lower-priority provider drops low", () => {
    const claude = makeProvider("claude", "claudeAgent", 30); // 70% remaining
    const codex = makeProvider("codex", "codex", 97); // 3% remaining
    const policy: ProviderFallbackPolicy = {
      enabled: true,
      order: [
        { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
        { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      ],
      switchBelowPercent: 5,
      minimumTargetPercent: 20,
      autoRedeem: true,
      includeMainThreads: false,
    };
    const plan = evaluateFallbackPlan({
      policy,
      providers: [claude, codex],
      currentSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      now: NOW,
    });
    expect(plan.shouldSwitch).toBe(true);
    expect(plan.selected).toEqual({
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    });
  });

  it("detects fresh quota recovery only when checked after the failure and above minimum remaining", () => {
    const provider = makeProvider("codex", "codex", 40); // 60% remaining, checkedAt 19:59
    const quota = modelQuotaStatus(provider, "gpt-5", NOW);
    expect(hasFreshQuotaRecovery(quota, "2026-12-26T19:50:00.000Z", 50)).toBe(true);
    expect(hasFreshQuotaRecovery(quota, "2026-12-26T19:50:00.000Z", 70)).toBe(false);
    expect(hasFreshQuotaRecovery(quota, "2026-12-26T20:00:00.000Z", 10)).toBe(false);
  });

  it("treats probeFailed usageLimits as unreliable and exposes offered reset credits", () => {
    const provider = makeProvider("claude", "claudeAgent", 100, {
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: FUTURE_RESET,
          },
        ],
        resetCredits: {
          availableCount: 1,
          nextCreditId: "weekly-reset",
        },
      },
    });
    const quota = modelQuotaStatus(provider, "claude-sonnet-4-6", NOW);
    expect(quota.exhausted).toBe(true);
    expect(quota.resetCreditsAvailable).toBe(1);
    expect(quota.resetCreditInput).toEqual({
      instanceId: ProviderInstanceId.make("claude"),
      creditId: "weekly-reset",
    });

    const unreadable = makeProvider("claude", "claudeAgent", 100, {
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const unreadableQuota = modelQuotaStatus(unreadable, "claude-sonnet-4-6", NOW);
    expect(unreadableQuota.reliable).toBe(false);
    expect(unreadableQuota.remainingPercent).toBeNull();
  });
});
