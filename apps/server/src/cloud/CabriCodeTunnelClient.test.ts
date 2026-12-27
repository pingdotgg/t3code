// oxlint-disable effecttsgo/node-builtin-import -- plays the visitors, and the server behind the tunnel.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket, WebSocketServer } from "@effect/platform-node/NodeWS";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
} from "@t3tools/contracts/cabricodeTunnel";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";

import {
  type Cloud,
  type CloudUser,
  type Machine,
  makeMachine,
  ORIGIN,
  startCloud,
} from "../../../cloud/src/testkit/cloudServer.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as CabriCodeTunnelClient from "./CabriCodeTunnelClient.ts";
import {
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import { EnvironmentSigningKey } from "./environmentKeys.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";

const LARGE = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES * 3 + 17;

const listen = async (server: NodeHttp.Server) => {
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  return (server.address() as NodeNet.AddressInfo).port;
};

/** Stands in for this machine's own server: real HTTP and WebSockets on loopback. */
const startLocalServer = async () => {
  const requests: Array<string> = [];
  const closes: Array<number> = [];
  const server = NodeHttp.createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    switch (new URL(request.url!, "http://local").pathname) {
      case "/headers":
        response.setHeader("set-cookie", ["one=1; Path=/", "two=2; Path=/"]);
        response.end(JSON.stringify(request.headers));
        return;
      case "/echo":
        response.writeHead(201, { "content-type": "application/octet-stream" });
        request.pipe(response);
        return;
      case "/early":
        response.writeHead(413).end("too large");
        return;
      case "/broken":
        response.write("half");
        setImmediate(() => response.destroy());
        return;
      default:
        response.writeHead(404).end();
    }
  });
  const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => "t3" });
  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/ws?ticket=1") {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nConnection: close\r\n\r\nno ticket",
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (accepted) => {
      accepted.on("message", (data: Buffer, binary) => {
        if (String(data) === "leave") accepted.close(4002, "done");
        else accepted.send(data, { binary });
      });
      accepted.on("close", (code) => {
        closes.push(code);
        server.emit("socket-closed");
      });
    });
  });
  const port = await listen(server);
  return { server, port, requests, closes };
};

/** This machine's connector, wired to the real tunnel client. It stops with the scope. */
const makeRuntime = Effect.fnUntraced(function* (input: {
  readonly machine: Machine;
  readonly localPort: number;
  readonly relayUrl: string;
  readonly credential: string;
}) {
  const layerPlatform = ServerConfig.layerTest(process.cwd(), { prefix: "t3-tunnel-" }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerSecrets = Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const stored = [
        [RELAY_URL_SECRET, input.relayUrl],
        [RELAY_ISSUER_SECRET, ORIGIN],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, input.credential],
      ] as const;
      for (const [name, value] of stored) {
        yield* secrets.set(name, new TextEncoder().encode(value));
      }
    }),
  ).pipe(Layer.provideMerge(ServerSecretStore.layer));
  const environmentId = EnvironmentId.make(input.machine.environmentId);
  const layerTunnelClient = CabriCodeTunnelClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        }),
        Layer.succeed(EnvironmentSigningKey, {
          publicKey: input.machine.publicKeyPem,
          sign: ({ typ, payload }) => Effect.sync(() => input.machine.sign(typ, payload)),
        }),
        Layer.succeed(HttpServer.HttpServer, {
          address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", input.localPort),
          serve: () => Effect.void,
        }),
      ),
    ),
  );
  const context = yield* Layer.build(
    ManagedEndpointRuntime.layer.pipe(
      Layer.provide(layerTunnelClient),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(RelayClientLedger.layerTest),
      Layer.provide(RelayClient.layerCloudflared({ baseDir: "/nonexistent" })),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unused")),
        ),
      ),
      Layer.provide(layerSecrets),
      Layer.provide(layerPlatform),
    ),
  );
  return Context.get(context, ManagedEndpointRuntime.CloudManagedEndpointRuntime);
});
type Runtime = ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"];

const nextConnection = (runtime: Runtime) => Stream.runHead(runtime.tunnelConnected);
const nextRecovery = (runtime: Runtime) =>
  Effect.flatMap(Stream.runHead(runtime.recoveryRequests), Effect.fromOption);

let cloud: Cloud;
let ada: CloudUser;
let local: Awaited<ReturnType<typeof startLocalServer>>;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
  local = await startLocalServer();
});
afterAll(async () => {
  local.server.close();
  local.server.closeAllConnections();
  await cloud.stop();
});

const machineRuntime = (machine: Machine, credential: string, localPort = local.port) =>
  makeRuntime({
    machine,
    localPort,
    relayUrl: `http://127.0.0.1:${cloud.port}`,
    credential,
  });

/** A linked machine whose own tunnel client is connected to the real cloud. */
const online = Effect.gen(function* () {
  const machine = makeMachine();
  const linked = yield* Effect.promise(() => cloud.link(ada, machine));
  const runtime = yield* machineRuntime(machine, linked.environmentCredential);
  const status = yield* runtime.applyConfig(linked.endpointRuntime);
  yield* nextConnection(runtime);
  const facts = (yield* runtime.inspectConnector)!;
  return { machine, linked, runtime, status, facts, hostname: facts.hostname! };
});

describe("against the real cloud", () => {
  it.live("serves this machine's own server at its public hostname", () =>
    Effect.gen(function* () {
      const { hostname, status, facts, linked } = yield* online;
      expect(status).toMatchObject({ status: "running", providerKind: "cabricode_tunnel" });
      expect(facts).toMatchObject({
        readyConnections: 1,
        origin: `http://127.0.0.1:${local.port}`,
      });
      expect(facts.pid).toBeGreaterThanOrEqual(2 ** 31);
      expect(linked.endpoint.httpBaseUrl).toContain(hostname);

      const reply = yield* Effect.promise(() =>
        cloud.send("GET", "/headers?ticket=1", {
          host: hostname,
          headers: { cookie: "a=1", "x-forwarded-host": "evil.test" },
        }),
      );
      expect(reply.status).toBe(200);
      expect(reply.headers["set-cookie"]).toEqual(["one=1; Path=/", "two=2; Path=/"]);
      expect(reply.json).toMatchObject({
        host: hostname,
        cookie: "a=1",
        "x-forwarded-host": hostname,
      });
    }),
  );

  it.live("streams bodies larger than the window both ways", () =>
    Effect.gen(function* () {
      const { hostname } = yield* online;
      yield* Effect.promise(async () => {
        const body = Buffer.alloc(LARGE, "0123456789");
        // Chunked, on a method whose body Node would otherwise send unframed.
        for (const method of ["POST", "DELETE"]) {
          const { request, response } = cloud.open(method, "/echo", {
            host: hostname,
            headers: { "transfer-encoding": "chunked" },
          });
          request.end(body);
          const reply = await response;
          expect(reply.statusCode).toBe(201);
          expect((await NodeStreamConsumers.buffer(reply)).equals(body)).toBe(true);
        }
      });
    }),
  );

  it.live("passes on an answer that came before the upload ended, and a broken one", () =>
    Effect.gen(function* () {
      const { hostname } = yield* online;
      yield* Effect.promise(async () => {
        const early = cloud.open("POST", "/early", { host: hostname });
        early.request.on("error", () => {});
        early.request.write(Buffer.alloc(LARGE));
        expect((await early.response).statusCode).toBe(413);
        early.request.destroy();

        const broken = cloud.open("GET", "/broken", { host: hostname });
        broken.request.end();
        await expect(NodeStreamConsumers.text(await broken.response)).rejects.toThrow();
        expect((await cloud.send("GET", "/headers", { host: hostname })).status).toBe(200);
      });
    }),
  );

  it.live("carries WebSockets with their protocol, messages, close codes and refusals", () =>
    Effect.gen(function* () {
      const { hostname } = yield* online;
      yield* Effect.promise(async () => {
        const connect = (path: string) =>
          new WebSocket(`ws://127.0.0.1:${cloud.port}${path}`, ["t3"], {
            headers: { host: hostname },
          });
        const visitor = connect("/ws?ticket=1");
        await NodeEvents.EventEmitter.once(visitor, "open");
        expect(visitor.protocol).toBe("t3");
        for (const sent of ["héllo", Buffer.alloc(LARGE, "x")]) {
          visitor.send(sent);
          const [data, binary] = await NodeEvents.EventEmitter.once(visitor, "message");
          expect(Buffer.from(sent).equals(data)).toBe(true);
          expect(binary).toBe(typeof sent !== "string");
        }
        const closed = NodeEvents.EventEmitter.once(visitor, "close");
        visitor.send("leave");
        expect(await closed).toEqual([4002, Buffer.from("done")]);

        // 1005 (no code) and 1006 (dropped) may not be sent on, so the local server sees others.
        for (const [leave, code] of [
          [(socket: WebSocket) => socket.close(), 1000],
          [(socket: WebSocket) => socket.terminate(), 1011],
        ] as const) {
          const socket = connect("/ws?ticket=1");
          await NodeEvents.EventEmitter.once(socket, "open");
          const seen = NodeEvents.EventEmitter.once(local.server, "socket-closed");
          leave(socket);
          await seen;
          expect(local.closes.at(-1)).toBe(code);
        }

        const refused = connect("/ws");
        refused.on("error", () => {});
        const [, response] = await NodeEvents.EventEmitter.once(refused, "unexpected-response");
        expect(response.statusCode).toBe(401);
        expect(response.headers["www-authenticate"]).toBe("Bearer");
        expect(await NodeStreamConsumers.text(response)).toBe("no ticket");
      });
    }),
  );

  it.live("never dials an address a visitor names", () =>
    Effect.gen(function* () {
      const { hostname } = yield* online;
      yield* Effect.promise(async () => {
        const elsewhere = await startLocalServer();
        const target = `127.0.0.1:${elsewhere.port}`;
        for (const path of [`http://${target}/headers`, `//${target}/headers`, `/\\${target}/`]) {
          expect((await cloud.send("GET", path, { host: hostname })).status).toBe(400);
        }
        await cloud.send("GET", `/headers?url=http://${target}`, {
          host: hostname,
          headers: { "x-forwarded-host": target, forwarded: `host=${target}` },
        });
        expect(elsewhere.requests).toEqual([]);
        elsewhere.server.close();
      });
    }),
  );

  it.live("tells a stopped server apart from a disconnected machine", () =>
    Effect.gen(function* () {
      const stopped = yield* Effect.promise(startLocalServer);
      stopped.server.close();
      const machine = makeMachine();
      const linked = yield* Effect.promise(() => cloud.link(ada, machine));
      const runtime = yield* machineRuntime(machine, linked.environmentCredential, stopped.port);
      yield* runtime.applyConfig(linked.endpointRuntime);
      yield* nextConnection(runtime);
      const host = (yield* runtime.inspectConnector)!.hostname!;
      yield* Effect.promise(async () => {
        expect((await cloud.send("GET", "/", { host })).status).toBe(502);
        const socket = new WebSocket(`ws://127.0.0.1:${cloud.port}/ws`, { headers: { host } });
        socket.on("error", () => {});
        const [, response] = await NodeEvents.EventEmitter.once(socket, "unexpected-response");
        expect(response.statusCode).toBe(502);
      });

      expect(yield* runtime.applyConfig(null)).toEqual({ status: "disabled" });
      expect(yield* runtime.inspectConnector).toBeNull();
      // The cloud notices the closed connection on its own time.
      yield* Effect.promise(() =>
        expect.poll(async () => (await cloud.send("GET", "/", { host })).status).toBe(530),
      );
    }),
  );

  it.live("asks for recovery when its token was replaced, and serves again with the new one", () =>
    Effect.gen(function* () {
      const machine = makeMachine();
      const stale = yield* Effect.promise(() => cloud.link(ada, machine));
      const current = yield* Effect.promise(() => cloud.link(ada, machine));
      const runtime = yield* machineRuntime(machine, current.environmentCredential);
      yield* runtime.applyConfig(stale.endpointRuntime);
      expect(yield* nextRecovery(runtime)).toMatchObject({
        config: { connectorToken: stale.endpointRuntime!.connectorToken },
        tunnelRejected: true,
      });
      const before = yield* runtime.inspectConnector;
      expect(before).toMatchObject({ readyConnections: 0, hostname: null });

      yield* runtime.applyConfig(current.endpointRuntime);
      yield* nextConnection(runtime);
      const after = yield* runtime.inspectConnector;
      expect(after!.pid).not.toBe(before!.pid);
      const reply = yield* Effect.promise(() =>
        cloud.send("GET", "/headers", { host: after!.hostname! }),
      );
      expect(reply.status).toBe(200);
    }),
  );

  it.live("stops when the machine is unlinked, and asks whether the link still stands", () =>
    Effect.gen(function* () {
      const { machine, runtime, hostname, linked } = yield* online;
      yield* Effect.promise(() =>
        ada.api("DELETE", `/v1/client/environment-links/${machine.environmentId}`),
      );
      expect(yield* nextRecovery(runtime)).toMatchObject({ tunnelRejected: false });
      expect(yield* runtime.inspectConnector).toMatchObject({ readyConnections: 0 });
      const reply = yield* Effect.promise(() => cloud.send("GET", "/", { host: hostname }));
      expect(reply.status).toBe(530);

      // A credential the cloud no longer knows is refused at the handshake.
      yield* runtime.applyConfig(null);
      yield* runtime.applyConfig(linked.endpointRuntime);
      expect(yield* nextRecovery(runtime)).toMatchObject({ tunnelRejected: false });
    }),
  );
});

it.live("drops a cloud that breaks the protocol, and reconnects", () =>
  Effect.gen(function* () {
    const cloudSockets = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const sockets = new WebSocketServer({ port: 0, host: "127.0.0.1" });
        await NodeEvents.EventEmitter.once(sockets, "listening");
        return sockets;
      }),
      (sockets) =>
        Effect.sync(() => {
          for (const socket of sockets.clients) socket.terminate();
          sockets.close();
        }),
    );
    const { port } = cloudSockets.address() as NodeNet.AddressInfo;
    const accepted = async () => {
      const [socket] = (await NodeEvents.EventEmitter.once(cloudSockets, "connection")) as [
        WebSocket,
      ];
      send(socket, {
        type: "welcome",
        hostname: "machine.tunnels.test",
        heartbeatMs: 15_000,
        maxFrameBytes: 1,
        initialWindowBytes: 1,
      });
      return socket;
    };
    const send = (socket: WebSocket, frame: CabriCodeTunnelFrame) =>
      socket.send(Result.getOrThrow(encodeCabriCodeTunnelFrame(frame)));
    const next = async (socket: WebSocket) => {
      const [data] = await NodeEvents.EventEmitter.once(socket, "message");
      return Result.getOrThrow(decodeCabriCodeTunnelFrame(data));
    };
    const first = accepted();
    const runtime = yield* makeRuntime({
      machine: makeMachine(),
      localPort: local.port,
      relayUrl: `http://127.0.0.1:${port}`,
      credential: "credential",
    });
    yield* runtime.applyConfig({
      providerKind: "cabricode_tunnel",
      connectorToken: "cctun_1_secret",
      tunnelId: "tunnel",
    });
    yield* Effect.promise(async () => {
      const socket = await first;
      send(socket, { type: "ping" });
      expect(await next(socket)).toEqual({ type: "pong" });
      // A header Node cannot send on fails its own stream only.
      send(socket, {
        type: "http.open",
        streamId: 1,
        method: "GET",
        path: "/headers",
        headers: [["x-bad", "\u4e2d"]],
      });
      expect(await next(socket)).toEqual({
        type: "http.abort",
        streamId: 1,
        code: "internal_error",
      });

      const second = accepted();
      const closed = NodeEvents.EventEmitter.once(socket, "close");
      socket.send(Buffer.from([99, 0, 0, 0, 1]));
      expect((await closed)[0]).toBe(CABRICODE_TUNNEL_CLOSE.protocolError);
      await second;
    });
  }),
);

it("spaces reconnects by why the connection ended", () => {
  const delay = (end: Parameters<typeof CabriCodeTunnelClient.reconnectDelay>[0], failures = 0) =>
    CabriCodeTunnelClient.reconnectDelay(end, failures, 1);
  expect(delay({ refused: 401 })).toBeNull();
  expect(delay({ closed: CABRICODE_TUNNEL_CLOSE.revoked })).toBeNull();
  expect(delay({ closed: CABRICODE_TUNNEL_CLOSE.superseded })).toBeGreaterThan(60_000);
  expect(delay({ closed: CABRICODE_TUNNEL_CLOSE.restarting }, 9)).toBeLessThanOrEqual(5_000);
  for (const end of [
    { refused: 503 },
    { closed: 1006 },
    { closed: CABRICODE_TUNNEL_CLOSE.protocolError },
  ]) {
    expect([0, 1, 2, 50].map((failures) => delay(end, failures))).toEqual([
      1_000, 2_000, 4_000, 60_000,
    ]);
  }
});
