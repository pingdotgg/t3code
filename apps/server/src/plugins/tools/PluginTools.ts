import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";
import type { PluginToolDefinition, PluginTools as Tools } from "../contracts.ts";

const defaultTimeoutMs = 60_000;
const maxTimeoutMs = 600_000;

type RegisteredPluginTool = {
  readonly pluginId: string;
  readonly tool: PluginToolDefinition;
  readonly validateInput: (args: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly timeoutMs: number;
};

type ToolHandler = PluginToolDefinition["handler"];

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

const toolProblems = {
  unavailable: "Tool unavailable",
  input: "Tool input does not match inputSchema",
  handler: "Tool handler failed",
  timeout: "Tool handler timed out",
  schema: "Unsupported inputSchema",
  timeoutOption: `timeoutMs must be greater than 0 and at most ${maxTimeoutMs}`,
};

class PluginToolError extends Schema.TaggedError<
  PluginToolError,
  { readonly brand: unique symbol }
>()("PluginToolError", {
  toolName: Schema.String,
  problem: Schema.Literals([
    "unavailable",
    "input",
    "handler",
    "timeout",
    "schema",
    "timeoutOption",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return `${toolProblems[this.problem]}: ${this.toolName}`;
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
    readonly call: (
      name: string,
      args: unknown,
      context: Parameters<ToolHandler>[1],
    ) => Effect.Effect<Awaited<ReturnType<ToolHandler>>, PluginToolError>;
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
      const timeoutMs = tool.timeoutMs ?? defaultTimeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > maxTimeoutMs) {
        return yield* new PluginToolError({ toolName: exposedName, problem: "timeoutOption" });
      }
      const validateInput = yield* Effect.try({
        try: () => {
          // Imported JSON Schema decoders do not require services.
          const schema = SchemaRepresentation.fromJsonSchemaDocument(
            JsonSchema.fromSchemaDraft2020_12(tool.inputSchema),
            { patterns: "apply" },
          ) as Schema.Decoder<unknown>;
          return Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
        },
        catch: (cause) => new PluginToolError({ toolName: exposedName, problem: "schema", cause }),
      });
      const entry = { pluginId, tool, validateInput, timeoutMs };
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
    call: Effect.fn("PluginTools.call")(function* (name, args, context) {
      const entry = (yield* Ref.get(registry)).get(name);
      if (entry === undefined) {
        return yield* new PluginToolError({ toolName: name, problem: "unavailable" });
      }
      yield* entry
        .validateInput(args)
        .pipe(
          Effect.mapError(
            (cause) => new PluginToolError({ toolName: name, problem: "input", cause }),
          ),
        );
      return yield* Effect.tryPromise({
        try: () => entry.tool.handler(args, context),
        catch: (cause) => new PluginToolError({ toolName: name, problem: "handler", cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: entry.timeoutMs,
          orElse: () => Effect.fail(new PluginToolError({ toolName: name, problem: "timeout" })),
        }),
      );
    }),
    releasePlugin: Effect.fn("PluginTools.releasePlugin")((pluginId) =>
      remove((entry) => entry.pluginId === pluginId),
    ),
  });
});

export const layer = Layer.effect(PluginTools, make);
