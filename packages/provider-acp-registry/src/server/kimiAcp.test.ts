import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { makeKimiPromptOutcomeWatch } from "./kimiAcp.ts";

const SESSION_ID = "session_06abd65a-ab8c-4f7a-a504-9b105fc7cd0d";
const endTurn = { stopReason: "end_turn" } as const;
// Records trimmed from Kimi Code 2.5.3's wire.jsonl after the follow-up model request failed.
const failedTurn = (turnId: number) =>
  JSON.stringify({
    type: "turn.ended",
    agentId: "main",
    turnId,
    reason: "failed",
    error: {
      code: "provider.overloaded",
      message: "upstream overloaded",
      name: "APIProviderOverloadedError",
      details: { statusCode: 500 },
      retryable: true,
    },
    durationMs: 138873,
    time: 1794813146537,
  }) + "\n";
const completedTurn = (turnId: number) =>
  JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "completed" }) + "\n";

it.layer(NodeServices.layer)("makeKimiPromptOutcomeWatch", (it) => {
  it.effect("fails only the turn this prompt ended, once Kimi writes its outcome", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const agentDirectory = path.join(home, "sessions", "wd_proj_1", SESSION_ID, "agents", "main");
      yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
      const wire = path.join(agentDirectory, "wire.jsonl");
      // An earlier turn's failure is history, not this prompt's outcome.
      yield* fileSystem.writeFileString(wire, failedTurn(0));
      const append = (text: string) => fileSystem.writeFileString(wire, text, { flag: "a" });
      // Signals once a poll has closed the log, so the check is already waiting for its next poll.
      const polls = yield* Queue.unbounded<void>();
      const watch = yield* makeKimiPromptOutcomeWatch(home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          open: (path, options) =>
            Effect.addFinalizer(() => Queue.offer(polls, undefined)).pipe(
              Effect.andThen(fileSystem.open(path, options)),
            ),
        }),
      );

      const completed = yield* watch(SESSION_ID);
      yield* append(completedTurn(1));
      assert.isUndefined(yield* completed(endTurn));
      yield* Queue.take(polls);

      // Kimi answers the prompt before `turn.ended` reaches disk.
      const failed = yield* watch(SESSION_ID);
      yield* append(failedTurn(2).slice(0, 40));
      const pending = yield* failed(endTurn).pipe(Effect.forkChild);
      yield* Queue.take(polls);
      yield* append(failedTurn(2).slice(40));
      yield* TestClock.adjust("50 millis");
      assert.deepStrictEqual(yield* Fiber.join(pending), {
        class: "provider_error",
        message: "upstream overloaded",
        code: "provider.overloaded",
        retryable: true,
      });
    }),
  );

  it.effect(
    "classifies Kimi quota exhaustion and 429 responses as usage_limit while leaving billing errors as provider_error",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        const agentDirectory = path.join(
          home,
          "sessions",
          "wd_proj_1",
          SESSION_ID,
          "agents",
          "main",
        );
        yield* fileSystem.makeDirectory(agentDirectory, { recursive: true });
        const wire = path.join(agentDirectory, "wire.jsonl");
        const append = (text: string) => fileSystem.writeFileString(wire, text, { flag: "a" });
        const watch = yield* makeKimiPromptOutcomeWatch(home);

        const cases = [
          {
            error: {
              code: "provider.api_error",
              name: "APIProviderQuotaExhaustedError",
              message:
                "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
              details: { requestId: null, statusCode: 429, traceId: "trace-1" },
              retryable: false,
            },
            expectedClass: "usage_limit",
          },
          {
            error: {
              code: "provider.api_error",
              message: "Too many requests",
              details: { statusCode: 429 },
              retryable: true,
            },
            expectedClass: "usage_limit",
          },
          {
            error: {
              code: "provider.api_error",
              message: "You've reached your 5-hour usage limit.",
              retryable: false,
            },
            expectedClass: "usage_limit",
          },
          {
            error: {
              code: "provider.api_error",
              message: "Insufficient balance; usage limit requires top-up.",
              details: { statusCode: 402 },
              retryable: false,
            },
            expectedClass: "provider_error",
          },
        ] as const;

        for (const [index, entry] of cases.entries()) {
          const check = yield* watch(SESSION_ID);
          yield* append(
            JSON.stringify({
              type: "turn.ended",
              agentId: "main",
              turnId: index,
              reason: "failed",
              error: entry.error,
              continuation: "none",
            }) + "\n",
          );
          const failure = yield* check(endTurn);
          assert.strictEqual(failure?.class, entry.expectedClass);
          assert.strictEqual(failure?.code, entry.error.code);
          assert.strictEqual(failure?.retryable, entry.error.retryable);
        }
      }),
  );
});
