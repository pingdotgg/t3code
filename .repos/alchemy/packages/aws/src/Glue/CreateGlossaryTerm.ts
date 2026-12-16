import type * as glue from "@distilled.cloud/aws/glue";
import * as Binding from "alchemy/Binding";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Effect from "effect/Effect";
import type { Glossary } from "./Glossary.ts";

/**
 * `CreateGlossaryTerm` request with `GlossaryIdentifier` injected from the bound {@link Glossary}.
 */
export interface CreateGlossaryTermRequest extends Omit<
  glue.CreateGlossaryTermRequest,
  "GlossaryIdentifier"
> {}

/**
 * Runtime binding for the `CreateGlossaryTerm` operation (IAM action `glue:CreateGlossaryTerm`):
 * adds a term to the bound {@link Glossary} at runtime, for terms a stack does not declare. A name the glossary already has fails with the typed `AlreadyExistsException`.
 *
 * Glossaries and terms have no ARN, so the action is granted on `*`.
 * Provide the implementation with
 * `Effect.provide(AWS.Glue.CreateGlossaryTermHttp)`.
 * ### Creating Terms
 * **Example:** Add a term
 * ```typescript
 * const createGlossaryTerm = yield* AWS.Glue.CreateGlossaryTerm(glossary);
 *
 * const { Id } = yield* createGlossaryTerm({
 *   Name: "Overdrawn",
 *   ShortDescription: "An account whose balance is below zero.",
 * });
 * ```
 *
 * @binding
 */
export interface CreateGlossaryTerm extends Binding.Service<
  CreateGlossaryTerm,
  "AWS.Glue.CreateGlossaryTerm",
  (
    glossary: Glossary,
  ) => Effect.Effect<
    (
      request: CreateGlossaryTermRequest,
    ) => Effect.Effect<
      glue.CreateGlossaryTermResponse,
      glue.CreateGlossaryTermError,
      RuntimeContext
    >
  >
> {}
export const CreateGlossaryTerm = Binding.Service<CreateGlossaryTerm>(
  "AWS.Glue.CreateGlossaryTerm",
);
