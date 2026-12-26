import { UsageSummaryInput } from "@t3tools/contracts/usage";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "effect/ui/testing/TestHost";

import type { FakeAnswers } from "../../testkit/FakeServer.ts";
import { makePlayApp, PlayServers } from "../../testkit/PlayApp.ts";
import * as UsageApi from "./UsageApi.ts";

// The page's own machine answers usage and provider refreshes; `answers` holds or counts them.
const usageApp = (answers: FakeAnswers = {}) => makePlayApp({ primary: { answers } });

const window = Schema.decodeSync(UsageSummaryInput)({
  sinceDay: "2026-11-20",
  untilDay: "2026-11-26",
  timeZone: "UTC",
});

it.effect("automatic usage reads reuse a recent scan and stay kept for two minutes", () =>
  Effect.gen(function* () {
    const usage = yield* UsageApi.make();
    const reads = (yield* PlayServers).primary.usage.summaries;

    yield* Stream.runDrain(usage.summary(window, true));
    assert.strictEqual(reads.at(-1)?.maxStaleMs, undefined);

    yield* TestClock.adjust("3 minutes");
    yield* Stream.runDrain(usage.summary(window, false));
    assert.strictEqual(reads.at(-1)?.maxStaleMs, 60_000);
    const count = reads.length;

    yield* TestClock.adjust("90 seconds");
    yield* Stream.runDrain(usage.summary(window, false));
    assert.strictEqual(reads.length, count);
  }).pipe(Effect.provide(usageApp())),
);

it.effect("an automatic limits refresh waits 5 minutes after the last; Refresh doesn't", () =>
  Effect.gen(function* () {
    const usage = yield* UsageApi.make();
    const refreshes = (yield* PlayServers).primary.settings.providerRefreshes;
    const open = Stream.runHead(usage.limitSource(true));
    yield* open;
    yield* open;
    assert.strictEqual(refreshes.length, 1);
    yield* usage.allowLimitsRefresh;
    yield* open;
    assert.strictEqual(refreshes.length, 2);
    yield* TestClock.adjust("5 minutes");
    yield* open;
    assert.strictEqual(refreshes.length, 3);
  }).pipe(Effect.provide(usageApp())),
);

// The first provider refresh waits on the gate; each records whether it asked to read fresh.
const reads: Array<boolean | undefined> = [];
const gate = Deferred.makeUnsafe<void>();
const heldFirst: NonNullable<FakeAnswers[typeof WS_METHODS.serverRefreshProviders]> = (input) =>
  Effect.andThen(
    Effect.sync(() => reads.push(input.fresh)),
    reads.length === 0 ? Deferred.await(gate) : Effect.void,
  ).pipe(Effect.as({ providers: [] }));

it.effect("Refresh asks providers to read fresh, after an automatic refresh in flight", () =>
  Effect.gen(function* () {
    const usage = yield* UsageApi.make();
    const open = Stream.runHead(usage.limitSource(true));

    const automatic = yield* Effect.forkChild(open);
    yield* TestHost.settle;
    yield* usage.allowLimitsRefresh;
    const manual = yield* Effect.forkChild(open);
    yield* TestHost.settle;
    assert.deepStrictEqual(reads, [false]);

    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(automatic);
    yield* Fiber.join(manual);
    assert.deepStrictEqual(reads, [false, true]);
  }).pipe(Effect.provide(usageApp({ [WS_METHODS.serverRefreshProviders]: heldFirst }))),
);
