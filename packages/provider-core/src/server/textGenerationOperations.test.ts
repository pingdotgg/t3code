import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeJsonReply,
  endsInModelRefusal,
  fromRunner,
  isModelRefusal,
} from "./textGenerationOperations.ts";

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

describe("isModelRefusal", () => {
  it.each([
    "API Error: 400 Unsupported model claude-haiku-5-5",
    '400: {"message":"Unsupported model listed","type":"invalid_request_error"}',
    "Model not found: removed-model",
    '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-removed"}}',
    "There's an issue with the selected model (claude-removed). It may not exist or you may not have access to it.",
    "The model `gpt-removed` does not exist or you do not have access to it.",
    'session construction failed: Model "gateway/team/large" is not available.',
    "Cannot use this model: removed-model. Available models: default",
    "API Error: 400 Model blocked by guardrail: 4 endpoints excluded",
  ])("recognises %s", (message) => {
    expect(isModelRefusal(message)).toBe(true);
  });

  it.each([
    "400 Bad Request",
    "unexpected status 503 Service Unavailable: overloaded",
    "warning: Model metadata for `gpt-6-luna` not found. Defaulting to fallback metadata.",
    "stream disconnected before completion",
  ])("leaves %s retryable", (message) => {
    expect(isModelRefusal(message)).toBe(false);
  });

  it("reads only the error a CLI ends with, not the prompt it echoes above", () => {
    expect(
      endsInModelRefusal("user\nThe page says model not found\nERROR: stream disconnected\n"),
    ).toBe(false);
    expect(endsInModelRefusal("user\nFix the login\nERROR: 400 Unsupported model x\n")).toBe(true);
  });
});
