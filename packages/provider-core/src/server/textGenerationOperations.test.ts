import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { decodeJsonReply, fromRunner, withoutToolFree } from "./textGenerationOperations.ts";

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

it.effect("refuses prompt improvement before a runner that keeps tools sends anything", () =>
  Effect.gen(function* () {
    const sent: Array<string> = [];
    const textGeneration = fromRunner(
      "Stub",
      withoutToolFree("Stub", (request) => {
        sent.push(request.operation);
        return decodeJsonReply(request, "Stub", '{"title":"Fix login","needsRefinement":false}');
      }),
    );
    const modelSelection = { instanceId: ProviderInstanceId.make("pi"), model: "haiku" };

    const error = yield* textGeneration
      .generateImprovedPrompt({ cwd: process.cwd(), prompt: "fix login", modelSelection })
      .pipe(Effect.flip);
    const title = yield* textGeneration.generateThreadTitle({
      cwd: process.cwd(),
      message: "fix login",
      modelSelection,
    });

    assert.strictEqual(error.operation, "generateImprovedPrompt");
    assert.include(error.detail, "Stub cannot run with its tools turned off");
    assert.strictEqual(title.title, "Fix login");
    assert.deepStrictEqual(sent, ["generateThreadTitle"]);
  }),
);
