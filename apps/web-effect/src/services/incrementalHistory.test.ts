import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { incrementalHistory } from "./incrementalHistory.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);
const bucket = (startMs: number) => ({ startedAt: at(startMs), endedAt: at(startMs + 1_000) });

it.effect("a repeated history read asks only for the buckets since the last and merges them", () =>
  Effect.gen(function* () {
    const inputs: Array<{ readonly sinceTimestamp?: number | undefined }> = [];
    const replies: ReadonlyArray<{
      readonly readAt: DateTime.Utc;
      readonly buckets: ReadonlyArray<ReturnType<typeof bucket>>;
      readonly incremental?: boolean;
    }> = [
      { readAt: at(10_000), buckets: [bucket(7_000), bucket(8_000), bucket(9_000)] },
      { readAt: at(11_000), buckets: [bucket(10_000)], incremental: true },
    ];
    const read = incrementalHistory(
      (input: {
        readonly windowMs: number;
        readonly bucketMs: number;
        readonly sinceTimestamp?: number | undefined;
      }) =>
        Effect.sync(() => {
          inputs.push(input);
          const reply = replies[Math.min(inputs.length, replies.length) - 1] ?? replies[0];
          if (reply === undefined) throw new Error("no reply");
          return { windowMs: 3_000, bucketMs: 1_000, retainedSampleCount: 3, ...reply };
        }),
    );

    yield* read({ windowMs: 3_000, bucketMs: 1_000 });
    const second = yield* read({ windowMs: 3_000, bucketMs: 1_000 });

    assert.strictEqual(inputs[0]?.sinceTimestamp, undefined);
    assert.strictEqual(inputs[1]?.sinceTimestamp, 9_000);
    assert.deepStrictEqual(
      second.buckets.map((entry) => DateTime.toEpochMillis(entry.startedAt)),
      [8_000, 9_000, 10_000],
    );
  }),
);
