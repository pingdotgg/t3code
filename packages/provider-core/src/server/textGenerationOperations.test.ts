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

it.each([
  { count: 3, omitted: false, invalidIndex: false },
  { count: 61, omitted: false, invalidIndex: false },
  { count: 61, omitted: true, invalidIndex: false },
  { count: 3, omitted: false, invalidIndex: true },
])(
  "assigns every change unit through the provider runner: $count / omitted $omitted / invalid $invalidIndex",
  ({ count, omitted, invalidIndex }) =>
    Effect.gen(function* () {
      const ids = Array.from(
        { length: count },
        (_, index) => `H${String(index + 1).padStart(3, "0")}`,
      );
      const assignments = Object.fromEntries(
        ids
          .filter((id) => !omitted || !["H052", "H060", "H061"].includes(id))
          .map((id, index) => [id, invalidIndex ? 2 : index === 0 ? 0 : 1]),
      );
      const generation = fromRunner("Test", (request) =>
        decodeJsonReply(
          request,
          "Test",
          JSON.stringify({
            commits: [
              { subject: " Add schema.\nExtra prose", body: "  Foundation  " },
              { subject: "Use schema", body: "" },
            ],
            assignments,
          }),
        ),
      );
      const operation = generation.generateCommitPlan({
        cwd: "/repo",
        branch: "feature/schema",
        changeUnitSummary: ids
          .map((id, index) => `${id}\tsrc/test/resources/case-${index}.php.txt\twhole-file change`)
          .join("\n"),
        annotatedPatch: ids.map((id) => `### ${id}\n+fixture`).join("\n"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
      });
      if (omitted || invalidIndex) {
        const error = yield* operation.pipe(Effect.flip);
        expect(error._tag).toBe("TextGenerationError");
        if (invalidIndex) expect(error.message).toContain("missing commit index 2");
      } else {
        expect(yield* operation).toEqual({
          commits: [
            { subject: "Add schema", body: "Foundation", hunkIds: [ids[0]] },
            { subject: "Use schema", body: "", hunkIds: ids.slice(1) },
          ],
        });
      }
    }),
);
