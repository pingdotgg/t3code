import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

it.effect("passes the images of a free-form prompt on to the runner", () =>
  Effect.gen(function* () {
    const seen: Array<unknown> = [];
    const textGeneration = fromRunner("Stub", (request) => {
      seen.push(request.attachments);
      return decodeJsonReply(request, "Stub", '{"transcription":"ok"}');
    });
    const image = {
      type: "image" as const,
      id: "pending-00000000-0000-4000-8000-000000000000-png",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };

    const result = yield* textGeneration.generateTranscriptionPostProcessing({
      cwd: process.cwd(),
      prompt: "What does the screenshot show?",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      attachments: [image],
    });

    assert.strictEqual(result.transcription, "ok");
    assert.deepStrictEqual(seen, [[image]]);
  }),
);
