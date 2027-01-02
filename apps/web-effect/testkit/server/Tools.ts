import {
  type AgentMcpServer,
  McpServerName,
  type McpServerTransport,
} from "@t3tools/contracts/agentTools";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The MCP servers the server's agents and its gateway know about. */
export interface ToolsOptions {
  /** Servers the agents' own configs name; none unless set. */
  readonly agentServers?: ReadonlyArray<AgentMcpServer>;
  /** Servers T3 holds a sign-in for; an HTTP server without one needs signing in. */
  readonly signedIn?: ReadonlyArray<string>;
  /** Servers whose sign-in check got no usable answer, and why when the server knows. */
  readonly unreachable?: Readonly<Record<string, "no-answer" | "untrusted-certificate">>;
}

const summaryOf = (transport: McpServerTransport) =>
  transport.type === "http" ? transport.url : [transport.command, ...transport.args].join(" ");

/**
 * The MCP gateway's servers as the server lists them from its saved settings (the environment's,
 * or a project's own), each with T3's sign-in for it, which the sign-in flow and sign-out change.
 */
export const install = (ctx: ServerContext, options: ToolsOptions = {}) => {
  const signedIn = new Set(options.signedIn ?? []);
  const configured = (projectId: ProjectId | undefined) => {
    const settings = ctx.host.serverConfig.settings;
    if (projectId === undefined) {
      return Object.entries(settings.mcpServers).map(([name, config]) => ({
        name,
        transport: config.transport,
      }));
    }
    return Object.entries(settings.projectSettingsOverrides[projectId]?.mcpServers ?? {}).flatMap(
      ([name, config]) =>
        config.transport === undefined ? [] : [{ name, transport: config.transport }],
    );
  };
  answer(ctx.host, WS_METHODS.mcpGatewayServers, ({ projectId }) => ({
    enabled: true,
    servers: configured(projectId).map(({ name, transport }) => {
      const unreachable = options.unreachable?.[name];
      return {
        name: McpServerName.make(name),
        summary: summaryOf(transport),
        signIn:
          unreachable !== undefined
            ? ("unreachable" as const)
            : signedIn.has(name)
              ? ("signed-in" as const)
              : transport.type === "http"
                ? ("signed-out" as const)
                : ("no-sign-in" as const),
        ...(unreachable === "untrusted-certificate" ? { unreachableReason: unreachable } : {}),
      };
    }),
    ...(projectId === undefined ? {} : { projectId }),
  }));
  answer(ctx.host, WS_METHODS.mcpServerIcons, () => ({ icons: {} }));
  answer(ctx.host, WS_METHODS.toolsAgentMcpServers, () => ({
    servers: options.agentServers ?? [],
  }));
  const signIns = answer(ctx.host, WS_METHODS.mcpGatewaySignInStart, ({ server }) => ({
    authorizationUrl: `https://auth.example/authorize?server=${server}`,
  }));
  answer(ctx.host, WS_METHODS.mcpGatewaySignInComplete, ({ server }) => {
    signedIn.add(server);
    return { signedInAt: "2026-11-27T00:00:00.000Z" };
  });
  answer(ctx.host, WS_METHODS.mcpGatewaySignOut, ({ server }) => {
    signedIn.delete(server);
  });
  return { signIns, signedIn };
};

export type FakeTools = ReturnType<typeof install>;
