// oxlint-disable effecttsgo/node-builtin-import -- streams between raw Node requests and tunnels.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import { CABRICODE_TUNNEL_MAX_MESSAGE_BYTES } from "@t3tools/contracts/cabricodeTunnel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { WebSocketServer } from "ws";

import { CLIENT_IP_HEADER } from "../auth/audit.ts";
import { clientNetwork } from "../clientNetwork.ts";
import * as CloudConfig from "../config.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import { endpointKeyFromHost } from "../environments/TunnelAllocations.ts";
import { type Refusal, refuseUpgrade } from "./refuseUpgrade.ts";
import { type Tunnel, TunnelStreamError } from "./Tunnel.ts";
import * as TunnelRegistry from "./TunnelRegistry.ts";

/** Requests and WebSockets one client address may have open, so none can use up a machine's. */
const MAX_STREAMS_PER_CLIENT = 100;
/** How long a visitor waits for a machine that has yet to end the sessions of someone else. */
const ADMISSION_TIMEOUT = "5 seconds";

type HeaderPairs = ReadonlyArray<readonly [string, string]>;

// These describe one connection, not the message.
const HOP_BY_HOP = new Set([
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** A visitor must not choose what the machine believes about where a request came from. */
const isForwardingHeader = (name: string) =>
  name === "forwarded" ||
  name === "x-real-ip" ||
  name === CLIENT_IP_HEADER ||
  name.startsWith("x-forwarded-") ||
  name.startsWith("cf-");
// The two WebSocket handshakes are separate; `protocols` carries the subprotocols.
const isHandshakeHeader = (name: string) => name.startsWith("sec-websocket-");

const endToEndHeaders = (headers: HeaderPairs): HeaderPairs => {
  const named = new Set(
    headers
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) => value.split(",").map((name) => name.trim().toLowerCase())),
  );
  return headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return !HOP_BY_HOP.has(lower) && !named.has(lower);
  });
};

const headerPairs = (raw: ReadonlyArray<string>): HeaderPairs =>
  Array.from({ length: raw.length / 2 }, (_, index) => [raw[index * 2]!, raw[index * 2 + 1]!]);

const isTunnelStreamError = Schema.is(TunnelStreamError);

export const failureResponse = (error: unknown) => {
  const code = isTunnelStreamError(error) ? error.code : "internal_error";
  switch (code) {
    case "tunnel_closed":
      return OFFLINE;
    case "invalid_request":
      return { status: 400, detail: "This request cannot be forwarded." };
    case "timed_out":
      return { status: 504, detail: "The machine did not answer in time." };
    case "too_many_streams":
      return { status: 503, detail: "The machine is handling too many requests." };
    default:
      return { status: 502, detail: "CabriCode is not reachable on the machine." };
  }
};
/** The machine is asked again on the next heartbeat. */
const NOT_ADMITTED: Refusal = {
  status: 503,
  detail: "The machine is still ending old sessions. Try again shortly.",
  retryAfterSeconds: 15,
};
const OFFLINE = { status: 530, detail: "The machine is not connected." };

/** Serves tunnel hostnames. Never logs a URL: pairing links and tickets travel in them. */
export class TunnelProxy extends Context.Service<
  TunnelProxy,
  {
    readonly request: (
      request: NodeHttp.IncomingMessage,
      response: NodeHttp.ServerResponse,
      clientIp: string,
    ) => void;
    readonly upgrade: (
      request: NodeHttp.IncomingMessage,
      socket: NodeStream.Duplex,
      head: Buffer,
      clientIp: string,
    ) => void;
  }
>()("@cabricode/cloud/tunnel/TunnelProxy") {}

export const layer = Layer.effect(
  TunnelProxy,
  Effect.gen(function* () {
    const config = yield* CloudConfig.CloudConfig;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const registry = yield* TunnelRegistry.TunnelRegistry;
    const runFork = yield* FiberSet.makeRuntime();
    const proto = new URL(config.publicOrigin).protocol.slice(0, -1);

    const openStreams = new Map<string, number>();
    /** Counts a stream against its client until `connection`, which must still be open, closes. */
    const countStream = (clientIp: string, connection: NodeStream.Stream) => {
      const client = clientNetwork(clientIp);
      const open = openStreams.get(client) ?? 0;
      if (open >= MAX_STREAMS_PER_CLIENT) throw new TunnelStreamError({ code: "too_many_streams" });
      openStreams.set(client, open + 1);
      connection.once("close", () => {
        const left = openStreams.get(client)! - 1;
        if (left === 0) openStreams.delete(client);
        else openStreams.set(client, left);
      });
    };

    /** The subprotocol each machine's server picked, for the visitor's own handshake. */
    const acceptedProtocols = new WeakMap<NodeHttp.IncomingMessage, string>();
    const visitors = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: CABRICODE_TUNNEL_MAX_MESSAGE_BYTES,
      handleProtocols: (_offered, request) => acceptedProtocols.get(request) ?? false,
    });

    const forwardedHeaders = (request: NodeHttp.IncomingMessage, clientIp: string): HeaderPairs => [
      ...endToEndHeaders(headerPairs(request.rawHeaders)).filter(([name]) => {
        const lower = name.toLowerCase();
        return !isForwardingHeader(lower) && !isHandshakeHeader(lower);
      }),
      ["x-forwarded-for", clientIp],
      ["x-forwarded-proto", proto],
      ["x-forwarded-host", request.headers.host ?? ""],
    ];

    /** Runs `serve` with the live tunnel of the requested hostname, or answers with an error. */
    const withTunnel = (
      request: NodeHttp.IncomingMessage,
      fail: (refusal: Refusal) => void,
      serve: (tunnel: Tunnel) => Promise<void>,
    ) => {
      const endpointKey = endpointKeyFromHost(config, request.headers.host);
      if (endpointKey === null || !registry.get(endpointKey)) return fail(OFFLINE);
      runFork(
        links.getByEndpointKey(endpointKey).pipe(
          Effect.flatMap((link) => {
            const tunnel = link === null ? undefined : registry.get(endpointKey);
            if (tunnel === undefined) return Effect.sync(() => fail(OFFLINE));
            return Effect.promise(() => tunnel.visitorsAdmitted).pipe(
              Effect.andThen(
                Effect.sync(
                  () => void serve(tunnel).catch((error) => fail(failureResponse(error))),
                ),
              ),
              Effect.timeoutOrElse({
                duration: ADMISSION_TIMEOUT,
                orElse: () => Effect.sync(() => fail(NOT_ADMITTED)),
              }),
            );
          }),
          Effect.catch((error) =>
            Effect.logError("Tunnel request authorization failed", error).pipe(
              Effect.andThen(
                Effect.sync(() => fail({ status: 503, detail: "Try again shortly." })),
              ),
            ),
          ),
        ),
      );
    };

    return TunnelProxy.of({
      request: (request, response, clientIp) =>
        withTunnel(
          request,
          ({ status, detail, retryAfterSeconds }) => {
            if (response.headersSent) return void response.destroy();
            response.writeHead(status, {
              ...(retryAfterSeconds !== undefined && { "retry-after": String(retryAfterSeconds) }),
              "cache-control": "no-store",
              "content-type": "text/plain; charset=utf-8",
              // The rest of the upload was not read, so the connection cannot be reused.
              connection: "close",
            });
            response.end(detail);
          },
          async (tunnel) => {
            // Its `close` has already fired, so nothing below would ever be cleaned up.
            if (response.destroyed) return;
            countStream(clientIp, response);
            const stream = tunnel.openHttp({
              method: request.method ?? "GET",
              path: request.url ?? "/",
              headers: forwardedHeaders(request, clientIp),
            });
            response.on("close", () => stream.destroy());
            request.pipe(stream);
            const { status, headers } = await stream.response;
            response.writeHead(status, endToEndHeaders(headers).flat());
            response.flushHeaders();
            NodeStream.pipeline(stream, response, () => stream.destroy());
          },
        ),

      upgrade: (request, socket, head, clientIp) => {
        socket.on("error", () => {});
        withTunnel(
          request,
          (response) => refuseUpgrade(socket, response),
          async (tunnel) => {
            if (socket.destroyed) return;
            countStream(clientIp, socket);
            const outcome = await tunnel.openWebSocket({
              path: request.url ?? "/",
              headers: forwardedHeaders(request, clientIp),
              protocols: (request.headers["sec-websocket-protocol"] ?? "")
                .split(",")
                .map((protocol) => protocol.trim())
                .filter(Boolean),
            });
            if (outcome.type === "refused") {
              const { status, headers } = await outcome.stream.response;
              socket.write(
                [
                  `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status] ?? "Error"}`,
                  ...endToEndHeaders(headers).map(([name, value]) => `${name}: ${value}`),
                  "Connection: close\r\n\r\n",
                ].join("\r\n"),
                "latin1",
              );
              NodeStream.pipeline(outcome.stream, socket, () => outcome.stream.destroy());
              return;
            }
            const { protocol, bridge, cancel } = outcome;
            // The visitor may have left while the machine answered.
            if (socket.destroyed) return cancel();
            // `ws` answers an invalid handshake itself and then never calls back.
            socket.once("close", cancel);
            if (protocol !== null) acceptedProtocols.set(request, protocol);
            visitors.handleUpgrade(request, socket, head, (visitor) => {
              socket.off("close", cancel);
              bridge(visitor);
            });
          },
        );
      },
    });
  }),
);
