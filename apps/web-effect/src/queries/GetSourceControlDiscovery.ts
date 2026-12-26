import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SourceControlDiscoveryResult } from "@t3tools/contracts/sourceControl";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ClientError } from "../services/Environments.ts";
import { SettingsAgentsRequestError } from "../services/SettingsAgentsApi.ts";
import { T3Rpc } from "../services/T3Rpc.ts";
import { environmentRouter } from "./environment.ts";

/**
 * Which source control tools and hosts one environment has and is signed in to, as apps/web's
 * source control discovery; the add-project sources mark the hosts that need setup.
 */
export class GetSourceControlDiscovery extends Query.Service<GetSourceControlDiscovery>()(
  "sourceControl/GetSourceControlDiscovery",
  {
    args: { environmentId: EnvironmentId },
    success: SourceControlDiscoveryResult,
    error: Schema.Union([SettingsAgentsRequestError, ClientError]),
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<T3Rpc>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.gen(function* () {
            const client = yield* Effect.flatMap(T3Rpc, (rpc) => rpc.client);
            return yield* client[WS_METHODS.serverDiscoverSourceControl]({}).pipe(
              Effect.mapError(
                (cause) => new SettingsAgentsRequestError({ operation: "sourceControl", cause }),
              ),
            );
          }),
        );
    }),
  );
}
