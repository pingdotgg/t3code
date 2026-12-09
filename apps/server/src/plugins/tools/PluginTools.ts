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

type Register = (
  pluginId: string,
  tool: PluginToolDefinition,
) => Effect.Effect<ReturnType<Tools["register"]>, Error>;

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
    readonly register: Register;
    readonly stage: Register;
    readonly publish: (pluginIds: ReadonlySet<string>, expose: () => void) => Effect.Effect<void>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/tools/PluginTools") {}

const make = Effect.gen(function* () {
  const registry = yield* Ref.make<ReadonlyMap<string, RegisteredPluginTool>>(new Map());
  const pending = new Map<string, RegisteredPluginTool>();
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  let mcp: McpRegistration | undefined;

  const remove = Effect.fn("PluginTools.remove")(function* (
    matches: (entry: RegisteredPluginTool) => boolean,
  ) {
    const changed = yield* Ref.modify(registry, (current) => {
      for (const [name, entry] of pending) {
        if (matches(entry)) pending.delete(name);
      }
      const remaining = new Map([...current].filter(([, entry]) => !matches(entry)));
      return remaining.size === current.size ? [false, current] : [true, remaining];
    });
    if (changed && mcp !== undefined) yield* mcp.listChanged;
  });

  const register = (staged: boolean) =>
    Effect.fn(staged ? "PluginTools.stage" : "PluginTools.register")(function* (
      pluginId: string,
      tool: PluginToolDefinition,
    ) {
      const exposedName = `plugin_${pluginId.toLowerCase().replace(/[^a-z0-9]/gu, "_")}_${tool.name}`;
      if (mcp?.isBuiltIn(tool.name)) return yield* new DuplicatePluginTool({ toolName: tool.name });
      const entry = { pluginId, tool };
      const registered = yield* Ref.modify(registry, (current) => {
        if (current.has(exposedName) || pending.has(exposedName) || mcp?.isBuiltIn(exposedName)) {
          return [false, current];
        }
        if (staged) {
          pending.set(exposedName, entry);
          return [true, current];
        }
        return [true, new Map(current).set(exposedName, entry)];
      });
      if (!registered) {
        return yield* new DuplicatePluginTool({ toolName: exposedName });
      }
      if (!staged && mcp !== undefined) yield* mcp.listChanged;
      return {
        exposedName,
        dispose: () => runSync(remove((registered) => registered === entry)),
      };
    });

  return PluginTools.of({
    registry,
    connectMcp: Effect.fn("PluginTools.connectMcp")((registration) =>
      Effect.sync(() => {
        mcp = registration;
      }),
    ),
    register: register(false),
    stage: register(true),
    publish: Effect.fn("PluginTools.publish")(function* (
      pluginIds: ReadonlySet<string>,
      expose: () => void,
    ) {
      const changed = yield* Ref.modify(registry, (current) => {
        const additions = [...pending].filter(([, entry]) => pluginIds.has(entry.pluginId));
        for (const [name] of additions) pending.delete(name);
        // Publish the host's route snapshot in the same synchronous step as the tool batch.
        expose();
        return additions.length === 0
          ? [false, current]
          : [true, new Map([...current, ...additions])];
      });
      if (changed && mcp !== undefined) yield* mcp.listChanged;
    }),
    releasePlugin: Effect.fn("PluginTools.releasePlugin")((pluginId) =>
      remove((entry) => entry.pluginId === pluginId),
    ),
  });
});

export const layer = Layer.effect(PluginTools, make);
