import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { UsageQuotaHistory } from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as History from "./UsageQuotaHistoryService.ts";
import type { UsageAttributedRecord } from "./UsageService.ts";
import { readUsageQuotaHistoryWithEfficiency } from "./quotaEfficiencyAttribution.ts";
import { providerScopeTargetKey } from "./usageCachePurge.ts";

const instance = ProviderInstanceId.make("codex-main");
const driver = ProviderDriverKind.make("codex");
const scopeTargetKey = providerScopeTargetKey(instance);
const memory = Layer.provideMerge(
  History.layer,
  Layer.mergeAll(
    Sqlite.layerMemory,
    ServerSettings.layerTest({
      providerInstances: {
        [instance]: { driver, enabled: true, usageAccess: "allowed", environment: [] },
      },
    }),
  ),
);
const minute = 60_000;
const hour = 60 * minute;
const now = Date.parse("2026-03-11T11:30:00Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const options = { arbitrary: { seed: 0x5f07b217, runs: 16 } };
const encodeHistory = Schema.encodeEffect(UsageQuotaHistory);
const decodeHistory = Schema.decodeEffect(UsageQuotaHistory);

// Reuse the migration, not the observations, even when shrinking a failing case.
const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(now);
  const service = yield* History.UsageQuotaHistoryService;
  yield* service.purgeScope(scopeTargetKey);
  const sample = (
    at: number,
    usedPercent: number,
    { reset = now + 24 * hour, id = "secondary", workspaceId = "work", email = true } = {},
  ) =>
    service.recordWindowSample({
      sourceKind: "provider",
      scopeTargetKey,
      driver,
      identity: { workspaceId, ...(email ? { email: "same@example.test" } : {}) },
      observedAt: iso(at),
      window: { id, kind: "weekly", label: "Weekly", usedPercent, resetsAt: iso(reset) },
    });
  return { service, sample };
});

function tokens(timestampMs: number, count: number, owner = instance): UsageAttributedRecord {
  return {
    timestampMs,
    tokens: count,
    provider: "codex",
    model: "gpt-5.3-codex",
    instanceIds: [owner],
    sourceDir: owner,
  };
}

const compare = Effect.fnUntraced(function* (records: UsageAttributedRecord[], live = true) {
  const result = yield* readUsageQuotaHistoryWithEfficiency(
    { comparisonTimeZone: "Asia/Jakarta", includeSnapshots: false, includeTokenEfficiency: true },
    {
      usageQuotaHistory: yield* History.UsageQuotaHistoryService,
      serverSettings: yield* ServerSettings.ServerSettingsService,
      providerRegistry: {
        getProviders: Effect.succeed(
          live
            ? [
                {
                  instanceId: instance,
                  driver,
                  displayName: "Codex",
                  enabled: true,
                  installed: true,
                  version: null,
                  status: "ready" as const,
                  auth: { status: "authenticated" as const, workspaceId: "work" },
                  checkedAt: iso(now),
                  models: [],
                  slashCommands: [],
                  skills: [],
                  usageLimits: {
                    checkedAt: iso(now),
                    windows: [
                      {
                        id: "secondary",
                        kind: "weekly" as const,
                        label: "Weekly",
                        usedPercent: 70,
                      },
                    ],
                  },
                },
              ]
            : [],
        ),
      },
      usageLimitSources: { current: Effect.succeed([]) },
      usage: {
        queryTokenAttribution: ({ minWindowStartMs, maxWindowEndMs }) =>
          Effect.succeed({
            records: records.filter(
              (r) => r.timestampMs >= minWindowStartMs && r.timestampMs < maxWindowEndMs,
            ),
            sources: [
              {
                provider: "codex" as const,
                dir: instance,
                instanceIds: [instance],
                status: "ok" as const,
                refreshing: false,
                malformedRecords: [],
                scannedFiles: 1,
              },
            ],
            dirsByInstanceId: new Map([[instance, [instance]]]),
          }),
      },
    },
  );
  assert.deepStrictEqual(result.snapshots, []);
  assert.isFalse("comparisonIntervals" in result);
  // Forward-compatible arrays silently discard estimates outside the old 1–100 pp range.
  const wire = yield* encodeHistory(result);
  assert.deepStrictEqual((yield* decodeHistory(wire)).comparisonUsage, result.comparisonUsage);
  return result;
});

it.layer(memory, { concurrent: false })("weekly quota comparison properties", (it) => {
  it.effect("does not broaden a disappeared meter to every model", () =>
    Effect.gen(function* () {
      const { sample } = yield* fixture;
      yield* sample(now - hour, 7);
      yield* sample(now, 9);
      const result = yield* compare([tokens(now - minute, 500)], false);
      const latest = result.comparisonUsage?.filter((row) => row.period === "5h").at(-1);
      assert.strictEqual(latest?.usedPercent, 2);
      assert.isUndefined(latest?.tokenEfficiency);
    }),
  );
  it.effect.prop(
    "all four views count only the active workspace's observed spend, even across an early reset",
    {
      before: integer(65, 90),
      after: integer(40, 70),
      drift: integer(6, 90),
      dip: integer(1, 4),
      rate: integer(1, 100_000),
      email: Schema.Boolean,
    },
    ({ before, after, drift, dip, rate, email }) =>
      Effect.gen(function* () {
        const { sample } = yield* fixture;
        const start = now - 4 * hour;
        const end = now - 2 * hour;
        const restart = now - hour;
        const reset = restart + 7 * 24 * hour;
        yield* sample(start - 20 * minute, 1, { workspaceId: "old", email });
        yield* sample(start - 10 * minute, 88, { workspaceId: "old", email });
        // Rolling zero placeholders are one baseline, not phantom cycles (5f07b217d).
        yield* sample(start, 0, { reset: now + 24 * hour - drift * minute, email });
        yield* sample(start + minute, 0, { email });
        yield* sample(start + 2 * minute, before, { email });
        yield* sample(start + 3 * minute, before - dip, { email });
        yield* sample(end, before, { email });
        yield* sample(restart, 0, { reset, email });
        yield* sample(now, after, { reset, email });

        const result = yield* compare([
          tokens(restart, after * 2 * rate),
          tokens(start, before * rate),
          tokens(start - 15 * minute, 999_999),
          tokens(start + minute, 999_999, ProviderInstanceId.make("codex-other")),
          tokens(end, 999_999),
          tokens(restart - 1, 999_999),
          tokens(now, 999_999),
        ]);
        const epoch = result.scopes[0]!.epochId;
        assert.strictEqual(result.cycles.filter((c) => c.accountScopeKey === epoch).length, 2);
        const rows = result.comparisonUsage!;
        assert.isTrue(rows.every((row) => row.accountScopeKey === epoch));
        const weeks = rows.filter((row) => row.period === "weekly");
        assert.deepStrictEqual(
          weeks.map((row) => [
            row.usedPercent,
            row.tokenEfficiency?.kind === "estimate" ? row.tokenEfficiency.tokens : null,
          ]),
          [
            [before, before * rate],
            [after, after * 2 * rate],
          ],
        );
        // Daily and rolling views can exceed 100 pp. Divide totals, not a mean of rates.
        const total = (before + 2 * after) * rate;
        for (const period of ["5h", "12h", "daily"]) {
          const current = rows.filter((row) => row.period === period).at(-1)!;
          assert.strictEqual(current.usedPercent, before + after, period);
          assert.deepStrictEqual(current.tokenEfficiency, {
            kind: "estimate",
            tokens: total,
            tokensPerPercent: total / (before + after),
            percentUsed: before + after,
            windowStart: iso(start),
            windowEnd: iso(now),
          });
        }
      }),
    options,
  );

  it.effect.prop(
    "detects lower yield before one percentage point even when the new slice has more tokens",
    { hours: Schema.Literals([5, 12]), eighths: integer(1, 3), count: integer(1, 100_000) },
    ({ hours, eighths, count }) =>
      Effect.gen(function* () {
        const { sample } = yield* fixture;
        const left = eighths / 8;
        const right = left * 1.5;
        const split = now - hours * hour;
        const start = split - hours * hour;
        yield* sample(start, 7);
        yield* sample(split, 7 + left);
        yield* sample(now, 7 + left + right);
        const result = yield* compare([tokens(split - 1, 4 * count), tokens(split, 5 * count)]);
        const rows = result.comparisonUsage!.filter((row) => row.period === `${hours}h`);
        assert.isAtLeast(rows.length, 2);
        for (const [i, row] of rows.entries()) {
          const end = now - (rows.length - 1 - i) * hours * hour;
          assert.strictEqual(row.startedAt, iso(end - hours * hour));
          assert.strictEqual(row.endedAt, iso(end));
        }
        assert.deepStrictEqual(
          rows
            .slice(-2)
            .map(({ usedPercent, tokenEfficiency }) => [
              usedPercent,
              tokenEfficiency?.kind === "estimate" ? tokenEfficiency.tokensPerPercent : null,
            ]),
          [
            [left, (4 * count) / left],
            [right, (5 * count) / right],
          ],
        );
      }),
    options,
  );

  it.effect.prop(
    "local midnight partitions each weekly meter independently, including a 23-hour day",
    { base: integer(0, 25), delta: integer(1, 30), next: integer(1, 30) },
    ({ base, delta, next }) =>
      Effect.gen(function* () {
        const { service, sample } = yield* fixture;
        const start = Date.parse("2026-03-08T05:00:00Z");
        const midnight = Date.parse("2026-03-09T04:00:00Z");
        yield* sample(start, base);
        yield* sample(start, base, { id: "other" });
        yield* sample(midnight, base + delta);
        yield* sample(midnight, base, { id: "other" });
        yield* sample(midnight + hour, base + delta + next);
        yield* sample(now - minute, 90);
        yield* sample(now + minute, 99);
        assert.isUndefined(
          (yield* service.getHistory({ includeSnapshots: false })).comparisonUsage,
        );
        const request = { comparisonTimeZone: "America/New_York" };
        const compact = yield* service.getHistory({ ...request, includeSnapshots: false });
        const full = yield* service.getHistory(request);
        assert.deepStrictEqual(compact.comparisonUsage, full.comparisonUsage);
        for (const id of ["secondary", "other"]) {
          const days = compact.comparisonUsage!.filter(
            (row) => row.windowId === id && row.period === "daily",
          );
          const dst = days.findIndex((day) => day.startedAt === iso(start));
          assert.isAtLeast(dst, 0);
          assert.strictEqual(days[dst]!.endedAt, iso(midnight));
          assert.isFalse(days[dst]!.partial);
          assert.strictEqual(days[dst]!.usedPercent, id === "secondary" ? delta : 0);
          assert.strictEqual(days[dst + 1]!.usedPercent, id === "secondary" ? next : null);
          assert.isNull(days.at(-1)!.usedPercent);
        }
      }),
    options,
  );
});
