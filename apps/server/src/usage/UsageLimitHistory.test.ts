import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as History from "./UsageLimitHistory.ts";
import * as Sources from "./UsageLimitSources.ts";

const sourceId = UsageLimitSourceId.make("hub");
const resetsAt = "2026-11-30T00:00:00.000Z";
const sessionResetsAt = "2026-11-26T13:00:00.000Z";
function reading(
  checkedAt: string,
  usedPercent: number,
  email = "first@example.invalid",
): UsageLimitSourceSnapshot {
  return {
    id: sourceId,
    kind: "cliproxy",
    label: "Hub",
    checkedAt,
    endpoint: "https://hub.example.invalid",
    accounts: [
      {
        id: "account",
        driver: ProviderDriverKind.make("codex"),
        email,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Week",
              usedPercent,
              resetsAt,
              windowDurationMins: 10080,
            },
            {
              id: "session",
              kind: "session",
              label: "Session",
              usedPercent,
              resetsAt: sessionResetsAt,
              windowDurationMins: 300,
            },
          ],
        },
      },
    ],
  };
}

it.effect(
  "keeps the latest sample per window-sized bucket and isolates cycles and account changes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-26T12:00:00.000Z"));
      const first = reading("2026-11-26T09:00:00.000Z", 12);
      const newer = reading("2026-11-26T09:12:00.000Z", 18);
      const last = reading("2026-11-26T11:00:00.000Z", 31);
      const current = yield* Ref.make<readonly UsageLimitSourceSnapshot[]>([last]);
      const drained = yield* Deferred.make<void>();
      const sources = Layer.mock(Sources.UsageLimitSources)({
        current: Ref.get(current),
        streamChanges: Stream.make([first], [newer], [first], [last]).pipe(
          Stream.ensuring(Deferred.succeed(drained, undefined)),
        ),
      });
      const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        streamChanges: Stream.empty,
      });
      yield* Effect.gen(function* () {
        const history = yield* History.UsageLimitHistory;
        yield* history.record;
        yield* Deferred.await(drained);
        const input = {
          target: { kind: "source" as const, sourceId, accountId: "account" },
          windowId: "weekly",
          resetsAt,
        };
        assert.deepEqual(yield* history.read(input), [
          { observedAt: "2026-11-26T09:12:00.000Z", usedPercent: 18 },
          { observedAt: "2026-11-26T11:00:00.000Z", usedPercent: 31 },
        ]);
        const session = { ...input, windowId: "session", resetsAt: sessionResetsAt };
        assert.deepEqual(yield* history.read(session), [
          { observedAt: "2026-11-26T09:00:00.000Z", usedPercent: 12 },
          { observedAt: "2026-11-26T09:12:00.000Z", usedPercent: 18 },
          { observedAt: "2026-11-26T11:00:00.000Z", usedPercent: 31 },
        ]);
        assert.deepEqual(yield* history.read({ ...session, resetsAt }), []);
        assert.deepEqual(
          yield* history.read({ ...input, resetsAt: "2026-12-07T00:00:00.000Z" }),
          [],
        );
        yield* Ref.set(current, [
          reading("2026-11-26T11:00:00.000Z", 31, "second@example.invalid"),
        ]);
        assert.deepEqual(yield* history.read(input), []);
      }).pipe(
        Effect.provide(
          History.layer.pipe(Layer.provide(Layer.mergeAll(sources, providers, Sqlite.layerMemory))),
        ),
      );
    }),
);

it.effect("joins saved and new Claude readings across subsecond reset drift", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-26T12:00:00.000Z"));
    const instanceId = ProviderInstanceId.make("claude");
    const driver = ProviderDriverKind.make("claudeAgent");
    function snapshot(checkedAt: string, usedPercent: number, reset: string): ServerProvider {
      return {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated", email: "first@example.invalid" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt,
          windows: ["seven_day", "seven_day_fable"].map((id) => ({
            id,
            kind: "weekly",
            label: id,
            usedPercent,
            resetsAt: reset,
            windowDurationMins: 10080,
          })),
        },
      };
    }
    const oldReset = "2026-11-29T23:59:59.509Z";
    const newReset = "2026-11-30T00:00:00.999Z";
    const last = snapshot("2026-11-26T11:00:00.000Z", 31, newReset);
    const current = yield* Ref.make<readonly ServerProvider[]>([]);
    const drained = yield* Deferred.make<void>();
    const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(current),
      streamChanges: Stream.make([snapshot("2026-11-26T09:00:00.000Z", 12, oldReset)], [last]).pipe(
        Stream.ensuring(Deferred.succeed(drained, undefined)),
      ),
    });
    const sources = Layer.mock(Sources.UsageLimitSources)({
      current: Effect.succeed([]),
      streamChanges: Stream.empty,
    });
    yield* Effect.gen(function* () {
      const history = yield* History.UsageLimitHistory;
      const sql = yield* SqlClient.SqlClient;
      yield* history.record;
      yield* Deferred.await(drained);
      yield* Ref.set(current, [last]);
      const stored = yield* sql<{ cycle_end: number; count: number }>`
        SELECT cycle_end, COUNT(*) AS count FROM usage_limit_history GROUP BY cycle_end
      `;
      assert.deepEqual(stored, [{ cycle_end: Date.parse(resetsAt), count: 4 }]);
      const oldReading = "2026-11-26T09:12:00.000Z";
      const legacyReset = Date.parse("2026-11-30T00:00:00.512Z");
      yield* sql`
        INSERT INTO usage_limit_history (account_key, window_id, cycle_end, bucket, observed_at, used_percent)
        SELECT account_key, window_id, ${legacyReset}, bucket, ${Date.parse(oldReading)}, 18
        FROM usage_limit_history WHERE used_percent = 12
      `;
      for (const windowId of ["seven_day", "seven_day_fable"]) {
        const input = { target: { kind: "provider" as const, instanceId }, windowId };
        assert.deepEqual(yield* history.read({ ...input, resetsAt: newReset }), [
          { observedAt: oldReading, usedPercent: 18 },
          { observedAt: "2026-11-26T11:00:00.000Z", usedPercent: 31 },
        ]);
        assert.deepEqual(
          yield* history.read({ ...input, resetsAt: oldReset }),
          yield* history.read({ ...input, resetsAt: newReset }),
        );
        assert.deepEqual(
          yield* history.read({ ...input, resetsAt: "2026-12-07T00:00:00.000Z" }),
          [],
        );
        assert.deepEqual(
          yield* history.read({ ...input, resetsAt: "2026-11-30T00:00:01.001Z" }),
          [],
        );
      }
    }).pipe(
      Effect.provide(
        History.layer.pipe(
          Layer.provideMerge(Layer.mergeAll(sources, providers, Sqlite.layerMemory)),
        ),
      ),
    );
  }),
);
