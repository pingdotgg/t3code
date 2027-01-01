import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * `GetGlossary` request with `Identifier` injected from the bound {@link Glossary}.
 */
export interface GetGlossaryRequest extends Omit<glue.GetGlossaryRequest, "Identifier"> {}

/**
 * Runtime binding for the `GetGlossary` operation (IAM action `glue:GetGlossary`):
 * reads the bound {@link Glossary}: its name, description and when it was created and last changed.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.GetGlossaryHttp)`.
 * ### Reading a Glossary
 * **Example:** Read the glossary's description
 * ```typescript
 * const getGlossary = yield* AWS.Glue.GetGlossary(glossary);
 *
 * const { Name, Description } = yield* getGlossary();
 * ```
 *
 * @binding
 */
export interface GetGlossary extends Binding.Service<
  GetGlossary,
  "AWS.Glue.GetGlossary",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request?: GetGlossaryRequest,
    ) => Effect.Effect<glue.GetGlossaryResponse, glue.GetGlossaryError, RuntimeContext>
  >
> {}
export const GetGlossary = Binding.Service<GetGlossary>("AWS.Glue.GetGlossary");
