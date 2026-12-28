import * as NodeEvents from "node:events";
import * as NodeStreamConsumers from "node:stream/consumers";

import {
  CABRICODE_TUNNEL_CHUNK_BYTES,
  CABRICODE_TUNNEL_CLOSE,
  CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES,
  CABRICODE_TUNNEL_MAX_FRAME_BYTES,
  CABRICODE_TUNNEL_MAX_MESSAGE_BYTES,
  type CabriCodeTunnelFrame,
  decodeCabriCodeTunnelFrame,
  encodeCabriCodeTunnelFrame,
} from "@t3tools/contracts/cabricodeTunnel";
import { eq } from "drizzle-orm";
import * as Result from "effect/Result";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import { utcNow } from "../db.ts";
import { isTunnelHost } from "../environments/TunnelAllocations.ts";
import { organization } from "../persistence/auth-schema.ts";
import { type Cloud, type CloudUser, makeMachine, startCloud } from "../testkit/cloudServer.ts";
import { Tunnel } from "./Tunnel.ts";

const WINDOW = CABRICODE_TUNNEL_INITIAL_WINDOW_BYTES;

let cloud: Cloud;
let ada: CloudUser;
let online: Awaited<ReturnType<Cloud["onlineMachine"]>>;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  ada = await cloud.signUp("Ada");
});
beforeEach(async () => {
  online = await cloud.onlineMachine(ada);
});
afterAll(() => cloud.stop());

const visit = (method: string, path: string, body?: string, headers = {}) =>
  cloud.send(method, path, { host: online.hostname, headers, ...(body && { body }) });

/** A whole round trip through the tunnel: whatever was on its way before has arrived after it. */
const quickRequest = async () => {
  const reply = visit("GET", "/quick");
  const { streamId } = await online.host.next("http.open");
  online.host.respond(streamId, "ok");
  expect((await reply).text).toBe("ok");
};

describe("HTTP", () => {
  it("carries a request and its answer, with repeated cookies and without spoofed headers", async () => {
    const { host, hostname, welcome } = online;
    expect(welcome).toMatchObject({
      maxFrameBytes: CABRICODE_TUNNEL_MAX_FRAME_BYTES,
      initialWindowBytes: WINDOW,
      heartbeatMs: 15_000,
    });
    const reply = visit("POST", "/api/thing?ticket=1", "hello", {
      cookie: "a=1",
      connection: "keep-alive, x-private",
      "x-private": "1",
      "x-forwarded-for": "10.9.9.9",
      "x-forwarded-host": "evil.test",
      "cf-connecting-ip": "6.6.6.6",
    });
    const open = await host.next("http.open");
    expect(open).toMatchObject({ method: "POST", path: "/api/thing?ticket=1" });
    const headers = Object.fromEntries(open.headers.map(([name, value]) => [name, value]));
    expect(headers).toMatchObject({
      host: hostname,
      cookie: "a=1",
      "x-forwarded-for": "10.9.9.9",
      "x-forwarded-host": hostname,
      "x-forwarded-proto": "http",
    });
    expect(Object.keys(headers)).not.toEqual(expect.arrayContaining(["x-private"]));
    expect(Object.keys(headers)).not.toEqual(expect.arrayContaining(["cf-connecting-ip"]));
    expect((await host.body(open.streamId, 5)).toString()).toBe("hello");
    await host.next("http.end", open.streamId);
    host.respond(open.streamId, "world", [
      ["set-cookie", "one=1"],
      ["set-cookie", "two=2"],
      ["transfer-encoding", "chunked"],
    ]);
    expect(await reply).toMatchObject({
      status: 200,
      text: "world",
      headers: { "set-cookie": ["one=1", "two=2"] },
    });
  });

  it("delivers an answer as it arrives", async () => {
    const { host, hostname } = online;
    const { request, response } = cloud.open("GET", "/events", { host: hostname });
    request.end();
    const { streamId } = await host.next("http.open");
    host.send({ type: "http.response", streamId, status: 200, headers: [] });
    const incoming = await response;
    for (const part of ["first", "second"]) {
      host.send({ type: "http.chunk", streamId, data: Buffer.from(part) });
      const [chunk] = await NodeEvents.EventEmitter.once(incoming, "data");
      expect(String(chunk)).toBe(part);
    }
    // A visitor who leaves cancels the work on the machine.
    request.destroy();
    expect(await host.next("http.abort", streamId)).toMatchObject({ code: "canceled" });
  });

  it("holds an upload at its window until the machine grants more", async () => {
    const { host, hostname } = online;
    const body = Buffer.alloc(WINDOW + 100_000, "u");
    const { request, response } = cloud.open("PUT", "/upload", { host: hostname });
    request.end(body);
    const { streamId } = await host.next("http.open");
    expect(await host.body(streamId, WINDOW)).toHaveLength(WINDOW);
    // Others still get through while this one waits.
    await quickRequest();
    expect(host.take("http.chunk", streamId)).toBeUndefined();
    host.send({ type: "window", streamId, credit: 10 });
    expect((await host.next("http.chunk", streamId)).data).toHaveLength(10);
    host.send({ type: "window", streamId, credit: WINDOW });
    expect(await host.body(streamId, 99_990)).toHaveLength(99_990);
    await host.next("http.end", streamId);
    host.respond(streamId, "stored");
    expect(await NodeStreamConsumers.text(await response)).toBe("stored");
  });

  it("asks for more of a download only as its visitor reads it", async () => {
    const { host, hostname } = online;
    const { request, response } = cloud.open("GET", "/big", { host: hostname });
    request.end();
    const { streamId } = await host.next("http.open");
    host.send({ type: "http.response", streamId, status: 200, headers: [] });
    const incoming = await response;
    const chunk = Buffer.alloc(CABRICODE_TUNNEL_CHUNK_BYTES, "d");
    let credit = WINDOW;
    let sent = 0;
    const sendAllowed = () => {
      for (let grant; (grant = host.take("window", streamId));) credit += grant.credit;
      for (; credit >= chunk.byteLength; credit -= chunk.byteLength, sent += chunk.byteLength) {
        host.send({ type: "http.chunk", streamId, data: chunk });
      }
    };
    // Nobody reads the answer, so the grants end once the buffers on the way are full.
    const limit = 64 * 1024 * 1024;
    for (let before = -1; before !== sent && sent < limit;) {
      before = sent;
      sendAllowed();
      await quickRequest();
      await quickRequest();
    }
    expect(sent).toBeLessThan(limit);

    let received = 0;
    incoming.on("data", (data: Buffer) => (received += data.byteLength));
    credit += (await host.next("window", streamId)).credit;
    sendAllowed();
    host.send({ type: "http.end", streamId });
    await NodeEvents.EventEmitter.once(incoming, "end");
    expect(received).toBe(sent);
  });

  it("closes a machine that overruns its window or sends an unknown frame", async () => {
    const { host, hostname, machine, linked } = online;
    const { request, response } = cloud.open("GET", "/flood", { host: hostname });
    request.end();
    const { streamId } = await host.next("http.open");
    host.send({ type: "http.response", streamId, status: 200, headers: [] });
    await response;
    const chunk = Buffer.alloc(CABRICODE_TUNNEL_CHUNK_BYTES);
    // Its visitor reads nothing, so what the server passes on, and grants again, soon ends.
    for (let index = 0; index < 512; index++) {
      host.send({ type: "http.chunk", streamId, data: chunk });
    }
    expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.protocolError);
    request.destroy();

    const again = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    await again.next("welcome");
    again.sendRaw(Buffer.from([99, 0, 0, 0, 1]));
    expect(await again.closed).toBe(CABRICODE_TUNNEL_CLOSE.protocolError);
  });

  it("lets one address open only so many requests", async () => {
    const { host, hostname } = online;
    const from = (ip: string) =>
      cloud.open("GET", "/events", { host: hostname, headers: { "x-forwarded-for": ip } });
    const held = Array.from({ length: 100 }, () => from("10.8.8.8"));
    for (const { request } of held) {
      request.end();
      await host.next("http.open");
    }
    const refused = from("10.8.8.8");
    refused.request.end();
    expect((await refused.response).statusCode).toBe(503);
    await quickRequest();
    held[0]!.request.destroy();
    await host.next("http.abort");
    const next = from("10.8.8.8");
    next.request.end();
    await host.next("http.open");
    for (const { request } of [...held, next]) request.destroy();
  });

  it("tells an offline machine from an unreachable server on it", async () => {
    const { host, hostname } = online;
    const failures = [
      ["origin_unreachable", 502],
      ["timed_out", 504],
      ["internal_error", 502],
    ] as const;
    for (const [code, status] of failures) {
      const reply = visit("GET", "/");
      const { streamId } = await host.next("http.open");
      host.send({ type: "http.abort", streamId, code });
      expect((await reply).status).toBe(status);
    }
    // An open request fails with the tunnel.
    const pending = visit("GET", "/");
    await host.next("http.open");
    host.disconnect();
    expect((await pending).status).toBe(530);
    expect((await visit("GET", "/")).status).toBe(530);
    const unknown = [`${"0".repeat(32)}.tunnels.test`, "www.tunnels.test", `x.${hostname}`];
    for (const host of unknown) {
      // Never the cloud's own API, whatever the name.
      expect((await cloud.send("GET", "/health", { host })).status).toBe(530);
    }
  });
});

describe("WebSockets", () => {
  const connect = (path: string, protocols: Array<string> = []) =>
    new WebSocket(`ws://127.0.0.1:${cloud.port}${path}`, protocols, {
      headers: { host: online.hostname, cookie: "a=1" },
    });
  const connected = async () => {
    const visitor = connect("/ws?ticket=1", ["t3", "other"]);
    const open = await online.host.next("ws.open");
    online.host.send({ type: "ws.opened", streamId: open.streamId, protocol: "t3" });
    await NodeEvents.EventEmitter.once(visitor, "open");
    return { visitor, open, streamId: open.streamId };
  };

  it("pass messages, fragments, protocols and close codes both ways", async () => {
    const { host } = online;
    const { visitor, open, streamId } = await connected();
    expect(open).toMatchObject({ path: "/ws?ticket=1", protocols: ["t3", "other"] });
    expect(open.headers.map(([name]) => name.toLowerCase())).not.toContain("sec-websocket-key");
    expect(visitor.protocol).toBe("t3");

    visitor.send("héllo");
    const text = await host.next("ws.frame");
    expect(text).toMatchObject({ binary: false, final: true });
    expect(Buffer.from(text.data).toString()).toBe("héllo");

    const message = NodeEvents.EventEmitter.once(visitor, "message");
    const [first, last] = [Buffer.from([1, 2]), Buffer.from([3])];
    host.send({ type: "ws.frame", streamId, binary: true, final: false, data: first });
    host.send({ type: "ws.frame", streamId, binary: true, final: true, data: last });
    expect(await message).toEqual([Buffer.from([1, 2, 3]), true]);
    // Bytes handed to the visitor are credited back.
    expect((await host.next("window", streamId)).credit).toBe(2);

    // Larger than the window: it is split, and waits for credit.
    visitor.send(Buffer.alloc(WINDOW + 1));
    let bytes = 0;
    while (bytes < WINDOW - text.data.byteLength) {
      const frame = await host.next("ws.frame");
      expect(frame.final).toBe(false);
      bytes += frame.data.byteLength;
    }
    host.send({ type: "window", streamId, credit: WINDOW });
    const tail = await host.next("ws.frame");
    expect(tail).toMatchObject({ binary: true, final: true });
    expect(bytes + tail.data.byteLength).toBe(WINDOW + 1);

    visitor.close(4001, "bye");
    expect(await host.next("ws.close")).toMatchObject({ streamId, code: 4001, reason: "bye" });

    const second = await connected();
    const closed = NodeEvents.EventEmitter.once(second.visitor, "close");
    host.send({ type: "ws.close", streamId: second.streamId, code: 4002, reason: "done" });
    expect(await closed).toEqual([4002, Buffer.from("done")]);
  });

  it("end with a code and reason that browsers can receive", async () => {
    const { visitor, streamId } = await connected();
    const closed = NodeEvents.EventEmitter.once(visitor, "close");
    online.host.send({ type: "ws.close", streamId, code: 1012, reason: "é".repeat(100) });
    expect(await closed).toEqual([1011, Buffer.from("é".repeat(61))]);
  });

  it("refuse a message larger than either end takes", async () => {
    const { visitor } = await connected();
    visitor.on("error", () => {});
    const closed = NodeEvents.EventEmitter.once(visitor, "close");
    visitor.send(Buffer.alloc(CABRICODE_TUNNEL_MAX_MESSAGE_BYTES + 1));
    expect((await closed)[0]).toBe(1009);
  });

  it("are canceled on the machine when the visitor left before it answered", async () => {
    const visitor = connect("/ws");
    visitor.on("error", () => {});
    const { streamId } = await online.host.next("ws.open");
    visitor.terminate();
    await quickRequest();
    online.host.send({ type: "ws.opened", streamId, protocol: null });
    expect(await online.host.next("http.abort", streamId)).toMatchObject({ code: "canceled" });
  });

  it("answer the visitor with the refusal of the machine's server", async () => {
    const visitor = connect("/ws");
    const refused = NodeEvents.EventEmitter.once(visitor, "unexpected-response");
    const { streamId } = await online.host.next("ws.open");
    online.host.send({
      type: "http.response",
      streamId,
      status: 401,
      headers: [["www-authenticate", "Bearer"]],
    });
    online.host.send({ type: "http.chunk", streamId, data: Buffer.from("no ticket") });
    online.host.send({ type: "http.end", streamId });
    const [, response] = await refused;
    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(await NodeStreamConsumers.text(response)).toBe("no ticket");
  });
});

describe("authorization", () => {
  it("cuts off running streams when the machine is unlinked", async () => {
    const { host, hostname, machine } = online;
    const { request, response } = cloud.open("GET", "/events", { host: hostname });
    request.end();
    const { streamId } = await host.next("http.open");
    host.send({ type: "http.response", streamId, status: 200, headers: [] });
    const incoming = await response;
    const visitor = new WebSocket(`ws://127.0.0.1:${cloud.port}/ws`, {
      headers: { host: hostname },
    });
    const open = await host.next("ws.open");
    host.send({ type: "ws.opened", streamId: open.streamId, protocol: null });
    await NodeEvents.EventEmitter.once(visitor, "open");
    const ended = Promise.all([
      expect(NodeStreamConsumers.text(incoming)).rejects.toThrow(),
      NodeEvents.EventEmitter.once(visitor, "close"),
    ]);
    await ada.api("DELETE", `/v1/client/environment-links/${machine.environmentId}`);
    await ended;
    expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.revoked);
    expect((await visit("GET", "/")).status).toBe(530);
  });

  it("stops serving a suspended org at once", async () => {
    const owner = await cloud.signUp("Suspended");
    const { hostname, machine, linked } = await cloud.onlineMachine(owner);
    await cloud.db
      .update(organization)
      .set({ suspendedAt: utcNow })
      .where(eq(organization.id, owner.orgId));
    expect((await cloud.send("GET", "/", { host: hostname })).status).toBe(530);
    const again = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!);
    // Not a 401, on which the machine would stop trying.
    expect(await again.closed).toBe(503);
  });

  it("refuses proofs that are stale, reused, or signed by another key", async () => {
    const { linked, machine, host } = online;
    const connect = (proof: object = {}, signer = machine) =>
      cloud.connectHost(signer, linked.environmentCredential, linked.endpointRuntime!, proof)
        .closed;
    expect(await connect({ generation: 0 })).toBe(409);
    expect(await connect({ connectorTokenHash: "other" })).toBe(409);
    expect(await connect({ aud: "http://elsewhere.test" })).toBe(401);
    expect(await connect({ iat: 1_000, exp: 1_300 })).toBe(401);
    expect(await connect({}, makeMachine(machine.environmentId))).toBe(401);

    // The same connector may come back, and then replaces the connection it lost.
    const jti = "once";
    const next = cloud.connectHost(machine, linked.environmentCredential, linked.endpointRuntime!, {
      jti,
    });
    await next.next("welcome");
    expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.superseded);
    expect(await connect({ jti })).toBe(401);
  });
});

describe("a peer that does not read", () => {
  /** A socket that reports what it sent only when told to. */
  class StalledSocket extends NodeEvents.EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    terminated = false;
    readonly sent: Array<Uint8Array> = [];
    readonly flush: Array<() => void> = [];
    send(data: Uint8Array, ...rest: ReadonlyArray<unknown>) {
      this.sent.push(data);
      this.flush.push(rest.at(-1) as () => void);
    }
    close() {}
    terminate() {
      this.terminated = true;
    }
    receive(frame: CabriCodeTunnelFrame) {
      this.emit("message", Buffer.from(Result.getOrThrow(encodeCabriCodeTunnelFrame(frame))));
    }
    get last() {
      return Result.getOrThrow(decodeCabriCodeTunnelFrame(this.sent.at(-1)!));
    }
  }
  const asWebSocket = (socket: StalledSocket) => socket as unknown as WebSocket;
  const REQUEST = { method: "PUT", path: "/", headers: [] };
  const emptyFrame = (streamId: number) =>
    ({ type: "ws.frame", streamId, binary: true, final: true, data: new Uint8Array() }) as const;
  const openedWebSocket = async () => {
    const host = new StalledSocket();
    const opening = new Tunnel(asWebSocket(host), 1).openWebSocket({ ...REQUEST, protocols: [] });
    host.receive({ type: "ws.opened", streamId: 1, protocol: null });
    const outcome = await opening;
    if (outcome.type !== "opened") throw new Error("The WebSocket did not open");
    return { host, ...outcome };
  };

  it("holds the upload until the bytes left for the machine", () => {
    const host = new StalledSocket();
    const upload = new Tunnel(asWebSocket(host), 1).openHttp(REQUEST);
    upload.write(Buffer.alloc(CABRICODE_TUNNEL_CHUNK_BYTES + 1));
    expect(host.sent).toHaveLength(3);
    host.flush[1]!();
    expect(upload.writableLength).toBeGreaterThan(0);
    host.flush[2]!();
    expect(upload.writableLength).toBe(0);
    // Nothing is waited for once the machine is gone.
    host.readyState = 3;
    upload.write(Buffer.from("late"));
    expect(upload.writableLength).toBe(0);
  });

  it("ends a WebSocket whose machine floods it with frames", async () => {
    const early = await openedWebSocket();
    for (let count = 0; count < 257; count++) early.host.receive(emptyFrame(1));
    expect(early.host.last).toMatchObject({ type: "http.abort", streamId: 1 });

    const { host, bridge } = await openedWebSocket();
    const visitor = new StalledSocket();
    bridge(asWebSocket(visitor));
    for (let count = 0; count < 16_384; count++) host.receive(emptyFrame(1));
    expect(visitor.terminated).toBe(false);
    host.receive(emptyFrame(1));
    expect(visitor.terminated).toBe(true);
    expect(host.last).toMatchObject({ type: "http.abort", streamId: 1 });
  });

  it("leaves room for the cloud's own requests", () => {
    const tunnel = new Tunnel(asWebSocket(new StalledSocket()), 1);
    for (let count = 0; count < 984; count++) tunnel.openHttp(REQUEST);
    expect(() => tunnel.openHttp(REQUEST)).toThrow("too_many_streams");
    expect(() => tunnel.openHttp(REQUEST, "cloud")).not.toThrow();
  });
});

describe("a tunnel domain that is also the parent of the cloud's own names", () => {
  const shared = {
    publicOrigin: "https://cloud.example.com",
    webOrigins: ["https://cloud.example.com", "https://admin.example.com"],
    tunnelBaseDomain: "example.com",
  };

  it("keeps only the cloud's own names out of the tunnel", () => {
    for (const name of ["cloud.example.com", "admin.example.com"]) {
      for (const host of [name, `${name}:443`, `${name}.`, name.toUpperCase()]) {
        expect(isTunnelHost(shared, host), host).toBe(false);
      }
    }
    const machine = `${"a".repeat(32)}.example.com`;
    for (const host of [machine, "unknown.example.com", "x.cloud.example.com"]) {
      expect(isTunnelHost(shared, host), host).toBe(true);
    }
  });

  it("serves the API on those names and never on another", async () => {
    const sharing = await startCloud({ ...shared, allowPublicSignup: true });
    try {
      const get = async (host: string, path: string) =>
        (await sharing.send("GET", path, { host })).status;
      for (const host of ["cloud.example.com", "admin.example.com"]) {
        expect(await get(host, "/health")).toBe(200);
        expect(await get(host, "/api/auth/get-session")).toBe(200);
      }
      for (const path of ["/health", "/api/auth/get-session"]) {
        expect(await get("unknown.example.com", path)).toBe(530);
      }
      // The machine connects through the cloud's own name and is reached on its own.
      const owner = await sharing.signUp("Lin", { origin: "https://cloud.example.com" });
      const { host, hostname } = await sharing.onlineMachine(owner);
      expect(hostname).toMatch(/^[0-9a-f]{32}\.example\.com$/);
      const reply = sharing.send("GET", "/health", { host: hostname });
      const { streamId } = await host.next("http.open");
      host.respond(streamId, "from the machine");
      expect((await reply).text).toBe("from the machine");
    } finally {
      await sharing.stop();
    }
  });
});

it("tells machines to come back when the server stops", async () => {
  const restarting = await startCloud({ allowPublicSignup: true });
  const { host } = await restarting.onlineMachine(await restarting.signUp("Grace"));
  await restarting.stop();
  expect(await host.closed).toBe(CABRICODE_TUNNEL_CLOSE.restarting);
});
