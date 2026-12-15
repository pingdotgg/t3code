import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * Runtime binding for the `DeleteGlossaryTerm` operation (IAM action `glue:DeleteGlossaryTerm`):
 * deletes one term by its id. Deleting a term that is gone succeeds. Use it for terms made at runtime: a term a stack declares is made again on the next deploy.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.DeleteGlossaryTermHttp)`.
 * ### Deleting a Term
 * **Example:** Delete a term
 * ```typescript
 * const deleteGlossaryTerm = yield* AWS.Glue.DeleteGlossaryTerm(glossary);
 *
 * yield* deleteGlossaryTerm({ Identifier: termId });
 * ```
 *
 * @binding
 */
export interface DeleteGlossaryTerm extends Binding.Service<
  DeleteGlossaryTerm,
  "AWS.Glue.DeleteGlossaryTerm",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request: glue.DeleteGlossaryTermRequest,
    ) => Effect.Effect<
      glue.DeleteGlossaryTermResponse,
      glue.DeleteGlossaryTermError,
      RuntimeContext
    >
  >
> {}
export const DeleteGlossaryTerm = Binding.Service<DeleteGlossaryTerm>(
  "AWS.Glue.DeleteGlossaryTerm",
);
