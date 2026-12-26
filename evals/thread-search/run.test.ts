import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { cases } from "./cases.ts";
import { grade, searchRows } from "./search.ts";

// Free and repeatable, so unlike the model evals every case runs in CI.
it.effect.each(cases)("$id", (entry) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 21));
    const rows = yield* searchRows(entry);
    expect(
      grade(entry.expect, rows).filter((result) => !result.passed),
      JSON.stringify(rows, null, 2),
    ).toEqual([]);
  }),
);
