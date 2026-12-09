import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { PluginTextGeneration as TextGeneration } from "../contracts.ts";
import { unimplemented } from "../unimplemented.ts";

export class PluginTextGeneration extends Context.Service<
  PluginTextGeneration,
  {
    readonly generate: (
      pluginId: string,
      input: Parameters<TextGeneration["generate"]>[0],
    ) => Effect.Effect<{ text: string }, Error>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/textGeneration/PluginTextGeneration") {}

export const layer = Layer.succeed(PluginTextGeneration, {
  generate: Effect.fn("PluginTextGeneration.generate")(() =>
    unimplemented("ctx.textGeneration.generate"),
  ),
  releasePlugin: Effect.fn("PluginTextGeneration.releasePlugin")(() => Effect.void),
});
