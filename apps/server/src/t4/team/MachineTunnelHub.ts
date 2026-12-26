import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";

const TUNNEL_REQUEST_TIMEOUT = Duration.seconds(30);

/**
 * Framed JSON envelope multiplexed over one outbound WebSocket from a NAT'd teammate machine to
 * the Company Hub. Supports both HTTP request/response forwarding and nested WebSocket streams.
 */
export const TunnelEnvelope = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("http_request"),
    id: Schema.String,
    method: Schema.String,
    path: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    bodyBase64: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("http_response"),
    id: Schema.String,
    status: Schema.Number,
    headers: Schema.Record(Schema.String, Schema.String),
    bodyBase64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("ws_open"),
    id: Schema.String,
    path: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    protocols: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("ws_opened"),
    id: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("ws_data"),
    id: Schema.String,
    dataBase64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("ws_close"),
    id: Schema.String,
    code: Schema.optionalKey(Schema.Number),
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("ping"),
  }),
  Schema.Struct({
    type: Schema.Literal("pong"),
  }),
]);
export type TunnelEnvelope = typeof TunnelEnvelope.Type;

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(TunnelEnvelope));
const encodeEnvelope = Schema.encodeSync(Schema.fromJsonString(TunnelEnvelope));

export class MachineTunnelError extends Schema.TaggedError<MachineTunnelError>()(
  "MachineTunnelError",
  {
    reason: Schema.Literals(["offline", "timeout", "transport"]),
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export interface TunnelHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
}

interface ActiveTunnel {
  readonly environmentId: EnvironmentId;
  readonly send: (envelope: TunnelEnvelope) => Effect.Effect<void, Socket.SocketError>;
  readonly pendingHttp: Map<string, Deferred.Deferred<TunnelHttpResponse, MachineTunnelError>>;
  readonly pendingWs: Map<
    string,
    {
      readonly opened: Deferred.Deferred<void, MachineTunnelError>;
      readonly incoming: Queue.Queue<Option.Option<Uint8Array>>;
    }
  >;
}

interface TrackedClientSocket {
  readonly id: string;
  readonly subject: string;
  readonly environmentId: EnvironmentId;
  readonly close: () => void;
}

/**
 * Manages live outbound reverse tunnels from NAT'd teammate machines and tracks active proxied
 * client WebSockets so revoking access terminates live connections immediately.
 */
export class MachineTunnelHub extends Context.Service<
  MachineTunnelHub,
  {
    readonly isOnline: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    readonly onlineEnvironmentIds: Effect.Effect<ReadonlyArray<EnvironmentId>>;
    readonly attachTunnel: (
      environmentId: EnvironmentId,
      socket: Socket.Socket,
    ) => Effect.Effect<void>;
    readonly proxyHttp: (input: {
      readonly environmentId: EnvironmentId;
      readonly method: string;
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly body?: Uint8Array;
    }) => Effect.Effect<TunnelHttpResponse, MachineTunnelError>;
    readonly openProxiedWebSocket: (input: {
      readonly environmentId: EnvironmentId;
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly protocols: ReadonlyArray<string>;
    }) => Effect.Effect<
      {
        readonly send: (data: Uint8Array) => Effect.Effect<void, MachineTunnelError>;
        readonly incoming: Queue.Queue<Option.Option<Uint8Array>>;
        readonly close: Effect.Effect<void>;
      },
      MachineTunnelError
    >;
    readonly trackClientSocket: (input: {
      readonly subject: string;
      readonly environmentId: EnvironmentId;
      readonly close: () => void;
    }) => Effect.Effect<Effect.Effect<void>>;
    readonly revokeClientSockets: (input: {
      readonly subject: string;
      readonly environmentId?: EnvironmentId;
    }) => Effect.Effect<number>;
  }
>()("t3/t4/team/MachineTunnelHub") {}

const make = Effect.gen(function* () {
  const tunnelsRef = yield* Ref.make(new Map<EnvironmentId, ActiveTunnel>());
  const clientSocketsRef = yield* Ref.make(new Map<string, TrackedClientSocket>());
  let nextSeq = 0;

  const nextId = Effect.fnUntraced(function* (prefix: string) {
    const nowMs = yield* Clock.currentTimeMillis;
    return `${prefix}-${++nextSeq}-${nowMs.toString(36)}`;
  });

  const isOnline = (environmentId: EnvironmentId) =>
    Ref.get(tunnelsRef).pipe(Effect.map((map) => map.has(environmentId)));

  const onlineEnvironmentIds = Ref.get(tunnelsRef).pipe(Effect.map((map) => [...map.keys()]));

  const failPending = Effect.fn("MachineTunnelHub.failPending")(function* (
    tunnel: ActiveTunnel,
    reason: "offline" | "transport",
    message: string,
  ) {
    const error = new MachineTunnelError({ reason, message });
    for (const deferred of tunnel.pendingHttp.values()) {
      yield* Deferred.fail(deferred, error).pipe(Effect.ignore);
    }
    tunnel.pendingHttp.clear();
    for (const ws of tunnel.pendingWs.values()) {
      yield* Deferred.fail(ws.opened, error).pipe(Effect.ignore);
      yield* Queue.offer(ws.incoming, Option.none()).pipe(Effect.ignore);
    }
    tunnel.pendingWs.clear();
  });

  const handleEnvelope = Effect.fnUntraced(function* (
    tunnel: ActiveTunnel,
    envelope: TunnelEnvelope,
  ) {
    switch (envelope.type) {
      case "ping":
        yield* tunnel.send({ type: "pong" }).pipe(Effect.ignore);
        return;
      case "pong":
        return;
      case "http_response": {
        const deferred = tunnel.pendingHttp.get(envelope.id);
        if (deferred === undefined) return;
        tunnel.pendingHttp.delete(envelope.id);
        yield* Deferred.succeed(deferred, {
          status: envelope.status,
          headers: envelope.headers,
          body: Buffer.from(envelope.bodyBase64, "base64"),
        }).pipe(Effect.ignore);
        return;
      }
      case "ws_opened": {
        const ws = tunnel.pendingWs.get(envelope.id);
        if (ws === undefined) return;
        yield* Deferred.succeed(ws.opened, undefined).pipe(Effect.ignore);
        return;
      }
      case "ws_data": {
        const ws = tunnel.pendingWs.get(envelope.id);
        if (ws === undefined) return;
        yield* Queue.offer(
          ws.incoming,
          Option.some(Buffer.from(envelope.dataBase64, "base64")),
        ).pipe(Effect.ignore);
        return;
      }
      case "ws_close": {
        const ws = tunnel.pendingWs.get(envelope.id);
        if (ws === undefined) return;
        tunnel.pendingWs.delete(envelope.id);
        yield* Deferred.fail(
          ws.opened,
          new MachineTunnelError({
            reason: "transport",
            message: envelope.reason ?? "Remote socket closed.",
          }),
        ).pipe(Effect.ignore);
        yield* Queue.offer(ws.incoming, Option.none()).pipe(Effect.ignore);
        return;
      }
      default:
        return;
    }
  });

  const attachTunnel: MachineTunnelHub["Service"]["attachTunnel"] = Effect.fn(
    "MachineTunnelHub.attachTunnel",
  )(function* (environmentId, socket) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* socket.writer;
        const { pull } = yield* socket.reader;
        const send = (envelope: TunnelEnvelope) => writer.write(encodeEnvelope(envelope));
        const tunnel: ActiveTunnel = {
          environmentId,
          send,
          pendingHttp: new Map(),
          pendingWs: new Map(),
        };

        const previous = yield* Ref.modify(tunnelsRef, (current) => {
          const next = new Map(current);
          const old = next.get(environmentId);
          next.set(environmentId, tunnel);
          return [old, next] as const;
        });
        if (previous !== undefined) {
          yield* failPending(previous, "offline", "Machine tunnel reconnected.");
        }

        const cleanup = Effect.gen(function* () {
          yield* Ref.update(tunnelsRef, (current) => {
            if (current.get(environmentId) !== tunnel) return current;
            const next = new Map(current);
            next.delete(environmentId);
            return next;
          });
          yield* failPending(tunnel, "offline", "Machine tunnel disconnected.");
        });

        const decoder = new TextDecoder();
        yield* Effect.gen(function* () {
          while (true) {
            const chunks = yield* pull;
            for (const chunk of chunks) {
              const text = typeof chunk === "string" ? chunk : decoder.decode(chunk);
              const parsed = decodeEnvelope(text);
              if (Option.isSome(parsed)) {
                yield* handleEnvelope(tunnel, parsed.value);
              }
            }
          }
        }).pipe(Effect.ensuring(cleanup), Effect.ignoreCause);
      }),
    ).pipe(Effect.ignoreCause);
  });

  const getTunnel = (environmentId: EnvironmentId) =>
    Ref.get(tunnelsRef).pipe(
      Effect.flatMap((map) => {
        const tunnel = map.get(environmentId);
        return tunnel !== undefined
          ? Effect.succeed(tunnel)
          : Effect.fail(
              new MachineTunnelError({
                reason: "offline",
                message: "This machine's tunnel is not connected.",
              }),
            );
      }),
    );

  const proxyHttp: MachineTunnelHub["Service"]["proxyHttp"] = Effect.fn(
    "MachineTunnelHub.proxyHttp",
  )(function* (input) {
    const tunnel = yield* getTunnel(input.environmentId);
    const id = yield* nextId("http");
    const deferred = yield* Deferred.make<TunnelHttpResponse, MachineTunnelError>();
    tunnel.pendingHttp.set(id, deferred);
    yield* tunnel
      .send({
        type: "http_request",
        id,
        method: input.method,
        path: input.path,
        headers: input.headers,
        ...(input.body !== undefined && input.body.byteLength > 0
          ? { bodyBase64: Buffer.from(input.body).toString("base64") }
          : {}),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new MachineTunnelError({
              reason: "transport",
              message: "Failed to forward request through machine tunnel.",
              cause,
            }),
        ),
        Effect.tapError(() =>
          Effect.sync(() => {
            tunnel.pendingHttp.delete(id);
          }),
        ),
      );
    return yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(TUNNEL_REQUEST_TIMEOUT),
      Effect.flatMap((result) => {
        if (Option.isSome(result)) return Effect.succeed(result.value);
        tunnel.pendingHttp.delete(id);
        return Effect.fail(
          new MachineTunnelError({
            reason: "timeout",
            message: "Timed out waiting for response from tunneled machine.",
          }),
        );
      }),
    );
  });

  const openProxiedWebSocket: MachineTunnelHub["Service"]["openProxiedWebSocket"] = Effect.fn(
    "MachineTunnelHub.openProxiedWebSocket",
  )(function* (input) {
    const tunnel = yield* getTunnel(input.environmentId);
    const id = yield* nextId("ws");
    const opened = yield* Deferred.make<void, MachineTunnelError>();
    const incoming = yield* Queue.unbounded<Option.Option<Uint8Array>>();
    tunnel.pendingWs.set(id, { opened, incoming });
    yield* tunnel
      .send({
        type: "ws_open",
        id,
        path: input.path,
        headers: input.headers,
        protocols: [...input.protocols],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new MachineTunnelError({
              reason: "transport",
              message: "Failed to open WebSocket through machine tunnel.",
              cause,
            }),
        ),
        Effect.tapError(() =>
          Effect.sync(() => {
            tunnel.pendingWs.delete(id);
          }),
        ),
      );
    yield* Deferred.await(opened).pipe(
      Effect.timeoutOption(Duration.seconds(10)),
      Effect.flatMap((result) => {
        if (Option.isSome(result)) return Effect.void;
        tunnel.pendingWs.delete(id);
        return Effect.fail(
          new MachineTunnelError({
            reason: "timeout",
            message: "Timed out opening WebSocket on tunneled machine.",
          }),
        );
      }),
    );
    return {
      send: (data: Uint8Array) =>
        tunnel
          .send({
            type: "ws_data",
            id,
            dataBase64: Buffer.from(data).toString("base64"),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new MachineTunnelError({
                  reason: "transport",
                  message: "Machine tunnel disconnected.",
                  cause,
                }),
            ),
          ),
      incoming,
      close: Effect.gen(function* () {
        tunnel.pendingWs.delete(id);
        yield* tunnel.send({ type: "ws_close", id }).pipe(Effect.ignore);
        yield* Queue.offer(incoming, Option.none()).pipe(Effect.ignore);
      }),
    };
  });

  const trackClientSocket: MachineTunnelHub["Service"]["trackClientSocket"] = Effect.fn(
    "MachineTunnelHub.trackClientSocket",
  )(function* (input) {
    const id = yield* nextId("sock");
    yield* Ref.update(clientSocketsRef, (current) => {
      const next = new Map(current);
      next.set(id, { id, ...input });
      return next;
    });
    return Ref.update(clientSocketsRef, (current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  });

  const revokeClientSockets: MachineTunnelHub["Service"]["revokeClientSockets"] = Effect.fn(
    "MachineTunnelHub.revokeClientSockets",
  )(function* (input) {
    const matched = yield* Ref.modify(clientSocketsRef, (current) => {
      const next = new Map(current);
      const removed: Array<TrackedClientSocket> = [];
      for (const [id, entry] of current.entries()) {
        if (
          entry.subject === input.subject &&
          (input.environmentId === undefined || entry.environmentId === input.environmentId)
        ) {
          removed.push(entry);
          next.delete(id);
        }
      }
      return [removed, next] as const;
    });
    for (const entry of matched) {
      yield* Effect.try({
        try: () => entry.close(),
        catch: (cause) =>
          new MachineTunnelError({ reason: "transport", message: "Socket close failed.", cause }),
      }).pipe(Effect.ignore);
    }
    return matched.length;
  });

  return MachineTunnelHub.of({
    isOnline,
    onlineEnvironmentIds,
    attachTunnel,
    proxyHttp,
    openProxiedWebSocket,
    trackClientSocket,
    revokeClientSockets,
  });
});

export const layer = Layer.effect(MachineTunnelHub, make);
