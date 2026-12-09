import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type { PluginToolDefinition, PluginTools as Tools } from "../contracts.ts";

type RegisteredPluginTool = {
  readonly pluginId: string;
  readonly tool: PluginToolDefinition;
};

type McpRegistration = {
  readonly isBuiltIn: (name: string) => boolean;
  readonly listChanged: Effect.Effect<void>;
};

class DuplicatePluginTool extends Schema.TaggedError<
  DuplicatePluginTool,
  { readonly brand: unique symbol }
>()("DuplicatePluginTool", { toolName: Schema.String }) {
  override get message() {
    return `MCP tool name already registered: ${this.toolName}`;
  }
}

export class PluginTools extends Context.Service<
  PluginTools,
  {
    readonly registry: Ref.Ref<ReadonlyMap<string, RegisteredPluginTool>>;
    readonly connectMcp: (registration: McpRegistration) => Effect.Effect<void>;
    readonly register: (
      pluginId: string,
      tool: PluginToolDefinition,
    ) => Effect.Effect<ReturnType<Tools["register"]>, Error>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/tools/PluginTools") {}

const make = Effect.gen(function* () {
  const registry = yield* Ref.make<ReadonlyMap<string, RegisteredPluginTool>>(new Map());
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let mcp: McpRegistration | undefined;

  const remove = Effect.fn("PluginTools.remove")(function* (
    matches: (entry: RegisteredPluginTool) => boolean,
  ) {
    const changed = yield* Ref.modify(registry, (current) => {
      const remaining = new Map([...current].filter(([, entry]) => !matches(entry)));
      return remaining.size === current.size ? [false, current] : [true, remaining];
    });
    if (changed && mcp !== undefined) yield* mcp.listChanged;
  });

  return PluginTools.of({
    registry,
    connectMcp: Effect.fn("PluginTools.connectMcp")((registration) =>
      Effect.sync(() => {
        mcp = registration;
      }),
    ),
    register: Effect.fn("PluginTools.register")(function* (pluginId, tool) {
      const exposedName = `plugin_${pluginId.toLowerCase().replace(/[^a-z0-9]/gu, "_")}_${tool.name}`;
      if (mcp?.isBuiltIn(tool.name)) return yield* new DuplicatePluginTool({ toolName: tool.name });
      const entry = { pluginId, tool };
      const registered = yield* Ref.modify(registry, (current) =>
        current.has(exposedName) || mcp?.isBuiltIn(exposedName)
          ? [false, current]
          : [true, new Map(current).set(exposedName, entry)],
      );
      if (!registered) {
        return yield* new DuplicatePluginTool({ toolName: exposedName });
      }
      if (mcp !== undefined) yield* mcp.listChanged;
      return {
        exposedName,
        dispose: () => runSync(remove((registered) => registered === entry)),
      };
    }),
    releasePlugin: Effect.fn("PluginTools.releasePlugin")((pluginId) =>
      remove((entry) => entry.pluginId === pluginId),
    ),
  });
});

export const layer = Layer.effect(PluginTools, make);
