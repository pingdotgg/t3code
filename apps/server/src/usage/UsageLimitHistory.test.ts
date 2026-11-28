import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as History from "./UsageLimitHistory.ts";
import * as Sources from "./UsageLimitSources.ts";

const sourceId = UsageLimitSourceId.make("hub");
const resetsAt = "2026-11-30T00:00:00.000Z";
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
              resetsAt,
              windowDurationMins: 300,
            },
          ],
        },
      },
    ],
  };
}

it.effect("keeps the latest sample per bucket and isolates weekly cycles and account changes", () =>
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
      assert.deepEqual(yield* history.read({ ...input, windowId: "session" }), []);
      assert.deepEqual(yield* history.read({ ...input, resetsAt: "2026-12-07T00:00:00.000Z" }), []);
      yield* Ref.set(current, [reading("2026-11-26T11:00:00.000Z", 31, "second@example.invalid")]);
      assert.deepEqual(yield* history.read(input), []);
    }).pipe(
      Effect.provide(
        History.layer.pipe(Layer.provide(Layer.mergeAll(sources, providers, Sqlite.layerMemory))),
      ),
    );
  }),
);
