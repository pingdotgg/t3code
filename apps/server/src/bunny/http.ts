import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { requireEnvironmentScope } from "../auth/http.ts";
import * as BunnyService from "./BunnyService.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "bunny",
  Effect.fnUntraced(function* (handlers) {
    const bunny = yield* BunnyService.BunnyService;

    return handlers
      .handle("snapshot", () =>
        requireEnvironmentScope(AuthOrchestrationReadScope).pipe(
          Effect.andThen(bunny.getSnapshot()),
        ),
      )
      .handle("initialize", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(bunny.initialize(payload)),
        ),
      )
      .handle("updateRouting", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(bunny.updateRouting(payload)),
        ),
      )
      .handle("upsertSpace", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(bunny.upsertSpace(payload)),
        ),
      )
      .handle("upsertWorkingState", ({ payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(bunny.upsertWorkingState(payload)),
        ),
      )
      .handle("decideClaim", ({ params, payload }) =>
        requireEnvironmentScope(AuthOrchestrationOperateScope).pipe(
          Effect.andThen(
            bunny.decideClaim({
              claimId: params.claimId,
              action: payload.action,
              ...(payload.feedback === undefined ? {} : { feedback: payload.feedback }),
            }),
          ),
        ),
      );
  }),
);
