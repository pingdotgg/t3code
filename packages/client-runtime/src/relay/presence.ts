import { RELAY_PRESENCE_PROTOCOL, RelayPresenceState } from "@t3tools/contracts/relay";
import { holdPresence } from "@t3tools/shared/relayPresence";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Connectivity from "../connection/connectivity.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "./managedRelay.ts";

/** What T3 Connect says about the signed-in account while this client listens. Only a hint. */
export class AccountPresence extends Context.Service<
  AccountPresence,
  {
    /** Null while nobody is listening, which says nothing about the account's hosts. */
    readonly state: SubscriptionRef.SubscriptionRef<RelayPresenceState | null>;
  }
>()("@t3tools/client-runtime/relay/presence/AccountPresence") {}

export interface AccountPresenceOptions {
  /** Set when the runtime's WebSocket takes headers but no subprotocols. */
  readonly directWebSocketHeaders?: boolean;
}

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(RelayPresenceState));

/** The open socket may belong to another account, or have died while the device slept. */
const needsNewSocket = (reason: ConnectionWakeups.ConnectionWakeup) =>
  reason === "credentials-changed" ||
  reason === "application-active-long" ||
  reason === "network-changed";

const make = Effect.fn("AccountPresence.make")(function* (options: AccountPresenceOptions) {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make<RelayPresenceState | null>(null);

  const listen = holdPresence({
    target: Effect.gen(function* () {
      if (relay.relayUrl === "" || (yield* connectivity.status) === "offline") return null;
      if (Option.isNone(yield* session.identity)) return null;
      const token = yield* session.clerkToken;
      return options.directWebSocketHeaders === true
        ? { relayUrl: relay.relayUrl, headers: { authorization: `Bearer ${token}` } }
        : { relayUrl: relay.relayUrl, protocols: [RELAY_PRESENCE_PROTOCOL, token] };
    }),
    onOpen: () => Effect.void,
    onMessage: (message) =>
      Option.match(decodeState(message), {
        onNone: () => Effect.void,
        onSome: (next) => SubscriptionRef.set(state, next),
      }),
    onClose: SubscriptionRef.set(state, null),
    tryNow: Effect.never,
  });
  // Starts over instead of waiting: signing in and coming online both arrive here.
  yield* Stream.merge(
    wakeups.changes.pipe(Stream.filter(needsNewSocket)),
    connectivity.changes.pipe(Stream.changes),
  ).pipe(
    Stream.merge(Stream.make("start")),
    Stream.switchMap(() => Stream.fromEffect(listen)),
    Stream.runDrain,
    Effect.forkScoped,
  );
  return AccountPresence.of({ state });
});

export const layerWithOptions = (options: AccountPresenceOptions) =>
  Layer.effect(AccountPresence, make(options));
