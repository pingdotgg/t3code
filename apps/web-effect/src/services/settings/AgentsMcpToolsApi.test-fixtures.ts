import type { AgentMcpServer, McpGatewayServer, McpServerConfig } from "@t3tools/contracts";
import { mcpServerTransportSummary, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

import type { AgentsMcpToolsApi } from "./AgentsMcpToolsApi.ts";

/** A server Claude loads from its own config, ready to add to T3 Code. */
export const memoryAgentMcpServer: AgentMcpServer = {
  name: "Linear",
  transport: { type: "http", url: "https://mcp.linear.app/mcp", headers: [] },
  valuesToEnter: [],
  dropped: [],
  sources: [
    { agent: "Claude", driver: ProviderDriverKind.make("claudeAgent"), file: "~/.claude.json" },
  ],
};

/**
 * One HTTP server that signs in with OAuth; signing in through the dialog signs it in. A
 * project's own servers come from `projectServers`.
 */
export const makeMemory = Effect.fn("AgentsMcpToolsApiFixtures.makeMemory")(function* (
  projectServers: Readonly<Record<string, Record<string, McpServerConfig>>> = {},
) {
  const projectConfigs = yield* Ref.make(projectServers);
  const configs = yield* Ref.make<Record<string, McpServerConfig>>({
    tracker: {
      enabled: true,
      transport: { type: "http", url: "https://tracker.example/mcp", headers: [] },
    },
  });
  const signedIn = yield* Ref.make<ReadonlySet<string>>(new Set());
  const gatewayServer = (
    name: string,
    config: McpServerConfig,
    signedInNames: ReadonlySet<string>,
  ): McpGatewayServer => ({
    name,
    summary: mcpServerTransportSummary(config.transport),
    ...(config.transport.type === "stdio" ? { unavailable: "runs-locally" as const } : {}),
    signIn:
      config.transport.type === "stdio"
        ? "no-sign-in"
        : signedInNames.has(name)
          ? "signed-in"
          : "signed-out",
  });
  const api: AgentsMcpToolsApi = {
    mcpServerSettings: Effect.map(Ref.get(configs), (current) => ({
      configs: current,
      managedBy: null,
      addLocked: false,
      locked: [],
    })),
    mcpGatewayServers: Effect.gen(function* () {
      const current = yield* Ref.get(configs);
      const names = yield* Ref.get(signedIn);
      return {
        enabled: true,
        servers: Object.entries(current).map(([name, config]) =>
          gatewayServer(name, config, names),
        ),
      };
    }),
    projectMcpGatewayServers: (projectId) =>
      Effect.map(Ref.get(projectConfigs), (byProject) => ({
        enabled: true,
        projectId,
        servers: Object.entries(byProject[projectId] ?? {}).map(([name, config]) =>
          gatewayServer(name, config, new Set()),
        ),
      })),
    agentMcpServers: Effect.succeed({ servers: [memoryAgentMcpServer] }),
    saveMcpServer: (name, config) =>
      Ref.update(configs, (current) => {
        const { [name]: _removed, ...rest } = current;
        return config === null ? rest : { ...rest, [name]: config };
      }),
    mcpSignInStart: (server) => Effect.succeed(`https://auth.example/authorize?server=${server}`),
    mcpSignInComplete: (server) => Ref.update(signedIn, (names) => new Set([...names, server])),
    mcpSignOut: (server) =>
      Ref.update(signedIn, (names) => new Set([...names].filter((name) => name !== server))),
    removeProjectMcpServer: () => Effect.void,
    setAgentMcpServerOff: () => Effect.void,
    setMcpServerEager: () => Effect.void,
    turnAgentMcpServerOn: () => Effect.void,
    revokeToolApprovals: () => Effect.void,
  };
  return api;
});
