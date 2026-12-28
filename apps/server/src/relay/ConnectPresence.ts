import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayAgentActivityPublishRequest,
  RelayPresenceHostState,
  RelayPresencePublish,
  RelayPresencePublishAnswer,
} from "@t3tools/contracts/relay";
import { holdPresence } from "@t3tools/shared/relayPresence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { readRelayConnection } from "../cloud/config.ts";
import * as NodeWebSocketConstructor from "../nodeWebSocketConstructor.ts";
import { forkParked } from "../serverActivation.ts";

type PublishRoute = RelayPresenceHostState["publish"];

export class ConnectPresenceLost extends Schema.TaggedError<ConnectPresenceLost>()(
  "ConnectPresenceLost",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The connection to T3 Connect ended before it answered";
  }
}

/**
 * Keeps a socket to T3 Connect open while this environment is linked, so the account's devices hear
 * when it comes and goes. Everything works without it: activity then goes out as requests.
 */
export class ConnectPresence extends Context.Reference<{
  /** Where T3 Connect wants this environment's activity. */
  readonly publishRoute: Effect.Effect<PublishRoute>;
  readonly publishRouteChanges: Stream.Stream<PublishRoute>;
  /** Sends one signed update over the socket and waits for the answer. */
  readonly publish: (
    update: { readonly threadId: ThreadId } & RelayAgentActivityPublishRequest,
  ) => Effect.Effect<RelayPresencePublishAnswer, ConnectPresenceLost>;
}>("t3/relay/ConnectPresence", {
  defaultValue: () => ({
    publishRoute: Effect.succeed("http"),
    publishRouteChanges: Stream.empty,
    publish: () => Effect.fail(new ConnectPresenceLost({})),
  }),
}) {}

// A relay deploy drops every socket. Hosts that had nobody to publish for wait this long for the
// next one, so they don't all start sending requests at that moment.
const PAUSE_OUTLIVES_SOCKET = "5 minutes";

const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([RelayPresenceHostState, RelayPresencePublishAnswer])),
);
const encodePublish = Schema.encodeSync(Schema.fromJsonString(RelayPresencePublish));

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const route = yield* SubscriptionRef.make<PublishRoute>("http");
  const waiting = new Map<
    string,
    Deferred.Deferred<RelayPresencePublishAnswer, ConnectPresenceLost>
  >();
  let lastId = 0;
  let send: ((message: string) => Effect.Effect<void, Socket.SocketError>) | undefined;
  let pauseEnd: Fiber.Fiber<void> | undefined;
  let triedCredential: string | undefined;

  const setRoute = Effect.fnUntraced(function* (next: PublishRoute) {
    if (pauseEnd !== undefined) yield* Fiber.interrupt(pauseEnd);
    pauseEnd = undefined;
    if ((yield* SubscriptionRef.get(route)) !== next) yield* SubscriptionRef.set(route, next);
  });

  yield* forkParked(
    holdPresence({
      target: Effect.map(readRelayConnection, (connection) => {
        triedCredential = connection?.environmentCredential;
        return connection === null
          ? null
          : {
              relayUrl: connection.url,
              headers: { authorization: `Bearer ${connection.environmentCredential}` },
            };
      }),
      onOpen: (sendOver) =>
        Effect.sync(() => {
          send = sendOver;
        }),
      onMessage: (text) =>
        Option.match(decodeMessage(text), {
          onNone: () => Effect.void,
          onSome: (message) => {
            if (message.type === "host") return setRoute(message.publish);
            const answered = waiting.get(message.id);
            return answered === undefined
              ? Effect.void
              : Effect.asVoid(Deferred.succeed(answered, message));
          },
        }),
      onClose: Effect.gen(function* () {
        send = undefined;
        for (const unanswered of waiting.values()) {
          yield* Deferred.fail(unanswered, new ConnectPresenceLost({}));
        }
        if ((yield* SubscriptionRef.get(route)) !== "paused") return yield* setRoute("http");
        if (pauseEnd !== undefined) yield* Fiber.interrupt(pauseEnd);
        pauseEnd = yield* Effect.sleep(PAUSE_OUTLIVES_SOCKET).pipe(
          Effect.andThen(SubscriptionRef.set(route, "http")),
          Effect.forkIn(scope),
        );
      }),
      // A new link must not wait out the delay that the old one's refusals built up.
      tryNow: Effect.sleep("1 minute").pipe(
        Effect.andThen(readRelayConnection),
        Effect.repeat({
          until: (connection) => connection?.environmentCredential !== triedCredential,
        }),
        Effect.asVoid,
      ),
    }).pipe(Effect.provide(NodeWebSocketConstructor.layer)),
  );

  return ConnectPresence.of({
    publishRoute: SubscriptionRef.get(route),
    publishRouteChanges: SubscriptionRef.changes(route),
    publish: Effect.fn("ConnectPresence.publish")(function* (update) {
      if (send === undefined) return yield* new ConnectPresenceLost({});
      const id = String(++lastId);
      const answer = yield* Deferred.make<RelayPresencePublishAnswer, ConnectPresenceLost>();
      waiting.set(id, answer);
      return yield* send(encodePublish({ type: "publish", id, ...update })).pipe(
        Effect.mapError((cause) => new ConnectPresenceLost({ cause })),
        Effect.andThen(Deferred.await(answer)),
        Effect.ensuring(Effect.sync(() => waiting.delete(id))),
      );
    }),
  });
});

export const layer = Layer.effect(ConnectPresence, make);
