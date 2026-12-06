import { ManagedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { McpClient, McpProtocol, type McpSchema } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import { ServerSettingsService } from "../serverSettings.ts";

const TOOL_NAME_MAX_LENGTH = 64;
const SEPARATOR = "__";

/** The name T3 lists a managed server's tool under, unique across servers. */
export const managedToolName = (serverId: string, toolName: string): string =>
  `${serverId}${SEPARATOR}${toolName}`.slice(0, TOOL_NAME_MAX_LENGTH);

/** Values of `${NAME}` in an HTTP header come from the server's own environment list. */
export const expandManagedHeaders = (
  headers: Readonly<Record<string, string>>,
  environment: ReadonlyMap<string, string>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value.replace(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_match, key: string) => environment.get(key) ?? "",
      ),
    ]),
  );

const plainEnvironment = (server: ManagedMcpServer): ReadonlyMap<string, string> =>
  new Map(
    server.environment.flatMap((variable) =>
      typeof variable.value === "string" ? [[variable.name, variable.value] as const] : [],
    ),
  );

export const managedToolError = (text: string): McpSchema.CallToolResult =>
  ({ content: [{ type: "text", text }], isError: true }) as McpSchema.CallToolResult;

/** Lists tools on T3's MCP server; McpHttpServer implements it with the access checks. */
export class ManagedToolRegistry extends Context.Service<
  ManagedToolRegistry,
  {
    readonly add: (
      tool: McpSchema.Tool,
      call: (payload: unknown) => Effect.Effect<McpSchema.CallToolResult>,
    ) => Effect.Effect<void>;
    readonly toolsChanged: Effect.Effect<void>;
  }
>()("t3/mcp/ManagedMcpGateway/ManagedToolRegistry") {}

interface Route {
  readonly client: McpClient.McpClient;
  readonly tool: McpSchema.Tool;
}

/** Which listed tools belong to a managed server, and which of those are connected now. */
export class ManagedMcpRoutes extends Context.Service<
  ManagedMcpRoutes,
  { readonly routes: Map<string, Route>; readonly owners: Map<string, string> }
>()("t3/mcp/ManagedMcpGateway/ManagedMcpRoutes") {
  static readonly layer = Layer.sync(ManagedMcpRoutes, () => ({
    routes: new Map(),
    owners: new Map(),
  }));
}

/** Tools of a server that is gone or reconnecting stay registered but are not listed. */
export const isHiddenManagedTool = (
  { routes, owners }: ManagedMcpRoutes["Service"],
  name: string,
): boolean => owners.has(name) && !routes.has(name);

const isSameServer = Schema.toEquivalence(ManagedMcpServer);

/**
 * Connects every enabled managed MCP server and lists its tools on T3's own MCP server,
 * so each provider session reaches them through `t3-code` without its own config.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* ManagedToolRegistry;
    const settings = yield* ServerSettingsService;
    const context = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
    >();
    const hostEnvironment = yield* HostProcess.Environment;
    const { routes, owners } = yield* ManagedMcpRoutes;
    const connections = yield* FiberMap.make<string>();
    const running = new Map<string, ManagedMcpServer>();

    const register = Effect.fn("ManagedMcpGateway.register")(function* (
      serverId: string,
      client: McpClient.McpClient,
      tool: McpSchema.Tool,
    ) {
      const name = managedToolName(serverId, tool.name);
      routes.set(name, { client, tool });
      if (owners.get(name) === serverId) return name;
      owners.set(name, serverId);
      yield* registry.add({ ...tool, name } as McpSchema.Tool, (payload) => {
        const route = routes.get(name);
        if (route === undefined) {
          return Effect.succeed(managedToolError(`MCP server ${serverId} is not connected.`));
        }
        return route.client
          .callTool({
            tool: route.tool,
            arguments: payload as Record<string, unknown> | undefined,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.succeed(managedToolError(`MCP server ${serverId} failed: ${cause.message}`)),
            ),
          );
      });
      return name;
    });

    const openTransport = Effect.fn("ManagedMcpGateway.openTransport")(function* (
      transport: ManagedMcpServer["transport"],
      environment: ReadonlyMap<string, string>,
    ) {
      if (transport.type === "http") {
        return yield* McpClient.http({
          protocol: McpProtocol.v2025_11_25,
          url: transport.url,
          headers: expandManagedHeaders(transport.headers, environment),
        });
      }
      const command = yield* resolveSpawnCommand(transport.command, transport.args);
      return yield* McpClient.stdio({
        protocol: McpProtocol.v2025_11_25,
        command: ChildProcess.make(command.command, command.args, {
          shell: command.shell,
          env: { ...hostEnvironment, ...Object.fromEntries(environment) },
          ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
        }),
      });
    });

    const connect = Effect.fn("ManagedMcpGateway.connect")(
      function* (config: ManagedMcpServer) {
        const transport = yield* openTransport(config.transport, plainEnvironment(config));
        const client = yield* McpClient.make({
          name: "T3 Code",
          version: packageJson.version,
        }).pipe(Effect.provideService(McpClient.Transport, transport));
        const tools = yield* client.listTools();
        const names = yield* Effect.forEach(tools, (tool) => register(config.id, client, tool));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const name of names) routes.delete(name);
          }),
        );
        yield* registry.toolsChanged;
        return yield* Effect.never;
      },
      Effect.scoped,
      (effect, config) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("managed MCP server is unavailable", { server: config.id, cause }),
          ),
        ),
      Effect.provide(context),
    );

    const apply = Effect.fn("ManagedMcpGateway.apply")(function* (
      servers: ReadonlyArray<ManagedMcpServer>,
    ) {
      const wanted = new Map(
        servers.filter((entry) => entry.enabled).map((entry) => [entry.id, entry] as const),
      );
      let removed = false;
      for (const [id, current] of running) {
        const next = wanted.get(id);
        if (next !== undefined && isSameServer(next, current)) continue;
        running.delete(id);
        removed = true;
        yield* FiberMap.remove(connections, id);
      }
      for (const [id, config] of wanted) {
        if (running.has(id)) continue;
        running.set(id, config);
        yield* FiberMap.run(connections, id, connect(config));
      }
      // A connecting server notifies once its tools are listed.
      if (removed) yield* registry.toolsChanged;
    });

    yield* apply((yield* settings.getSettings).managedMcpServers).pipe(
      Effect.catchCause((cause) => Effect.logWarning("could not read managed MCP servers", cause)),
    );
    yield* settings.streamChanges.pipe(
      Stream.map((next) => next.managedMcpServers),
      Stream.runForEach(apply),
      Effect.forkScoped,
    );
  }),
);
