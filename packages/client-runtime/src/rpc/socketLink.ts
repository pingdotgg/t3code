import { makeRoundTrips } from "@t3tools/shared/roundTrips";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { PING_TIMEOUT } from "./protocol.ts";

const PING_FRAME = '{"_tag":"Ping"}';
const DEFAULT_PING_AFTER = Duration.seconds(5);
// The server writes at least every 20 seconds, so a constrained link that works never needs a ping.
const CONSTRAINED_PING_AFTER = Duration.seconds(25);

/**
 * Watches one socket for silence and measures its link from the traffic it carries. A frame from
 * the server proves the link works, so only silence is worth a ping.
 */
export const makeSocketLink = Effect.fnUntraced(function* (options: {
  readonly pingInterval: Duration.Input | undefined;
  readonly onTimeout: Effect.Effect<void>;
}) {
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const pingAfter = Duration.toMillis(options.pingInterval ?? DEFAULT_PING_AFTER);
  const roundTrips = makeRoundTrips();
  const unanswered = new Map<string, number>();
  let lastFrameAt = now();
  let lastRequestAt = Number.NEGATIVE_INFINITY;

  const watch = Effect.fnUntraced(function* (writer: Socket.Writer) {
    while (true) {
      // A request that got silence is the first sign of a dead link, so check that one early.
      const awaitsReply = lastRequestAt > lastFrameAt;
      const allowed =
        roundTrips.isConstrained() && !awaitsReply
          ? Duration.toMillis(CONSTRAINED_PING_AFTER)
          : pingAfter;
      const quietFor = now() - lastFrameAt;
      if (quietFor < allowed) {
        yield* Effect.sleep(Math.min(allowed - quietFor, pingAfter));
        continue;
      }
      const pingedAt = now();
      yield* writer.write(PING_FRAME);
      yield* Effect.sleep(PING_TIMEOUT);
      if (lastFrameAt < pingedAt) return;
    }
  });

  return {
    watch: (socket: Socket.Socket): Socket.Socket =>
      Socket.make({
        writer: socket.writer,
        reader: Effect.gen(function* () {
          const reader = yield* socket.reader;
          const writer = yield* socket.writer;
          const silent = yield* Deferred.make<never, Socket.SocketError>();
          lastFrameAt = now();
          yield* watch(writer).pipe(
            Effect.andThen(options.onTimeout),
            Effect.andThen(
              Deferred.fail(
                silent,
                new Socket.SocketError({
                  reason: new Socket.SocketReadError({ cause: new Error("ping timeout") }),
                }),
              ),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );
          return {
            upgrade: reader.upgrade,
            pull: Effect.tap(Effect.raceFirst(reader.pull, Deferred.await(silent)), () =>
              Effect.sync(() => {
                lastFrameAt = now();
              }),
            ),
          };
        }),
      }),
    requestSent: (requestId: string) => {
      lastRequestAt = now();
      unanswered.set(requestId, lastRequestAt);
    },
    responseReceived: (requestId: string) => {
      const sentAt = unanswered.get(requestId);
      if (sentAt === undefined) return;
      unanswered.delete(requestId);
      roundTrips.record(now() - sentAt);
    },
    isConstrained: roundTrips.isConstrained,
  };
});
