import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

const github = { provider: SourceControlProviderKind.make("github"), host: "github.com" };

it("parses Retry-After seconds and HTTP dates", () => {
  assert.equal(SourceControlRateLimit.retryAtFromHeader("120", 1_000), 121_000);
  assert.equal(
    SourceControlRateLimit.retryAtFromHeader("Thu, 01 Jan 1970 00:02:01 GMT", 1_000),
    121_000,
  );
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("later", 1_000));
});

it.effect("lets an interactive request through without clearing an active pause", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 121_000 });

    const interactiveLease = yield* limits.check(github, { allowPaused: true });
    yield* limits.recordSuccess({ ...github, lease: interactiveLease });

    assert.equal(interactiveLease.generation, 1);
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);

    yield* limits.recordRateLimit({ ...github, lease: interactiveLease, retryAt: 61_000 });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("keeps the background retry window across concurrent and interactive requests", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const firstLease = yield* limits.check(github);
    const concurrentLease = yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: firstLease });
    yield* limits.recordSuccess({ ...github, lease: concurrentLease });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);

    yield* TestClock.adjust("10 seconds");
    const slow = yield* limits.check(github, { allowPaused: true });
    const interactive = yield* limits.check(github, { allowPaused: true });
    yield* limits.recordRateLimit({ ...github, lease: interactive });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);

    yield* TestClock.setTime(29_000);
    const late = yield* limits.check(github, { allowPaused: true });
    yield* TestClock.setTime(30_001);
    yield* limits.recordSuccess({ ...github, lease: slow });
    const resumed = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease: late });
    yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: resumed });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 90_001);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);
