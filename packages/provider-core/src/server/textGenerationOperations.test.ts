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

describe("generateWarmUp", () => {
  it("passes plainText: true and accepts non-JSON replies without decoding JSON", async () => {
    const seen: Array<{ prompt: string; plainText: boolean | undefined }> = [];
    const textGeneration = fromRunner("test", (request) => {
      seen.push({ prompt: request.prompt, plainText: request.plainText });
      if (request.plainText === true) {
        return Effect.succeed("pong" as typeof request.outputSchema.Type);
      }
      return decodeJsonReply(request, "test", "pong");
    });

    const result = await textGeneration
      .generateWarmUp({
        cwd: "/",
        prompt: "Reply with pong",
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
      })
      .pipe(Effect.runPromise);

    expect(result).toEqual({ ok: true });
    expect(seen).toEqual([{ prompt: "Reply with pong", plainText: true }]);
  });

  it("rejects empty or whitespace-only warm-up replies in both run and runPlainText branches", async () => {
    const modelSelection = { instanceId: ProviderInstanceId.make("test"), model: "test" };
    const defaultRunner = fromRunner("test", (request) =>
      Effect.succeed("   \n" as typeof request.outputSchema.Type),
    );
    const defaultError = await defaultRunner
      .generateWarmUp({ cwd: "/", prompt: "Reply with OK", modelSelection })
      .pipe(Effect.flip, Effect.runPromise);
    expect(defaultError._tag).toBe("TextGenerationError");
    expect(defaultError.operation).toBe("generateWarmUp");

    const plainTextRunner = fromRunner("test", () => Effect.die("unused"), {
      runPlainText: () => Effect.succeed("  \t "),
    });
    const plainError = await plainTextRunner
      .generateWarmUp({ cwd: "/", prompt: "Reply with OK", modelSelection })
      .pipe(Effect.flip, Effect.runPromise);
    expect(plainError._tag).toBe("TextGenerationError");
    expect(plainError.operation).toBe("generateWarmUp");
  });
});
