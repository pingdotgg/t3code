/**
 * Two machines behind one cloud, both ends in production code: the cloud's tunnel server and proxy,
 * and each machine's own tunnel client in front of its own loopback server.
 */
// oxlint-disable effecttsgo/node-builtin-import -- plays the visitors, and the servers on both machines.
import * as NodeEvents from "node:events";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeStreamConsumers from "node:stream/consumers";

import {
  type Cloud,
  type CloudUser,
  type Machine,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  encodeCabriCodeTunnelFrame,
} from "@t3tools/contracts/cabricodeTunnel";
import type { RelayEnvironmentLinkResponse } from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import {
  makeTunnelRuntime,
  nextConnection,
  startLocalServer,
} from "../../apps/server/testkit/CabriCodeTunnelMachine.ts";

const { once } = NodeEvents.EventEmitter;
const LARGE = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES * 2 + 17;
/** Far more than the sockets on the way hold, so only a queue in the cloud could take it all. */
const HUGE = 64 * 1024 * 1024;
const PIECE = Buffer.alloc(64 * 1024, "x");

/** Several visitors at once. */
const together = <A, B>(items: ReadonlyArray<A>, run: (item: A, index: number) => Promise<B>) =>
  Promise.all(items.map(run));

let cloud: Cloud;
let ada: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
});
afterAll(() => cloud.stop());

/** `HUGE` bytes, which counts what its reader has taken of them so far. */
const huge = (taken: { bytes: number }) =>
  NodeStream.Readable.from(
    (function* () {
      for (; taken.bytes < HUGE; taken.bytes += PIECE.byteLength) yield PIECE;
    })(),
    { objectMode: false },
  );

/** The bytes in `stream`, without holding on to them. */
const countBytes = async (stream: AsyncIterable<Uint8Array>) => {
  let bytes = 0;
  for await (const chunk of stream) bytes += chunk.byteLength;
  return bytes;
};

/** The first thing the cloud sends each tunnel: end every grantee's sessions. */
const SWEEP = "POST /api/cabricode/cloud/revoke-actor";
const requestsAfterSweep = async ({ requests }: { readonly requests: ReadonlyArray<string> }) => {
  await expect.poll(() => requests).toContain(SWEEP);
  const others = requests.filter((request) => request !== SWEEP);
  expect(requests, "one sweep for each tunnel").toHaveLength(others.length + 1);
  return others;
};

/** A machine's own server: names itself, streams on request, and answers the cloud's requests. */
const localServer = (name: string, machine: Machine) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const streams: Array<NodeHttp.ServerResponse> = [];
      const taken = { bytes: 0 };
      const local = await startLocalServer((request, response) => {
        if (request.url === "/whoami") {
          response.setHeader("set-cookie", [`${name}=1; Path=/`, "shared=2; Path=/"]);
          response.end(name);
        } else if (request.url === "/stream") {
          response.write(`${name}: first`);
          streams.push(response);
        } else if (request.url === "/huge") {
          huge(taken).pipe(response);
        } else if (request.url?.startsWith("/api/t3-connect/")) {
          void NodeStreamConsumers.text(request).then((body) => {
            response.setHeader("content-type", "application/json");
            response.end(machine.answerCloud(request.url!, body));
          });
        } else if (`${request.method} ${request.url}` === SWEEP) {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ ok: true, revokedSessions: 0, revokedLinks: 0 }));
        } else return false;
        return true;
      });
      return { ...local, streams, taken };
    }),
    (local) => Effect.sync(() => local.stop()),
  );

const connector = (machine: Machine, linked: RelayEnvironmentLinkResponse, localPort: number) =>
  makeTunnelRuntime({
    machine,
    localPort,
    relayUrl: `http://127.0.0.1:${cloud.port}`,
    credential: linked.environmentCredential,
  });

/** A linked machine whose own client holds its tunnel, until the test ends. */
const online = Effect.fn("online")(function* (name: string) {
  const machine = makeMachine();
  const local = yield* localServer(name, machine);
  const linked = yield* Effect.promise(() => cloud.link(ada, machine));
  const runtime = yield* connector(machine, linked, local.port);
  yield* runtime.applyConfig(linked.endpointRuntime);
  yield* nextConnection(runtime);
  const hostname = (yield* runtime.inspectConnector)!.hostname!;
  return { name, machine, linked, local, runtime, hostname };
});
const twoMachines = Effect.all([online("alpha"), online("beta")]);
const visit = (host: string, path: string) => cloud.send("GET", path, { host });

describe("two machines behind one cloud", () => {
  it.live("answer at their own hostnames, at the same time, streaming both ways", () =>
    Effect.gen(function* () {
      const machines = yield* twoMachines;
      expect(new Set(machines.map(({ hostname }) => hostname)).size).toBe(2);
      yield* Effect.promise(async () => {
        const visits = Array.from({ length: 20 }, (_, index) => machines[index % 2]!);
        const replies = await together(visits, (to) => visit(to.hostname, "/whoami"));
        expect(replies.map(({ text }) => text)).toEqual(visits.map(({ name }) => name));
        for (const [index, { headers }] of replies.entries()) {
          expect(headers["set-cookie"]).toEqual([
            `${visits[index]!.name}=1; Path=/`,
            "shared=2; Path=/",
          ]);
        }
        for (const { local } of machines) {
          expect(await requestsAfterSweep(local)).toEqual(Array(10).fill("GET /whoami"));
        }

        // Each upload is larger than the window, so it only arrives if it is streamed.
        await together(machines, async ({ name, hostname }) => {
          const body = Buffer.alloc(LARGE, name);
          const { request, response } = cloud.open("POST", "/echo", { host: hostname });
          request.end(body);
          const echoed = await NodeStreamConsumers.buffer(await response);
          expect(echoed.equals(body)).toBe(true);
        });

        // The first part is read while the server still holds the rest back.
        for (const { name, hostname, local } of machines) {
          const { request, response } = cloud.open("GET", "/stream", { host: hostname });
          request.end();
          const reply = await response;
          const [first] = await once(reply, "data");
          expect(String(first)).toBe(`${name}: first`);
          const rest = NodeStreamConsumers.text(reply);
          local.streams[0]!.end(", last");
          expect(await rest).toBe(", last");
        }
      });
    }),
  );

  it.live("carry WebSockets, and turn codes that may not be sent into ones that may", () =>
    Effect.gen(function* () {
      const machines = yield* twoMachines;
      yield* Effect.promise(async () => {
        const open = async (hostname: string) => {
          const socket = cloud.openSocket(hostname, "/ws?ticket=1", ["t3"]);
          await once(socket, "open");
          return socket;
        };
        const sockets = await together(machines, ({ hostname }) => open(hostname));
        await together(sockets, async (socket, index) => {
          const { name } = machines[index]!;
          for (const sent of [`hello ${name}`, Buffer.alloc(LARGE, name)]) {
            const answer = once(socket, "message");
            socket.send(sent);
            const [data, binary] = await answer;
            expect(Buffer.from(sent).equals(data)).toBe(true);
            expect(binary).toBe(typeof sent !== "string");
          }
        });
        const [alpha, beta] = machines;
        const left = once(sockets[0]!, "close");
        const leftLocally = once(alpha.local.server, "socket-closed");
        sockets[0]!.send("leave");
        expect(await left).toEqual([4002, Buffer.from("done")]);
        await leftLocally;

        // The visitor closed without a code (1005), then vanished (1006).
        const closings = [
          [sockets[1]!, 1000, (socket: (typeof sockets)[number]) => socket.close()],
          [
            await open(beta.hostname),
            1011,
            (socket: (typeof sockets)[number]) => socket.terminate(),
          ],
        ] as const;
        for (const [socket, code, leave] of closings) {
          const closed = once(beta.local.server, "socket-closed");
          leave(socket);
          await closed;
          expect(beta.local.closes.at(-1)).toBe(code);
        }
        expect(alpha.local.closes).toEqual([4002]);
      });
    }),
  );

  it.live("fail apart: 502 for a dead local server, 530 for a machine that is offline", () =>
    Effect.gen(function* () {
      const [alpha, beta] = yield* twoMachines;
      alpha.local.stop();
      expect((yield* Effect.promise(() => visit(alpha.hostname, "/whoami"))).status).toBe(502);
      expect(yield* alpha.runtime.inspectConnector).toMatchObject({ readyConnections: 1 });

      yield* alpha.runtime.applyConfig(null);
      // The cloud notices the closed connection on its own time.
      yield* Effect.promise(() =>
        expect.poll(async () => (await visit(alpha.hostname, "/whoami")).status).toBe(530),
      );
      expect((yield* Effect.promise(() => visit(beta.hostname, "/whoami"))).text).toBe("beta");
    }),
  );

  it.live("are asked for their status and for credentials through their own tunnel", () =>
    Effect.gen(function* () {
      const machines = yield* twoMachines;
      yield* Effect.promise(async () => {
        const call = await cloud.dpopClient(ada);
        await together(machines, async ({ machine, linked, local }) => {
          const path = `/v1/environments/${machine.environmentId}`;

          expect((await call(`${path}/status`)).json).toMatchObject({
            environmentId: machine.environmentId,
            status: "online",
            descriptor: { label: machine.descriptor.label },
          });
          expect((await call(`${path}/connect`)).json).toMatchObject({
            environmentId: machine.environmentId,
            credential: "pairing-credential",
            endpoint: linked.endpoint,
          });
          expect(await requestsAfterSweep(local)).toEqual([
            "POST /api/t3-connect/health",
            "POST /api/t3-connect/mint-credential",
          ]);
        });
        const [alpha] = machines;
        alpha.local.stop();
        const status = await call(`/v1/environments/${alpha.machine.environmentId}/status`);
        expect(status.json).toMatchObject({ status: "offline" });
      });
    }),
  );
});

describe("a tunnel", () => {
  it.live("belongs to the newest generation, which a stale connector cannot take back", () =>
    Effect.gen(function* () {
      const machine = makeMachine();
      const [old, current] = yield* Effect.all([
        localServer("old", machine),
        localServer("current", machine),
      ]);
      const linked = yield* Effect.promise(() => cloud.link(ada, machine));
      const stale = yield* connector(machine, linked, old.port);
      yield* stale.applyConfig(linked.endpointRuntime);
      yield* nextConnection(stale);
      const hostname = (yield* stale.inspectConnector)!.hostname!;
      expect((yield* Effect.promise(() => visit(hostname, "/whoami"))).text).toBe("old");

      const { environmentId, origin } = machine;
      const recovered = yield* Effect.promise(() => {
        const body = { cloudUserId: ada.id, origin };
        const proof = machine.sign(RELAY_MANAGED_TUNNEL_RECOVERY_TYP, {
          action: "recover",
          ...body,
        });
        const asMachine = cloud.client({ authorization: `Bearer ${linked.environmentCredential}` });
        return asMachine("POST", `/v1/environments/${environmentId}/tunnel`, { ...body, proof });
      });
      const newest = { ...linked, endpointRuntime: recovered.json.endpointRuntime };
      const next = yield* connector(machine, newest, current.port);
      yield* next.applyConfig(newest.endpointRuntime);
      yield* nextConnection(next);
      expect((yield* next.inspectConnector)!.hostname).toBe(hostname);
      expect((yield* Effect.promise(() => visit(hostname, "/whoami"))).text).toBe("current");

      // Started over with its old token, the first connector is refused and asks for a new one.
      yield* stale.applyConfig(null);
      yield* stale.applyConfig(linked.endpointRuntime);
      const recovery = yield* Stream.runHead(stale.recoveryRequests).pipe(
        Effect.flatMap(Effect.fromOption),
      );
      expect(recovery).toMatchObject({ tunnelRejected: true });
      expect(yield* stale.inspectConnector).toMatchObject({ readyConnections: 0 });
      yield* Effect.promise(async () => {
        const { environmentCredential: credential } = linked;
        const refused = (runtime: typeof linked.endpointRuntime, signer = machine) =>
          cloud.connectHost(signer, credential, runtime!).closed;
        expect(await refused(linked.endpointRuntime)).toBe(409);
        // The new token does not help whoever lacks the machine's key.
        expect(await refused(newest.endpointRuntime, makeMachine(environmentId))).toBe(401);
        expect((await visit(hostname, "/whoami")).text).toBe("current");
      });
    }),
  );

  it.live("ends in the middle of a stream when its machine is unlinked", () =>
    Effect.gen(function* () {
      const [alpha, beta] = yield* twoMachines;
      yield* Effect.promise(async () => {
        const { request, response } = cloud.open("GET", "/stream", { host: alpha.hostname });
        request.end();
        const reply = await response;
        await once(reply, "data");
        const socket = cloud.openSocket(alpha.hostname, "/ws?ticket=1", ["t3"]);
        await once(socket, "open");
        const cut = Promise.all([
          expect(NodeStreamConsumers.text(reply)).rejects.toThrow(),
          once(socket, "close"),
          // Nothing is left running on the machine either.
          once(alpha.local.streams[0]!, "close"),
          once(alpha.local.server, "socket-closed"),
        ]);
        const { environmentId } = alpha.machine;
        await ada.api("DELETE", `/v1/client/environment-links/${environmentId}`);
        await cut;

        const reached = alpha.local.requests.length;
        expect((await visit(alpha.hostname, "/whoami")).status).toBe(530);
        expect(alpha.local.requests).toHaveLength(reached);
        const { environmentCredential, endpointRuntime } = alpha.linked;
        const again = cloud.connectHost(alpha.machine, environmentCredential, endpointRuntime!);
        expect(await again.closed).toBe(401);
        expect((await visit(beta.hostname, "/whoami")).text).toBe("beta");
      });
      const recovery = yield* Stream.runHead(alpha.runtime.recoveryRequests).pipe(
        Effect.flatMap(Effect.fromOption),
      );
      // Revoked, not replaced: the client stops instead of retrying.
      expect(recovery).toMatchObject({ tunnelRejected: false });
    }),
  );

  it.live("leads to its own loopback server, wherever a visitor or the link points", () =>
    Effect.gen(function* () {
      const machine = makeMachine();
      const local = yield* localServer("alpha", machine);
      const internal = yield* localServer("internal", machine);
      const target = `127.0.0.1:${internal.port}`;
      // Even an origin the machine itself signed, and the cloud stored, is not what gets dialed.
      const linked = yield* Effect.promise(() =>
        cloud.link(ada, {
          ...machine,
          linkProof: (challenge) =>
            machine.linkProof(challenge, {
              origin: { localHttpHost: "127.0.0.1", localHttpPort: internal.port },
            }),
        }),
      );
      const runtime = yield* connector(machine, linked, local.port);
      yield* runtime.applyConfig({
        ...linked.endpointRuntime!,
        ...({ origin: `http://${target}`, localHttpPort: internal.port } as object),
      });
      yield* nextConnection(runtime);
      const { hostname, origin } = (yield* runtime.inspectConnector)!;
      expect(origin).toBe(`http://127.0.0.1:${local.port}`);
      yield* Effect.promise(async () => {
        const host = hostname!;
        const headers = {
          "x-forwarded-host": target,
          "x-forwarded-for": target,
          forwarded: `host=${target}`,
        };
        expect((await cloud.send("GET", "/whoami", { host, headers })).text).toBe("alpha");
        for (const path of [`http://${target}/whoami`, `//${target}/whoami`, `/\\${target}/`]) {
          expect((await visit(host, path)).status).toBe(400);
        }
        const beside = await cloud.send("GET", "/whoami", { host: `${target}.${host}` });
        expect(beside.status).toBe(530);
      });
      expect(yield* Effect.promise(() => requestsAfterSweep(local))).toEqual(["GET /whoami"]);
      expect(internal.requests).toEqual([]);
    }),
  );
});

describe("a side that does not read", () => {
  // Each time the same transfer beside it runs to its end, which is time enough for this one too.
  it("holds the upload back, even from a machine that grants credit without reading", async () => {
    const begin = async () => {
      const online = await cloud.onlineMachine(ada);
      const taken = { bytes: 0 };
      const { request, response } = cloud.open("POST", "/upload", { host: online.hostname });
      request.flushHeaders();
      const { streamId } = await online.host.next("http.open");
      online.host.send({ type: "window", streamId, credit: HUGE });
      const finish = async () => {
        expect((await online.host.body(streamId, HUGE)).byteLength).toBe(HUGE);
        await online.host.next("http.end", streamId);
        online.host.respond(streamId, "stored");
        expect(await NodeStreamConsumers.text(await response)).toBe("stored");
        online.host.disconnect();
      };
      return { host: online.host, taken, finish, send: () => huge(taken).pipe(request) };
    };
    const [stalled, reading] = await Promise.all([begin(), begin()]);
    stalled.host.pause();
    stalled.send();
    reading.send();
    await reading.finish();
    expect(stalled.taken.bytes).toBeLessThan(HUGE / 2);

    stalled.host.resume();
    await stalled.finish();
  });

  it.live("holds the download back until its visitor reads on", () =>
    Effect.gen(function* () {
      const machines = yield* twoMachines;
      yield* Effect.promise(async () => {
        const [stalled, reading] = await together(machines, ({ hostname }) => {
          const { request, response } = cloud.open("GET", "/huge", { host: hostname });
          request.end();
          return response;
        });
        expect(await countBytes(reading!)).toBe(HUGE);
        expect(machines[0].local.taken.bytes).toBeLessThan(HUGE / 2);
        expect(await countBytes(stalled!)).toBe(HUGE);
      });
    }),
  );
});

describe("a WebSocket", () => {
  const online = () => cloud.onlineMachine(ada);

  it("gives its stream back when the visitor leaves before the machine answers", async () => {
    const { host, hostname } = await online();
    const upgrade = {
      host: hostname,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.alloc(16).toString("base64"),
      },
    };
    // More visitors than a machine may have streams, in groups one address may open.
    for (let group = 0; group < 21; group++) {
      const visitors = Array.from({ length: 50 }, () => cloud.open("GET", "/ws", upgrade));
      const streams: Array<number> = [];
      for (const { request } of visitors) {
        request.end();
        streams.push((await host.next("ws.open")).streamId);
      }
      // Some close the connection, others lose it.
      for (const [index, { request }] of visitors.entries()) {
        if (index % 2 === 0) request.destroy();
        else (request.socket as NodeNet.Socket).resetAndDestroy();
      }
      // A round trip, after which the cloud has seen them leave.
      const reply = visit(hostname, "/");
      host.respond((await host.next("http.open")).streamId, "home");
      expect((await reply).status).toBe(200);
      for (const streamId of streams) host.send({ type: "ws.opened", streamId, protocol: null });
      for (const streamId of streams) {
        expect(await host.next("http.abort", streamId)).toMatchObject({ code: "canceled" });
      }
    }
    host.disconnect();
  });

  it("cannot be refused with a header that splits the response", async () => {
    const refuse = async (value: string) => {
      const { host, hostname } = await online();
      const visitor = cloud.openSocket(hostname, "/ws");
      visitor.on("error", () => {});
      const refused = once(visitor, "unexpected-response");
      const { streamId } = await host.next("ws.open");
      // Encoded with a stand-in of the same length: our own encoder refuses the real value too.
      const frame = Result.getOrThrow(
        encodeCabriCodeTunnelFrame({
          type: "http.response",
          streamId,
          status: 401,
          headers: [["x-reason", "no@@@@x-injected: 1"]],
        }),
      );
      const bytes = Buffer.from(frame);
      bytes.write(value, bytes.indexOf("@@@@"));
      host.sendRaw(bytes);
      if (value === "@@@@") host.send({ type: "http.end", streamId });
      const [, response] = (await refused) as [unknown, NodeHttp.IncomingMessage];
      return { host, response };
    };
    const plain = await refuse("@@@@");
    expect(plain.response).toMatchObject({
      statusCode: 401,
      headers: { "x-reason": "no@@@@x-injected: 1" },
    });
    plain.host.disconnect();

    // Written as latin1, these two become a carriage return and a line feed.
    const { host, response } = await refuse("\u010d\u010a");
    expect(response.headers).not.toHaveProperty("x-injected");
    expect(response.headers).not.toHaveProperty("x-reason");
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.protocolError);
  });

  it("closes with a code and reason that may be sent, whatever the machine closed it with", async () => {
    const { host, hostname } = await online();
    const visitor = cloud.openSocket(hostname, "/ws");
    const { streamId } = await host.next("ws.open");
    host.send({ type: "ws.opened", streamId, protocol: null });
    await once(visitor, "open");
    const closed = once(visitor, "close");
    host.send({ type: "ws.close", streamId, code: 2500, reason: "é".repeat(100) });
    // At most 123 bytes, and no half of a character.
    expect(await closed).toEqual([1011, Buffer.from("é".repeat(61))]);
    host.disconnect();
  });
});
