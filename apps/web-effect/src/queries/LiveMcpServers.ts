import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { McpGatewayServers } from "@t3tools/contracts/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ServerConfig } from "../services/ServerConfig.ts";
import * as SettingsAgentsApi from "../services/SettingsAgentsApi.ts";
import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";
import { McpToolsTag } from "./settings/GetMcpTools.ts";

/**
 * The environment's MCP servers as the Labs gateway sees them, read again whenever its settings
 * change; a sign-in or a change in Settings → Tools invalidates it. `null` while it can't be read.
 */
export class LiveMcpGatewayServers extends Query.StreamService<LiveMcpGatewayServers>()(
  "mcp/LiveMcpGatewayServers",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.NullOr(McpGatewayServers),
    tags: [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ServerConfig | SettingsAgentsApi.SettingsAgentsApi>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const config = yield* ServerConfig;
              const api = yield* SettingsAgentsApi.SettingsAgentsApi;
              return config.config.pipe(
                Stream.map((value) => value.settings),
                Stream.changesWith((a, b) => a === b),
                Stream.switchMap(() =>
                  Stream.fromEffect(
                    api.mcpGatewayServers.pipe(
                      Effect.map((servers): McpGatewayServers | null => servers),
                      Effect.orElseSucceed(() => null),
                    ),
                  ),
                ),
              );
            }),
          ),
        );
    }),
  );
}

/**
 * When the environment last reported `server` signed in for the thread, in epoch milliseconds,
 * or null; held until the app reloads, as client-runtime's mcpSignedInAtom.
 */
export class LiveMcpSignedInAt extends Query.StreamService<LiveMcpSignedInAt>()(
  "mcp/LiveMcpSignedInAt",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId, server: Schema.String },
    success: Schema.NullOr(Schema.Number),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, threadId, server }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ThreadApi, (api) => api.mcpSignedInAt(threadId, server))),
        );
    }),
  );
}
