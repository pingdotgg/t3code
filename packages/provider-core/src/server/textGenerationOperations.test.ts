import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

it.each(["agent", "fallback"] as const)(
  "recursively plans complete hunks and reconciles concerns across reading partitions: %s",
  (mode) =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 8 }, (_, index) => `H${String(index + 1).padStart(3, "0")}`);
      const details = ids.map(
        (id) => `### ${id} : shared.ts\n@@ ${id} @@\n+${id}${"x".repeat(310_000)}\n+end-${id}\n`,
      );
      const inspected = new Set<string>();
      let partitions = 0;
      let reconciliations = 0;
      const generation = fromRunner("Test", (request) => {
        expect(request.prompt.length).toBeLessThanOrEqual(900_000);
        const currentIds = [...request.prompt.matchAll(/^(H\d+)\t/gm)].map((match) => match[1]!);
        const partition = request.prompt.includes("This is a reading-partition pass");
        const reconcile = request.prompt.includes("This is a reconciliation pass");
        const keepDescriptions =
          request.prompt.includes("This is a detailed reading pass") ||
          request.prompt.includes("This reconciliation feeds another reading pass");
        if (partition) partitions++;
        else if (reconcile) {
          reconciliations++;
          for (const id of currentIds) expect(request.prompt).toContain(`description-${id}`);
        } else
          for (const id of currentIds) {
            expect(request.prompt).toContain(details[ids.indexOf(id)]!);
            inspected.add(id);
          }
        return decodeJsonReply(
          request,
          "Test",
          JSON.stringify({
            commits: partition
              ? [
                  { subject: "Read first changes", body: "" },
                  { subject: "Read remaining changes", body: "" },
                ]
              : [
                  {
                    subject: "Update first concern",
                    body: keepDescriptions
                      ? currentIds
                          .filter((id) => ids.indexOf(id) % 2 === 0)
                          .map((id) => `${id}: description-${id}`)
                          .join("\n")
                      : "",
                  },
                  {
                    subject: "Update second concern",
                    body: keepDescriptions
                      ? currentIds
                          .filter((id) => ids.indexOf(id) % 2 === 1)
                          .map((id) => `${id}: description-${id}`)
                          .join("\n")
                      : "",
                  },
                ],
            assignments: Object.fromEntries(
              currentIds.map((id, index) => [
                id,
                partition
                  ? mode === "agent" && index >= Math.ceil(currentIds.length / 2)
                    ? 1
                    : 0
                  : ids.indexOf(id) % 2,
              ]),
            ),
          }),
        );
      });
      const plan = yield* generation.generateCommitPlan({
        cwd: "/repo",
        branch: null,
        changeUnitSummary: ids.map((id) => `${id}\tshared.ts\t@@ ${id} @@`).join("\n"),
        annotatedPatch: details.join("\n"),
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      });
      expect(partitions).toBe(3);
      expect(reconciliations).toBe(3);
      expect([...inspected].sort()).toEqual(ids);
      expect(plan.commits.map((commit) => commit.hunkIds)).toEqual([
        ids.filter((_, index) => index % 2 === 0),
        ids.filter((_, index) => index % 2 === 1),
      ]);
      expect(plan.commits.every((commit) => commit.body === "")).toBe(true);
    }).pipe(Effect.runPromise),
);

it("fails explicitly when a single change unit cannot fit without truncation", () =>
  Effect.gen(function* () {
    let calls = 0;
    const generation = fromRunner("Test", (request) => {
      calls++;
      return decodeJsonReply(
        request,
        "Test",
        JSON.stringify({
          commits: [{ subject: "Update file", body: "" }],
          assignments: { H001: 0 },
        }),
      );
    });
    const error = yield* generation
      .generateCommitPlan({
        cwd: "/repo",
        branch: null,
        changeUnitSummary: "H001\tlarge.ts\twhole-file change",
        annotatedPatch: `### H001 : large.ts\n+${"x".repeat(1_100_000)}`,
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      })
      .pipe(Effect.flip);
    expect(error.message).toContain("single change unit");
    expect(calls).toBe(0);
  }).pipe(Effect.runPromise));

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
    }).pipe(Effect.runPromise),
);
