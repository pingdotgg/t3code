import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import type * as T3Rpc from "./T3Rpc.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import {
  EnvironmentEntry,
  type PairingInput,
  RpcUnavailableError,
  Environments,
  sortEntries,
} from "./Environments.ts";

/**
 * Tests: a fixed set of environments whose RPC is unavailable (area services are memory).
 * `connectionStates` gives an environment its supervisor state; the others report none.
 */
export const makeMemory = (
  list: ReadonlyArray<EnvironmentEntry>,
  connectionStates: ReadonlyMap<EnvironmentId, SupervisorConnectionState> = new Map(),
) =>
  Layer.effect(
    Environments,
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.make(sortEntries(list));
      const unavailable: T3Rpc.T3Rpc["Service"] = {
        environmentId: Effect.succeed(memoryEnvironmentId),
        mediaAccess: Effect.fn("Environments.mediaAccess")(function* () {
          return yield* new RpcUnavailableError();
        }),
        client: Effect.fail(new RpcUnavailableError()),
        run: Effect.fn("Environments.run")(function* () {
          return yield* new RpcUnavailableError();
        }),
        tryRun: Effect.fn("Environments.tryRun")(function* () {
          return yield* new RpcUnavailableError();
        }),
        follow: () => Stream.empty,
        reset: Effect.void,
        http: HttpClient.make(() => Effect.die("HTTP is unavailable in memory mode")),
        signedHttp: HttpClient.make(() => Effect.die("HTTP is unavailable in memory mode")),
        resolveUrl: Effect.fn("T3Rpc.resolveUrl")((relativeUrl: string) =>
          Effect.succeed(new URL(relativeUrl, "http://memory.test").href),
        ),
      };
      return Environments.of({
        entries: SubscriptionRef.changes(state),
        primaryId: Effect.succeed(
          list.find((entry) => entry.primary)?.environmentId ?? memoryEnvironmentId,
        ),
        rootId: Effect.succeed(
          list.find((entry) => entry.primary)?.environmentId ?? memoryEnvironmentId,
        ),
        rpc: () => unavailable,
        retry: Effect.fn("Environments.retry")(function* () {}),
        connectionState: (environmentId) => {
          const known = connectionStates.get(environmentId);
          return known === undefined ? Stream.empty : Stream.make(known);
        },
        setEnabled: Effect.fn("Environments.setEnabled")(function* () {}),
        setPinned: Effect.fn("Environments.setPinned")(function* (
          environmentId: EnvironmentId,
          pinned: boolean,
        ) {
          yield* SubscriptionRef.update(state, (current) =>
            sortEntries(
              current.map((entry) =>
                entry.environmentId === environmentId ? { ...entry, pinned } : entry,
              ),
            ),
          );
        }),
        reaches: Effect.fn("Environments.reaches")(function* () {
          return yield* Effect.succeed(false);
        }),
        add: Effect.fn("Environments.add")(function* (input: PairingInput) {
          {
            // Memory pairing names the new environment by its address.
            const id = EnvironmentId.make("host" in input ? input.host : input.pairingUrl);
            yield* SubscriptionRef.update(state, (current) =>
              sortEntries([
                ...current,
                {
                  environmentId: id,
                  label: id,
                  primary: false,
                  phase: "connected",
                  error: null,
                  address: id,
                },
              ]),
            );
            return id;
          }
        }),
        remove: Effect.fn("Environments.remove")(function* (environmentId: EnvironmentId) {
          yield* SubscriptionRef.update(state, (current) =>
            current.filter((entry) => entry.environmentId !== environmentId),
          );
        }),
        pairRouteDirectly: Effect.fn("Environments.pairRouteDirectly")(function* () {}),
        removeRoute: Effect.fn("Environments.removeRoute")(function* () {}),
        reorderRoutes: Effect.fn("Environments.reorderRoutes")(function* () {}),
        setLabel: Effect.fn("Environments.setLabel")(function* () {}),
        pullRequestRouting: Stream.succeed(new Map()),
        setPullRequestRouting: Effect.fn("Environments.setPullRequestRouting")(function* () {}),
        prepared: Effect.fn("Environments.prepared")(function* () {
          return yield* Effect.succeedNone;
        }),
        sessionGrants: Effect.fn("Environments.sessionGrants")(() =>
          Effect.succeed({
            authenticated: true,
            scopes: AUTH_SCOPE_OPTIONS.map(({ scope }) => scope),
          }),
        ),
      });
    }),
  );
