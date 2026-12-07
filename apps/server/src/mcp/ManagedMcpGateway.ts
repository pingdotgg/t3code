import { ManagedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { McpClient, type McpClientError, McpProtocol, type McpSchema } from "effect/ai";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import { ServerSettingsService } from "../serverSettings.ts";

const TOOL_NAME_MAX_LENGTH = 64;
const SEPARATOR = "__";
const PROBE_INTERVAL = "30 seconds";
const PROBE_TIMEOUT = "5 seconds";
const RECONNECT_DELAY = "1 second";

/** The name T3 lists a managed server's tool under; two tools can still share one. */
export const managedToolName = (serverId: string, toolName: string): string =>
  `${serverId}${SEPARATOR}${toolName}`.slice(0, TOOL_NAME_MAX_LENGTH);

/**
 * Values of `${NAME}` in an HTTP header come from the server's own environment list. An empty
 * value counts as unset: a sensitive variable whose stored secret is gone reads as empty.
 */
export const expandManagedHeaders = (
  headers: Readonly<Record<string, string>>,
  environment: ReadonlyMap<string, string>,
): { readonly headers: Record<string, string>; readonly unset: ReadonlyArray<string> } => {
  const unset = new Set<string>();
  const expanded = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => {
        const resolved = environment.get(key);
        if (resolved === undefined || resolved === "") unset.add(key);
        return resolved ?? "";
      }),
    ]),
  );
  return { headers: expanded, unset: [...unset] };
};

/** A header reads variables the server does not set; retrying cannot fix that. */
class ManagedMcpUnsetVariablesError extends Schema.TaggedError<ManagedMcpUnsetVariablesError>()(
  "ManagedMcpUnsetVariablesError",
  { variables: Schema.Array(Schema.String) },
) {}

// The cap keeps a server that stays down from being polled constantly.
const CONNECT_RETRY = Schedule.exponential(RECONNECT_DELAY).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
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

interface ToolOwner {
  readonly serverId: string;
  readonly toolName: string;
}

interface Route {
  readonly client: McpClient.McpClient;
  readonly tool: McpSchema.Tool;
}

/** A listed name stays reserved for its original tool after disconnects. */
export class ManagedMcpRoutes extends Context.Service<
  ManagedMcpRoutes,
  { readonly routes: Map<string, Route>; readonly owners: Map<string, ToolOwner> }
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
      const owner = owners.get(name);
      if (owner !== undefined && (owner.serverId !== serverId || owner.toolName !== tool.name)) {
        return yield* Effect.logWarning("managed MCP tool name is taken, not listing the tool", {
          server: serverId,
          tool: tool.name,
          name,
          takenBy: owner.serverId,
        });
      }
      if (routes.has(name)) return;
      const route = { client, tool };
      owners.set(name, { serverId, toolName: tool.name });
      routes.set(name, route);
      // Adding again replaces the listed definition, so listing and calling see this tool.
      yield* registry.add({ ...tool, name } as McpSchema.Tool, (payload) => {
        if (routes.get(name) !== route) {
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
    });

    const openTransport = Effect.fn("ManagedMcpGateway.openTransport")(function* (
      transport: ManagedMcpServer["transport"],
      environment: ReadonlyMap<string, string>,
    ) {
      if (transport.type === "http") {
        const { headers, unset } = expandManagedHeaders(transport.headers, environment);
        if (unset.length > 0) {
          return yield* new ManagedMcpUnsetVariablesError({ variables: unset });
        }
        return yield* McpClient.http({
          protocol: McpProtocol.v2025_11_25,
          url: transport.url,
          headers,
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

    const attach = Effect.fn("ManagedMcpGateway.attach")(function* (config: ManagedMcpServer) {
      const transport = yield* openTransport(config.transport, plainEnvironment(config));
      const disconnected = yield* Deferred.make<never, McpClientError.McpClientError>();
      let inFlight = 0;
      let probeId = 0;
      const request: McpClient.Transport["request"] = (message, tool) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            inFlight++;
          }),
          () =>
            transport
              .request(message, tool)
              .pipe(
                Effect.tapError((error) =>
                  error.reason._tag === "ClosedError" || error.reason._tag === "TransportError"
                    ? Deferred.fail(disconnected, error)
                    : Effect.void,
                ),
              ),
          () =>
            Effect.sync(() => {
              inFlight--;
            }),
        );
      const client = yield* McpClient.make({
        name: "T3 Code",
        version: packageJson.version,
      }).pipe(Effect.provideService(McpClient.Transport, { ...transport, request }));
      const tools = yield* client.listTools();
      yield* Effect.addFinalizer((exit) =>
        Effect.gen(function* () {
          let removed = false;
          for (const [name, route] of routes) {
            if (route.client !== client) continue;
            routes.delete(name);
            removed = true;
          }
          if (removed && Exit.isSuccess(exit)) yield* registry.toolsChanged;
        }),
      );
      yield* Effect.forEach(tools, (tool) => register(config.id, client, tool), { discard: true });
      yield* registry.toolsChanged;

      // Serial MCP servers can queue a ping behind a long-running tool call.
      const probe = Effect.suspend(() =>
        inFlight > 0
          ? Effect.void
          : transport.request({ jsonrpc: "2.0", id: `t3-ping-${probeId++}`, method: "ping" }).pipe(
              Effect.timeout(PROBE_TIMEOUT),
              Effect.catchTags({
                TimeoutError: (error) => (inFlight > 0 ? Effect.void : Effect.fail(error)),
              }),
              Effect.asVoid,
            ),
      ).pipe(Effect.delay(PROBE_INTERVAL), Effect.forever);
      yield* Effect.raceFirst(Deferred.await(disconnected), probe).pipe(
        Effect.catch((error) =>
          Effect.logWarning("managed MCP connection lost, reconnecting", {
            server: config.id,
            reason: error._tag === "McpClientError" ? error.reason._tag : error._tag,
          }),
        ),
      );
    }, Effect.scoped);

    // Removing the server from `connections` interrupts a pending retry as well.
    const connect = Effect.fn("ManagedMcpGateway.connect")(
      function* (config: ManagedMcpServer) {
        return yield* attach(config).pipe(
          Effect.tapError((error) =>
            error._tag === "ManagedMcpUnsetVariablesError"
              ? Effect.void
              : Effect.logWarning("managed MCP server is unavailable, retrying", {
                  server: config.id,
                  reason: error._tag,
                }),
          ),
          Effect.retry({
            while: (error) => error._tag !== "ManagedMcpUnsetVariablesError",
            schedule: CONNECT_RETRY,
          }),
          Effect.andThen(Effect.sleep(RECONNECT_DELAY)),
          Effect.forever,
          Effect.catchTags({
            ManagedMcpUnsetVariablesError: ({ variables }) =>
              Effect.logWarning("managed MCP server headers read unset variables", {
                server: config.id,
                variables,
              }),
          }),
        );
      },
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

    const changes = yield* settings.subscribeChanges;
    yield* apply((yield* settings.getSettings).managedMcpServers).pipe(
      Effect.catchCause((cause) => Effect.logWarning("could not read managed MCP servers", cause)),
    );
    yield* changes.pipe(
      Stream.map((next) => next.managedMcpServers),
      Stream.runForEach(apply),
      Effect.forkScoped,
    );
  }),
);
