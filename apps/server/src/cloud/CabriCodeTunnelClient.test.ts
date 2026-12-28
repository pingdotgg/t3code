import * as NodeEvents from "node:events";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the type of a response the test holds open on its own Node server.
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";

import { WebSocket, WebSocketServer } from "@effect/platform-node/NodeWS";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
} from "@t3tools/contracts/cabricodeTunnel";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import {
  type Cloud,
  type CloudUser,
  type Machine,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import {
  makeTunnelRuntime,
  nextConnection,
  startLocalServer,
} from "../../testkit/CabriCodeTunnelMachine.ts";
import * as CabriCodeTunnelClient from "./CabriCodeTunnelClient.ts";
import type * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

const LARGE = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES * 3 + 17;

type Runtime = ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"];

const nextRecovery = (runtime: Runtime) =>
  Effect.flatMap(Stream.runHead(runtime.recoveryRequests), Effect.fromOption);

let cloud: Cloud;
let ada: CloudUser;
let local: Awaited<ReturnType<typeof startLocalServer>>;
/** The answer to `/held`, which fills the window and does not end by itself. */
let held: NodeHttp.ServerResponse;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
  local = await startLocalServer((request, response) => {
    if (request.url !== "/held") return false;
    response.write(Buffer.alloc(CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES));
    held = response;
    return true;
  });
});
afterAll(async () => {
  local.stop();
  await cloud.stop();
});

const machineRuntime = (machine: Machine, credential: string, localPort = local.port) =>
  makeTunnelRuntime({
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
      const stopped = yield* Effect.promise(() => startLocalServer());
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

it.live("ends an answer after its last bytes, and drops a cloud that breaks the protocol", () =>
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
    const runtime = yield* makeTunnelRuntime({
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
      // A subprotocol Node cannot send on fails its own stream only.
      send(socket, {
        type: "ws.open",
        streamId: 1,
        path: "/ws?ticket=1",
        headers: [],
        protocols: ["not a token"],
      });
      expect(await next(socket)).toEqual({
        type: "http.abort",
        streamId: 1,
        code: "internal_error",
      });

      send(socket, { type: "http.open", streamId: 2, method: "GET", path: "/held", headers: [] });
      send(socket, { type: "http.end", streamId: 2 });
      let received = 0;
      for await (const [data] of NodeEvents.EventEmitter.on(socket, "message")) {
        const frame = Result.getOrThrow(decodeCabriCodeTunnelFrame(data));
        if (frame.type === "http.end") break;
        if (frame.type === "pong") {
          // The first pong follows "a", which waits for credit. The second follows the end, which
          // the machine has read by then; with this credit it takes "the rest", which waits too.
          if (held.writableEnded) send(socket, { type: "window", streamId: 2, credit: 1 });
          else held.end("the rest", () => send(socket, { type: "ping" }));
        }
        if (frame.type !== "http.chunk") continue;
        received += frame.data.byteLength;
        if (received === CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES) {
          held.write("a", () => send(socket, { type: "ping" }));
        } else if (received === CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES + 1) {
          send(socket, { type: "window", streamId: 2, credit: 100 });
        }
      }
      expect(received).toBe(CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES + "athe rest".length);

      const second = accepted();
      const closed = NodeEvents.EventEmitter.once(socket, "close");
      socket.send(Buffer.from([99, 0, 0, 0, 1]));
      expect((await closed)[0]).toBe(CABRICODE_TUNNEL_CLOSE.protocolError);
      await second;
    });
  }),
);

it.live("reconnects after its org was suspended, and stops once the link is revoked", () =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() => new WebSocketServer({ port: 0, host: "127.0.0.1" })),
      (opened) => Effect.sync(() => opened.close()),
    );
    yield* Effect.promise(() => NodeEvents.EventEmitter.once(server, "listening"));
    const closeCodes = [CABRICODE_TUNNEL_CLOSE.suspended, CABRICODE_TUNNEL_CLOSE.revoked];
    let connections = 0;
    server.on("connection", (socket) => socket.close(closeCodes[connections++]));
    const runtime = yield* makeTunnelRuntime({
      machine: makeMachine(),
      localPort: local.port,
      relayUrl: `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`,
      credential: "credential",
    });
    yield* runtime.applyConfig({
      providerKind: "cabricode_tunnel",
      connectorToken: "cctun_1_secret",
      tunnelId: "tunnel",
    });
    // Asked for only when the connector gave up, which the first close must not cause.
    yield* nextRecovery(runtime);
    expect(connections).toBe(2);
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
    { closed: CABRICODE_TUNNEL_CLOSE.suspended },
  ]) {
    expect([0, 1, 2, 50].map((failures) => delay(end, failures))).toEqual([
      1_000, 2_000, 4_000, 60_000,
    ]);
  }
});
