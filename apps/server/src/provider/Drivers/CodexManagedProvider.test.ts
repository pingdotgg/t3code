import { assert, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";

import { withSignInAccess } from "./CodexManagedProvider.ts";

const refused = new TextGenerationError({
  operation: "generateThreadTitle",
  detail:
    "Codex CLI command failed: ERROR: The 'gpt-removed' model is not supported when using Codex with a ChatGPT account.",
  modelRejected: true,
});

it.effect("keeps a refused model marked through managed Codex's sign-in lock", () =>
  Effect.gen(function* () {
    const error = yield* withSignInAccess(
      (task) => task,
      "generateThreadTitle",
      Effect.fail(refused),
    ).pipe(Effect.flip);

    assert.strictEqual(error, refused);
  }),
);

it.effect("rewords a sign-in change as a text generation failure", () =>
  Effect.gen(function* () {
    const error = yield* withSignInAccess(
      () =>
        Effect.fail(
          new ProviderSetupError({
            instanceId: ProviderInstanceId.make("codex"),
            operation: "session",
            detail: "Provider sign-in is changing. Try again after it finishes.",
          }),
        ),
      "generateThreadTitle",
      Effect.succeed("unused"),
    ).pipe(Effect.flip);

    assert.deepInclude(error, {
      _tag: "TextGenerationError",
      operation: "generateThreadTitle",
      detail: "Provider sign-in is changing. Try again after it finishes.",
    });
  }),
);
