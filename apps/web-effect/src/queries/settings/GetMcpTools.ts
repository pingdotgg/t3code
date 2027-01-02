import { AgentMcpServers } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { McpGatewayServers } from "@t3tools/contracts/provider";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { McpServerSettings } from "../../services/settings/AgentsMcpToolsApi.ts";

/** Settings → Tools' reads; a save, sign-in or sign-out invalidates them together. */
export const McpToolsTag = Query.Tag("settings-agents/mcp-tools");

export class GetMcpServerSettings extends Query.Service<GetMcpServerSettings>()(
  "settings-agents/GetMcpServerSettings",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: McpServerSettings,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.mcpServerSettings;
    }),
  );
}

export class GetMcpGatewayServers extends Query.Service<GetMcpGatewayServers>()(
  "settings-agents/GetMcpGatewayServers",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: McpGatewayServers,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.mcpGatewayServers;
    }),
  );
}

export class GetAgentMcpServers extends Query.Service<GetAgentMcpServers>()(
  "settings-agents/GetAgentMcpServers",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: AgentMcpServers,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.agentMcpServers;
    }),
  );
}

/** The selected project's own servers, one list per checkout it has on the environment. */
export class GetProjectMcpGatewayServers extends Query.Service<GetProjectMcpGatewayServers>()(
  "settings-agents/GetProjectMcpGatewayServers",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      projectIds: Schema.Array(ProjectId),
      /** The projects' saved servers, so adding or removing one reads the lists again. */
      saved: Schema.String,
    },
    success: Schema.Array(McpGatewayServers),
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ projectIds }) =>
        Effect.forEach(projectIds, api.projectMcpGatewayServers, { concurrency: "unbounded" });
    }),
  );
}
