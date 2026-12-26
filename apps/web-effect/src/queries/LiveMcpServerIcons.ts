import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ServerConfig } from "../services/ServerConfig.ts";
import { T3Rpc } from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";
import { McpToolsTag } from "./settings/GetMcpTools.ts";

/**
 * client-runtime's mcpServerIcons: each server's icon by lowercased name, fetched once per
 * environment and shared by every transcript row that names the server. Read again when a server
 * moves to another address or a sign-in invalidates it; nothing is asked while the Labs MCP
 * gateway is off.
 */
export class LiveMcpServerIcons extends Query.StreamService<LiveMcpServerIcons>()(
  "mcp/LiveMcpServerIcons",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Record(Schema.String, Schema.String),
    tags: [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ServerConfig | T3Rpc>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.gen(function* () {
              const config = yield* ServerConfig;
              const rpc = yield* T3Rpc;
              const read = Effect.flatMap(rpc.client, (client) =>
                client[WS_METHODS.mcpServerIcons]({}),
              ).pipe(
                Effect.map(({ icons }): Record<string, string> =>
                  Object.fromEntries(
                    Object.entries(icons).map(([name, logoUrl]) => [name.toLowerCase(), logoUrl]),
                  ),
                ),
                Effect.orElseSucceed((): Record<string, string> => ({})),
              );
              return config.config.pipe(
                Stream.map(({ settings }) => {
                  // Most environments have no servers, so they never ask.
                  if (Object.keys(settings.mcpServers).length === 0) return null;
                  return Object.entries(settings.mcpServers)
                    .map(([name, server]) =>
                      server.transport.type === "http" ? `${name} ${server.transport.url}` : name,
                    )
                    .sort()
                    .join("\n");
                }),
                Stream.changes,
                Stream.switchMap((addresses) =>
                  addresses === null ? Stream.make({}) : Stream.fromEffect(read),
                ),
              );
            }),
          ),
        );
    }),
  );
}
