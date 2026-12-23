import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * `ListGlossaryTerms` request with `GlossaryIdentifier` injected from the bound {@link Glossary}.
 */
export interface ListGlossaryTermsRequest extends Omit<
  glue.ListGlossaryTermsRequest,
  "GlossaryIdentifier"
> {}

/**
 * Runtime binding for the `ListGlossaryTerms` operation (IAM action `glue:ListGlossaryTerms`):
 * lists the terms of the bound {@link Glossary}, a page at a time, each with its id, name and short description.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.ListGlossaryTermsHttp)`.
 * ### Listing Terms
 * **Example:** List the glossary's terms
 * ```typescript
 * const listGlossaryTerms = yield* AWS.Glue.ListGlossaryTerms(glossary);
 *
 * const { Items } = yield* listGlossaryTerms();
 * ```
 *
 * @binding
 */
export interface ListGlossaryTerms extends Binding.Service<
  ListGlossaryTerms,
  "AWS.Glue.ListGlossaryTerms",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request?: ListGlossaryTermsRequest,
    ) => Effect.Effect<glue.ListGlossaryTermsResponse, glue.ListGlossaryTermsError, RuntimeContext>
  >
> {}
export const ListGlossaryTerms = Binding.Service<ListGlossaryTerms>("AWS.Glue.ListGlossaryTerms");
