import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { randomUuidV7 } from "./randomUuid.ts";

it.effect("v7 ids carry their millisecond and sort in the order they were made", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 2, 19, 0, 0, 123));
    const first = yield* randomUuidV7;
    yield* TestClock.adjust("1 millis");
    const second = yield* randomUuidV7;

    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.strictEqual(
      Number.parseInt(first.replace("-", "").slice(0, 12), 16),
      Date.UTC(2026, 11, 2, 19, 0, 0, 123),
    );
    assert.isTrue(first < second);
  }),
);
