// From apps/server: node src/usage/quotaEfficiencyAttribution.bench.ts
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageQuotaHistoryInput } from "@t3tools/contracts/usage";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as History from "./UsageQuotaHistoryService.ts";
import { readUsageQuotaHistoryWithEfficiency } from "./quotaEfficiencyAttribution.ts";
import { providerScopeTargetKey } from "./usageCachePurge.ts";
import type { UsageAttributedRecord } from "./UsageService.ts";

const instance = ProviderInstanceId.make("bench");
const driver = ProviderDriverKind.make("codex");
const layer = Layer.provideMerge(
  History.layer,
  Layer.mergeAll(
    Sqlite.layerMemory,
    ServerSettings.layerTest({
      providerInstances: {
        [instance]: { driver, enabled: true, usageAccess: "allowed" },
      },
    }),
  ),
);

await Effect.runPromise(
  Effect.gen(function* () {
    const usageQuotaHistory = yield* History.UsageQuotaHistoryService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const hour = 3_600_000;
    const start = (yield* Clock.currentTimeMillis) - 334 * hour;
    const iso = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(start + hours * hour));
    for (const [kind, width] of [
      ["session", 5],
      ["weekly", 168],
    ] as const) {
      for (let i = 0; i < 334; i++) {
        for (const minute of [1, 59]) {
          yield* usageQuotaHistory.recordWindowSample({
            sourceKind: "provider",
            scopeTargetKey: providerScopeTargetKey(instance),
            driver,
            identity: { email: "bench@example.test" },
            observedAt: iso(i + minute / 60),
            window: {
              kind,
              id: kind,
              label: kind,
              usedPercent: (80 * ((i % width) + minute / 60)) / width,
              resetsAt: iso(i - (i % width) + width),
              windowDurationMins: width * 60,
            },
          });
        }
      }
    }
    // Preloaded, out-of-order transcript blocks isolate attribution from disk and parser timing.
    const records = Array.from({ length: 64_000 }, (_, i): UsageAttributedRecord => ({
      provider: "codex",
      instanceIds: [instance],
      sourceDir: "/bench",
      tokens: 128,
      model: "gpt-5.3-codex",
      timestampMs: start + ((((i * 8) % 64_000) + Math.floor(i / 8000)) * 334 * hour) / 64_000,
    }));
    for (const extra of [{}, { comparisonTimeZone: "Asia/Jakarta" }]) {
      const input: UsageQuotaHistoryInput = {
        includeSnapshots: false,
        includeTokenEfficiency: true,
        ...extra,
      };
      const elapsed: number[] = [];
      for (let i = -4; i < 15; i++) {
        const before = performance.now();
        const result = yield* readUsageQuotaHistoryWithEfficiency(input, {
          usageQuotaHistory,
          serverSettings,
          providerRegistry: {
            getProviders: Effect.succeed([
              {
                instanceId: instance,
                driver,
                displayName: "Codex",
                enabled: true,
                installed: true,
                version: null,
                status: "ready" as const,
                auth: { status: "authenticated" as const, email: "bench@example.test" },
                checkedAt: iso(334),
                models: [],
                slashCommands: [],
                skills: [],
                usageLimits: {
                  checkedAt: iso(334),
                  windows: [
                    {
                      id: "weekly",
                      kind: "weekly" as const,
                      label: "Weekly",
                      usedPercent: 79,
                      resetsAt: iso(336),
                      windowDurationMins: 10080,
                    },
                    {
                      id: "session",
                      kind: "session" as const,
                      label: "Session",
                      usedPercent: 64,
                      resetsAt: iso(335),
                      windowDurationMins: 300,
                    },
                  ],
                },
              },
            ]),
          },
          usageLimitSources: { current: Effect.succeed([]) },
          usage: {
            queryTokenAttribution: () =>
              Effect.succeed({
                records,
                dirsByInstanceId: new Map([[instance, ["/bench"]]]),
                sources: [
                  {
                    provider: "codex" as const,
                    dir: "/bench",
                    status: "ok" as const,
                    scannedFiles: 8,
                    malformedRecords: [],
                    refreshing: false,
                    instanceIds: [instance],
                  },
                ],
              }),
          },
        });
        if (i >= 0) elapsed.push(performance.now() - before);
        const estimates = result.cycles.filter((c) => c.tokenEfficiency?.kind === "estimate");
        if (estimates.length !== 69) throw new Error(`Unexpected estimates: ${estimates.length}`);
        if (
          input.comparisonTimeZone &&
          !result.comparisonUsage?.some((row) => row.tokenEfficiency?.kind === "estimate")
        )
          throw new Error("Missing period estimates");
        if (i === 14) {
          elapsed.sort((a, b) => a - b);
          yield* Effect.log({
            estimates: estimates.length,
            periods: result.comparisonUsage?.length ?? 0,
            medianMs: elapsed[7],
            p90Ms: elapsed[13],
          });
        }
      }
    }
  }).pipe(Effect.provide(layer)),
);
