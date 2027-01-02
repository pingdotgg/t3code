import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  EnvironmentQueryStore,
  persistQuery,
} from "@t3tools/client-runtime/state/query-persistence";
import { queryPersistenceKey } from "@t3tools/client-runtime/state/runtime";
import { isUnknownRequestTag } from "@t3tools/client-runtime/state/server";
import {
  isFinalWrappedHistory,
  readWrappedThreadHistory,
  WRAPPED_HISTORY_QUERY_LABEL,
} from "@t3tools/client-runtime/state/wrapped-thread-history";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { makeQueryStore } from "../../services/connection/cacheStore.ts";
import * as Environments from "../../services/Environments.ts";
import { T3Rpc } from "../../services/T3Rpc.ts";
import { environmentRouter } from "../environment.ts";

/**
 * Why a machine adds nothing to Wrapped: its session may not read its history (`denied`), it runs
 * a T3 Code from before Wrapped and its threads could not tell the year (`outdated`), the read
 * failed, or it is not connected and this device saved no year of it (`offline`).
 */
export class WrappedHistoryError extends Schema.TaggedError<WrappedHistoryError>()(
  "WrappedHistoryError",
  { reason: Schema.Literals(["denied", "outdated", "failed", "offline"]) },
) {}

/** apps/web's key for a machine's year in its per-query cache. */
const SAVED_KEY = queryPersistenceKey(WRAPPED_HISTORY_QUERY_LABEL, {});
const saved = persistQuery(WrappedHistory);

/**
 * One machine's year, as apps/web's `serverEnvironment.wrappedHistory` reads it: a year saved on
 * this device answers while the machine is offline, and a server from before Wrapped is read from
 * its threads.
 */
export class GetWrappedHistory extends Query.Service<GetWrappedHistory>()(
  "wrapped/GetWrappedHistory",
  {
    // A machine that connects reads again, so its year replaces the one saved while it was away.
    // `attempt` counts Reconnect presses, so a read that failed runs again.
    args: { environmentId: EnvironmentId, connected: Schema.Boolean, attempt: Schema.Number },
    success: WrappedHistory,
    error: WrappedHistoryError,
    // The year is over, so an answer never changes.
    staleTime: "1 day",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
      const route = yield* environmentRouter<T3Rpc>();
      // apps/web's per-query cache; a host that provides none (tests) gets this app's database.
      const store = (yield* EnvironmentQueryStore) ?? (yield* makeQueryStore);
      const persisted = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.provideService(effect, EnvironmentQueryStore, store);
      const failed = new WrappedHistoryError({ reason: "failed" });
      const outdated = new WrappedHistoryError({ reason: "outdated" });

      /** A server from before `server.getWrappedHistory`: its year from its threads. */
      const fromThreads = (environmentId: EnvironmentId) =>
        Option.isNone(registry)
          ? Effect.fail(outdated)
          : registry.value.run(environmentId, readWrappedThreadHistory()).pipe(
              Effect.mapError(() => failed),
              Effect.filterOrFail(Predicate.isNotNull, () => outdated),
              Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.fail(failed) }),
            );

      /**
       * A year read from threads before stays until the server can send its own, unless it was
       * saved before retired providers' models had a name.
       */
      const yearFromThreads = (
        environmentId: EnvironmentId,
        previous: Option.Option<WrappedHistory>,
      ) => {
        if (Option.isNone(previous)) return fromThreads(environmentId);
        const old = previous.value;
        if (old.fromThreads !== 1 || old.namesRetired === 1) return Effect.succeed(old);
        // Threads that cannot be read now may have been when this year was saved.
        return fromThreads(environmentId).pipe(
          Effect.map((history) => (history.namesRetired === 1 ? history : old)),
          Effect.orElseSucceed(() => old),
        );
      };

      /** The machine's year; null from a server from before `server.getWrappedHistory`. */
      const read = (environmentId: EnvironmentId) =>
        route
          .effect(
            environmentId,
            Effect.gen(function* () {
              const client = yield* (yield* T3Rpc).client;
              return yield* client[WS_METHODS.serverGetWrappedHistory]({});
            }),
          )
          .pipe(
            Effect.catchCause((cause) =>
              isUnknownRequestTag(cause) ? Effect.succeed(null) : Effect.fail(failed),
            ),
            Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.fail(failed) }),
          );

      return ({ environmentId, connected }) =>
        Effect.gen(function* () {
          const previous = yield* persisted(saved.load(environmentId, SAVED_KEY));
          if (!connected) {
            if (Option.isNone(previous)) {
              return yield* new WrappedHistoryError({ reason: "offline" });
            }
            return previous.value;
          }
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
          const complete = Option.filter(previous, isFinalWrappedHistory);
          // A year saved before spend came by quarter hour is read again, for the viewer's own days.
          if (Option.isSome(complete) && complete.value.spend?.byQuarterHour !== undefined) {
            return complete.value;
          }
          // Reading it again can fail, and the saved year is still good then.
          const history = yield* Option.match(previous, {
            onNone: () => read(environmentId),
            onSome: (old) => read(environmentId).pipe(Effect.orElseSucceed(() => old)),
          }).pipe(
            // A server that cannot load prices now answers without spend. A year that only lacks
            // quarter hours has nothing else to gain from that answer.
            Effect.map((history) =>
              history !== null && history.spend === undefined
                ? Option.getOrElse(complete, () => history)
                : history,
            ),
          );
          const year = history ?? (yield* yearFromThreads(environmentId, previous));
          yield* persisted(saved.save(environmentId, SAVED_KEY, year));
          return year;
        });
    }),
  );
}
