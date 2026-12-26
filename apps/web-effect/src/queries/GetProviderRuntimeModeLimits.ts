import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderRuntimeModeLimit } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as T3Rpc from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";

/**
 * apps/web's useProviderRuntimeModeLimits: the modes a provider offers that cannot run in a folder.
 * Empty until the server answers and when it cannot, so a mode is only ever limited for a known
 * reason; short-lived, as apps/web's, so a setting changed a moment ago shows.
 */
export class GetProviderRuntimeModeLimits extends Query.Service<GetProviderRuntimeModeLimits>()(
  "composer/GetProviderRuntimeModeLimits",
  {
    args: { environmentId: EnvironmentId, instanceId: ProviderInstanceId, cwd: Schema.String },
    success: Schema.Array(ProviderRuntimeModeLimit),
    staleTime: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc.T3Rpc>();
      return ({ environmentId, instanceId, cwd }) =>
        route.effect(
          environmentId,
          Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
            Effect.flatMap((client) =>
              client[WS_METHODS.serverGetProviderRuntimeModeLimits]({ instanceId, cwd }),
            ),
            Effect.map((result) => result.limits),
            Effect.orElseSucceed(() => []),
          ),
        );
    }),
  );
}
