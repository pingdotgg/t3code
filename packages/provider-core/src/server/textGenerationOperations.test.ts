import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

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

it("returns an ordered split commit plan through the shared provider runner", () =>
  Effect.gen(function* () {
    const generation = fromRunner("Test", (request) =>
      decodeJsonReply(
        request,
        "Test",
        JSON.stringify({
          commits: [
            { subject: " Add schema.\nExtra prose", body: "  Foundation  ", hunkIds: [" h1 "] },
            { subject: "Use schema", body: "", hunkIds: ["h2", "h3"] },
          ],
        }),
      ),
    );
    const plan = yield* generation.generateCommitPlan({
      cwd: "/repo",
      branch: "feature/schema",
      changeUnitSummary: "h1 schema; h2 implementation; h3 tests",
      annotatedPatch: "h1 +schema\nh2 +implementation\nh3 +tests",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    });
    expect(plan).toEqual({
      commits: [
        { subject: "Add schema", body: "Foundation", hunkIds: ["h1"] },
        { subject: "Use schema", body: "", hunkIds: ["h2", "h3"] },
      ],
    });
  }).pipe(Effect.runPromise),
);
