import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type { PluginToolDefinition, PluginTools as Tools } from "../contracts.ts";
import { unimplemented } from "../unimplemented.ts";

type RegisteredPluginTool = {
  readonly pluginId: string;
  readonly tool: PluginToolDefinition;
};

export class PluginTools extends Context.Service<
  PluginTools,
  {
    readonly registry: Ref.Ref<ReadonlyMap<string, RegisteredPluginTool>>;
    readonly register: (
      pluginId: string,
      tool: PluginToolDefinition,
    ) => Effect.Effect<ReturnType<Tools["register"]>, Error>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/tools/PluginTools") {}

export const layer = Layer.effect(
  PluginTools,
  Effect.gen(function* () {
    return PluginTools.of({
      registry: yield* Ref.make<ReadonlyMap<string, RegisteredPluginTool>>(new Map()),
      register: Effect.fn("PluginTools.register")(() => unimplemented("ctx.tools.register")),
      releasePlugin: Effect.fn("PluginTools.releasePlugin")(() => Effect.void),
    });
  }),
);
