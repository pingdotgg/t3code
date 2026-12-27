import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as Bws from "../../../secrets/BwsBlindProxy.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { BwsToolkit } from "./tools.ts";

const authorize = Effect.fn("BwsToolkit.authorize")(function* () {
  const caller = yield* readCaller();
  if (caller.scope.client !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "BWS tools are available only to this environment's own agents.",
    });
  }
  yield* assertLiveCaller(caller);
  yield* assertNotLinked(caller, "use this environment's Bitwarden keys");
  yield* assertFullAccess(caller, "BWS tools require a full-access calling thread.");
});

export const layer = McpToolAccess.toLayer(BwsToolkit, {
  bws_list_secret_keys: McpToolAccess.readsAsCaller(({ query, provider }) =>
    Effect.gen(function* () {
      yield* authorize();
      const bws = yield* Bws.BwsBlindProxy;
      return yield* bws.list({
        ...(query === undefined ? {} : { q: query }),
        ...(provider === undefined ? {} : { provider }),
      });
    }),
  ),
  bws_http_request: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      yield* authorize();
      const bws = yield* Bws.BwsBlindProxy;
      return yield* bws.request(input).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
});
