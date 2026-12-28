import {
  RELAY_PRESENCE_PATH,
  RELAY_PRESENCE_PING,
  RELAY_PRESENCE_PONG,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

const PING_EVERY = Duration.seconds(50);
const PONG_WITHIN = Duration.seconds(20);
const OPEN_TIMEOUT = Duration.seconds(20);
// A relay deploy drops every socket at the same moment, so the first retry already spreads out.
const RECONNECT_WITHIN_MS = 2 * 60_000;
const FIRST_FAILURE_MS = 30_000;
// Also how often a client looks whether a relay without presence has it by now.
const LONGEST_DELAY_MS = 60 * 60_000;
const STEADY_AFTER_MS = 60_000;

class PresenceSilent extends Schema.TaggedError<PresenceSilent>()("PresenceSilent", {}) {
  override get message(): string {
    return "The relay stopped answering on the presence connection";
  }
}

export interface PresenceTarget {
  readonly relayUrl: string;
  readonly protocols?: ReadonlyArray<string>;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface PresenceConnection<E, R> {
  /** Read before each attempt. While null, nothing happens until `tryNow`. */
  readonly target: Effect.Effect<PresenceTarget | null, E, R>;
  /** `send` fails once this connection is over. */
  readonly onOpen: (
    send: (message: string) => Effect.Effect<void, Socket.SocketError>,
  ) => Effect.Effect<void, never, R>;
  readonly onMessage: (message: string) => Effect.Effect<void, never, R>;
  readonly onClose: Effect.Effect<void, never, R>;
  /** Completes when waiting any longer makes no sense, such as after a new link. */
  readonly tryNow: Effect.Effect<void, never, R>;
}

const presenceUrl = (relayUrl: string) => {
  const url = new URL(RELAY_PRESENCE_PATH, relayUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
};

/** One connection, until it ends. Returns whether it lasted long enough to count as working. */
const stayConnected = Effect.fnUntraced(function* <E, R>(
  target: PresenceTarget,
  connection: PresenceConnection<E, R>,
) {
  const socket = yield* Socket.makeWebSocket(presenceUrl(target.relayUrl), {
    openTimeout: OPEN_TIMEOUT,
    ...(target.protocols === undefined ? {} : { protocols: [...target.protocols] }),
    ...(target.headers === undefined ? {} : { headers: target.headers }),
  });
  let openedAt: number | null = null;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* socket.writer;
      const { pull } = yield* socket.reader;
      openedAt = yield* Clock.currentTimeMillis;
      let heardAt = openedAt;
      yield* connection.onOpen((message) => writer.write(message));
      const listen = Effect.gen(function* () {
        for (const frame of yield* pull) {
          heardAt = yield* Clock.currentTimeMillis;
          if (typeof frame === "string" && frame !== RELAY_PRESENCE_PONG) {
            yield* connection.onMessage(frame);
          }
        }
      }).pipe(Effect.forever);
      const keepAlive = Effect.gen(function* () {
        yield* Effect.sleep(PING_EVERY);
        const askedAt = yield* Clock.currentTimeMillis;
        yield* writer.write(RELAY_PRESENCE_PING);
        yield* Effect.sleep(PONG_WITHIN);
        if (heardAt < askedAt) return yield* new PresenceSilent();
      }).pipe(Effect.forever);
      return yield* Effect.raceFirst(listen, keepAlive);
    }),
  ).pipe(
    // Also covers a WebSocket constructor that throws.
    Effect.catchCause((cause) => Effect.logDebug("Presence connection ended", { cause })),
    Effect.ensuring(Effect.suspend(() => (openedAt === null ? Effect.void : connection.onClose))),
  );
  const endedAt = yield* Clock.currentTimeMillis;
  return openedAt !== null && endedAt - openedAt >= STEADY_AFTER_MS;
});

/**
 * Keeps one socket to the relay open for as long as it runs. Presence is only a hint, so nothing
 * here ever fails, and callers must work the same without it.
 */
export const holdPresence = Effect.fnUntraced(function* <E, R>(
  connection: PresenceConnection<E, R>,
) {
  let failures = 0;
  while (true) {
    const target = yield* connection.target.pipe(Effect.orElseSucceed(() => undefined));
    if (target === null) {
      yield* connection.tryNow;
      continue;
    }
    const wasSteady = target !== undefined && (yield* stayConnected(target, connection));
    failures = wasSteady ? 0 : failures + 1;
    const random = yield* Random.next;
    const ceiling = Math.min(LONGEST_DELAY_MS, FIRST_FAILURE_MS * 2 ** (failures - 1));
    const delay = Duration.millis(
      failures === 0 ? random * RECONNECT_WITHIN_MS : ceiling * (0.5 + random / 2),
    );
    // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- the sleep is the retry delay, not a timeout
    yield* Effect.raceFirst(Effect.sleep(delay), connection.tryNow);
  }
});
