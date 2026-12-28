import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * Runtime binding for the `UpdateGlossaryTerm` operation (IAM action `glue:UpdateGlossaryTerm`):
 * renames one term, by its id, or changes its descriptions. A member left out keeps its value.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.UpdateGlossaryTermHttp)`.
 * ### Updating a Term
 * **Example:** Change a term's short description
 * ```typescript
 * const updateGlossaryTerm = yield* AWS.Glue.UpdateGlossaryTerm(glossary);
 *
 * yield* updateGlossaryTerm({ Identifier: termId, ShortDescription: "Below zero." });
 * ```
 *
 * @binding
 */
export interface UpdateGlossaryTerm extends Binding.Service<
  UpdateGlossaryTerm,
  "AWS.Glue.UpdateGlossaryTerm",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request: glue.UpdateGlossaryTermRequest,
    ) => Effect.Effect<
      glue.UpdateGlossaryTermResponse,
      glue.UpdateGlossaryTermError,
      RuntimeContext
    >
  >
> {}
export const UpdateGlossaryTerm = Binding.Service<UpdateGlossaryTerm>(
  "AWS.Glue.UpdateGlossaryTerm",
);
