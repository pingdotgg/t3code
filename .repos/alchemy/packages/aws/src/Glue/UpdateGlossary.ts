import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * `UpdateGlossary` request with `Identifier` injected from the bound {@link Glossary}.
 */
export interface UpdateGlossaryRequest extends Omit<glue.UpdateGlossaryRequest, "Identifier"> {}

/**
 * Runtime binding for the `UpdateGlossary` operation (IAM action `glue:UpdateGlossary`):
 * renames the bound {@link Glossary} or changes its description. A stack that also sets them puts its own values back on the next deploy.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.UpdateGlossaryHttp)`.
 * ### Updating a Glossary
 * **Example:** Change the description
 * ```typescript
 * const updateGlossary = yield* AWS.Glue.UpdateGlossary(glossary);
 *
 * yield* updateGlossary({ Description: "What the bank's words mean." });
 * ```
 *
 * @binding
 */
export interface UpdateGlossary extends Binding.Service<
  UpdateGlossary,
  "AWS.Glue.UpdateGlossary",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request?: UpdateGlossaryRequest,
    ) => Effect.Effect<glue.UpdateGlossaryResponse, glue.UpdateGlossaryError, RuntimeContext>
  >
> {}
export const UpdateGlossary = Binding.Service<UpdateGlossary>("AWS.Glue.UpdateGlossary");
