// Starts T3 Code's command servers for agents that connect to them over HTTP, each on its first
// call. Claude's adapter prepares its own, since Claude's settings decide what they inherit.
import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type {
  McpCommandHost,
  McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import * as McpGateway from "./McpGateway.ts";
import { digest, lastingVariables, openCatalogRoute } from "./StdioCatalog.ts";
import { type Connect, connectStdio, makeSharedStdioRoute, type StdioServer } from "./StdioMcp.ts";

export class CommandRelay extends Context.Service<
  CommandRelay,
  {
    /** The session with its command servers pointed at T3, except those that start with every session. */
    readonly relay: (
      session: McpProviderSessionConfig,
      host: McpCommandHost,
    ) => Effect.Effect<McpProviderSessionConfig>;
  }
>()("t3/mcp/CommandRelay") {}

const make = Effect.gen(function* () {
  const gateway = yield* McpGateway.McpGateway;
  const agentScope = yield* AgentScope;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "mcp-catalogs");
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runFork = Effect.runForkWith(context);
  const launch =
    platform === "linux" ? LaunchedChild.makeLaunch(spawner) : LaunchedChild.spawnNative;

  const start = Effect.fn("CommandRelay.start")(function* (
    session: McpProviderSessionConfig,
    { transport }: StdioServer,
    { agent, cwd }: McpCommandHost,
    env: NodeJS.ProcessEnv,
    push: Parameters<Connect>[0],
  ) {
    const command = yield* resolveSpawnCommand(transport.command, transport.args, { env });
    // Its own scope: an agent several threads share must not hold one thread's servers.
    const scoped =
      platform === "win32"
        ? undefined
        : yield* agentScope.wrap({ ...command, name: "mcp", shared: true, env });
    const child = scoped
      ? launch(scoped.command, scoped.args, {
          cwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
        })
      : SpawnWorker.spawnPiped(command.command, command.args, {
          cwd,
          env,
          shell: command.shell,
          windowsHide: true,
        });
    child.stderr?.resume();
    child.once("spawn", () => {
      const unregister =
        child.pid && agentScope.processes?.register(child.pid, agent, session.threadId);
      if (unregister) child.once("exit", unregister);
    });
    const { unit } = scoped ?? {};
    // As long as `connectStdio` gives the group to clean up after itself.
    if (unit) {
      child.once("exit", () => runFork(agentScope.stop(unit, { stopDelay: "2 seconds" })));
    }
    return connectStdio(child, push);
  });

  return CommandRelay.of({
    relay: Effect.fn("CommandRelay.relay")(function* (session, host) {
      const { tools } = session;
      const routes = yield* gateway.stdio(session.threadId, session.providerSessionId);
      if (!tools || !routes) return session;
      const servers = yield* Effect.forEach(
        tools.servers,
        Effect.fnUntraced(function* ({ name, transport, eager }) {
          if (transport.type !== "stdio" || eager) return { name, transport };
          const server = { name, transport };
          const env = {
            ...host.environment,
            ...mcpServerVariableRecord(transport.env),
            [PortScanner.AGENT_THREAD_ENV]: session.threadId,
            [LISTENER_OWNER_ENV]: listenerOwner(session.providerSessionId),
            [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
          };
          const key = [session.providerInstanceId, session.mcpProject?.id];
          // The same for equal settings: agents take a new address for a new server, and some are
          // given their servers again every turn.
          const id = `~${digest([key, host.cwd, lastingVariables(env), name, transport])}`;
          if (!routes.has(id)) {
            const open = openCatalogRoute({
              server,
              session,
              directory,
              environment: env,
              key,
              connect: (push) =>
                Effect.runPromiseWith(context)(start(session, server, host, env, push)),
            });
            routes.set(
              id,
              yield* makeSharedStdioRoute(server, open.pipe(Effect.provideContext(context))),
            );
          }
          return {
            name,
            transport: {
              type: "http",
              url: `${session.endpoint}/up/${id}`,
              headers: [
                { name: "Authorization", value: session.authorizationHeader, sensitive: true },
              ],
            },
          } satisfies ResolvedMcpServer;
        }),
      );
      return { ...session, tools: { ...tools, servers } };
    }),
  });
});

export const layer = Layer.effect(CommandRelay, make);
