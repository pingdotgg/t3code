// oxlint-disable effecttsgo/node-builtin-import -- bridges Node sockets, whose streams already carry backpressure.
/**
 * The machine's end of the CabriCode Cloud tunnel: one outbound WebSocket that carries every
 * request and WebSocket for this machine's public hostname to this server's own loopback listener.
 */
import * as NodeHttp from "node:http";

import { WebSocket } from "@effect/platform-node/NodeWS";
import {
  CABRICODE_TUNNEL_CHUNK_BYTES,
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_CONNECT_PATH,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  CABRICODE_TUNNEL_MAX_FRAME_BYTES,
  CABRICODE_TUNNEL_MAX_MESSAGE_BYTES,
  CABRICODE_TUNNEL_PROOF_HEADER,
  CABRICODE_TUNNEL_PROOF_TYP,
  type CabriCodeTunnelConnectProofPayload,
  type CabriCodeTunnelFrame,
  cabriCodeConnectorTokenGeneration,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
  sendableCabriCodeTunnelClose,
} from "@t3tools/contracts/cabricodeTunnel";
import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import { normalizeRelayIssuer } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";
import * as CabriCodePosture from "./CabriCodePosture.ts";
import { readRelayConnection, RELAY_ISSUER_SECRET } from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import { isLoopbackEndpointOrigin, parseManagedEndpointLocalOrigin } from "./linkChecks.ts";

const HANDSHAKE_TIMEOUT = Duration.seconds(30);
const PROOF_LIFETIME_SECONDS = 60;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** A connection that lasted this long starts the reconnect backoff over. */
const STABLE_CONNECTION_MS = 30_000;
/** Another connector owns the tunnel, so reconnecting at once would only fight it. */
const SUPERSEDED_RETRY_MS = 5 * 60_000;
/** Recovery normally replaces the refused token long before this. */
const REPLACED_TOKEN_RETRY_MS = 60_000;
const RESTARTING_RETRY_MS = 5_000;

type Frame<Type extends CabriCodeTunnelFrame["type"]> = Extract<
  CabriCodeTunnelFrame,
  { readonly type: Type }
>;
type HeaderPairs = Frame<"http.open">["headers"];

class ProtocolError extends Schema.TaggedError<ProtocolError>()("ProtocolError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Why the connection ended: the HTTP status that refused it, or its WebSocket close code. */
type ConnectionEnd = { readonly refused: number } | { readonly closed: number };

/** Sends messages in order, in chunks, pausing whenever the cloud has granted no more credit. */
const makeSender = () => {
  let credit = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES;
  let offset = 0;
  let pumping = false;
  const queue: Array<{
    readonly data: Uint8Array;
    readonly emit: (piece: Uint8Array, final: boolean) => void;
    readonly done: () => void;
  }> = [];
  const pump = () => {
    if (pumping) return;
    pumping = true;
    for (let job = queue[0]; job; job = queue[0]) {
      const left = job.data.byteLength - offset;
      if (left > 0 && credit === 0) break;
      const size = Math.min(CABRICODE_TUNNEL_CHUNK_BYTES, credit, left);
      const piece = job.data.subarray(offset, offset + size);
      credit -= size;
      offset += size;
      job.emit(piece, size === left);
      if (size < left) continue;
      queue.shift();
      offset = 0;
      job.done();
    }
    pumping = false;
  };
  return {
    grant: (bytes: number) => {
      credit += bytes;
      pump();
    },
    send: (job: (typeof queue)[number]) => {
      queue.push(job);
      pump();
    },
  };
};

/** Counts what the cloud may still send, and grants bytes back once the server took them. */
const makeReceiver = (grant: (credit: number) => void) => {
  let credit = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES;
  return {
    received: (bytes: number) => {
      credit -= bytes;
      if (credit < 0) throw new ProtocolError({ detail: "The cloud sent more than its window" });
    },
    consumed: (bytes: number) => {
      if (bytes === 0) return;
      credit += bytes;
      grant(bytes);
    },
  };
};

const toBytes = (data: Buffer | ArrayBuffer | Array<Buffer>): Uint8Array =>
  Array.isArray(data)
    ? Buffer.concat(data)
    : data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : data;

const responseHeaders = ({ rawHeaders }: NodeHttp.IncomingMessage): HeaderPairs =>
  Array.from({ length: rawHeaders.length / 2 }, (_, index) => [
    rawHeaders[index * 2]!,
    rawHeaders[index * 2 + 1]!,
  ]);

/** Repeated names stay separate lines. */
const headerRecord = (headers: HeaderPairs) => {
  const record: Record<string, string | Array<string>> = Object.create(null);
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    const held = record[key];
    record[key] = held === undefined ? value : [held, value].flat();
  }
  return record;
};

/**
 * One connection per request, because reusing one races the server closing it. It still asks for
 * keep-alive: told to close, a server that answers before reading a whole upload resets the
 * connection, and the answer is lost.
 */
class SingleUseAgent extends NodeHttp.Agent {
  override keepSocketAlive(): boolean {
    return false;
  }
}
const loopbackAgent = new SingleUseAgent({ keepAlive: true });

interface StreamHandler {
  readonly onFrame: (frame: CabriCodeTunnelFrame) => void;
  /** The tunnel is gone; stop the local work without sending anything. */
  readonly onTunnelClosed: () => void;
}

/** One connection to the cloud. `origin` is the only address its streams ever dial. */
class HostTunnel {
  /** The public hostname, or null when the connection ended before the cloud's welcome. */
  readonly welcomed: Promise<{ readonly hostname: string; readonly heartbeatMs: number } | null>;
  readonly ended: Promise<ConnectionEnd>;
  readonly #origin: string;
  readonly #socket: WebSocket;
  readonly #streams = new Map<number, StreamHandler>();
  #welcome!: (welcome: { hostname: string; heartbeatMs: number } | null) => void;
  #heardFrom = true;

  constructor(input: {
    readonly url: URL;
    readonly headers: Record<string, string>;
    readonly origin: string;
  }) {
    this.#origin = input.origin;
    this.#socket = new WebSocket(input.url, {
      headers: input.headers,
      perMessageDeflate: false,
      maxPayload: CABRICODE_TUNNEL_MAX_FRAME_BYTES,
      handshakeTimeout: Duration.toMillis(HANDSHAKE_TIMEOUT),
    });
    this.welcomed = new Promise((resolve) => {
      this.#welcome = resolve;
    });
    this.ended = new Promise((resolve) => {
      this.#socket.on("unexpected-response", (request, response) => {
        resolve({ refused: response.statusCode ?? 0 });
        request.destroy();
        this.#welcome(null);
      });
      this.#socket.on("close", (code) => {
        for (const stream of this.#streams.values()) stream.onTunnelClosed();
        this.#streams.clear();
        resolve({ closed: code });
        this.#welcome(null);
      });
    });
    // `ws` reports a failed or broken connection here and then closes.
    this.#socket.on("error", () => {});
    this.#socket.on("message", (data) => {
      this.#heardFrom = true;
      try {
        this.#receive(Result.getOrThrow(decodeCabriCodeTunnelFrame(toBytes(data))));
      } catch {
        this.#socket.close(CABRICODE_TUNNEL_CLOSE.protocolError, "protocolError");
      }
    });
  }

  /** True when the cloud was heard from since the last call. */
  checkAlive(): boolean {
    const alive = this.#heardFrom;
    this.#heardFrom = false;
    return alive;
  }

  terminate(): void {
    this.#socket.terminate();
  }

  #send(frame: CabriCodeTunnelFrame): void {
    if (this.#socket.readyState !== WebSocket.OPEN) return;
    this.#socket.send(Result.getOrThrow(encodeCabriCodeTunnelFrame(frame)));
  }

  #receive(frame: CabriCodeTunnelFrame): void {
    switch (frame.type) {
      case "ping":
        return this.#send({ type: "pong" });
      case "pong":
        return;
      case "welcome":
        return this.#welcome(frame);
      case "http.open":
      case "ws.open": {
        if (this.#streams.has(frame.streamId)) {
          throw new ProtocolError({ detail: `Stream ${frame.streamId} is already open` });
        }
        try {
          return frame.type === "http.open" ? this.#openHttp(frame) : this.#openWebSocket(frame);
        } catch {
          // Node refuses headers, paths or subprotocols it cannot send; only this stream fails.
          return this.#abort(frame.streamId, "internal_error");
        }
      }
      default:
        // A frame for a stream this side already ended was sent before the cloud knew.
        this.#streams.get(frame.streamId)?.onFrame(frame);
    }
  }

  #abort(streamId: number, code: Frame<"http.abort">["code"]): void {
    this.#streams.delete(streamId);
    this.#send({ type: "http.abort", streamId, code });
  }

  #openHttp({ streamId, method, path, headers }: Frame<"http.open">): void {
    const sender = makeSender();
    const receiver = makeReceiver((credit) => this.#send({ type: "window", streamId, credit }));
    const request = NodeHttp.request(this.#origin, {
      method,
      path,
      headers: headerRecord(headers),
      agent: loopbackAgent,
    });
    let requestEnded = false;
    let responseEnded = false;
    const finish = () => {
      if (requestEnded && responseEnded) this.#streams.delete(streamId);
    };
    const fail = (code: Frame<"http.abort">["code"]) => {
      if (this.#streams.has(streamId) && !responseEnded) this.#abort(streamId, code);
    };
    request.on("error", () => fail("origin_unreachable"));
    request.on("response", (response) => {
      this.#forwardResponse(streamId, response, sender, fail, () => {
        responseEnded = true;
        finish();
      });
    });
    this.#streams.set(streamId, {
      onFrame: (frame) => {
        switch (frame.type) {
          case "http.chunk": {
            const { byteLength } = frame.data;
            receiver.received(byteLength);
            // Node sends a GET body unframed, which the server would read as a second request.
            if (!request.headersSent && !request.hasHeader("content-length")) {
              request.setHeader("transfer-encoding", "chunked");
            }
            // Also called when the server stopped reading, so an unread upload still drains.
            request.write(frame.data, () => receiver.consumed(byteLength));
            return;
          }
          case "http.end":
            requestEnded = true;
            request.end();
            return finish();
          case "http.abort":
            this.#streams.delete(streamId);
            request.destroy();
            return;
          case "window":
            return sender.grant(frame.credit);
          default:
            throw new ProtocolError({ detail: `Unexpected ${frame.type} on an HTTP stream` });
        }
      },
      onTunnelClosed: () => request.destroy(),
    });
  }

  #forwardResponse(
    streamId: number,
    response: NodeHttp.IncomingMessage,
    sender: ReturnType<typeof makeSender>,
    fail: (code: Frame<"http.abort">["code"]) => void,
    ended: () => void,
  ): void {
    try {
      this.#send({
        type: "http.response",
        streamId,
        status: response.statusCode ?? 0,
        headers: responseHeaders(response),
      });
    } catch {
      // Too large for one frame, or not a status an answer can carry.
      fail("internal_error");
      return void response.destroy();
    }
    response.on("data", (data: Buffer) => {
      response.pause();
      sender.send({
        data,
        emit: (piece) => this.#send({ type: "http.chunk", streamId, data: piece }),
        done: () => response.resume(),
      });
    });
    response.on("error", () => fail("internal_error"));
    response.on("end", () => {
      // Queued behind data still waiting for credit: Node can end a response that is paused.
      sender.send({
        data: new Uint8Array(),
        emit: () => this.#send({ type: "http.end", streamId }),
        done: ended,
      });
    });
  }

  #openWebSocket({ streamId, path, headers, protocols }: Frame<"ws.open">): void {
    const sender = makeSender();
    const receiver = makeReceiver((credit) => this.#send({ type: "window", streamId, credit }));
    const url = new URL(this.#origin);
    url.protocol = "ws:";
    const local = new WebSocket(`${url.origin}${path}`, [...protocols], {
      headers: headerRecord(headers) as Record<string, string>,
      perMessageDeflate: false,
      maxPayload: CABRICODE_TUNNEL_MAX_MESSAGE_BYTES,
      handshakeTimeout: Duration.toMillis(HANDSHAKE_TIMEOUT),
    });
    let refused: NodeHttp.ClientRequest | undefined;
    let opened = false;
    local.on("open", () => {
      opened = true;
      this.#send({ type: "ws.opened", streamId, protocol: local.protocol || null });
    });
    local.on("unexpected-response", (request, response) => {
      refused = request;
      const fail = (code: Frame<"http.abort">["code"]) => {
        if (this.#streams.has(streamId)) this.#abort(streamId, code);
      };
      this.#forwardResponse(streamId, response, sender, fail, () => {
        this.#streams.delete(streamId);
      });
    });
    local.on("message", (data, binary) => {
      local.pause();
      sender.send({
        data: toBytes(data),
        emit: (piece, final) =>
          this.#send({ type: "ws.frame", streamId, binary, final, data: piece }),
        done: () => local.resume(),
      });
    });
    // `ws` reports the failure here and then closes.
    local.on("error", () => {});
    local.on("close", (code, reason) => {
      if (refused || !this.#streams.has(streamId)) return;
      if (!opened) return this.#abort(streamId, "origin_unreachable");
      // Queued behind the messages still waiting for credit.
      sender.send({
        data: new Uint8Array(),
        emit: () => this.#send({ type: "ws.close", streamId, code, reason: reason.toString() }),
        done: () => this.#streams.delete(streamId),
      });
    });
    const stop = () => {
      refused?.destroy();
      local.terminate();
    };
    this.#streams.set(streamId, {
      onFrame: (frame) => {
        switch (frame.type) {
          case "ws.frame": {
            const { byteLength } = frame.data;
            receiver.received(byteLength);
            local.send(frame.data, { binary: frame.binary, fin: frame.final }, () =>
              receiver.consumed(byteLength),
            );
            return;
          }
          case "ws.close":
            this.#streams.delete(streamId);
            return local.close(...sendableCabriCodeTunnelClose(frame.code, frame.reason));
          case "http.abort":
            this.#streams.delete(streamId);
            return stop();
          case "http.end":
            // The cloud ends the empty request body of an upgrade this server refused.
            return;
          case "window":
            return sender.grant(frame.credit);
          default:
            throw new ProtocolError({ detail: `Unexpected ${frame.type} on a WebSocket stream` });
        }
      },
      onTunnelClosed: stop,
    });
  }
}

export interface TunnelConnectorState {
  readonly connected: boolean;
  /** The public hostname, kept across reconnects. */
  readonly hostname: string | null;
  readonly origin: string;
}

export class TunnelConnectorError extends Schema.TaggedError<TunnelConnectorError>()(
  "TunnelConnectorError",
  { reason: Schema.Literals(["no_loopback_origin", "invalid_connector_token"]) },
) {
  override get message(): string {
    return this.reason === "no_loopback_origin"
      ? "This server does not listen on a loopback address the tunnel can reach."
      : "The stored tunnel configuration is not a CabriCode tunnel.";
  }
}

interface TunnelConnectorEvents {
  readonly connected: Effect.Effect<void>;
  readonly disconnected: Effect.Effect<void>;
  /**
   * `token_replaced` still retries slowly; after `link_refused` the connector has stopped, because
   * the cloud no longer accepts this machine's credential or proof.
   */
  readonly rejected: (reason: "token_replaced" | "link_refused") => Effect.Effect<void>;
}

interface TunnelClientShape {
  /** Keeps the tunnel connected until the scope closes. */
  readonly start: (
    config: RelayManagedEndpointRuntimeConfig,
    events: TunnelConnectorEvents,
  ) => Effect.Effect<
    { readonly inspect: Effect.Effect<TunnelConnectorState> },
    TunnelConnectorError,
    Scope.Scope
  >;
}

/**
 * Does nothing where `CabriCodeUsageReporter` provides no layer. Declared here because the provider
 * drivers import this module, and that one needs them loaded.
 */
export class CabriCodeUsageReporting extends Context.Reference<{
  readonly keepReporting: Effect.Effect<void>;
}>("t3/cloud/CabriCodeUsageReporting", { defaultValue: () => ({ keepReporting: Effect.void }) }) {}

/** Null where nothing wires a tunnel client, such as tests of the `cloudflared` connector. */
export class CabriCodeTunnelClient extends Context.Reference<TunnelClientShape | null>(
  "t3/cloud/CabriCodeTunnelClient",
  { defaultValue: () => null },
) {}

/**
 * How long to wait before the next attempt, or null to stop. `jitter` is between 0 and 1. A
 * suspended org backs off like a lost connection, because the link works again once it is lifted.
 */
export function reconnectDelay(
  end: ConnectionEnd,
  failures: number,
  jitter: number,
): number | null {
  const spread = (ms: number) => Math.round(ms * (0.5 + jitter / 2));
  if ("refused" in end) {
    if (end.refused === 401) return null;
    if (end.refused === 409) return spread(REPLACED_TOKEN_RETRY_MS);
  } else {
    if (end.closed === CABRICODE_TUNNEL_CLOSE.revoked) return null;
    if (end.closed === CABRICODE_TUNNEL_CLOSE.superseded) return spread(SUPERSEDED_RETRY_MS);
    if (end.closed === CABRICODE_TUNNEL_CLOSE.restarting) return spread(RESTARTING_RETRY_MS);
  }
  return spread(Math.min(RECONNECT_BASE_MS * 2 ** Math.min(failures, 10), RECONNECT_MAX_MS));
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const signingKey = yield* EnvironmentSigningKey;
  const httpServer = yield* HttpServer.HttpServer;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const posture = yield* CabriCodePosture.CabriCodePosture;
  const usage = yield* CabriCodeUsageReporting;

  // Only the address this server bound: never one from the cloud, the config or a caller.
  const loopbackOrigin = Effect.suspend(() => {
    const { address } = httpServer;
    if (typeof address !== "string" && "port" in address) {
      const local = parseManagedEndpointLocalOrigin(
        `http://${loopbackUrlHostForAddress(address)}:${address.port}`,
      );
      if (isLoopbackEndpointOrigin(local.origin)) return Effect.succeed(local.httpBaseUrl);
    }
    return Effect.fail(new TunnelConnectorError({ reason: "no_loopback_origin" }));
  });

  const handshake = Effect.fn("CabriCodeTunnelClient.handshake")(function* (tunnel: {
    readonly tunnelId: string;
    readonly generation: number;
    readonly connectorToken: string;
  }) {
    // Read again for each attempt: a relink replaces the credential.
    const connection = yield* readRelayConnection.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    if (connection === null) return null;
    const issuer = yield* secrets.get(RELAY_ISSUER_SECRET);
    const environmentId = yield* environment.getEnvironmentId;
    const tokenHash = yield* digest.digest(
      Digest.sha256,
      new TextEncoder().encode(tunnel.connectorToken),
    );
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const payload = {
      iss: `t3-env:${environmentId}`,
      aud: normalizeRelayIssuer(
        Option.match(issuer, {
          onNone: () => connection.url,
          onSome: (bytes) => new TextDecoder().decode(bytes),
        }),
      ),
      sub: environmentId,
      jti: yield* random.uuidV4(),
      iat,
      exp: iat + PROOF_LIFETIME_SECONDS,
      environmentId,
      tunnelId: tunnel.tunnelId,
      generation: tunnel.generation,
      connectorTokenHash: Base64Url.encode(tokenHash),
    } satisfies CabriCodeTunnelConnectProofPayload;
    const url = new URL(CABRICODE_TUNNEL_CONNECT_PATH, connection.url);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    return {
      url,
      headers: {
        authorization: `Bearer ${connection.environmentCredential}`,
        [CABRICODE_TUNNEL_PROOF_HEADER]: yield* signingKey.sign({
          typ: CABRICODE_TUNNEL_PROOF_TYP,
          payload,
        }),
      },
    };
  });

  const start: TunnelClientShape["start"] = Effect.fn("CabriCodeTunnelClient.start")(
    function* (config, events) {
      const origin = yield* loopbackOrigin;
      const generation = cabriCodeConnectorTokenGeneration(config.connectorToken);
      const { tunnelId } = config;
      if (generation === null || tunnelId === undefined) {
        return yield* new TunnelConnectorError({ reason: "invalid_connector_token" });
      }
      let state: TunnelConnectorState = { connected: false, hostname: null, origin };

      const connect = Effect.gen(function* () {
        const target = yield* handshake({
          tunnelId,
          generation,
          connectorToken: config.connectorToken,
        });
        if (target === null) return { refused: 401 };
        const tunnel = yield* Effect.acquireRelease(
          Effect.sync(() => new HostTunnel({ ...target, origin })),
          (opened) => Effect.sync(() => opened.terminate()),
        );
        const welcome = yield* Effect.promise(() => tunnel.welcomed).pipe(
          Effect.timeoutOption(HANDSHAKE_TIMEOUT),
          Effect.map(Option.getOrNull),
        );
        if (welcome === null) {
          tunnel.terminate();
          return yield* Effect.promise(() => tunnel.ended);
        }
        state = { ...state, connected: true, hostname: welcome.hostname };
        yield* Effect.logInfo("Tunnel connected", { tunnelId });
        yield* events.connected;
        yield* Effect.forkScoped(posture.keepReporting);
        yield* Effect.forkScoped(usage.keepReporting);
        yield* Effect.gen(function* () {
          for (let silentIntervals = 0; silentIntervals < 2;) {
            yield* Effect.sleep(Duration.millis(welcome.heartbeatMs));
            silentIntervals = tunnel.checkAlive() ? 0 : silentIntervals + 1;
          }
          tunnel.terminate();
        }).pipe(Effect.forkScoped);
        return yield* Effect.promise(() => tunnel.ended);
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.logWarning("Could not prepare the tunnel connection", { cause: error }).pipe(
            Effect.as({ closed: 1006 }),
          ),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            if (!state.connected) return Effect.void;
            state = { ...state, connected: false };
            return events.disconnected;
          }),
        ),
      );

      yield* Effect.gen(function* () {
        for (let failures = 0; ; failures += 1) {
          const startedAt = yield* Clock.currentTimeMillis;
          const end: ConnectionEnd = yield* connect;
          if ((yield* Clock.currentTimeMillis) - startedAt >= STABLE_CONNECTION_MS) failures = 0;
          const delay = reconnectDelay(end, failures, yield* Random.next);
          if (delay === null) {
            yield* Effect.logError("The cloud no longer accepts this machine's link", {
              tunnelId,
              ...end,
            });
            return yield* events.rejected("link_refused");
          }
          const suspended = "closed" in end && end.closed === CABRICODE_TUNNEL_CLOSE.suspended;
          yield* Effect.logWarning(
            suspended
              ? "The organization is suspended; waiting to reconnect"
              : "Tunnel disconnected; reconnecting",
            { tunnelId, delayMs: delay, ...end },
          );
          if ("refused" in end && end.refused === 409) yield* events.rejected("token_replaced");
          yield* Effect.sleep(Duration.millis(delay));
        }
      }).pipe(Effect.forkScoped);

      return { inspect: Effect.sync(() => state) };
    },
  );
  return { start };
});

export const layer = Layer.effect(CabriCodeTunnelClient, make);
