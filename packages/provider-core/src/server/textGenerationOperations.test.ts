import { ProviderInstanceId } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner, timeoutResponse } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("timeoutResponse", () => {
  effectIt.effect("does not cut an answer off before something waits for it", () =>
    Effect.gen(function* () {
      const needed = yield* Deferred.make<void>();
      const timed = timeoutResponse({
        operation: "generateBranchName",
        responseTimeout: "20 seconds",
        responseNeeded: Deferred.await(needed),
      });
      const late = yield* Effect.sleep("24 seconds").pipe(
        Effect.as("answer"),
        timed,
        Effect.forkChild,
      );
      const hung = yield* Effect.never.pipe(timed, Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(late)).toBe("answer");
      yield* Deferred.succeed(needed, undefined);
      expect((yield* Fiber.join(hung)).detail).toBe("Timed out after 20 seconds.");
    }),
  );
});
