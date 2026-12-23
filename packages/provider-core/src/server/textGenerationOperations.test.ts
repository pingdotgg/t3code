import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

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

describe("generateCommitMessage", () => {
  it.effect("keeps a long subject and its final period under repository conventions", () =>
    Effect.gen(function* () {
      const subject =
        "The greeting helper now accepts an optional locale so that callers can translate it.";
      const textGeneration = fromRunner("test", (request) =>
        decodeJsonReply(request, "test", JSON.stringify({ subject, body: "" })),
      );
      const generated = yield* textGeneration.generateCommitMessage({
        cwd: "/",
        branch: "main",
        stagedSummary: "M greet.ts",
        stagedPatch: "+locale",
        policy: { kind: "repo_conventions", inferRepositoryConventions: true },
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      });
      expect(generated.subject).toBe(subject);
    }),
  );
});
