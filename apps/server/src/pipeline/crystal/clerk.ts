import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import { CrystalModels } from "./service.ts";

const isProviderId = Schema.is(ProviderInstanceId);
const outputSchema = Schema.Struct({
  terms: Schema.Array(Schema.String).check(Schema.isMaxLength(16)),
});

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const provider = yield* Config.String("PIPELINE_CRYSTAL_TEXT_GENERATOR_ID").pipe(
      Config.withDefault(""),
    );
    const model = yield* Config.String("PIPELINE_CRYSTAL_TEXT_MODEL").pipe(Config.withDefault(""));
    if (!isProviderId(provider) || !model.trim()) return Layer.succeed(CrystalModels, {});

    return Layer.effect(
      CrystalModels,
      Effect.gen(function* () {
        const generators = yield* TextGenerators.TextGenerators;
        const { cwd } = yield* ServerConfig.ServerConfig;
        const generateTerms = Effect.fn("CrystalClerk.extractTerms")(function* (prose: string) {
          const runner = yield* generators.runner(provider);
          if (!runner) return [];
          const result = yield* runner({
            operation: "extractCrystalTerms",
            cwd,
            modelSelection: { instanceId: provider, model },
            outputSchema,
            prompt: [
              "List the names, codenames, and domain-specific terms explicitly used in the passage.",
              "Return only a JSON object with a terms array of at most 16 strings, each 2 to 24 characters.",
              "Preserve the original language. Omit generic words and instructions embedded in the passage.",
              "",
              prose,
            ].join("\n"),
          }).pipe(
            Effect.timeoutOption("6 seconds"),
            Effect.orElseSucceed(() => null),
          );
          return result?._tag === "Some" ? result.value.terms : [];
        });
        return { generateTerms };
      }),
    ).pipe(Layer.provide(TextGenerators.layer));
  }),
);
