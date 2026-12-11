import {
  AuthDiagnosticsReadScope,
  EnvironmentHttpApi,
  type LaunchFenceStatus,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { requireEnvironmentScope } from "../auth/http.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import * as LaunchFence from "./LaunchFence.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "launchFence",
  Effect.fnUntraced(function* (handlers) {
    const fence = yield* LaunchFence.LaunchFence;
    const guard = yield* RestartGuard.RestartGuard;
    const { dir, account } = yield* LaunchFence.resolveLocation;
    const readFence = LaunchFence.requireValidClosedFence.pipe(
      Effect.provideService(LaunchFence.LaunchFence, fence),
      Effect.result,
    );

    return handlers.handle("status", () =>
      Effect.gen(function* () {
        yield* requireEnvironmentScope(AuthDiagnosticsReadScope);
        const readAt = DateTime.formatIso(yield* DateTime.now);
        const authorization = yield* readFence;
        const validClosed = Result.isSuccess(authorization);
        const hold = validClosed ? authorization.success : (authorization.failure.hold ?? null);
        const work = yield* guard.protectedWork;
        const quiet = hold?.state !== "unreadable" && RestartGuard.isQuiet(work);
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
        );
        return {
          okToUpdate: validClosed && quiet,
          readAt,
          enforced: fence.enforced,
          location: { dir, account },
          hold,
          protectedWork: { ...work, quiet },
        } satisfies LaunchFenceStatus;
      }),
    );
  }),
);
