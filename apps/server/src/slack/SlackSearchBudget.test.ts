import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as SlackSearchBudget from "./SlackSearchBudget.ts";

const expectRateLimited = Effect.fn("SlackSearchBudget.test.expectRateLimited")(function* (
  acquire: SlackSearchBudget.SlackSearchBudget["Service"]["acquire"],
  retryAfterSeconds: number,
) {
  const error = yield* Effect.flip(acquire);
  expect(error).toMatchObject({ _tag: "SlackError", reason: "rate-limited", retryAfterSeconds });
});

const use499Searches = Effect.fn("SlackSearchBudget.test.use499Searches")(function* (
  acquire: SlackSearchBudget.SlackSearchBudget["Service"]["acquire"],
  lastBatchAt = Date.UTC(2026, 0, 1, 23, 49),
) {
  yield* TestClock.setTime(Date.UTC(2026, 0, 1, 23));
  for (let minute = 0; minute < 49; minute++) {
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* TestClock.adjust("1 minute");
  }
  yield* TestClock.setTime(lastBatchAt);
  yield* Effect.replicateEffect(acquire, 9, { discard: true });
});

it.effect("admits the first and tenth searches and retries from the oldest use", () =>
  Effect.gen(function* () {
    const { acquire } = yield* SlackSearchBudget.make;
    yield* acquire;
    yield* TestClock.adjust("10 seconds");
    yield* Effect.replicateEffect(acquire, 9, { discard: true });

    yield* expectRateLimited(acquire, 50);
    yield* TestClock.adjust("49999 millis");
    yield* expectRateLimited(acquire, 1);
    yield* TestClock.adjust("1 millis");
    yield* acquire;
    yield* expectRateLimited(acquire, 10);
    yield* TestClock.adjust("10001 millis");
    yield* Effect.replicateEffect(acquire, 9, { discard: true });
    yield* expectRateLimited(acquire, 50);
  }),
);

it.effect("admits only ten simultaneous searches", () =>
  Effect.gen(function* () {
    const { acquire } = yield* SlackSearchBudget.make;
    const results = yield* Effect.replicateEffect(Effect.result(acquire), 11, {
      concurrency: "unbounded",
    });

    expect(results.filter(Result.isSuccess)).toHaveLength(10);
    expect(results.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
      { _tag: "SlackError", reason: "rate-limited", retryAfterSeconds: 60 },
    ]);
    yield* expectRateLimited(acquire, 60);
  }),
);

it.effect("keeps the rolling minute across UTC midnight", () =>
  Effect.gen(function* () {
    const { acquire } = yield* SlackSearchBudget.make;
    yield* TestClock.setTime(Date.UTC(2026, 0, 1, 23, 59, 45));
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* TestClock.adjust("15 seconds");

    yield* expectRateLimited(acquire, 45);
    yield* TestClock.adjust("45 seconds");
    yield* acquire;
  }),
);

it.effect("enforces a 30-second upstream pause without spending budget on denials", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* TestClock.adjust("2 minutes");
    yield* reportRateLimited(30);
    yield* expectRateLimited(acquire, 30);
    yield* TestClock.adjust("29999 millis");
    for (let attempt = 0; attempt < 10; attempt++) {
      yield* expectRateLimited(acquire, 1);
    }
    yield* TestClock.adjust("1 millis");
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* expectRateLimited(acquire, 60);
  }),
);

it.effect("keeps the later expiry across overlapping and simultaneous reports", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* reportRateLimited(30);
    yield* TestClock.adjust("10 seconds");
    yield* Effect.all([reportRateLimited(40), reportRateLimited(5), reportRateLimited(40)], {
      concurrency: "unbounded",
    });
    yield* reportRateLimited(15);
    yield* expectRateLimited(acquire, 40);
    yield* TestClock.adjust("39999 millis");
    yield* expectRateLimited(acquire, 1);
    yield* TestClock.adjust("1 millis");
    yield* acquire;
  }),
);

it.effect("rounds up a fractional upstream retry interval", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* reportRateLimited(1.5);
    yield* expectRateLimited(acquire, 2);
    yield* TestClock.adjust("1499 millis");
    yield* expectRateLimited(acquire, 1);
    yield* TestClock.adjust("1 millis");
    yield* acquire;
  }),
);

it.effect.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  "ignores a retry interval of %s with or without an active pause",
  (retryAfterSeconds) =>
    Effect.gen(function* () {
      const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
      yield* reportRateLimited(retryAfterSeconds);
      yield* acquire;
      yield* reportRateLimited(30);
      yield* reportRateLimited(retryAfterSeconds);
      yield* expectRateLimited(acquire, 30);
      yield* TestClock.adjust("30 seconds");
      yield* acquire;
    }),
);

it.effect.each([301, 86_400, 9_007_199_254_740_991, 9_007_199_254_740_992])(
  "caps an upstream pause of %s seconds at five minutes",
  (retryAfterSeconds) =>
    Effect.gen(function* () {
      const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
      yield* reportRateLimited(retryAfterSeconds);
      yield* expectRateLimited(acquire, 300);
      yield* TestClock.adjust("299999 millis");
      yield* expectRateLimited(acquire, 1);
      yield* TestClock.adjust("1 millis");
      yield* acquire;
    }),
);

it.effect("admits the 500th search and refuses later searches until UTC midnight", () =>
  Effect.gen(function* () {
    const { acquire } = yield* SlackSearchBudget.make;
    yield* use499Searches(acquire);
    yield* TestClock.adjust("1 minute");
    yield* acquire;
    yield* expectRateLimited(acquire, 600);
    yield* TestClock.adjust("599999 millis");
    yield* expectRateLimited(acquire, 1);
    yield* TestClock.adjust("1 millis");
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* expectRateLimited(acquire, 60);
  }),
);

it.effect("admits only one concurrent search when one daily slot remains", () =>
  Effect.gen(function* () {
    const { acquire } = yield* SlackSearchBudget.make;
    yield* use499Searches(acquire);
    yield* TestClock.adjust("1 minute");
    const results = yield* Effect.replicateEffect(Effect.result(acquire), 2, {
      concurrency: "unbounded",
    });

    expect(results.filter(Result.isSuccess)).toHaveLength(1);
    expect(results.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
      { _tag: "SlackError", reason: "rate-limited", retryAfterSeconds: 600 },
    ]);
  }),
);

it.effect("reports the latest deadline while the minute, day, and pause overlap", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* use499Searches(acquire);
    yield* acquire;
    yield* reportRateLimited(30);

    yield* expectRateLimited(acquire, 660);
    yield* TestClock.adjust("30 seconds");
    yield* expectRateLimited(acquire, 630);
    yield* TestClock.adjust("450 seconds");
    yield* reportRateLimited(300);
    yield* expectRateLimited(acquire, 300);
    yield* TestClock.adjust("3 minutes");
    yield* expectRateLimited(acquire, 120);
    yield* TestClock.adjust("120 seconds");
    yield* acquire;
  }),
);

it.effect("reports the upstream pause when it outlasts the minute quota", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* TestClock.adjust("30 seconds");
    yield* reportRateLimited(120);

    yield* expectRateLimited(acquire, 120);
    yield* TestClock.adjust("90 seconds");
    yield* expectRateLimited(acquire, 30);
    yield* TestClock.adjust("30 seconds");
    yield* acquire;
  }),
);

it.effect("reports the minute quota when it outlasts the upstream pause", () =>
  Effect.gen(function* () {
    const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
    yield* Effect.replicateEffect(acquire, 10, { discard: true });
    yield* reportRateLimited(20);

    yield* expectRateLimited(acquire, 60);
  }),
);

it.effect(
  "reports the latest deadline when the day, minute, and pause all extend past UTC midnight",
  () =>
    Effect.gen(function* () {
      const { acquire, reportRateLimited } = yield* SlackSearchBudget.make;
      yield* use499Searches(acquire, Date.UTC(2026, 0, 1, 23, 59, 45));
      yield* acquire;
      yield* reportRateLimited(90);

      yield* expectRateLimited(acquire, 90);
      yield* TestClock.adjust("15 seconds");
      yield* expectRateLimited(acquire, 75);
      yield* TestClock.adjust("75 seconds");
      yield* acquire;
    }),
);

it.effect("starts a fresh budget on construction", () =>
  Effect.gen(function* () {
    const spent = yield* SlackSearchBudget.make;
    yield* use499Searches(spent.acquire);
    yield* spent.acquire;
    yield* spent.reportRateLimited(30);
    yield* expectRateLimited(spent.acquire, 660);

    const fresh = yield* SlackSearchBudget.make;
    yield* Effect.replicateEffect(fresh.acquire, 10, { discard: true });
    yield* expectRateLimited(fresh.acquire, 60);
  }),
);
