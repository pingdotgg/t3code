import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageQuotaHistory } from "@t3tools/contracts/usage";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { EnvironmentQuotaHistoryStatus } from "~/state/usage";
import { UsageLimitsPooled } from "~/components/usage/UsageLimitsPooled";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";

const NOW_MS = Date.parse("2026-08-15T12:00:00.000Z");

function makeClaudeProvider(options: {
  readonly instanceId: string;
  readonly email: string;
  readonly displayName: string;
  readonly sessionUsedPercent: number;
  readonly weeklyUsedPercent: number;
  readonly resetsAt5h?: string | undefined;
  readonly duration5h?: number | undefined;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(options.instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: options.displayName,
    enabled: true,
    installed: true,
    version: "2.1.0",
    status: "ready",
    auth: { status: "authenticated", email: options.email },
    checkedAt: new Date(NOW_MS).toISOString(),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: new Date(NOW_MS).toISOString(),
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5h Session",
          usedPercent: options.sessionUsedPercent,
          ...(options.duration5h !== undefined ? { windowDurationMins: options.duration5h } : {}),
          ...(options.resetsAt5h !== undefined ? { resetsAt: options.resetsAt5h } : {}),
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: options.weeklyUsedPercent,
          windowDurationMins: 10_080,
          resetsAt: "2026-08-20T00:00:00.000Z",
        },
      ],
    },
  };
}

function makeCodexProvider(options: {
  readonly instanceId: string;
  readonly email: string;
  readonly displayName: string;
  readonly sessionUsedPercent: number;
  readonly weeklyUsedPercent?: number | undefined;
}): ServerProvider {
  const windows = [
    {
      id: "primary",
      kind: "session" as const,
      label: "5h Session",
      usedPercent: options.sessionUsedPercent,
      windowDurationMins: 300,
      resetsAt: "2026-08-15T15:00:00.000Z",
    },
    ...(options.weeklyUsedPercent === undefined
      ? []
      : [
          {
            id: "secondary",
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: options.weeklyUsedPercent,
            windowDurationMins: 10_080,
            resetsAt: "2026-08-20T00:00:00.000Z",
          },
        ]),
  ];
  return {
    instanceId: ProviderInstanceId.make(options.instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName: options.displayName,
    enabled: true,
    installed: true,
    version: "0.50.0",
    status: "ready",
    auth: { status: "authenticated", email: options.email },
    checkedAt: new Date(NOW_MS).toISOString(),
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: new Date(NOW_MS).toISOString(),
      windows,
    },
  };
}

function makeCodexHistory(options: {
  readonly codexId: ProviderInstanceId;
  readonly plan: string;
  readonly sessionUsedPercent: number;
  readonly weeklyUsedPercent?: number | undefined;
}): UsageQuotaHistory {
  const windows: Array<NonNullable<UsageQuotaHistory["windowEfficiencies"]>[number]> = [
    {
      sourceKind: "provider",
      scopeTargetKey: `provider:${options.codexId}`,
      accountScopeKey: "epoch-codex",
      driver: ProviderDriverKind.make("codex"),
      windowId: "primary",
      windowKind: "session",
      windowLabel: "5h Session",
      resetsAt: "2026-08-15T15:00:00.000Z",
      windowDurationMins: 300,
      plan: options.plan,
      usedPercent: options.sessionUsedPercent,
      tokenEfficiency: {
        kind: "estimate",
        tokensPerPercent: 1_800_000,
        tokens: 90_000_000,
        percentUsed: options.sessionUsedPercent,
        windowStart: "2026-08-15T10:00:00.000Z",
        windowEnd: "2026-08-15T12:00:00.000Z",
        costUsd: 85.2,
        costUsdPerPercent: 1.42,
        costPartial: true,
      },
    },
  ];
  if (options.weeklyUsedPercent !== undefined) {
    windows.push({
      sourceKind: "provider",
      scopeTargetKey: `provider:${options.codexId}`,
      accountScopeKey: "epoch-codex",
      driver: ProviderDriverKind.make("codex"),
      windowId: "secondary",
      windowKind: "weekly",
      windowLabel: "Weekly",
      resetsAt: "2026-08-20T00:00:00.000Z",
      windowDurationMins: 10_080,
      plan: options.plan,
      usedPercent: options.weeklyUsedPercent,
      tokenEfficiency: {
        kind: "estimate",
        tokensPerPercent: 2_400_000,
        tokens: 120_000_000,
        percentUsed: options.weeklyUsedPercent,
        windowStart: "2026-08-13T00:00:00.000Z",
        windowEnd: "2026-08-15T12:00:00.000Z",
        costUsd: 85.2,
        costUsdPerPercent: 1.42,
      },
    });
  }
  return {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [],
    windowEfficiencies: windows,
    cycles: [],
    snapshots: [],
  };
}

function makeHistoryStatus(
  environmentId: EnvironmentId,
  label: string,
  history: UsageQuotaHistory | null,
  isPending = false,
): EnvironmentQuotaHistoryStatus {
  return {
    environmentId,
    label,
    canReadDiagnostics: true,
    isPending,
    isConnected: true,
    error: null,
    history,
  };
}

it("renders Estimated M/K tokens per 1%, explanatory tooltip, and completed cycle efficiency in Cycle history", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-desk");
  const claudeId = ProviderInstanceId.make("claude-main");
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeClaudeProvider({
              instanceId: "claude-main",
              email: "user@example.com",
              displayName: "Claude",
              sessionUsedPercent: 50,
              weeklyUsedPercent: 30,
              resetsAt5h: "2026-08-15T15:00:00.000Z",
              duration5h: 300,
            }),
          ],
        },
      },
    ],
  ]);
  const history: UsageQuotaHistory = {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        driver: ProviderDriverKind.make("claudeAgent"),
        epochId: "epoch-1",
        identityFingerprint: null,
        lastAuthStatus: "authenticated",
        trackingSince: "2026-08-01T00:00:00.000Z",
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        capacityStatus: "unavailable",
      },
    ],
    windowEfficiencies: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        usedPercent: 50,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_800_000,
          tokens: 90_000_000,
          percentUsed: 50,
          windowStart: "2026-08-15T10:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
        },
      },
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "weekly",
        windowKind: "weekly",
        windowLabel: "Weekly",
        resetsAt: "2026-08-20T00:00:00.000Z",
        windowDurationMins: 10_080,
        usedPercent: 30,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 45_200,
          tokens: 1_356_000,
          percentUsed: 30,
          windowStart: "2026-08-13T00:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
        },
      },
    ],
    cycles: [
      {
        id: 3,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T10:00:00.000Z",
        closedAt: null,
        peakUsedPercent: 50,
        lastUsedPercent: 50,
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        sampleCount: 3,
        completeness: "complete",
        msBeforeReset: 3 * 3_600_000 + 5 * 60_000,
        observationBadgeKind: "lastObserved",
        observationLabel: "Last observed: 50% (5m ago)",
        capacityStatus: "unavailable",
      },
      {
        id: 2,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T10:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T05:00:00.000Z",
        closedAt: "2026-08-15T10:00:00.000Z",
        peakUsedPercent: 50,
        lastUsedPercent: 50,
        lastObservedAt: "2026-08-15T09:50:00.000Z",
        sampleCount: 4,
        completeness: "complete",
        msBeforeReset: 10 * 60_000,
        observationBadgeKind: "atReset",
        observationLabel: "At reset",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_200_000,
          tokens: 60_000_000,
          percentUsed: 50,
          windowStart: "2026-08-15T05:00:00.000Z",
          windowEnd: "2026-08-15T10:00:00.000Z",
        },
      },
      {
        id: 1,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T05:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T00:00:00.000Z",
        closedAt: "2026-08-15T05:00:00.000Z",
        peakUsedPercent: 25,
        lastUsedPercent: 25,
        lastObservedAt: "2026-08-15T04:40:00.000Z",
        sampleCount: 1,
        completeness: "partial",
        msBeforeReset: 20 * 60_000,
        observationBadgeKind: "lastObserved",
        observationLabel: "Last observed: 25% (20m before reset)",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "unavailable",
          reason: "incomplete_history",
        },
      },
    ],
    snapshots: [],
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={new Map([[envId, makeHistoryStatus(envId, "Desk", history)]])}
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("~45.2K tokens / 1%")).toBeVisible();
  expect(screen.getByText("Estimated", { exact: true }).elements()).toHaveLength(2);
  expect(
    screen.container.querySelectorAll('[data-slot="quota-efficiency-readout"] svg').length,
  ).toBeGreaterThanOrEqual(4);

  // Tooltip explains provenance and explicitly excludes capacity inference.
  await screen.getByRole("button", { name: "How this estimate is calculated" }).first().click();
  await expect
    .element(
      page.getByText(
        "Tokens recorded by T3 in this window divided by the quota percentage used. Excludes usage outside T3; not a measured quota capacity.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText("Recorded in window: 90M across 50% used")).toBeVisible();

  // Expand 5h Cycle history: completed cycles render efficiency (estimate + incomplete unavailable).
  await screen
    .getByRole("button", { name: /Cycle history/ })
    .first()
    .click();
  await expect.element(screen.getByText("~1.2M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("Incomplete cycle history")).toBeVisible();
  await expect.element(screen.getByText("Capacity: Unavailable")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("renders deliberate loading and Unavailable states without 0 or Infinity, and keeps pooled accounts isolated", async () => {
  await page.viewport(720, 800);
  const envId = EnvironmentId.make("env-desk");
  const aliceId = ProviderInstanceId.make("claude-alice");
  const bobId = ProviderInstanceId.make("claude-bob");
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeClaudeProvider({
              instanceId: "claude-alice",
              email: "alice@work.test",
              displayName: "Claude Work",
              sessionUsedPercent: 0.4,
              weeklyUsedPercent: 40,
              resetsAt5h: "2026-08-15T15:00:00.000Z",
              duration5h: 300,
            }),
            makeClaudeProvider({
              instanceId: "claude-bob",
              email: "bob@personal.test",
              displayName: "Claude Personal",
              sessionUsedPercent: 18,
              weeklyUsedPercent: 20,
            }),
          ],
        },
      },
    ],
  ]);

  const ui = (status: EnvironmentQuotaHistoryStatus) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={new Map([[envId, status]])}
      />
    </RegistryContext.Provider>
  );

  // Loading state first.
  await using screen = await render(ui(makeHistoryStatus(envId, "Desk", null, true)));
  expect(screen.getByText("Calculating token rate…").elements().length).toBeGreaterThanOrEqual(2);
  expect(
    screen.container.querySelectorAll('[data-slot="quota-efficiency-loading"]').length,
  ).toBeGreaterThanOrEqual(2);

  // Unavailable and multi-account isolated states.
  await screen.rerender(
    ui(
      makeHistoryStatus(envId, "Desk", {
        trackingSince: "2026-08-01T00:00:00.000Z",
        capacityStatus: "unavailable",
        generatedAt: new Date(NOW_MS).toISOString(),
        scopes: [],
        windowEfficiencies: [
          {
            sourceKind: "provider",
            scopeTargetKey: `provider:${aliceId}`,
            accountScopeKey: "epoch-a",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "session",
            windowKind: "session",
            windowLabel: "5h Session",
            resetsAt: "2026-08-15T15:00:00.000Z",
            windowDurationMins: 300,
            usedPercent: 0.4,
            tokenEfficiency: { kind: "unavailable", reason: "below_min_percent" },
          },
          {
            sourceKind: "provider",
            scopeTargetKey: `provider:${bobId}`,
            accountScopeKey: "epoch-b",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "session",
            windowKind: "session",
            windowLabel: "5h Session",
            resetsAt: null,
            windowDurationMins: null,
            usedPercent: 18,
            tokenEfficiency: { kind: "unavailable", reason: "window_unknown" },
          },
          {
            sourceKind: "provider",
            scopeTargetKey: `provider:${aliceId}`,
            accountScopeKey: "epoch-a",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "weekly",
            windowKind: "weekly",
            windowLabel: "Weekly",
            resetsAt: "2026-08-20T00:00:00.000Z",
            windowDurationMins: 10_080,
            usedPercent: 40,
            tokenEfficiency: {
              kind: "estimate",
              tokensPerPercent: 2_400_000,
              tokens: 96_000_000,
              percentUsed: 40,
              windowStart: "2026-08-13T00:00:00.000Z",
              windowEnd: "2026-08-15T12:00:00.000Z",
            },
          },
          {
            sourceKind: "provider",
            scopeTargetKey: `provider:${bobId}`,
            accountScopeKey: "epoch-b",
            driver: ProviderDriverKind.make("claudeAgent"),
            windowId: "weekly",
            windowKind: "weekly",
            windowLabel: "Weekly",
            resetsAt: "2026-08-20T00:00:00.000Z",
            windowDurationMins: 10_080,
            usedPercent: 20,
            tokenEfficiency: { kind: "unavailable", reason: "usage_outside_t3" },
          },
        ],
        cycles: [],
        snapshots: [],
      }),
    ),
  );

  await expect.element(screen.getByText("Less than 1% used (too noisy)")).toBeVisible();
  await expect.element(screen.getByText("Window boundaries unknown")).toBeVisible();
  await expect.element(screen.getByText("~2.4M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("Usage outside T3 likely")).toBeVisible();
  expect(screen.getByText("Unavailable", { exact: true }).elements()).toHaveLength(3);
  expect(screen.getByText("alice@work.test").elements().length).toBeGreaterThanOrEqual(2);
  expect(screen.getByText("bob@personal.test").elements().length).toBeGreaterThanOrEqual(2);
  expect(screen.container.textContent).not.toMatch(/0M tokens|0K tokens|Infinity|NaN|\u2014/);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

it("renders open-cycle So far estimate, card + cycle comparisons, comparison tooltip, and completed-cycle sparkline", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-desk");
  const claudeId = ProviderInstanceId.make("claude-main");
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeClaudeProvider({
              instanceId: "claude-main",
              email: "user@example.com",
              displayName: "Claude",
              sessionUsedPercent: 50,
              weeklyUsedPercent: 20,
              resetsAt5h: "2026-08-15T15:00:00.000Z",
              duration5h: 300,
            }),
          ],
        },
      },
    ],
  ]);
  const history: UsageQuotaHistory = {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        driver: ProviderDriverKind.make("claudeAgent"),
        epochId: "epoch-1",
        identityFingerprint: null,
        lastAuthStatus: "authenticated",
        trackingSince: "2026-08-01T00:00:00.000Z",
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        capacityStatus: "unavailable",
      },
    ],
    windowEfficiencies: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        usedPercent: 50,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_800_000,
          tokens: 90_000_000,
          percentUsed: 50,
          windowStart: "2026-08-15T10:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
        },
      },
    ],
    cycles: [
      {
        id: 3,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T10:00:00.000Z",
        closedAt: null,
        peakUsedPercent: 50,
        lastUsedPercent: 50,
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        sampleCount: 3,
        completeness: "partial",
        msBeforeReset: 3 * 3_600_000,
        observationBadgeKind: "lastObserved",
        observationLabel: "Last observed: 50% (5m ago)",
        capacityStatus: "unavailable",
      },
      {
        id: 2,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T10:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T05:00:00.000Z",
        closedAt: "2026-08-15T10:00:00.000Z",
        peakUsedPercent: 50,
        lastUsedPercent: 50,
        lastObservedAt: "2026-08-15T09:50:00.000Z",
        sampleCount: 4,
        completeness: "complete",
        msBeforeReset: 10 * 60_000,
        observationBadgeKind: "atReset",
        observationLabel: "At reset",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_200_000,
          tokens: 60_000_000,
          percentUsed: 50,
          windowStart: "2026-08-15T05:00:00.000Z",
          windowEnd: "2026-08-15T10:00:00.000Z",
        },
      },
      {
        id: 1,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T05:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T00:00:00.000Z",
        closedAt: "2026-08-15T05:00:00.000Z",
        peakUsedPercent: 40,
        lastUsedPercent: 40,
        lastObservedAt: "2026-08-15T04:50:00.000Z",
        sampleCount: 4,
        completeness: "complete",
        msBeforeReset: 10 * 60_000,
        observationBadgeKind: "atReset",
        observationLabel: "At reset",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 900_000,
          tokens: 36_000_000,
          percentUsed: 40,
          windowStart: "2026-08-15T00:00:00.000Z",
          windowEnd: "2026-08-15T05:00:00.000Z",
        },
      },
    ],
    snapshots: [],
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={new Map([[envId, makeHistoryStatus(envId, "Desk", history)]])}
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~1.8M tokens / 1%").first()).toBeVisible();
  await expect.element(screen.getByText("So far").first()).toBeVisible();
  await expect.element(screen.getByText("+0.6M tokens / 1%").first()).toBeVisible();
  await expect.element(screen.getByText("(+50%)").first()).toBeVisible();
  await expect.element(screen.getByText("So far vs previous full cycle").first()).toBeVisible();

  await screen.getByRole("button", { name: "About this efficiency comparison" }).first().click();
  await expect
    .element(
      page.getByText(
        "Change in tokens recorded by T3 per quota percent compared to the previous cycle. It may reflect changes in usage mix or outside-T3 usage and is not proof the provider changed capacity.",
      ),
    )
    .toBeVisible();

  await screen
    .getByRole("button", { name: /Cycle history/ })
    .first()
    .click();

  await expect.element(screen.getByText("Completed cycle trend")).toBeVisible();
  expect(
    screen.container.querySelectorAll('[data-slot="cycle-efficiency-sparkline"] polyline').length,
  ).toBe(1);
  await expect.element(screen.getByText("+0.3M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("(+33.3%)")).toBeVisible();
  await expect.element(screen.getByText("No previous cycle to compare")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Incomplete cycle history");
  expect(screen.container.textContent).not.toMatch(/Infinity|NaN|\u2014/);
});

it("keeps completeness badge and estimate reason consistent and suppresses bogus pp/efficiency deltas against 0% baselines", async () => {
  await page.viewport(720, 800);
  const envId = EnvironmentId.make("env-desk");
  const claudeId = ProviderInstanceId.make("claude-main");
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeClaudeProvider({
              instanceId: "claude-main",
              email: "user@example.com",
              displayName: "Claude",
              sessionUsedPercent: 5.3,
              weeklyUsedPercent: 20,
              resetsAt5h: "2026-08-15T15:00:00.000Z",
              duration5h: 300,
            }),
          ],
        },
      },
    ],
  ]);
  const history: UsageQuotaHistory = {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        driver: ProviderDriverKind.make("claudeAgent"),
        epochId: "epoch-1",
        identityFingerprint: null,
        lastAuthStatus: "authenticated",
        trackingSince: "2026-08-01T00:00:00.000Z",
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        capacityStatus: "unavailable",
      },
    ],
    windowEfficiencies: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        usedPercent: 5.3,
        tokenEfficiency: {
          kind: "unavailable",
          reason: "incomplete_history",
        },
      },
    ],
    cycles: [
      {
        id: 3,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T10:00:00.000Z",
        closedAt: null,
        peakUsedPercent: 5.3,
        lastUsedPercent: 5.3,
        lastObservedAt: "2026-08-15T11:55:00.000Z",
        sampleCount: 3,
        completeness: "complete",
        msBeforeReset: 3 * 3_600_000,
        observationBadgeKind: "lastObserved",
        observationLabel: "Last observed: 5.3% (5m ago)",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_000_000,
          tokens: 5_300_000,
          percentUsed: 5.3,
          windowStart: "2026-08-15T10:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
        },
      },
      {
        id: 2,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T10:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T05:00:00.000Z",
        closedAt: "2026-08-15T10:00:00.000Z",
        peakUsedPercent: 0,
        lastUsedPercent: 0,
        lastObservedAt: "2026-08-15T09:50:00.000Z",
        sampleCount: 2,
        completeness: "complete",
        msBeforeReset: 10 * 60_000,
        observationBadgeKind: "atReset",
        observationLabel: "At reset",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "unavailable",
          reason: "below_min_percent",
        },
      },
      {
        id: 1,
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-1",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T05:00:00.000Z",
        windowDurationMins: 300,
        startedAt: "2026-08-15T00:00:00.000Z",
        closedAt: "2026-08-15T05:00:00.000Z",
        peakUsedPercent: 18,
        lastUsedPercent: 18,
        lastObservedAt: "2026-08-15T04:50:00.000Z",
        sampleCount: 4,
        completeness: "complete",
        msBeforeReset: 10 * 60_000,
        observationBadgeKind: "atReset",
        observationLabel: "At reset",
        capacityStatus: "unavailable",
        tokenEfficiency: {
          kind: "unavailable",
          reason: "incomplete_history",
        },
      },
    ],
    snapshots: [],
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={new Map([[envId, makeHistoryStatus(envId, "Desk", history)]])}
      />
    </RegistryContext.Provider>,
  );

  await screen
    .getByRole("button", { name: /Cycle history/ })
    .first()
    .click();

  await expect.element(screen.getByText("~1M tokens / 1%")).toBeVisible();
  await expect
    .element(screen.getByText("Not comparable: Less than 1% used (too noisy)"))
    .toBeVisible();
  await expect.element(screen.getByText("Partial")).toBeVisible();
  expect(screen.container.textContent).not.toMatch(/\+5\.3\s*pp/);
  expect(screen.container.textContent).not.toMatch(/Infinity|NaN|\u2014/);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
});

function makeCostHistory(envId: EnvironmentId, claudeId: ProviderInstanceId): UsageQuotaHistory {
  return {
    trackingSince: "2026-08-01T00:00:00.000Z",
    capacityStatus: "unavailable",
    generatedAt: new Date(NOW_MS).toISOString(),
    scopes: [],
    windowEfficiencies: [
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-cost",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "session",
        windowKind: "session",
        windowLabel: "5h Session",
        resetsAt: "2026-08-15T15:00:00.000Z",
        windowDurationMins: 300,
        usedPercent: 50,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 1_800_000,
          tokens: 90_000_000,
          percentUsed: 50,
          windowStart: "2026-08-15T10:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
          costUsd: 85.2,
          costUsdPerPercent: 1.42,
          costPartial: true,
        },
      },
      {
        sourceKind: "provider",
        scopeTargetKey: `provider:${claudeId}`,
        accountScopeKey: "epoch-cost",
        driver: ProviderDriverKind.make("claudeAgent"),
        windowId: "weekly",
        windowKind: "weekly",
        windowLabel: "Weekly",
        resetsAt: "2026-08-20T00:00:00.000Z",
        windowDurationMins: 10_080,
        usedPercent: 40,
        tokenEfficiency: {
          kind: "estimate",
          tokensPerPercent: 2_400_000,
          tokens: 96_000_000,
          percentUsed: 40,
          windowStart: "2026-08-13T00:00:00.000Z",
          windowEnd: "2026-08-15T12:00:00.000Z",
        },
      },
    ],
    cycles: [],
    snapshots: [],
  };
}

function costScreen(envId: EnvironmentId, claudeId: ProviderInstanceId) {
  return new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeClaudeProvider({
              instanceId: claudeId,
              email: "cost@example.com",
              displayName: "Claude",
              sessionUsedPercent: 50,
              weeklyUsedPercent: 40,
              resetsAt5h: "2026-08-15T15:00:00.000Z",
              duration5h: 300,
            }),
          ],
        },
      },
    ],
  ]);
}

it("renders USD and IDR cost beside the token estimate, spent amount and rate in the popover, and never fabricates $0 for unpriced windows", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-cost");
  const claudeId = ProviderInstanceId.make("claude-cost");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const presentations = costScreen(envId, claudeId);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={
          new Map([[envId, makeHistoryStatus(envId, "Desk", makeCostHistory(envId, claudeId))]])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("~2.4M tokens / 1%")).toBeVisible();
  // No plan and a 5h burst window: never fabricate a subscription price inline.
  expect(screen.container.textContent).not.toContain("(Rp");

  await screen.getByRole("button", { name: "How this estimate is calculated" }).first().click();
  await expect
    .element(
      page.getByText("Set a monthly subscription price in Settings to see subscription cost."),
    )
    .toBeVisible();
  await expect
    .element(page.getByText(/API value in window: \$85\.20 \(Rp 1\.61M\) · \$1 = Rp 18,900/))
    .toBeVisible();
  await expect
    .element(
      page.getByText("Some usage in this window is unpriced, so the cost shown is a lower bound."),
    )
    .toBeVisible();
});

it("reads tokens per 100% of the window at a custom USD to IDR rate and prorates the override", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-cost-scale");
  const claudeId = ProviderInstanceId.make("claude-cost-scale");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageQuotaEfficiencyScale: "per_100_percent",
    usageUsdToIdrRate: 17_000,
    usageSubscriptionPricesUsd: { claude: 200 },
  });
  const presentations = costScreen(envId, claudeId);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={
          new Map([[envId, makeHistoryStatus(envId, "Desk", makeCostHistory(envId, claudeId))]])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~180M tokens / 100%")).toBeVisible();
  await expect.element(screen.getByText("~240M tokens / 100%")).toBeVisible();
  // $200/mo override prorated to a weekly window: $50 for 100% of the window.
  await expect.element(screen.getByText("· ~$50.00 (Rp 850K)")).toBeVisible();

  await screen.getByRole("button", { name: "How this estimate is calculated" }).first().click();
  await expect.element(page.getByText(/\$1 = Rp 17,000/)).toBeVisible();
});

it("prorates an auto-detected weekly subscription beside the estimate and keeps API value for ROI", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-sub");
  const codexId = ProviderInstanceId.make("codex-sub");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeCodexProvider({
              instanceId: "codex-sub",
              email: "sub@example.com",
              displayName: "Codex",
              sessionUsedPercent: 50,
              weeklyUsedPercent: 50,
            }),
          ],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={
          new Map([
            [
              envId,
              makeHistoryStatus(
                envId,
                "Desk",
                makeCodexHistory({
                  codexId,
                  plan: "Pro",
                  sessionUsedPercent: 50,
                  weeklyUsedPercent: 50,
                }),
              ),
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
  await expect.element(screen.getByText("~2.4M tokens / 1%")).toBeVisible();
  // Pro auto-detects $200/mo, prorated to $50/wk: $0.50 per 1%.
  await expect.element(screen.getByText("· ~$0.50 (Rp 9.45K)")).toBeVisible();

  await screen.getByRole("button", { name: "How this estimate is calculated" }).nth(1).click();
  await expect.element(page.getByText("Subscription spent: $25.00 (Rp 473K)")).toBeVisible();
  await expect.element(page.getByText("$200.00/mo ÷ 4 · auto (Pro)")).toBeVisible();
  await expect
    .element(page.getByText(/API value in window: \$85\.20 \(Rp 1\.61M\) · \$1 = Rp 18,900/))
    .toBeVisible();
});

it("omits inline subscription cost for a 5h burst window and explains the burst cap", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-burst");
  const codexId = ProviderInstanceId.make("codex-burst");
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeCodexProvider({
              instanceId: "codex-burst",
              email: "burst@example.com",
              displayName: "Codex",
              sessionUsedPercent: 50,
            }),
          ],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={
          new Map([
            [
              envId,
              makeHistoryStatus(
                envId,
                "Desk",
                makeCodexHistory({ codexId, plan: "Pro", sessionUsedPercent: 50 }),
              ),
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("~1.8M tokens / 1%")).toBeVisible();
  expect(screen.container.textContent).not.toContain("(Rp");
  expect(screen.container.textContent).not.toContain("$0.00");

  await screen.getByRole("button", { name: "How this estimate is calculated" }).first().click();
  await expect
    .element(page.getByText("5h window is a burst cap within your subscription."))
    .toBeVisible();
  await expect
    .element(
      page.getByText("Set a monthly subscription price in Settings to see subscription cost."),
    )
    .not.toBeInTheDocument();
});

it("lets a provider price override the auto-detected plan price", async () => {
  await page.viewport(1280, 800);
  const envId = EnvironmentId.make("env-override");
  const codexId = ProviderInstanceId.make("codex-override");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    usageSubscriptionPricesUsd: { codex: 100 },
  });
  const presentations = new Map([
    [
      envId,
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [
            makeCodexProvider({
              instanceId: "codex-override",
              email: "override@example.com",
              displayName: "Codex",
              sessionUsedPercent: 10,
              weeklyUsedPercent: 50,
            }),
          ],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        presentations={presentations}
        now={NOW_MS}
        quotaHistoryByEnvironment={
          new Map([
            [
              envId,
              makeHistoryStatus(
                envId,
                "Desk",
                makeCodexHistory({
                  codexId,
                  plan: "Pro",
                  sessionUsedPercent: 10,
                  weeklyUsedPercent: 50,
                }),
              ),
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  // $100 override beats the auto-detected $200 Pro price: $25/wk, $0.25 per 1%.
  await expect.element(screen.getByText("· ~$0.25 (Rp 4.73K)")).toBeVisible();

  await screen.getByRole("button", { name: "How this estimate is calculated" }).nth(1).click();
  await expect.element(page.getByText("$100.00/mo ÷ 4 · custom")).toBeVisible();
  await expect.element(page.getByText("Subscription spent: $12.50 (Rp 236K)")).toBeVisible();
});
