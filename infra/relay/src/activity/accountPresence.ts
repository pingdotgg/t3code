import { RelayPresenceState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ActivityAccountStore from "./ActivityAccountStore.ts";
import * as PresenceStore from "./PresenceStore.ts";

/** The host is no longer part of the account. */
export const PRESENCE_UNLINKED = 4001;
/** The client has to prove again who it is. */
export const PRESENCE_EXPIRED = 4002;
// Nothing tells the object about a sign-out, so a client can only listen this long per sign-in.
const CLIENT_SOCKET_LIFETIME_MS = 12 * 60 * 60_000;

export interface PresenceSocket {
  readonly visitor: PresenceStore.PresenceVisitor;
  readonly openedAt: number;
  readonly send: (message: string) => Effect.Effect<void>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
}

export interface PresenceHost<R> {
  readonly run: <A, E>(
    effect: Effect.Effect<A, E, SqlClient.SqlClient | R>,
  ) => Effect.Effect<A, never, R>;
  /** Every open socket, also after the object slept. */
  readonly sockets: Effect.Effect<ReadonlyArray<PresenceSocket>, never, R>;
}

const encodeState = Schema.encodeSync(Schema.fromJsonString(RelayPresenceState));

/** Tells an account's clients which hosts are connected and when their lists changed. */
export const makeAccountPresence = <R>(host: PresenceHost<R>) => {
  const { run } = host;

  /**
   * Null for an account without a copy. Its object hears of no change, and clients that got a state
   * would stop asking for one.
   */
  const describe = Effect.fnUntraced(function* (sockets: ReadonlyArray<PresenceSocket>) {
    if ((yield* run(ActivityAccountStore.account)).generation === 0) return null;
    const connected = new Set(
      sockets.flatMap(({ visitor }) => (visitor.role === "host" ? [visitor.environmentId] : [])),
    );
    return encodeState(yield* run(PresenceStore.read(connected)));
  });

  const tellClients = Effect.fnUntraced(function* (sockets: ReadonlyArray<PresenceSocket>) {
    const now = yield* Clock.currentTimeMillis;
    const clients = sockets.filter(({ visitor }) => visitor.role === "client");
    if (clients.length === 0) return;
    const message = yield* describe(sockets);
    for (const client of clients) {
      if (now - client.openedAt > CLIENT_SOCKET_LIFETIME_MS) {
        yield* client.close(PRESENCE_EXPIRED, "Sign in again");
      } else if (message !== null) {
        yield* client.send(message);
      }
    }
  });

  return {
    opened: Effect.fn("relay.presence.opened")(function* (socket: PresenceSocket) {
      const sockets = yield* host.sockets;
      yield* Effect.annotateCurrentSpan({
        "relay.presence.role": socket.visitor.role,
        "relay.presence.sockets": sockets.length,
      });
      if (socket.visitor.role === "client") {
        const message = yield* describe(sockets);
        if (message !== null) yield* socket.send(message);
        return;
      }
      const { environmentId } = socket.visitor;
      const others = sockets.filter(
        ({ visitor }) => visitor.role === "host" && visitor.environmentId === environmentId,
      );
      yield* run(PresenceStore.recordHost(environmentId, false));
      // A host that reconnects before its old socket is noticed was never offline.
      if (others.length <= 1) yield* tellClients(sockets);
    }),

    /** `sockets` no longer has the one that closed. */
    closed: Effect.fn("relay.presence.closed")(function* (visitor: PresenceStore.PresenceVisitor) {
      if (visitor.role === "client") return;
      const sockets = yield* host.sockets;
      const stillConnected = sockets.some(
        (socket) =>
          socket.visitor.role === "host" && socket.visitor.environmentId === visitor.environmentId,
      );
      const linked = yield* run(ActivityAccountStore.links);
      const isLinked = linked.some((link) => link.environmentId === visitor.environmentId);
      if (stillConnected || !isLinked) return;
      if (yield* run(PresenceStore.recordHost(visitor.environmentId, true))) {
        yield* tellClients(sockets);
      }
    }),

    hostRequestsChanged: Effect.fn("relay.presence.host_requests_changed")(function* () {
      yield* run(PresenceStore.recordChange("host-requests"));
      yield* tellClients(yield* host.sockets);
    }),

    /** Call after a new permission copy. `before` is what the account had until then. */
    linksChanged: Effect.fn("relay.presence.links_changed")(function* (
      before: ReadonlyArray<string>,
    ) {
      const linked = (yield* run(ActivityAccountStore.links)).map((link) => link.environmentId);
      if (before.toSorted().join() === linked.toSorted().join()) return;
      yield* run(PresenceStore.recordChange("environments"));
      const sockets = yield* host.sockets;
      const kept: Array<PresenceSocket> = [];
      for (const socket of sockets) {
        const { visitor } = socket;
        if (visitor.role === "host" && !linked.includes(visitor.environmentId)) {
          yield* socket.close(PRESENCE_UNLINKED, "No longer linked");
        } else {
          kept.push(socket);
        }
      }
      yield* tellClients(kept);
    }),
  };
};
