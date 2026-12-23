// Keeps a client's sockets to linked environments open while the client is away.
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  decodeHeldFrame,
  encodeHeldFrame,
  HELD_SOCKETS_ROUTE,
  type HeldFrame,
  HeldFrameKind,
  HeldOutbox,
} from "@t3tools/shared/heldSockets";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** Counted from the client's last message, since a lost phone may never close its connection. */
const HOLD = Duration.minutes(60);
const MAX_SOCKETS = 32;
/** Browser tabs share one sign-in, and an app that starts afresh leaves its earlier hold behind. */
const MAX_HOLDS_PER_OWNER = 4;
/** Unlinking a machine, or a link that runs out, ends its open sockets within this time. */
const LINK_CHECK = Duration.minutes(1);
/**
 * How much of a socket may be unconfirmed. Beyond it, reading waits for a client that is here, and
 * the socket closes for one that is away: a fresh catch-up is smaller than a long replay.
 */
const WINDOW_BYTES = 256 * 1024;

const decodeTarget = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ environmentId: EnvironmentId, url: Schema.String })),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decoder = new TextDecoder();

interface Upstream {
  readonly toPeer: Queue.Queue<Uint8Array | string>;
  readonly room: Latch.Latch;
  fiber: Fiber.Fiber<void> | undefined;
}

interface Held {
  readonly id: string;
  /** The device or sign-in it belongs to. */
  readonly owner: string;
  readonly scope: Scope.Closeable;
  readonly outbox: HeldOutbox;
  readonly upstreams: Map<number, Upstream>;
  received: number;
  /** The client's current connection; undefined while it is away. */
  line: Queue.Queue<Uint8Array | string> | undefined;
  lastHeardAt: number;
  /** Ends what is held once the sign-in ends or the client stays silent. */
  watch: Fiber.Fiber<unknown> | undefined;
}

export class HeldSockets extends Context.Service<
  HeldSockets,
  {
    /**
     * Serves one client connection until it ends. The same `heldId` from the same device takes its
     * sockets back; another one is another client, such as a second tab.
     */
    readonly serve: (input: {
      readonly sessionId: AuthSessionId;
      readonly heldId: string;
      /** How many numbered frames the client has received under this id. */
      readonly received: number;
      readonly client: Socket.Socket;
    }) => Effect.Effect<void, Socket.SocketError | SessionStore.SessionCredentialInternalError>;
  }
>()("t3/peer/HeldSockets") {}

const make = Effect.gen(function* () {
  const peerLinks = yield* PeerLinks.PeerLinks;
  const sessions = yield* SessionStore.SessionStore;
  const serviceScope = yield* Effect.scope;
  const holds = new Set<Held>();

  const send = (held: Held, kind: number, socket: number, payload: Uint8Array | string) => {
    const bytes = held.outbox.add({ kind, socket, ack: held.received }, payload);
    if (held.line !== undefined) Queue.offerUnsafe(held.line, bytes);
  };

  const end = (held: Held) =>
    Effect.suspend(() => {
      holds.delete(held);
      if (held.line !== undefined) Queue.shutdownUnsafe(held.line);
      return Scope.close(held.scope, Exit.void);
    });

  /** Only addresses of linked environments, so a client cannot reach the rest of this network. */
  const linkedUrl = Effect.fn("HeldSockets.linkedUrl")(function* (payload: Uint8Array) {
    const notLinked = { refused: { code: 1008, reason: "not linked" } };
    if (peerLinks.disabled !== undefined) return notLinked;
    const target = yield* decodeTarget(decoder.decode(payload)).pipe(Effect.option);
    if (Option.isNone(target)) return { refused: { code: 1008, reason: "invalid target" } };
    const found = yield* peerLinks.get(target.value.environmentId).pipe(Effect.option);
    if (Option.isNone(found)) return { refused: { code: 1011, reason: "links unreadable" } };
    const link = found.value;
    const url = URL.parse(target.value.url);
    const allowed =
      Option.isSome(link) &&
      DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now) &&
      url !== null &&
      url.pathname === "/ws" &&
      link.value.urls.includes(url.origin.replace(/^ws/, "http"));
    return allowed ? { url: url.href } : notLinked;
  });

  const forward = Effect.fn("HeldSockets.forward")(function* (
    held: Held,
    id: number,
    upstream: Upstream,
    payload: Uint8Array,
  ) {
    const target = yield* linkedUrl(payload);
    if ("refused" in target) {
      return send(held, HeldFrameKind.Close, id, encodeJson(target.refused));
    }
    const socket = yield* Socket.makeWebSocket(target.url).pipe(
      // Unlike the global WebSocket, `ws` stops receiving when it is not read.
      Effect.provide(NodeWS.layerWebSocketConstructor),
    );
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* Queue.take(upstream.toPeer).pipe(
      Effect.flatMap(writer.write),
      Effect.forever,
      Effect.forkScoped,
    );
    const toClient = Effect.gen(function* () {
      while (true) {
        if (held.outbox.waitingBytes(id) >= WINDOW_BYTES) {
          if (held.line === undefined) {
            const reason = "too far behind";
            return send(held, HeldFrameKind.Close, id, encodeJson({ code: 1013, reason }));
          }
          upstream.room.closeUnsafe();
          // Opens when the client confirms or leaves, so check again which it was.
          yield* upstream.room.await;
          continue;
        }
        for (const message of yield* reader.pull) {
          const kind = typeof message === "string" ? HeldFrameKind.Text : HeldFrameKind.Binary;
          send(held, kind, id, message);
        }
      }
    });
    const linkEnds = linkedUrl(payload).pipe(
      Effect.delay(LINK_CHECK),
      // Links that cannot be read right now say nothing about this one.
      Effect.repeat({ until: (now) => "refused" in now && now.refused.code !== 1011 }),
      Effect.map((now) => {
        if ("refused" in now) send(held, HeldFrameKind.Close, id, encodeJson(now.refused));
      }),
    );
    return yield* Effect.raceFirst(toClient, linkEnds);
  });

  const open = Effect.fnUntraced(function* (held: Held, id: number, payload: Uint8Array) {
    const inUse = held.upstreams.get(id);
    if (inUse !== undefined) {
      // One Close ends the id on both sides, so neither socket is left without an owner.
      if (inUse.fiber !== undefined) yield* Fiber.interrupt(inUse.fiber);
      const refusal = encodeJson({ code: 1008, reason: "socket in use" });
      return send(held, HeldFrameKind.Close, id, refusal);
    }
    if (held.upstreams.size >= MAX_SOCKETS) {
      return send(held, HeldFrameKind.Close, id, encodeJson({ code: 1013, reason: "too many" }));
    }
    const upstream: Upstream = {
      toPeer: yield* Queue.unbounded<Uint8Array | string>(),
      room: Latch.makeUnsafe(true),
      fiber: undefined,
    };
    held.upstreams.set(id, upstream);
    upstream.fiber = yield* forward(held, id, upstream, payload).pipe(
      Effect.scoped,
      Effect.catch((error) => {
        const reason = Socket.isSocketError(error) ? error.reason : undefined;
        const code = reason?._tag === "SocketCloseError" ? reason.code : 1006;
        return Effect.sync(() => send(held, HeldFrameKind.Close, id, encodeJson({ code })));
      }),
      Effect.ensuring(Effect.sync(() => held.upstreams.delete(id))),
      Effect.forkIn(held.scope),
    );
  });

  const confirm = (held: Held, received: number) => {
    held.outbox.confirm(received);
    for (const [id, upstream] of held.upstreams) {
      if (held.outbox.waitingBytes(id) < WINDOW_BYTES) upstream.room.openUnsafe();
    }
  };

  const receive = Effect.fnUntraced(function* (held: Held, frame: HeldFrame) {
    confirm(held, frame.ack);
    // A frame the client repeated because it had not heard back.
    if (frame.kind === HeldFrameKind.Ack || frame.seq !== held.received) return;
    held.received += 1;
    if (frame.kind === HeldFrameKind.Open) return yield* open(held, frame.socket, frame.payload);
    const upstream = held.upstreams.get(frame.socket);
    if (upstream === undefined) return;
    if (frame.kind === HeldFrameKind.Close) {
      if (upstream.fiber !== undefined) yield* Fiber.interrupt(upstream.fiber);
      return;
    }
    const text = frame.kind === HeldFrameKind.Text;
    Queue.offerUnsafe(upstream.toPeer, text ? decoder.decode(frame.payload) : frame.payload);
  });

  const silentTooLong = Effect.fnUntraced(function* (held: Held) {
    while (true) {
      const left = held.lastHeardAt + Duration.toMillis(HOLD) - (yield* Clock.currentTimeMillis);
      if (left <= 0) return;
      yield* Effect.sleep(Duration.millis(left));
    }
  });

  const serve: HeldSockets["Service"]["serve"] = Effect.fn("HeldSockets.serve")(function* ({
    sessionId,
    heldId,
    received,
    client,
  }) {
    // T3 Connect gives a device a new session at each renewal; its key stays the same.
    const proofKey = yield* sessions.proofKeyThumbprintOf(sessionId);
    const owner = Option.match(proofKey, {
      onNone: () => `session:${sessionId}`,
      onSome: (key) => `key:${key}`,
    });
    const reader = yield* client.reader;
    const writer = yield* client.writer;
    const line = yield* Queue.unbounded<Uint8Array | string>();
    const scope = yield* Scope.fork(serviceScope);
    const now = yield* Clock.currentTimeMillis;
    // Looked up only now: a client that fails to connect leaves nothing behind.
    const owned = [...holds].filter((other) => other.owner === owner);
    const current = owned.find((other) => other.id === heldId);
    const resumed = current !== undefined;
    const full = !resumed && owned.length >= MAX_HOLDS_PER_OWNER;
    const surplus = full
      ? owned
          .filter((other) => other.line === undefined)
          .sort((a, b) => a.lastHeardAt - b.lastHeardAt)[0]
      : undefined;
    // Everyone else is still here, so this client goes without and connects directly.
    if (full && surplus === undefined) return yield* Scope.close(scope, Exit.void);
    const held: Held = resumed
      ? current
      : {
          id: heldId,
          owner,
          scope,
          outbox: new HeldOutbox(),
          upstreams: new Map(),
          received: 0,
          line: undefined,
          lastHeardAt: now,
          watch: undefined,
        };
    holds.add(held);
    if (held.line !== undefined) Queue.shutdownUnsafe(held.line);
    confirm(held, received);
    Queue.offerUnsafe(line, encodeJson({ resumed, received: held.received }));
    Queue.offerAllUnsafe(line, held.outbox.waiting());
    held.line = line;
    held.lastHeardAt = now;

    const write = Queue.take(line).pipe(Effect.flatMap(writer.write), Effect.forever);
    const read = Effect.gen(function* () {
      while (true) {
        let numbered = false;
        for (const message of yield* reader.pull) {
          const frame = typeof message === "string" ? undefined : decodeHeldFrame(message);
          if (frame === undefined) continue;
          numbered ||= frame.kind !== HeldFrameKind.Ack;
          // Whole, or a replaced connection could count a frame it never acted on.
          yield* Effect.uninterruptible(receive(held, frame));
        }
        held.lastHeardAt = yield* Clock.currentTimeMillis;
        if (!numbered) continue;
        const ack = { kind: HeldFrameKind.Ack, socket: 0, seq: 0, ack: held.received };
        Queue.offerUnsafe(line, encodeHeldFrame(ack));
      }
    });
    const takeOver = Effect.gen(function* () {
      if (resumed) yield* Scope.close(scope, Exit.void);
      if (surplus !== undefined) yield* end(surplus);
      // The newest sign-in decides, also while the client is away.
      const previousWatch = held.watch;
      held.watch = yield* Effect.raceFirst(
        sessions.awaitInvalidation(sessionId).pipe(Effect.ignoreCause({ log: true })),
        silentTooLong(held),
      ).pipe(Effect.andThen(Effect.forkIn(end(held), serviceScope)), Effect.forkIn(held.scope));
      if (previousWatch !== undefined) yield* Fiber.interrupt(previousWatch);
    });
    return yield* Effect.gen(function* () {
      yield* Effect.uninterruptible(takeOver);
      return yield* Effect.raceFirst(read, write);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (held.line !== line) return;
          held.line = undefined;
          // A socket that was waiting for this client now goes by the rule for an absent one.
          for (const upstream of held.upstreams.values()) upstream.room.openUnsafe();
        }),
      ),
    );
  }, Effect.scoped);

  return HeldSockets.of({ serve });
});

export const layer = Layer.effect(HeldSockets, make);

/* Request instrumentation already owns the span. */
const handle = Effect.fnUntraced(function* (heldSockets: HeldSockets["Service"]) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const query = Option.getOrUndefined(requestUrl(request))?.searchParams;
  const heldId = query?.get("held") ?? "";
  const received = Number(query?.get("received") ?? 0);
  if (
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    !/^[\w-]{16,64}$/.test(heldId) ||
    !Number.isSafeInteger(received) ||
    received < 0
  ) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const session = yield* authenticateMediaRequest(AuthOrchestrationOperateScope);
  const sessions = yield* SessionStore.SessionStore;
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;
  yield* Effect.raceFirst(
    heldSockets.serve({ sessionId: session.sessionId, heldId, received, client }),
    sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
  ).pipe(Effect.ignoreCause, Effect.ensuring(Effect.sync(() => transport.destroy())));
  return HttpServerResponse.empty();
});

// Takes the service when the server starts: a request would only find out then that it is missing.
export const routeLayer = Layer.unwrap(
  HeldSockets.pipe(
    Effect.map((heldSockets) => HttpRouter.add("GET", HELD_SOCKETS_ROUTE, handle(heldSockets))),
  ),
);
