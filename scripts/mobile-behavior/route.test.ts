// @effect-diagnostics nodeBuiltinImport:off - drives the route with raw Node sockets.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { deviceRoute, freePort } from "./route.ts";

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
