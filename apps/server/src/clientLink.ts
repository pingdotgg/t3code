import { CONSTRAINED_ROUND_TRIP_MS, makeRoundTrips } from "@t3tools/shared/roundTrips";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const AMBIENT_PATIENCE_MS = 5_000;
const CONSTRAINED_GATHER = Duration.millis(10);

/**
 * `live` is what the user is looking at. `ambient` is the rest of the app; on a constrained link it
 * shares a packet that leaves anyway, or waits up to five seconds for one.
 */
export type Cargo = "live" | "ambient";

export interface ClientLinkService {
  /** True when `departure` would return at once. */
  readonly clear: (cargo: Cargo) => Effect.Effect<boolean>;
  /**
   * Waits until an update taken from its source now would leave now. Sources keep replacing
   * superseded states until then; a state handed to the socket can no longer be replaced.
   */
  readonly departure: (cargo: Cargo) => Effect.Effect<void>;
}

/** The connection a WebSocket subscription streams to. Streams without one never wait. */
export const ClientLink = Context.Reference<ClientLinkService>("t3/clientLink/ClientLink", {
  defaultValue: () => ({ clear: () => Effect.succeed(true), departure: () => Effect.void }),
});

/**
 * Learns the link from the ACK the client already sends for every chunk, so it needs no probe, holds
 * end to end through proxies and tunnels, and works with clients of any version.
 */
export const makeClientLink = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const inFlight = new Map<string, Array<number>>();
  const roundTrips = makeRoundTrips();
  let departures = 0;
  let changed = Deferred.makeUnsafe<void>();
  const signal = () => {
    // Replaced first: a waiter can resume inside `doneUnsafe` and wait again right away.
    const previous = changed;
    changed = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(previous, Effect.void);
  };

  const isConstrained = (now: number) => {
    if (roundTrips.isConstrained()) return true;
    // Samples only arrive with ACKs, so an overdue one is the first sign of a link that got worse.
    for (const [oldest] of inFlight.values()) {
      if (oldest !== undefined && now - oldest >= CONSTRAINED_ROUND_TRIP_MS) return true;
    }
    return false;
  };
  const departsAt = (cargo: Cargo, now: number, waitingSince: number) => {
    if (!isConstrained(now)) return now;
    if (inFlight.size > 0) return Number.POSITIVE_INFINITY;
    return cargo === "live" ? now : waitingSince + AMBIENT_PATIENCE_MS;
  };

  const service: ClientLinkService = {
    clear: (cargo) =>
      Effect.sync(() => {
        const now = clock.currentTimeMillisUnsafe();
        return departsAt(cargo, now, now) <= now;
      }),
    departure: Effect.fnUntraced(function* (cargo) {
      const waitingSince = clock.currentTimeMillisUnsafe();
      const boarded = departures;
      const stillWaiting = () => departures === boarded;
      while (stillWaiting()) {
        const now = clock.currentTimeMillisUnsafe();
        const wait = departsAt(cargo, now, waitingSince) - now;
        if (wait <= 0) return;
        const next = Deferred.await(changed);
        yield* Number.isFinite(wait) ? Effect.timeoutOption(next, wait) : next;
      }
    }),
  };

  return {
    service,
    /** How long the socket waits for messages to share a frame with the first one. */
    gather: Effect.suspend(() =>
      isConstrained(clock.currentTimeMillisUnsafe())
        ? Effect.sleep(CONSTRAINED_GATHER)
        : Effect.yieldNow,
    ),
    isConstrained: () => isConstrained(clock.currentTimeMillisUnsafe()),
    /** Anything written takes waiting updates along. */
    departed: () => {
      departures += 1;
      signal();
    },
    chunkSent: (requestId: string) => {
      const now = clock.currentTimeMillisUnsafe();
      const sent = inFlight.get(requestId);
      if (sent) sent.push(now);
      else inFlight.set(requestId, [now]);
    },
    chunkReceived: (requestId: string) => {
      const sent = inFlight.get(requestId);
      const sentAt = sent?.shift();
      if (sentAt === undefined) return;
      if (sent!.length === 0) inFlight.delete(requestId);
      roundTrips.record(clock.currentTimeMillisUnsafe() - sentAt);
      if (inFlight.size === 0) signal();
    },
    streamEnded: (requestId: string) => {
      if (inFlight.delete(requestId) && inFlight.size === 0) signal();
    },
  };
});

export type TrackedClientLink = Effect.Success<typeof makeClientLink>;
