/**
 * One authenticated Nostr session with the Team Relay (NIP-01 + NIP-42): queries that end at
 * EOSE, publishes that wait for OK, and live subscriptions. The relay re-checks access on every
 * message, so this keeps no permission state of its own.
 */
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";

import { asNostrEvent, KIND, publicKeyOf, signEvent, type NostrEvent } from "./nostr.ts";
import type { RelayWire } from "./TeamRelaySocket.ts";

/** NIP-01 filter; `#x` keys hold tag filters. */
export type NostrFilter = Readonly<Record<string, unknown>>;

export interface RelayConnection {
  readonly pubkey: string;
  readonly query: (
    filters: ReadonlyArray<NostrFilter>,
  ) => Effect.Effect<ReadonlyArray<NostrEvent>, TeamRelayError>;
  readonly publish: (event: NostrEvent) => Effect.Effect<void, TeamRelayError>;
  /**
   * Live events for these filters until the scope closes. Reusing an id replaces its filters.
   * Both callbacks run on the reader, so they must not wait on the relay (fork anything that does).
   * `onClosed` runs when the relay refuses or ends this subscription, not when the socket closes.
   */
  readonly subscribe: (
    id: string,
    filters: ReadonlyArray<NostrFilter>,
    onEvent: (event: NostrEvent) => Effect.Effect<void>,
    onClosed?: (reason: TeamRelayError) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Completes when the socket closes. */
  readonly closed: Effect.Effect<void>;
}

const REPLY_TIMEOUT = "15 seconds";

const refused = (message: string) =>
  new TeamRelayError({
    reason: "refused",
    // NIP-01 machine prefixes ("restricted: ...") read badly in the UI; the message stays.
    detail: message.replace(/^[a-z-]+:\s*/, "") || "The relay refused it.",
  });

const unavailable = new TeamRelayError({
  reason: "unreachable",
  detail: "The relay is restarting.",
});
const timedOut = new TeamRelayError({ reason: "unreachable", detail: "The relay didn't answer." });

interface Pending {
  readonly events: Array<NostrEvent>;
  readonly done: Deferred.Deferred<ReadonlyArray<NostrEvent>, TeamRelayError>;
}

interface Subscription {
  readonly onEvent: (event: NostrEvent) => Effect.Effect<void>;
  readonly onClosed: ((reason: TeamRelayError) => Effect.Effect<void>) | undefined;
}

/**
 * Authenticates `wire` as `secretKey` and returns the session. Fails when the relay refuses the
 * key, which is how an unbound key or a revoked host shows.
 */
export const openRelayConnection = Effect.fn("TeamRelay.openConnection")(function* (
  wire: RelayWire,
  relayUrl: string,
  secretKey: Uint8Array,
) {
  const pubkey = publicKeyOf(secretKey);
  const queries = new Map<string, Pending>();
  const live = new Map<string, Subscription>();
  const oks = new Map<string, Deferred.Deferred<void, TeamRelayError>>();
  const challenge = yield* Deferred.make<string>();
  const closed = yield* Deferred.make<void>();
  let counter = 0;
  let isSignedIn = false;

  /* Runs once per relay message; the session's span covers it. */
  const dispatch = Effect.fnUntraced(function* (message: ReadonlyArray<unknown>) {
    const [type, a, b, c] = message;
    if (type === "AUTH" && typeof a === "string") {
      yield* Deferred.succeed(challenge, a);
    } else if (type === "EVENT" && typeof a === "string") {
      const event = asNostrEvent(b);
      if (event === null) return;
      const query = queries.get(a);
      if (query) query.events.push(event);
      const subscription = live.get(a);
      if (subscription) yield* subscription.onEvent(event);
    } else if (type === "EOSE" && typeof a === "string") {
      const query = queries.get(a);
      if (!query) return;
      queries.delete(a);
      yield* wire.send(["CLOSE", a]).pipe(Effect.ignore);
      yield* Deferred.succeed(query.done, query.events);
    } else if (type === "CLOSED" && typeof a === "string") {
      const query = queries.get(a);
      const subscription = live.get(a);
      const reason = refused(typeof b === "string" ? b : "");
      live.delete(a);
      if (subscription?.onClosed) yield* subscription.onClosed(reason);
      if (!query) return;
      queries.delete(a);
      yield* Deferred.fail(query.done, reason);
    } else if (type === "OK" && typeof a === "string") {
      const waiting = oks.get(a);
      if (!waiting) return;
      oks.delete(a);
      // NIP-01: a duplicate is acknowledged as OK true, or as "duplicate:" on our relay.
      if (b === true || (typeof c === "string" && c.startsWith("duplicate:")))
        yield* Deferred.succeed(waiting, undefined);
      // "error:" is the relay's own trouble, such as a restart: it says nothing about the key.
      else if (!isSignedIn && typeof c === "string" && c.startsWith("error:"))
        yield* Deferred.fail(waiting, unavailable);
      else if (typeof c === "string" && /^(error|rate-limited):/.test(c))
        yield* Deferred.fail(
          waiting,
          new TeamRelayError({
            reason: "unreachable",
            status: c.startsWith("rate-limited:") ? 429 : 503,
            detail: refused(c).detail,
          }),
        );
      else yield* Deferred.fail(waiting, refused(typeof c === "string" ? c : ""));
    }
  });

  const failAll = Effect.gen(function* () {
    const error = new TeamRelayError({
      reason: "unreachable",
      detail: "The relay connection closed.",
    });
    for (const query of queries.values()) yield* Deferred.fail(query.done, error);
    for (const waiting of oks.values()) yield* Deferred.fail(waiting, error);
    queries.clear();
    oks.clear();
    live.clear();
    yield* Deferred.succeed(closed, undefined);
  });

  yield* wire.receive.pipe(
    Effect.flatMap(dispatch),
    Effect.forever,
    Effect.catch(() => failAll),
    Effect.forkScoped,
  );

  /* NIP-42 answers the challenge with ["AUTH", event]; both are acknowledged with OK. */
  const sendAndAwaitOk = Effect.fnUntraced(function* (verb: "EVENT" | "AUTH", event: NostrEvent) {
    const done = yield* Deferred.make<void, TeamRelayError>();
    oks.set(event.id, done);
    yield* wire.send([verb, event]);
    yield* Deferred.await(done).pipe(
      Effect.timeoutOrElse({ duration: REPLY_TIMEOUT, orElse: () => Effect.fail(timedOut) }),
      Effect.ensuring(Effect.sync(() => oks.delete(event.id))),
    );
  });
  const publish = Effect.fn("TeamRelay.publish")(function* (event: NostrEvent) {
    yield* sendAndAwaitOk("EVENT", event);
  });

  const auth = yield* Deferred.await(challenge).pipe(
    Effect.timeoutOrElse({ duration: REPLY_TIMEOUT, orElse: () => Effect.fail(timedOut) }),
  );
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  yield* sendAndAwaitOk(
    "AUTH",
    signEvent(secretKey, {
      kind: KIND.clientAuth,
      created_at: now,
      content: "",
      tags: [
        ["relay", relayUrl],
        ["challenge", auth],
      ],
    }),
  );
  isSignedIn = true;

  const query = Effect.fn("TeamRelay.query")(function* (filters: ReadonlyArray<NostrFilter>) {
    const id = `q${++counter}`;
    const done = yield* Deferred.make<ReadonlyArray<NostrEvent>, TeamRelayError>();
    queries.set(id, { events: [], done });
    yield* wire.send(["REQ", id, ...filters]);
    return yield* Deferred.await(done).pipe(
      Effect.timeoutOrElse({ duration: REPLY_TIMEOUT, orElse: () => Effect.fail(timedOut) }),
      // The relay counts a REQ against the connection until it is closed, so one that timed out or
      // was cancelled before EOSE must be closed here or the connection fills up.
      Effect.ensuring(
        Effect.suspend(() =>
          queries.delete(id) ? wire.send(["CLOSE", id]).pipe(Effect.ignore) : Effect.void,
        ),
      ),
    );
  });

  const subscribe: RelayConnection["subscribe"] = (id, filters, onEvent, onClosed) =>
    Effect.suspend(() => {
      const subscription: Subscription = { onEvent, onClosed };
      return Effect.acquireRelease(
        Effect.sync(() => live.set(id, subscription)).pipe(
          Effect.andThen(wire.send(["REQ", id, ...filters]).pipe(Effect.ignore)),
        ),
        () =>
          Effect.suspend(() => {
            // Another one has the id now, or the relay closed this one itself.
            if (live.get(id) !== subscription) return Effect.void;
            live.delete(id);
            return wire.send(["CLOSE", id]).pipe(Effect.ignore);
          }),
      );
    }).pipe(Effect.asVoid);

  return {
    pubkey,
    query,
    publish,
    subscribe,
    closed: Deferred.await(closed),
  } satisfies RelayConnection;
});
