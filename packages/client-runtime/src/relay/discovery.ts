import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { type LinkedEnvironment, type LinkedMachine, LinkedEnvironments } from "../liveAgents.ts";

export interface RelayEnvironmentDiscoveryState {
  /** The signed-in account these lists belong to; null while signed out. */
  readonly account: string | null;
  /** Every machine linked to the signed-in account, reachable or not. */
  readonly machines: ReadonlyArray<LinkedMachine>;
  /** The linked machines with remote access on for the account, online or not, by environment id. */
  readonly environments: ReadonlyMap<string, LinkedEnvironment>;
  /** The account's list has landed, so a missing machine is known to be unlinked. */
  readonly listed: boolean;
  /** Waiting for a list: the account's first one, or a retry after an error. */
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export class RelayEnvironmentDiscovery extends Context.Service<
  RelayEnvironmentDiscovery,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayEnvironmentDiscoveryState>;
    /** Reconnects a failed list. */
    readonly refresh: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/discovery/RelayEnvironmentDiscovery") {}

export const EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE: RelayEnvironmentDiscoveryState = {
  account: null,
  machines: [],
  environments: new Map(),
  listed: false,
  refreshing: false,
  offline: false,
  error: Option.none(),
};

export type RelayEnvironmentRegistration = "registered" | "unregistered" | "unknown";

/** Whether the signed-in account links this environment; unknown until its list lands. */
export function relayEnvironmentRegistration(
  state: RelayEnvironmentDiscoveryState,
  environmentId: string,
): RelayEnvironmentRegistration {
  if (state.machines.some((machine) => machine.environmentId === environmentId)) {
    return "registered";
  }
  return state.listed ? "unregistered" : "unknown";
}

// 1 s, doubling, at most 30 s apart, jittered so every client doesn't retry
// in step after a Spacetime restart.
const RECONNECT_SCHEDULE = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]).pipe(Schedule.jittered);

const hasEndpoint = (machine: LinkedMachine): machine is LinkedEnvironment =>
  machine.endpoint !== null;

/**
 * A dropped list reconnects with backoff and keeps its rows.
 *
 * @public
 */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* () {
  const session = yield* ClientCapabilities.CloudSession;
  const linked = yield* LinkedEnvironments;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  // Whose list `state` holds; undefined before the first one.
  const listedAccount = yield* Ref.make<string | null | undefined>(undefined);
  const reconnects = yield* Queue.unbounded<void>();

  const applyList = (machines: ReadonlyArray<LinkedMachine>) =>
    SubscriptionRef.update(state, (value) => ({
      ...value,
      machines,
      environments: new Map(
        machines.filter(hasEndpoint).map((machine) => [machine.environmentId, machine]),
      ),
      listed: true,
      refreshing: false,
      error: Option.none(),
    }));

  const watchAccount = Stream.unwrap(
    Effect.gen(function* () {
      const identity = yield* session.identity;
      const account = Option.isSome(identity) ? identity.value.accountId : null;
      // A reconnect for the same account keeps its rows until the new list lands.
      if ((yield* Ref.getAndSet(listedAccount, account)) !== account) {
        const offline = (yield* connectivity.status) === "offline";
        yield* SubscriptionRef.set(state, {
          ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          account,
          refreshing: account !== null,
          offline,
        });
      } else if (account !== null) {
        yield* SubscriptionRef.update(state, (value) =>
          Option.isSome(value.error) ? { ...value, refreshing: true } : value,
        );
      }
      if (account === null) return Stream.empty;
      return linked.watch.pipe(
        Stream.tap(applyList),
        Stream.tapError((error) =>
          SubscriptionRef.update(state, (value) => ({
            ...value,
            refreshing: false,
            error: Option.some(error),
          })),
        ),
        // A blocked list, such as one without a session token, stays failed
        // until new credentials, a refresh, or a return to the app.
        Stream.retry(($) =>
          $(RECONNECT_SCHEDULE).pipe(
            Schedule.while(({ input }) => input._tag === "ConnectionTransientError"),
          ),
        ),
        Stream.ignore({ log: false }),
      );
    }),
  );

  // One live list per signed-in account: a sign-in, sign-out, or account
  // switch replaces it. `refresh` and returning to the app replace a failed
  // one right away instead of waiting out the backoff.
  yield* Stream.fromQueue(reconnects).pipe(
    Stream.prepend([undefined]),
    Stream.switchMap(() => watchAccount),
    Stream.runDrain,
    Effect.forkScoped,
  );
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      Effect.gen(function* () {
        const failed = Option.isSome((yield* SubscriptionRef.get(state)).error);
        if (
          reason === "credentials-changed" ||
          (failed && ConnectionWakeups.shouldRelistAccountAfterWakeup(reason))
        ) {
          yield* Queue.offer(reconnects, undefined);
        }
      }),
    ),
    Effect.forkScoped,
  );

  const refresh = Effect.gen(function* () {
    if ((yield* connectivity.status) === "offline") {
      yield* SubscriptionRef.update(state, (value) => ({ ...value, offline: true }));
      return;
    }
    const current = yield* SubscriptionRef.updateAndGet(state, (value) => ({
      ...value,
      offline: false,
    }));
    if (Option.isSome(current.error)) yield* Queue.offer(reconnects, undefined);
  });

  yield* connectivity.changes.pipe(
    Stream.changes,
    Stream.runForEach((networkStatus) =>
      networkStatus === "offline"
        ? SubscriptionRef.update(state, (value) => ({ ...value, offline: true }))
        : refresh,
    ),
    Effect.forkScoped,
  );

  return RelayEnvironmentDiscovery.of({ state, refresh });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
