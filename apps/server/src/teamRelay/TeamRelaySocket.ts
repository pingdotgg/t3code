/**
 * The WebSocket to the Team Relay, as Nostr messages (JSON arrays). A port so tests can stand a
 * fake relay behind it; `relayConnection.ts` speaks the protocol on top.
 */
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";

export interface RelayWire {
  readonly send: (message: ReadonlyArray<unknown>) => Effect.Effect<void, TeamRelayError>;
  /** The next message; fails once the socket closes. */
  readonly receive: Effect.Effect<ReadonlyArray<unknown>, TeamRelayError>;
}

export class TeamRelaySocket extends Context.Service<
  TeamRelaySocket,
  { readonly open: (url: string) => Effect.Effect<RelayWire, TeamRelayError, Scope.Scope> }
>()("t3/teamRelay/TeamRelaySocket") {}

const closed = new TeamRelayError({
  reason: "unreachable",
  detail: "The relay connection closed.",
});
const decoder = new TextDecoder();

const parse = (frame: string | Uint8Array): ReadonlyArray<unknown> | null => {
  try {
    const value: unknown = JSON.parse(typeof frame === "string" ? frame : decoder.decode(frame));
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

const make = Effect.gen(function* () {
  const makeWs = yield* Socket.WebSocketConstructor;
  const open = Effect.fn("TeamRelaySocket.open")(function* (url: string) {
    const socket = yield* Socket.makeWebSocket(url, { openTimeout: "10 seconds" }).pipe(
      Effect.provideService(Socket.WebSocketConstructor, (wsUrl, options) => {
        const ws = makeWs(wsUrl, options);
        // `ws` emits an unhandled `error` when a still-connecting socket is closed.
        ws.addEventListener("error", () => undefined);
        return ws;
      }),
    );
    const reader = yield* socket.reader.pipe(Effect.mapError(() => closed));
    const writer = yield* socket.writer;
    const pending: Array<ReadonlyArray<unknown>> = [];
    const receive: Effect.Effect<ReadonlyArray<unknown>, TeamRelayError> = Effect.suspend(() => {
      const next = pending.shift();
      if (next !== undefined) return Effect.succeed(next);
      return reader.pull.pipe(
        Effect.mapError(() => closed),
        Effect.flatMap((frames) => {
          for (const frame of frames) {
            const message = parse(frame);
            if (message !== null) pending.push(message);
          }
          return receive;
        }),
      );
    });
    return {
      send: (message) => writer.write(JSON.stringify(message)).pipe(Effect.mapError(() => closed)),
      receive,
    } satisfies RelayWire;
  });
  return TeamRelaySocket.of({ open });
});

export const layer = Layer.effect(TeamRelaySocket, make).pipe(
  Layer.provide(NodeSocket.layerWebSocketConstructor),
);
