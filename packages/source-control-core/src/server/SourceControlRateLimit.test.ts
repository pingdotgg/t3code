import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRateLimit from "./SourceControlRateLimit.ts";

const github = { provider: SourceControlProviderKind.make("github"), host: "github.com" };

it.effect("isolates cooldowns for verified credentials on the same host", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    yield* limits
      .recordRateLimit({ ...github, lease: 0 })
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"));
    yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "second"));
    const error = yield* limits
      .check(github)
      .pipe(Effect.provideService(SourceControlRateLimit.CredentialScope, "first"), Effect.flip);
    assert.strictEqual(error._tag, "SourceControlRateLimitPausedError");
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("a paused request says when requests resume", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_000);
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 4_070_929_590_500 });
    const error = yield* limits.check(github).pipe(Effect.flip);
    assert.strictEqual(
      error.detail,
      "github requests to github.com are paused until the rate limit resets. Requests resume at 05:46:31 UTC (2099-01-01); retrying sooner fails the same way.",
    );
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it("a resume time already past names now", () => {
  assert.strictEqual(
    SourceControlRateLimit.rateLimitResumeText(1_000, 19_590_500),
    "Requests resume at 05:26:31 UTC (1970-01-01); retrying sooner fails the same way.",
  );
});

it("parses Retry-After seconds and HTTP dates", () => {
  assert.equal(SourceControlRateLimit.retryAtFromHeader("120", 1_000), 121_000);
  assert.equal(
    SourceControlRateLimit.retryAtFromHeader("Thu, 01 Jan 1970 00:02:01 GMT", 1_000),
    121_000,
  );
  assert.isUndefined(SourceControlRateLimit.retryAtFromHeader("0", 1_000));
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

    assert.equal(interactiveLease, 1);
    const paused = yield* Effect.flip(limits.check(github));
    assert.equal(paused.retryAt, 121_000);
    assert.include(
      paused.detail,
      "github requests to github.com are paused until the rate limit resets.",
    );
    assert.equal(
      SourceControlRateLimit.retryHint(paused.retryAt),
      "Retry at 1970-01-01T00:02:01.000Z.",
    );

    yield* limits.recordRateLimit({ ...github, lease: interactiveLease, retryAt: 61_000 });
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 121_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("does not let an older success clear a concurrent pause", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const firstLease = yield* limits.check(github);
    const concurrentLease = yield* limits.check(github);

    yield* limits.recordRateLimit({ ...github, lease: firstLease });
    yield* limits.recordSuccess({ ...github, lease: concurrentLease });

    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, 30_000);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);

it.effect("starts a fresh cooldown when a concurrent refusal arrives after the pause expires", () =>
  Effect.gen(function* () {
    const limits = yield* SourceControlRateLimit.SourceControlRateLimit;
    const lease = yield* limits.check(github);
    yield* limits.recordRateLimit({ ...github, lease, retryAt: 10_000 });
    yield* TestClock.setTime(11_000);

    const retryAt = yield* limits.recordRateLimit({
      ...github,
      lease,
      initialCooldown: Duration.minutes(1),
    });
    assert.equal(retryAt, 71_000);
    assert.equal((yield* Effect.flip(limits.check(github))).retryAt, retryAt);
  }).pipe(Effect.provide(SourceControlRateLimit.layer)),
);
