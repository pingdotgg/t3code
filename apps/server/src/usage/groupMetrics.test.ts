import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageReadError, type UsageQuotaHistory } from "@t3tools/contracts/usage";
import { reconcileGroupTotals } from "@t3tools/shared/groupMetrics";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "@effect/vitest";

import { readGroupMetrics } from "./groupMetrics.ts";
import type { UsageAttributedRecord } from "./UsageService.ts";

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeFakeSql(tables: {
  threads?: ReadonlyArray<Record<string, unknown>>;
  providerThreads?: ReadonlyArray<Record<string, unknown>>;
  subagents?: ReadonlyArray<Record<string, unknown>>;
  runs?: ReadonlyArray<Record<string, unknown>>;
  turns?: ReadonlyArray<Record<string, unknown>>;
}): SqlClient.SqlClient {
  const fn = ((strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (query.includes("FROM orchestration_v2_projection_provider_threads p")) {
      return Effect.succeed(tables.providerThreads ?? []);
    }
    if (query.includes("FROM orchestration_v2_projection_subagents s")) {
      return Effect.succeed(tables.subagents ?? []);
    }
    if (query.includes("FROM orchestration_v2_projection_runs r")) {
      return Effect.succeed(tables.runs ?? []);
    }
    if (query.includes("FROM orchestration_v2_projection_provider_turns pt")) {
      return Effect.succeed(tables.turns ?? []);
    }
    return Effect.succeed(tables.threads ?? []);
  }) as unknown as SqlClient.SqlClient;
  return fn;
}

function makeAntigravityProvider(): ServerProvider {
  return {
    provider: ProviderDriverKind.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity-main"),
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "dev@example.com", label: "Pro" },
    models: [],
    checkedAt: NOW_ISO,
    usageLimits: {
      checkedAt: NOW_ISO,
      windows: [
        {
          id: "gemini-weekly",
          label: "Gemini Weekly",
          kind: "weekly",
          usedPercent: 40,
          resetsAt: "2026-12-25T12:00:00.000Z",
          windowDurationMins: 10080,
        },
        {
          id: "3p-weekly",
          label: "Claude and GPT Weekly",
          kind: "weekly",
          usedPercent: 70,
          resetsAt: "2026-12-24T12:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
    },
  } as unknown as ServerProvider;
}

function makeSettings() {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      "antigravity-main": {
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        usageAccess: "allowed",
      },
      "ninerouter-main": {
        driver: "opencode",
        displayName: "9Router",
        enabled: true,
        usageAccess: "allowed",
      },
    },
  } as unknown as typeof DEFAULT_SERVER_SETTINGS;
}

describe("readGroupMetrics", () => {
  it.effect(
    "keeps dual Antigravity pools separate, rolls up subagents, separates API cost, and reconciles ungrouped totals",
    () =>
      Effect.gen(function* () {
        const sql = makeFakeSql({
          threads: [
            {
              thread_id: "t-parent",
              project_id: "proj-1",
              title: "Build Groups page",
              created_at: "2026-12-23T06:00:00.000Z",
              updated_at: "2026-12-23T11:30:00.000Z",
              group_id: "grp-ui",
              group_name: "Frontend",
              snoozed_until: null,
              status: "running",
              default_provider: "antigravity",
              provider_instance_id: "antigravity-main",
            },
            {
              thread_id: "t-loose",
              project_id: "proj-1",
              title: "Quick fix",
              created_at: "2026-12-23T08:00:00.000Z",
              updated_at: "2026-12-23T09:00:00.000Z",
              group_id: null,
              group_name: null,
              snoozed_until: null,
              status: "idle",
              default_provider: "opencode",
              provider_instance_id: "ninerouter-main",
            },
          ],
          providerThreads: [
            {
              thread_id: "t-parent",
              driver: "antigravity",
              provider_instance_id: "antigravity-main",
              native_id: "native-parent",
            },
            {
              thread_id: "t-loose",
              driver: "opencode",
              provider_instance_id: "ninerouter-main",
              native_id: "native-loose",
            },
          ],
          subagents: [
            {
              thread_id: "t-parent",
              provider_instance_id: "antigravity-main",
              native_id: "native-child",
              started_at: "2026-12-23T09:00:00.000Z",
              completed_at: "2026-12-23T10:30:00.000Z",
              updated_at: "2026-12-23T10:30:00.000Z",
            },
          ],
          runs: [
            {
              thread_id: "t-parent",
              status: "completed",
              requested_at: "2026-12-23T09:00:00.000Z",
              completed_at: "2026-12-23T09:10:00.000Z",
              provider: "antigravity",
              provider_instance_id: "antigravity-main",
              model: "gemini-2.5-pro",
            },
          ],
          turns: [
            {
              thread_id: "t-parent",
              status: "completed",
              started_at: "2026-12-23T09:00:00.000Z",
              completed_at: "2026-12-23T09:05:00.000Z",
            },
          ],
        });

        const history: UsageQuotaHistory = {
          trackingSince: "2026-12-20T00:00:00.000Z",
          capacityStatus: "unavailable",
          generatedAt: NOW_ISO,
          scopes: [
            {
              sourceKind: "provider",
              scopeTargetKey: "provider:antigravity-main",
              driver: ProviderDriverKind.make("antigravity"),
              epochId: "epoch-1",
              identityFingerprint: null,
              lastAuthStatus: "authenticated",
              trackingSince: "2026-12-20T00:00:00.000Z",
              lastObservedAt: NOW_ISO,
              capacityStatus: "unavailable",
            },
          ],
          cycles: [],
          snapshots: [
            {
              id: 1,
              environmentId: "env-local",
              sourceKind: "provider",
              scopeTargetKey: "provider:antigravity-main",
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "gemini-weekly",
              windowKind: "weekly",
              windowLabel: "Gemini Weekly",
              usedPercent: 30,
              resetsAt: "2026-12-25T12:00:00.000Z",
              windowDurationMins: 10080,
              observedAt: "2026-12-23T08:00:00.000Z",
              cycleId: 1,
            },
            {
              id: 2,
              environmentId: "env-local",
              sourceKind: "provider",
              scopeTargetKey: "provider:antigravity-main",
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "gemini-weekly",
              windowKind: "weekly",
              windowLabel: "Gemini Weekly",
              usedPercent: 40,
              resetsAt: "2026-12-25T12:00:00.000Z",
              windowDurationMins: 10080,
              observedAt: "2026-12-23T11:00:00.000Z",
              cycleId: 1,
            },
            {
              id: 3,
              environmentId: "env-local",
              sourceKind: "provider",
              scopeTargetKey: "provider:antigravity-main",
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "3p-weekly",
              windowKind: "weekly",
              windowLabel: "Claude and GPT Weekly",
              usedPercent: 60,
              resetsAt: "2026-12-24T12:00:00.000Z",
              windowDurationMins: 10080,
              observedAt: "2026-12-23T08:00:00.000Z",
              cycleId: 2,
            },
            {
              id: 4,
              environmentId: "env-local",
              sourceKind: "provider",
              scopeTargetKey: "provider:antigravity-main",
              accountScopeKey: "epoch-1",
              driver: ProviderDriverKind.make("antigravity"),
              windowId: "3p-weekly",
              windowKind: "weekly",
              windowLabel: "Claude and GPT Weekly",
              usedPercent: 70,
              resetsAt: "2026-12-24T12:00:00.000Z",
              windowDurationMins: 10080,
              observedAt: "2026-12-23T11:00:00.000Z",
              cycleId: 2,
            },
          ],
        };

        const records: ReadonlyArray<UsageAttributedRecord> = [
          {
            sessionId: "native-parent",
            provider: "antigravity",
            timestampMs: Date.parse("2026-12-23T09:30:00.000Z"),
            model: "gemini-2.5-pro",
            tokens: 1_000,
            costUsd: 0,
            instanceIds: [ProviderInstanceId.make("antigravity-main")],
            sourceDir: "/tmp/ag",
          },
          {
            sessionId: "native-child",
            provider: "antigravity",
            timestampMs: Date.parse("2026-12-23T10:00:00.000Z"),
            model: "claude-sonnet-4",
            tokens: 500,
            costUsd: 0,
            instanceIds: [ProviderInstanceId.make("antigravity-main")],
            sourceDir: "/tmp/ag",
          },
          {
            sessionId: "native-loose",
            provider: "opencode",
            timestampMs: Date.parse("2026-12-23T08:30:00.000Z"),
            model: "deepseek-v4.1-flash",
            tokens: 2_000,
            costUsd: 1.25,
            instanceIds: [ProviderInstanceId.make("ninerouter-main")],
            sourceDir: "/tmp/oc",
          },
        ];

        yield* TestClock.setTime(NOW_MS);
        const report = yield* readGroupMetrics(
          { windowDays: 7, timeZone: "UTC" },
          {
            sql,
            usageQuotaHistory: { getHistory: () => Effect.succeed(history) },
            usage: {
              queryTokenAttribution: () =>
                Effect.succeed({
                  records,
                  sources: [
                    {
                      provider: "antigravity",
                      dir: "/tmp/ag",
                      status: "ok",
                      scannedFiles: 1,
                      malformedRecords: [],
                      refreshing: false,
                      instanceIds: [ProviderInstanceId.make("antigravity-main")],
                    },
                  ],
                  dirsByInstanceId: new Map([
                    [ProviderInstanceId.make("antigravity-main"), ["/tmp/ag"]],
                  ]),
                }),
            },
            providerRegistry: { getProviders: Effect.succeed([makeAntigravityProvider()]) },
            usageLimitSources: { current: Effect.succeed([]) },
            serverSettings: { getSettings: Effect.succeed(makeSettings()) },
          },
        );

        expect(report.groups.length).toBe(2);
        expect(report.pools.map((p) => p.poolKey).sort()).toEqual(["3p", "gemini"]);
        const frontend = report.groups.find((g) => g.groupId === "grp-ui")!;
        const ungrouped = report.groups.find((g) => g.groupId === null)!;
        expect(frontend.label).toBe("Frontend");
        expect(frontend.threads).toHaveLength(1);
        expect(frontend.totalAgentTimeMs).toBe(5 * 60_000);
        expect(frontend.tokens.input).toBe(1_500);
        expect(frontend.apiCostUsd).toBe(0);
        expect(ungrouped.apiCostUsd).toBeCloseTo(1.25);
        const reconciled = reconcileGroupTotals(report.groups);
        expect(reconciled.total.threadCount).toBe(2);
        expect(reconciled.total.apiCostUsd).toBeCloseTo(1.25);
        void DateTime;
      }),
  );

  it.effect("degrades gracefully with partial flag when quota history and attribution fail", () =>
    Effect.gen(function* () {
      const sql = makeFakeSql({ threads: [] });
      const report = yield* readGroupMetrics(
        { windowDays: 7, timeZone: "UTC" },
        {
          sql,
          usageQuotaHistory: {
            getHistory: () =>
              Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "History offline" })),
          },
          usage: {
            queryTokenAttribution: () =>
              Effect.fail(
                new UsageReadError({ reason: "scanFailed", detail: "Attribution offline" }),
              ),
          },
          providerRegistry: { getProviders: Effect.succeed([]) },
          usageLimitSources: { current: Effect.succeed([]) },
          serverSettings: { getSettings: Effect.succeed(makeSettings()) },
        },
      );

      expect(report.partial).toBe(true);
      expect(report.partialReasons).toContain("History offline");
      expect(report.partialReasons).toContain("Attribution offline");
      expect(report.groups).toEqual([]);
      expect(report.pools).toEqual([]);
    }),
  );
});
