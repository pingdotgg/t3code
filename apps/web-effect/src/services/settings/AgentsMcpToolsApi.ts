import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { type CodexMcpToolApproval } from "@t3tools/contracts/settings";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { McpServerConfig, type AgentMcpServers } from "@t3tools/contracts/agentTools";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type McpGatewayServers } from "@t3tools/contracts/provider";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import { mSource } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../ServerConfig.ts";
import * as T3Rpc from "../T3Rpc.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "../../domain/settings/AgentsServerConfig.ts";

/** The environment's own MCP servers, and what an administrator's policy keeps as it is. */
export const McpServerSettings = Schema.Struct({
  configs: Schema.Record(Schema.String, McpServerConfig),
  /** The organization whose policy locks servers, or null without one. */
  managedBy: Schema.NullOr(Schema.String),
  /** No server can be added. */
  addLocked: Schema.Boolean,
  /** Servers the policy keeps as they are. */
  locked: Schema.Array(Schema.String),
});
export type McpServerSettings = typeof McpServerSettings.Type;

export class AgentsMcpToolsRequestError extends Schema.TaggedError<AgentsMcpToolsRequestError>()(
  "AgentsMcpToolsRequestError",
  {
    operation: Schema.Literals([
      "mcpGatewayServers",
      "agentMcpServers",
      "saveMcpServer",
      "mcpSignInStart",
      "mcpSignInComplete",
      "mcpSignOut",
      "removeMcpServer",
      "setAgentMcpServerOff",
      "setMcpServerEager",
      "revokeToolApprovals",
    ]),
    server: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const server = this.server === undefined ? "" : ` for ${this.server}`;
    return `MCP tools request '${this.operation}' failed${server}`;
  }
}

/** apps/web shows the environment's own message for these, as formatEnvironmentQueryError does. */
export const agentsMcpToolsRequestErrorText = (error: AgentsMcpToolsRequestError) =>
  thrownErrorMessage(error.cause, mSource) ?? String(error.cause);

type McpToolsError = AgentsMcpToolsRequestError | AgentsConnectionError;

/**
 * The settings patch that turns an agent's server back on. A server without per-server updates
 * takes the whole list of servers that stay off instead, as apps/web writes it.
 */
export const agentMcpServerOnPatch = (config: Option.Option<ServerConfigValue>, name: string) =>
  Option.match(config, {
    onNone: () => ({ setAgentMcpServerOff: { name, off: false } }),
    onSome: ({ environment, settings }) =>
      environment.capabilities.agentMcpServerUpdates === true
        ? { setAgentMcpServerOff: { name, off: false } }
        : {
            disabledAgentMcpServers: settings.disabledAgentMcpServers.filter(
              (server) => server !== name,
            ),
          },
  });

/** Settings → Tools' half of SettingsAgentsApi. */
export interface AgentsMcpToolsApi {
  readonly mcpServerSettings: Effect.Effect<
    McpServerSettings,
    AgentsConnectionError | AgentsSettingsUnavailableError
  >;
  /** The servers as the Labs MCP gateway sees them, sign-ins included. */
  readonly mcpGatewayServers: Effect.Effect<McpGatewayServers, McpToolsError>;
  /** One project's own servers; an older server answers with the environment's, without `projectId`. */
  readonly projectMcpGatewayServers: (
    projectId: ProjectId,
  ) => Effect.Effect<McpGatewayServers, McpToolsError>;
  /** Servers the environment's agents load from their own configs. */
  readonly agentMcpServers: Effect.Effect<AgentMcpServers, McpToolsError>;
  /** Saves a server under `name`, or removes it with null. */
  readonly saveMcpServer: (
    name: string,
    config: McpServerConfig | null,
  ) => Effect.Effect<void, McpToolsError>;
  /** The page to approve the sign-in on. */
  readonly mcpSignInStart: (
    server: string,
    projectId?: ProjectId | null,
  ) => Effect.Effect<string, McpToolsError>;
  readonly mcpSignInComplete: (
    server: string,
    callbackUrl: string,
    projectId?: ProjectId | null,
  ) => Effect.Effect<void, McpToolsError>;
  /**
   * With `removingFrom`, the sign-in stays while another config uses it: a project's, or the
   * environment's when null.
   */
  readonly mcpSignOut: (
    server: string,
    removingFrom?: ProjectId | null,
    projectId?: ProjectId | null,
  ) => Effect.Effect<void, McpToolsError>;
  /** Removes one project's server. */
  readonly removeProjectMcpServer: (
    name: string,
    projectId: ProjectId,
  ) => Effect.Effect<void, McpToolsError>;
  /** Turns an agent's own server off for agents in T3 Code. */
  readonly setAgentMcpServerOff: (name: string, off: boolean) => Effect.Effect<void, McpToolsError>;
  /** Starts a command server with every Claude session instead of on its first use. */
  readonly setMcpServerEager: (name: string, eager: boolean) => Effect.Effect<void, McpToolsError>;
  /** Turns an agent's own server back on, on servers with or without per-server updates. */
  readonly turnAgentMcpServerOn: (name: string) => Effect.Effect<void, McpToolsError>;
  /** Forgets "Always allow in this project" answers for T3 Code's own tools. */
  readonly revokeToolApprovals: (
    approvals: ReadonlyArray<CodexMcpToolApproval>,
  ) => Effect.Effect<void, McpToolsError>;
}

export const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = makeAgentsServerConfig((yield* ServerConfig.ServerConfig).config);
  const getClient = rpc.client.pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
  );
  const fail =
    (operation: AgentsMcpToolsRequestError["operation"], server?: string) => (cause: unknown) =>
      new AgentsMcpToolsRequestError({
        operation,
        cause,
        ...(server === undefined ? {} : { server }),
      });
  const api: AgentsMcpToolsApi = {
    mcpServerSettings: Effect.map(serverConfig.current, (config) => {
      const policy = config.managedPolicy;
      const configs = config.settings.mcpServers;
      return {
        configs,
        managedBy: policy?.organization ?? null,
        addLocked: policy?.lockedSettings.includes("mcpServers") === true,
        locked:
          policy === undefined
            ? []
            : Object.keys(configs).filter((name) =>
                isManagedSettingPath(policy, `mcpServers.${name}`),
              ),
      };
    }),
    mcpGatewayServers: Effect.gen(function* () {
      const client = yield* getClient;
      return yield* client[WS_METHODS.mcpGatewayServers]({}).pipe(
        Effect.mapError(fail("mcpGatewayServers")),
      );
    }),
    projectMcpGatewayServers: Effect.fn("SettingsAgentsApi.projectMcpGatewayServers")(
      function* (projectId) {
        const client = yield* getClient;
        return yield* client[WS_METHODS.mcpGatewayServers]({ projectId }).pipe(
          Effect.mapError(fail("mcpGatewayServers")),
        );
      },
    ),
    agentMcpServers: Effect.gen(function* () {
      const client = yield* getClient;
      return yield* client[WS_METHODS.toolsAgentMcpServers]({}).pipe(
        Effect.mapError(fail("agentMcpServers")),
      );
    }),
    saveMcpServer: Effect.fn("SettingsAgentsApi.saveMcpServer")(function* (name, config) {
      const client = yield* getClient;
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({ patch: { mcpServers: { [name]: config } } }).pipe(
          Effect.mapError(fail("saveMcpServer", name)),
        ),
      );
    }),
    mcpSignInStart: Effect.fn("SettingsAgentsApi.mcpSignInStart")(function* (server, projectId) {
      const client = yield* getClient;
      const result = yield* client[WS_METHODS.mcpGatewaySignInStart]({
        server,
        ...(projectId == null ? {} : { projectId }),
      }).pipe(Effect.mapError(fail("mcpSignInStart", server)));
      return result.authorizationUrl;
    }),
    mcpSignInComplete: Effect.fn("SettingsAgentsApi.mcpSignInComplete")(
      function* (server, callbackUrl, projectId) {
        const client = yield* getClient;
        yield* client[WS_METHODS.mcpGatewaySignInComplete]({
          server,
          callbackUrl,
          ...(projectId == null ? {} : { projectId }),
        }).pipe(Effect.mapError(fail("mcpSignInComplete", server)));
      },
    ),
    mcpSignOut: Effect.fn("SettingsAgentsApi.mcpSignOut")(
      function* (server, removingFrom, projectId) {
        const client = yield* getClient;
        yield* client[WS_METHODS.mcpGatewaySignOut]({
          server,
          ...(removingFrom === undefined ? {} : { removingFrom }),
          ...(projectId == null ? {} : { projectId }),
        }).pipe(Effect.mapError(fail("mcpSignOut", server)));
      },
    ),

    removeProjectMcpServer: Effect.fn("SettingsAgentsApi.removeProjectMcpServer")(
      function* (name, projectId) {
        const client = yield* getClient;
        yield* serverConfig.saved(
          client[WS_METHODS.serverUpdateSettings]({
            patch: { removeProjectMcpServer: { projectId, name } },
          }).pipe(Effect.mapError(fail("removeMcpServer", name))),
        );
      },
    ),
    setAgentMcpServerOff: Effect.fn("SettingsAgentsApi.setAgentMcpServerOff")(
      function* (name, off) {
        const client = yield* getClient;
        yield* serverConfig.saved(
          client[WS_METHODS.serverUpdateSettings]({
            patch: { setAgentMcpServerOff: { name, off } },
          }).pipe(Effect.mapError(fail("setAgentMcpServerOff", name))),
        );
      },
    ),
    setMcpServerEager: Effect.fn("SettingsAgentsApi.setMcpServerEager")(function* (name, eager) {
      const client = yield* getClient;
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({
          patch: { setMcpServerEager: { name, eager } },
        }).pipe(Effect.mapError(fail("setMcpServerEager", name))),
      );
    }),
    turnAgentMcpServerOn: Effect.fn("SettingsAgentsApi.turnAgentMcpServerOn")(function* (name) {
      const client = yield* getClient;
      const patch = agentMcpServerOnPatch(yield* Effect.option(serverConfig.current), name);
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
          Effect.mapError(fail("setAgentMcpServerOff", name)),
        ),
      );
    }),
    revokeToolApprovals: Effect.fn("SettingsAgentsApi.revokeToolApprovals")(function* (approvals) {
      const client = yield* getClient;
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({
          patch: { revokeCodexMcpToolApprovals: approvals },
        }).pipe(Effect.mapError(fail("revokeToolApprovals"))),
      );
    }),
  };
  return api;
});
