// oxlint-disable effecttsgo/node-builtin-import -- a relay that forwards raw HTTP and upgrades.
import { WebSocket, WebSocketServer } from "@effect/platform-node/NodeWS";
import {
  TEAM_RELAY_TUNNEL_HOST_PATH,
  TUNNEL_FRAME,
  TUNNEL_INITIAL_WINDOW_BYTES,
  TUNNEL_MAX_DATA_BYTES,
  type TunnelHead,
} from "@t3tools/contracts/teamRelayTunnel";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import {
  decodeFrame,
  encodeFrame,
  encodeJsonFrame,
  encodeWindowFrame,
} from "../src/teamRelay/tunnelFrames.ts";

const PHONE_ROUTE = "/tunnel/e/phone-1";

/** The headers the relay carries: connection headers stay behind in both directions. */
const endToEnd = (raw: ReadonlyArray<string>) =>
  Array.from({ length: raw.length / 2 }, (_, index) => [
    raw[index * 2]!,
    raw[index * 2 + 1]!,
  ]).filter(([name]) => !/^(connection|upgrade|transfer-encoding)$/i.test(name!));

interface RelayStream {
  readonly head: (head: TunnelHead) => void;
  readonly data: (bytes: Buffer) => void;
  readonly end: () => void;
  readonly reset: () => void;
  readonly window: (bytes: number) => void;
}

/** Sends DATA for `source` within the host's credit. */
const pump = (source: NodeStream.Readable, id: number, socket: WebSocket) => {
  let credit = TUNNEL_INITIAL_WINDOW_BYTES;
  let queued = Buffer.alloc(0);
  let ended = false;
  const flush = () => {
    while (queued.byteLength > 0 && credit > 0) {
      const size = Math.min(queued.byteLength, credit, TUNNEL_MAX_DATA_BYTES);
      socket.send(encodeFrame(TUNNEL_FRAME.data, id, queued.subarray(0, size)));
      queued = queued.subarray(size);
      credit -= size;
    }
    if (ended && queued.byteLength === 0) {
      ended = false;
      socket.send(encodeFrame(TUNNEL_FRAME.end, id));
    }
  };
  source.on("data", (chunk: Buffer) => {
    queued = Buffer.concat([queued, chunk]);
    flush();
  });
  source.on("end", () => {
    ended = true;
    flush();
  });
  return (bytes: number) => {
    credit += bytes;
    flush();
  };
};

/** As `answer`: the relay turns the calling key away, as it does once its person is deactivated. */
export const KEY_TURNED_AWAY = Symbol("key turned away");

/**
 * A Team Relay with one phone route, forwarding real HTTP and upgrades over the tunnel frames. It
 * has no TLS, so a phone here connects over http and signs the https URL the listener is told.
 */
export const makeFakeRelay = (options: {
  readonly answer: (method: string, params: ReadonlyArray<unknown>) => unknown;
  readonly clientIp?: string;
}) =>
  Effect.gen(function* () {
    /** Each tunnel a server opened, with the headers it sent. */
    const hosts = yield* Queue.unbounded<{
      readonly headers: NodeHttp.IncomingHttpHeaders;
      readonly closed: Promise<void>;
    }>();
    const streams = new Map<number, RelayStream>();
    const phoneSockets = new Set<NodeNet.Socket>();
    let host: WebSocket | null = null;
    let nextId = 0;

    const open = (request: NodeHttp.IncomingMessage, upgrade: boolean, stream: RelayStream) => {
      const id = ++nextId;
      streams.set(id, stream);
      host!.send(
        encodeJsonFrame(TUNNEL_FRAME.open, id, {
          method: request.method,
          path: request.url!.slice(PHONE_ROUTE.length),
          headers: endToEnd(request.rawHeaders),
          upgrade,
          prefix: PHONE_ROUTE,
          clientIp: options.clientIp ?? "203.0.113.7",
        }),
      );
      return id;
    };
    const granting = (id: number) => (bytes: Buffer) => (error?: Error | null) => {
      if (!error) host?.send(encodeWindowFrame(id, bytes.byteLength));
    };

    const server = NodeHttp.createServer((request, response) => {
      if (request.url === "/" && request.method === "POST") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const { method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const result = options.answer(method, params);
          // No answer at all, as from a relay that went away.
          if (result === undefined) return void request.socket.destroy();
          response.setHeader("content-type", "application/json");
          if (result === KEY_TURNED_AWAY)
            return void response
              .writeHead(403)
              .end(JSON.stringify({ error: "this key doesn't belong to an active person" }));
          response.end(JSON.stringify({ result }));
        });
        return;
      }
      if (host === null || !request.url?.startsWith(`${PHONE_ROUTE}/`))
        return void response.writeHead(404).end();
      let window: (bytes: number) => void = () => undefined;
      const id = open(request, false, {
        head: ({ status, headers }) => response.writeHead(status, headers.flat()),
        data: (bytes) => response.write(bytes, granting(id)(bytes)),
        end: () => response.end(),
        reset: () => response.destroy(),
        window: (bytes) => window(bytes),
      });
      window = pump(request, id, host);
    });

    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket: NodeNet.Socket, head) => {
      if (request.url === TEAM_RELAY_TUNNEL_HOST_PATH) {
        sockets.handleUpgrade(request, socket, head, (tunnel) => {
          host = tunnel;
          tunnel.on("message", (message: Buffer) => {
            const frame = decodeFrame(message)!;
            const stream = streams.get(frame.streamId);
            if (stream === undefined) return;
            if (frame.type === TUNNEL_FRAME.head)
              stream.head(JSON.parse(frame.payload.toString("utf8")));
            else if (frame.type === TUNNEL_FRAME.data) stream.data(frame.payload);
            else if (frame.type === TUNNEL_FRAME.end) stream.end();
            else if (frame.type === TUNNEL_FRAME.reset) stream.reset();
            else if (frame.type === TUNNEL_FRAME.window)
              stream.window(frame.payload.readUInt32BE(0));
          });
          const closed = new Promise<void>((resolve) => tunnel.once("close", () => resolve()));
          Queue.offerUnsafe(hosts, { headers: request.headers, closed });
        });
        return;
      }
      if (host === null) return void socket.destroy();
      const tunnel = host;
      phoneSockets.add(socket);
      if (head.byteLength > 0) socket.unshift(head);
      let window: (bytes: number) => void = () => undefined;
      const id = open(request, true, {
        head: ({ status, headers }) => {
          const connection = status === 101 ? "Connection: Upgrade\r\nUpgrade: websocket\r\n" : "";
          const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`).join("");
          socket.write(
            `HTTP/1.1 ${status} ${NodeHttp.STATUS_CODES[status]}\r\n${lines}${connection}\r\n`,
          );
          if (status === 101) window = pump(socket, id, tunnel);
        },
        data: (bytes) => socket.write(bytes, granting(id)(bytes)),
        end: () => socket.end(),
        reset: () => socket.destroy(),
        window: (bytes) => window(bytes),
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        phoneSockets.delete(socket);
        if (streams.delete(id))
          tunnel.send(encodeJsonFrame(TUNNEL_FRAME.reset, id, { reason: "" }));
      });
    });

    yield* Effect.acquireRelease(
      Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      ),
      () =>
        Effect.promise(() => {
          for (const socket of phoneSockets) socket.destroy();
          for (const socket of sockets.clients) socket.terminate();
          server.closeAllConnections();
          return new Promise((resolve) => server.close(resolve));
        }),
    );
    const { port } = server.address() as NodeNet.AddressInfo;
    return {
      hosts,
      relayUrl: `ws://127.0.0.1:${port}/`,
      /** Where the phone connects, and the same address as it signs it. */
      phoneUrl: `http://127.0.0.1:${port}${PHONE_ROUTE}`,
      signedUrl: `https://127.0.0.1:${port}${PHONE_ROUTE}`,
    };
  });
