import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * Runtime binding for the `GetGlossaryTerm` operation (IAM action `glue:GetGlossaryTerm`):
 * reads one term by its id: its name and both descriptions. The id is a `GlossaryTerm`'s `termId`, or one {@link ListGlossaryTerms} or {@link CreateGlossaryTerm} returned. A term that is gone fails with the typed `EntityNotFoundException`.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.GetGlossaryTermHttp)`.
 * ### Reading a Term
 * **Example:** Read a term's definition
 * ```typescript
 * const getGlossaryTerm = yield* AWS.Glue.GetGlossaryTerm(glossary);
 *
 * const { Name, LongDescription } = yield* getGlossaryTerm({ Identifier: termId });
 * ```
 *
 * @binding
 */
export interface GetGlossaryTerm extends Binding.Service<
  GetGlossaryTerm,
  "AWS.Glue.GetGlossaryTerm",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request: glue.GetGlossaryTermRequest,
    ) => Effect.Effect<glue.GetGlossaryTermResponse, glue.GetGlossaryTermError, RuntimeContext>
  >
> {}
export const GetGlossaryTerm = Binding.Service<GetGlossaryTerm>("AWS.Glue.GetGlossaryTerm");
