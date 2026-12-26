import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import * as Environments from "../../services/Environments.ts";
import { T3Rpc } from "../../services/T3Rpc.ts";
import { environmentRouter } from "../environment.ts";

/**
 * Why a connected machine adds nothing to Wrapped: its session may not read its history
 * (`denied`), it runs a T3 Code from before Wrapped (`outdated`), or the read failed.
 */
export class WrappedHistoryError extends Schema.TaggedError<WrappedHistoryError>()(
  "WrappedHistoryError",
  { reason: Schema.Literals(["denied", "outdated", "failed"]) },
) {}

/** One machine's year, as apps/web's `serverEnvironment.wrappedHistory` reads it. */
export class GetWrappedHistory extends Query.Service<GetWrappedHistory>()(
  "wrapped/GetWrappedHistory",
  {
    args: { environmentId: EnvironmentId },
    success: WrappedHistory,
    error: WrappedHistoryError,
    // The year is over, so an answer never changes.
    staleTime: "1 day",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const route = yield* environmentRouter<T3Rpc>();
      const failed = new WrappedHistoryError({ reason: "failed" });
      return ({ environmentId }) =>
        Effect.gen(function* () {
          const grants = yield* environments
            .sessionGrants(environmentId)
            .pipe(Effect.mapError(() => failed));
          if (
            !grants.authenticated ||
            !grants.scopes.includes(AuthDiagnosticsReadScope) ||
            !grants.scopes.includes(AuthOrchestrationReadScope)
          ) {
            return yield* new WrappedHistoryError({ reason: "denied" });
          }
          return yield* route.effect(
            environmentId,
            Effect.gen(function* () {
              const client = yield* (yield* T3Rpc).client;
              return yield* client[WS_METHODS.serverGetWrappedHistory]({});
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  isUnknownRequestTag(cause)
                    ? new WrappedHistoryError({ reason: "outdated" })
                    : failed,
                ),
              ),
              Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.fail(failed) }),
            ),
          );
        });
    }),
  );
}
