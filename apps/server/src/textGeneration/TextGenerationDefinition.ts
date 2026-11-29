import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Context from "effect/Context";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- keep the public tag stable across the lazy split.
  "t3/textGeneration/TextGeneration",
) {}

import type {
  ListTextGeneratorModelsInput,
  ListTextGeneratorModelsResult,
  ProviderInstanceId,
  TextGeneratorError,
} from "@t3tools/contracts";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type * as Effect from "effect/Effect";
/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- keep the public tag stable across the lazy split.
  "t3/textGeneration/TextGenerators",
) {}
