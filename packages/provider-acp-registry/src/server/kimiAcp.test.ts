import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { makeKimiPromptTracker } from "./kimiAcp.ts";

const SESSION_A = "session_06abd65a-ab8c-4f7a-a504-9b105fc7cd0d";
const SESSION_B = "session_11111111-2222-4333-8444-555555555555";
const endTurn = { stopReason: "end_turn" } as const;
const cancelledTurn = { stopReason: "cancelled" } as const;
// Records trimmed from Kimi Code 2.5.3 and 2.12.0 wire.jsonl logs.
const usageLine = (model: string) =>
  JSON.stringify({ type: "usage.record", agentId: "main", model, usageScope: "turn" }) + "\n";
const turnLine = (turnId: number, reason: string, replyModel?: string, error?: object) =>
  JSON.stringify({
    type: "turn.ended",
    agentId: "main",
    turnId,
    reason,
    ...(replyModel === undefined ? {} : { replyModel: { provider: "openai", model: replyModel } }),
    ...(error === undefined ? {} : { error }),
  }) + "\n";
const failedError = {
  code: "provider.overloaded",
  message: "upstream overloaded",
  retryable: true,
};

const makeWireFixture = (sessionIds: ReadonlyArray<string> = [SESSION_A]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped();
    const wires = new Map<string, string>();
    for (const id of sessionIds) {
      const dir = path.join(home, "sessions", "wd_proj_1", id, "agents", "main");
      yield* fileSystem.makeDirectory(dir, { recursive: true });
      const wire = path.join(dir, "wire.jsonl");
      yield* fileSystem.writeFileString(wire, "");
      wires.set(id, wire);
    }
    const polls = yield* Queue.unbounded<void>();
    const tracker = yield* makeKimiPromptTracker(home).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        open: (filePath, options) =>
          Effect.addFinalizer(() => Queue.offer(polls, undefined)).pipe(
            Effect.andThen(fileSystem.open(filePath, options)),
          ),
      }),
    );
    const append = (text: string, id = SESSION_A) =>
      fileSystem.writeFileString(wires.get(id)!, text, { flag: "a" });
    return { tracker, polls, append };
  });

it.layer(NodeServices.layer)("makeKimiPromptTracker", (it) => {
  it.effect(
    "tracks completed outcomes, ignores failed/non-completed turns, and handles split writes",
    () =>
      Effect.gen(function* () {
        const { tracker, polls, append } = yield* makeWireFixture();
        // Earlier turn failure is history, not this prompt's outcome.
        yield* append(turnLine(0, "failed", "k3.1-pro", failedError));

        const completed = yield* tracker.watchPromptOutcome(SESSION_A);
        yield* append(turnLine(1, "completed", "k3.1-pro"));
        assert.isUndefined(yield* completed(endTurn));
        assert.strictEqual(yield* tracker.executedModel(SESSION_A), "k3.1-pro");
        assert.isUndefined(yield* tracker.executedModel(SESSION_A));
        yield* Queue.take(polls);

        // Failed turn arrives split across polls; preserves failure and records no model.
        const failLine = turnLine(2, "failed", "k3.1-pro", failedError);
        const failed = yield* tracker.watchPromptOutcome(SESSION_A);
        yield* append(failLine.slice(0, 40));
        const pendingFail = yield* failed(endTurn).pipe(Effect.forkChild);
        yield* Queue.take(polls);
        yield* append(failLine.slice(40));
        yield* TestClock.adjust("50 millis");
        assert.deepStrictEqual(yield* Fiber.join(pendingFail), {
          class: "provider_error",
          message: "upstream overloaded",
          code: "provider.overloaded",
          retryable: true,
        });
        assert.isUndefined(yield* tracker.executedModel(SESSION_A));

        // Non-completed, non-failed turn.ended reason with end_turn records no model.
        const aborted = yield* tracker.watchPromptOutcome(SESSION_A);
        yield* append(turnLine(3, "cancelled", "k3.1-pro"));
        assert.isUndefined(yield* aborted(endTurn));
        assert.isUndefined(yield* tracker.executedModel(SESSION_A));
      }),
  );

  it.effect("resolves qualified, bare, conflicting, missing, and split-write models", () =>
    Effect.gen(function* () {
      const { tracker, polls, append } = yield* makeWireFixture();

      const qualified = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(usageLine("kimi-code/k3.1-pro") + turnLine(1, "completed", "k3.1-pro"));
      assert.isUndefined(yield* qualified(endTurn));
      assert.strictEqual(yield* tracker.executedModel(SESSION_A), "kimi-code/k3.1-pro");
      yield* Queue.take(polls);

      const conflicting = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(usageLine("kimi-code/k3") + turnLine(2, "completed", "k3.1-pro"));
      assert.isUndefined(yield* conflicting(endTurn));
      assert.strictEqual(yield* tracker.executedModel(SESSION_A), "k3.1-pro");
      yield* Queue.take(polls);

      const missing = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(usageLine("kimi-code/k3.1-pro") + turnLine(3, "completed"));
      assert.isUndefined(yield* missing(endTurn));
      assert.isUndefined(yield* tracker.executedModel(SESSION_A));
      yield* Queue.take(polls);

      const splitLine = usageLine("kimi-code/k3.1-pro") + turnLine(4, "completed", "k3.1-pro");
      const midpoint = splitLine.lastIndexOf("\n") - 8;
      const split = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(splitLine.slice(0, midpoint));
      const pending = yield* split(endTurn).pipe(Effect.forkChild);
      yield* Queue.take(polls);
      yield* append(splitLine.slice(midpoint));
      yield* TestClock.adjust("50 millis");
      assert.isUndefined(yield* Fiber.join(pending));
      assert.strictEqual(yield* tracker.executedModel(SESSION_A), "kimi-code/k3.1-pro");
    }),
  );

  it.effect("clears stale turns, isolates sessions, ignores late checks, and bounds timeouts", () =>
    Effect.gen(function* () {
      const { tracker, polls, append } = yield* makeWireFixture([SESSION_A, SESSION_B]);

      const firstA = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(turnLine(1, "completed", "k3.1-pro"));
      assert.isUndefined(yield* firstA(endTurn));
      const cancelledA = yield* tracker.watchPromptOutcome(SESSION_A);
      assert.isUndefined(yield* cancelledA(cancelledTurn));
      assert.isUndefined(yield* tracker.executedModel(SESSION_A));
      yield* Queue.take(polls);

      const oldA = yield* tracker.watchPromptOutcome(SESSION_A);
      const turnB = yield* tracker.watchPromptOutcome(SESSION_B);
      const newA = yield* tracker.watchPromptOutcome(SESSION_A);
      yield* append(usageLine("kimi-code/k3") + turnLine(1, "completed", "k3"), SESSION_B);
      yield* append(turnLine(2, "completed", "k3.1-pro"), SESSION_A);
      assert.isUndefined(yield* oldA(endTurn));
      assert.isUndefined(yield* turnB(endTurn));
      assert.strictEqual(yield* tracker.executedModel(SESSION_B), "kimi-code/k3");
      assert.isUndefined(yield* tracker.executedModel(SESSION_A));
      assert.isUndefined(yield* newA(endTurn));
      assert.strictEqual(yield* tracker.executedModel(SESSION_A), "k3.1-pro");
      // Drain polls queued by oldA, turnB, and newA before running timeout loop.
      yield* Queue.take(polls);
      yield* Queue.take(polls);
      yield* Queue.take(polls);

      const invalid = yield* tracker.watchPromptOutcome("../escape");
      assert.isUndefined(yield* invalid(endTurn));
      assert.isUndefined(yield* tracker.executedModel("../escape"));

      const silent = yield* tracker.watchPromptOutcome(SESSION_A);
      const pending = yield* silent(endTurn).pipe(Effect.forkChild);
      for (let i = 0; i < 40; i++) {
        yield* Queue.take(polls);
        yield* TestClock.adjust("50 millis");
      }
      yield* Queue.take(polls);
      assert.isUndefined(yield* Fiber.join(pending));
      assert.isUndefined(yield* tracker.executedModel(SESSION_A));
    }),
  );
});
