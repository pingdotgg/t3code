// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - drives the route with raw Node sockets.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { deviceRoute, freePort, latencyProxy } from "./route.ts";

/** Answers each request with the scheme the proxy forwarded, and echoes bytes after an upgrade. */
const echoServer = Effect.acquireRelease(
  Effect.gen(function* () {
    const port = yield* freePort();
    const server = NodeHttp.createServer((request, response) =>
      response.end(`${request.headers["x-forwarded-proto"]} ${request.headers.host}`),
    );
    server.on("upgrade", (request, socket: NodeNet.Socket) => {
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Seen-Proto: ${request.headers["x-forwarded-proto"]}\r\n\r\n`,
      );
      socket.pipe(socket);
    });
    yield* Effect.callback<void>((resume) => {
      server.listen(port, "127.0.0.1", () => resume(Effect.void));
    });
    return { server, port };
  }),
  ({ server }) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

const scratch = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-route-test-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

const get = (port: number, agent: NodeHttps.Agent) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve, reject) => {
        NodeHttps.get({ host: "127.0.0.1", port, path: "/", agent }, (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve(body));
        }).on("error", reject);
      }),
  );

const httpGet = (port: number) =>
  Effect.tryPromise({
    try: () =>
      new Promise<string>((resolve, reject) => {
        NodeHttp.get({ host: "127.0.0.1", port, path: "/" }, (response) => {
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () => resolve(body));
        }).on("error", reject);
      }),
    catch: (cause) => String(cause),
  });

it.effect(
  "serves TLS over the delayed route, adds X-Forwarded-Proto, and passes upgrades through",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* scratch;
        const upstream = yield* echoServer;
        const caDir = NodePath.join(dir, "ca");
        const route = yield* deviceRoute(upstream.port, {
          latencyMs: 5,
          https: { caDir, certDir: NodePath.join(dir, "leaf"), host: "127.0.0.1" },
        });
        expect(route.scheme).toBe("https");
        expect(NodeFS.statSync(NodePath.join(caDir, "ca-key.pem")).mode & 0o777).toBe(0o600);

        const ca = NodeFS.readFileSync(NodePath.join(caDir, "ca.pem"));
        const agent = new NodeHttps.Agent({ ca, keepAlive: true, maxSockets: 1 });
        yield* Effect.addFinalizer(() => Effect.sync(() => agent.destroy()));
        expect(yield* get(route.port, agent)).toBe(`https 127.0.0.1:${route.port}`);
        expect(yield* get(route.port, agent)).toBe(`https 127.0.0.1:${route.port}`);

        const upgraded = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const socket = NodeTls.connect({ host: "127.0.0.1", port: route.port, ca }, () =>
                socket.write(
                  "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
                ),
              );
              let received = "";
              socket.on("data", (chunk) => {
                received += chunk;
                if (received.endsWith("\r\n\r\n")) socket.write("ping");
                if (received.endsWith("ping")) {
                  socket.end();
                  resolve(received);
                }
              });
              socket.on("error", reject);
            }),
        );
        expect(upgraded).toMatch(/^HTTP\/1\.1 101/);
        expect(upgraded).toContain("X-Seen-Proto: https");

        // The CA is reused, so a simulator that trusts it once keeps trusting it.
        const again = yield* deviceRoute(upstream.port, {
          https: { caDir, certDir: NodePath.join(dir, "leaf-2"), host: "127.0.0.1" },
        });
        expect(NodeFS.readFileSync(NodePath.join(caDir, "ca.pem"))).toEqual(ca);
        const direct = new NodeHttps.Agent({ ca });
        yield* Effect.addFinalizer(() => Effect.sync(() => direct.destroy()));
        expect(yield* get(again.port, direct)).toBe(`https 127.0.0.1:${again.port}`);
      }),
    ),
);

it.effect("preserves strict FIFO byte order across chunks sent during the handshake window", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const upstreamPort = yield* freePort();
      let receivedByServer = "";
      let serverDoneResolve!: () => void;
      const serverDone = new Promise<void>((resolve) => {
        serverDoneResolve = resolve;
      });
      const tcpServer = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
            socket.on("data", (chunk) => {
              receivedByServer += chunk.toString("utf8");
            });
            socket.on("end", () => {
              // Reply after client half-closed to prove allowHalfOpen preserves reverse stream.
              socket.end("ACK");
              serverDoneResolve();
            });
          });
          server.listen(upstreamPort, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) => Effect.sync(() => server.close()),
      );
      void tcpServer;

      // 40 ms one-way => 80 ms handshake window, where per-chunk timers would otherwise race.
      const proxy = yield* latencyProxy(upstreamPort, 40);
      const chunks = Array.from(
        { length: 30 },
        (_, index) => `[${String(index).padStart(2, "0")}]`,
      );
      const expected = chunks.join("");

      const reply = yield* Effect.promise(
        () =>
          new Promise<string>((resolve, reject) => {
            const client = NodeNet.connect({
              host: "127.0.0.1",
              port: proxy.port,
              noDelay: true,
              allowHalfOpen: true,
            });
            let answer = "";
            client.on("data", (chunk) => {
              answer += chunk.toString("utf8");
            });
            client.on("end", () => resolve(answer));
            client.on("error", reject);
            client.on("connect", () => {
              let index = 0;
              const sendNext = () => {
                if (index < chunks.length) {
                  client.write(chunks[index++]!);
                  setTimeout(sendNext, 1);
                } else {
                  client.end();
                }
              };
              sendNext();
            });
          }),
      );
      yield* Effect.promise(() => serverDone);
      expect(receivedByServer).toBe(expected);
      expect(reply).toBe("ACK");
    }),
  ),
);

it.effect(
  "dropDeviceConnections destroys active sockets without stopping the server and pause blocks reconnects",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const upstream = yield* echoServer;
        const route = yield* deviceRoute(upstream.port, {});
        expect(route.scheme).toBe("http");

        // Open a persistent upgraded connection through the plain HTTP pass-through route.
        const { socket, closed } = yield* Effect.promise(
          () =>
            new Promise<{ socket: NodeNet.Socket; closed: Promise<void> }>((resolve, reject) => {
              const client = NodeNet.connect({ host: "127.0.0.1", port: route.port }, () => {
                client.write(
                  "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
                );
              });
              const closedPromise = new Promise<void>((resolveClosed) => {
                client.once("close", () => resolveClosed());
                client.once("error", () => {});
              });
              let buf = "";
              const onData = (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                if (buf.includes("\r\n\r\n")) {
                  client.off("data", onData);
                  resolve({ socket: client, closed: closedPromise });
                }
              };
              client.on("data", onData);
              client.once("error", reject);
            }),
        );

        const dropped = route.dropDeviceConnections();
        expect(dropped).toBeGreaterThanOrEqual(1);
        yield* Effect.promise(() => closed);
        expect(socket.destroyed).toBe(true);

        // Pausing blocks new connections while the app is simulated asleep.
        route.setDeviceConnectionsPaused(true);
        const blocked = yield* httpGet(route.port).pipe(
          Effect.as(false),
          Effect.orElseSucceed(() => true),
        );
        expect(blocked).toBe(true);

        // Unpausing lets the client reconnect to the still-running upstream server.
        route.setDeviceConnectionsPaused(false);
        expect(yield* httpGet(route.port)).toBe(`undefined 127.0.0.1:${route.port}`);
      }),
    ),
);

it.effect("cleans up the client socket promptly when upstream refuses the connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const closedPort = yield* freePort();
      const proxy = yield* latencyProxy(closedPort, 10);
      const closed = yield* Effect.promise(
        () =>
          new Promise<boolean>((resolve) => {
            const client = NodeNet.connect({ host: "127.0.0.1", port: proxy.port });
            client.once("close", () => resolve(true));
            client.once("error", () => {});
            client.write("hello");
          }),
      );
      expect(closed).toBe(true);
    }),
  ),
);
