import { assert, it } from "@effect/vitest";
import { RunId, type OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  checkOutput,
  latestOwedOutputRun,
  outputRequestProblem,
  rejectionText,
  resolveOwedOutputRun,
  runRequiresRunScopedMcp,
} from "./runOutput.ts";

const open = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
const closed = { ...open, additionalProperties: false };

it.effect("a closed schema turns down a key it does not name, and an open one keeps it", () =>
  Effect.gen(function* () {
    const extra = '{"verdict":"merge","note":"kept"}';
    assert.deepStrictEqual(yield* checkOutput(open, extra), Result.succeed(JSON.parse(extra)));
    const rejected = yield* checkOutput(closed, extra);
    assert.isTrue(Result.isFailure(rejected));
    assert.isTrue(Result.isSuccess(yield* checkOutput(closed, '{"verdict":"merge"}')));
  }),
);

it.effect("a long rejection is cut without splitting an emoji", () =>
  Effect.gen(function* () {
    const rejected = yield* checkOutput(closed, `{"verdict":"merge","${"😀".repeat(1100)}":1}`);
    assert.isTrue(Result.isFailure(rejected));
    if (Result.isFailure(rejected)) {
      const text = rejectionText(rejected.failure);
      assert.isTrue(text.isWellFormed());
      assert.isTrue(text.endsWith("😀"));
    }
  }),
);

it("a command its provider runs itself cannot be asked for a result", () => {
  for (const text of ["/compact", "/goal Review the changes"]) {
    assert.include(outputRequestProblem(open, { text }) ?? "", "command");
  }
  assert.isNull(outputRequestProblem(open, { text: "Review the changes" }));
});

it.effect("identifies owed runs, forgets past fresh context, and hides non-schema causes", () =>
  Effect.gen(function* () {
    const runA = {
      id: RunId.make("run-a"),
      ordinal: 1,
      status: "completed",
      startedAt: null,
      outputSchema: open,
    } as unknown as OrchestrationV2Run;
    const runB = {
      id: RunId.make("run-b"),
      ordinal: 2,
      status: "running",
      startedAt: null,
      freshContext: true,
    } as unknown as OrchestrationV2Run;

    assert.equal(latestOwedOutputRun([runA, runB])?.id, runA.id);
    assert.isTrue(
      yield* runRequiresRunScopedMcp([runA], RunId.make("run-plain"), () =>
        Effect.succeed({ runs: [runA], turnItems: [] }),
      ),
    );
    // Fresh context run with a user message clears the earlier owed run.
    const forgotten = yield* resolveOwedOutputRun([runA, runB], () =>
      Effect.succeed({
        runs: [runA, runB],
        turnItems: [{ type: "user_message", runId: runB.id } as never],
      }),
    );
    assert.isUndefined(forgotten);
    assert.equal(
      rejectionText({ problem: "Stale turn.", cause: new Error("internal dispatch detail") }),
      "Stale turn.",
    );
  }),
);
