import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ServerConfig } from "../services/ServerConfig.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One environment's server config: the latest on first read, then each change. A reader that
 * needs a few fields projects them in its view rather than opening its own subscription.
 */
export class LiveServerConfig extends Query.StreamService<LiveServerConfig>()(
  "server/LiveServerConfig",
  {
    args: { environmentId: EnvironmentId },
    success: ServerConfigSchema,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ServerConfig>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ServerConfig, (service) => service.config)),
        );
    }),
  );
}
