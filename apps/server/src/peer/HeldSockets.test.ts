import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  decodeHeldFrame,
  type HeldFrame,
  HeldFrameKind,
  HeldOutbox,
} from "@t3tools/shared/heldSockets";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as HeldSockets from "./HeldSockets.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
} from "./PeerLinks.testkit.ts";

const environmentId = EnvironmentId.make("linked");
const text = (frame: HeldFrame | undefined) => new TextDecoder().decode(frame?.payload);

/** A linked environment: a WebSocket server that keeps the sockets it accepted. */
const servePeer = Effect.acquireRelease(
  Effect.promise(async () => {
    const accepted: Array<NodeWS.WebSocket> = [];
    const server = new NodeWS.WebSocketServer({ port: 0, host: "127.0.0.1" });
    const first = Promise.withResolvers<NodeWS.WebSocket>();
    server.on("connection", (socket) => {
      accepted.push(socket);
      first.resolve(socket);
    });
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const { port } = server.address() as NodeNet.AddressInfo;
    return { accepted, first: first.promise, server, origin: `http://127.0.0.1:${port}` };
  }),
  ({ accepted, server }) =>
    Effect.sync(() => {
      for (const socket of accepted) socket.terminate();
      server.close();
    }),
);

const serve = (linkedOrigin: string, expiresAt = "2126-01-01T00:00:00.000Z") =>
  Effect.gen(function* () {
    const linking = yield* Layer.build(layerLinkingEnvironment(descriptorOf("here", "Here")));
    const sql = Context.get(linking, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO peer_environment_links
        (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced)
      VALUES (
        ${environmentId}, 'unused', 'Linked', ${`["${linkedOrigin}"]`}, 'auto',
        '2026-01-01T00:00:00.000Z', ${expiresAt}, 1
      )
    `;
    const services = yield* Layer.build(
      HttpRouter.serve(HeldSockets.routeLayer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(HeldSockets.layer.pipe(Layer.provide(Layer.succeedContext(linking)))),
        Layer.provideMerge(layerEnvironmentAuth("t3-held-sockets-")),
      ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const { host } = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    const sessions = Context.get(services, SessionStore.SessionStore);
    const signIn = sessions.issue({
      scopes: [AuthOrchestrationOperateScope],
      method: "dpop-access-token",
      proofKeyThumbprint: "phone-key",
    });
    const session = yield* signIn;
    const connect = Effect.fnUntraced(function* (
      received: number,
      as = session,
      heldId = "phone-0123456789abcdef",
    ) {
      const { ticket } = yield* auth.issueWebSocketTicket(as, { use: "media" });
      const query = `held=${heldId}&received=${received}`;
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new NodeWS.WebSocket(
              `ws://${host}/api/held-sockets?${query}&wsTicket=${Redacted.value(ticket)}`,
            ),
        ),
        (opened) => Effect.sync(() => opened.terminate()),
      );
      const messages: Array<HeldFrame | string> = [];
      const waiting: Array<() => void> = [];
      socket.on("message", (data: Buffer, binary: boolean) => {
        const frame = binary ? decodeHeldFrame(data) : data.toString();
        if (frame === undefined || (typeof frame !== "string" && frame.kind === HeldFrameKind.Ack))
          return;
        messages.push(frame);
        waiting.shift()?.();
      });
      const next = Effect.promise(async () => {
        if (messages.length === 0) await new Promise<void>((resolve) => waiting.push(resolve));
        return messages.shift()!;
      });
      const nextFrame = Effect.map(next, (message) =>
        typeof message === "string" ? undefined : message,
      );
      return { socket, next, nextFrame };
    });
    return { auth, connect, session, signIn, sql };
  });

const openFrame = (outbox: HeldOutbox, url: string) =>
  outbox.add(
    { kind: HeldFrameKind.Open, socket: 1, ack: 0 },
    JSON.stringify({ environmentId, url }),
  );

it.live(
  "a returning client gets its socket back with everything it missed, once and in order",
  () =>
    Effect.gen(function* () {
      const peer = yield* servePeer;
      const { connect } = yield* serve(peer.origin);
      const outbox = new HeldOutbox();
      const before = yield* connect(0);
      expect(yield* before.next).toBe('{"resumed":false,"received":0}');
      before.socket.send(openFrame(outbox, `${peer.origin.replace("http", "ws")}/ws`));
      const upstream = yield* Effect.promise(() => peer.first);
      upstream.send("seen");
      expect(text(yield* before.nextFrame)).toBe("seen");
      upstream.send("sent, but the client never confirms it");
      yield* before.nextFrame;

      before.socket.terminate();
      upstream.send("while away");
      const after = yield* connect(1);
      expect(yield* after.next).toBe('{"resumed":true,"received":1}');
      expect(text(yield* after.nextFrame)).toBe("sent, but the client never confirms it");
      expect(text(yield* after.nextFrame)).toBe("while away");

      const echoed = Effect.promise(
        () =>
          new Promise<string>((resolve) =>
            upstream.once("message", (data: Buffer) => resolve(data.toString())),
          ),
      );
      const reply = outbox.add({ kind: HeldFrameKind.Text, socket: 1, ack: 3 }, "still here");
      after.socket.send(reply);
      expect(yield* echoed).toBe("still here");
      expect(peer.accepted).toHaveLength(1);
    }).pipe(Effect.scoped),
);

it.live.each([
  { target: "an address that is not a linked environment's", linked: "http://127.0.0.1:1" },
  { target: "a linked environment whose link expired", expiresAt: "2026-01-02T00:00:00.000Z" },
  { target: "an unreadable target", open: "{}", reason: "invalid target" },
])("refuses $target", ({ linked, expiresAt, open, reason = "not linked" }) =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { connect } = yield* serve(linked ?? peer.origin, expiresAt);
    const client = yield* connect(0);
    yield* client.next;
    const target = JSON.stringify({
      environmentId,
      url: `${peer.origin.replace("http", "ws")}/ws`,
    });
    const frame = { kind: HeldFrameKind.Open, socket: 1, ack: 0 };
    client.socket.send(new HeldOutbox().add(frame, open ?? target));
    const answer = yield* client.nextFrame;
    expect(answer?.kind).toBe(HeldFrameKind.Close);
    expect(text(answer)).toBe(JSON.stringify({ code: 1008, reason }));
    expect(peer.accepted).toHaveLength(0);
  }).pipe(Effect.scoped),
);

it.live("opening a socket id that is in use ends that socket instead of leaving it behind", () =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { connect } = yield* serve(peer.origin);
    const client = yield* connect(0);
    yield* client.next;
    const outbox = new HeldOutbox();
    const url = `${peer.origin.replace("http", "ws")}/ws`;
    client.socket.send(openFrame(outbox, url));
    const upstream = yield* Effect.promise(() => peer.first);
    const closed = new Promise<void>((resolve) => upstream.on("close", () => resolve()));
    client.socket.send(openFrame(outbox, url));
    expect(text(yield* client.nextFrame)).toBe('{"code":1008,"reason":"socket in use"}');
    yield* Effect.promise(() => closed);
    expect(peer.accepted).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.live("a device that renewed its sign-in gets its sockets back, and the new one ends them", () =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { auth, connect, signIn } = yield* serve(peer.origin);
    const before = yield* connect(0);
    yield* before.next;
    before.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
    const upstream = yield* Effect.promise(() => peer.first);
    before.socket.terminate();

    const renewed = yield* signIn;
    const after = yield* connect(0, renewed);
    expect(yield* after.next).toBe('{"resumed":true,"received":1}');
    const closed = new Promise<void>((resolve) => upstream.on("close", () => resolve()));
    yield* auth.revokeSession(renewed.sessionId);
    yield* Effect.promise(() => closed);
  }).pipe(Effect.scoped),
);

it.live(
  "two clients with one sign-in keep their own sockets; a fifth ends the oldest absent one",
  () =>
    Effect.gen(function* () {
      const peer = yield* servePeer;
      const { connect } = yield* serve(peer.origin);
      const tab = Effect.fnUntraced(function* (name: string) {
        const client = yield* connect(0, undefined, `${name}-0123456789abcdef`);
        yield* client.next;
        client.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
        const opened = yield* Effect.promise(
          () =>
            new Promise<NodeWS.WebSocket>((resolve) =>
              peer.server.once("connection", (socket) => resolve(socket)),
            ),
        );
        return { client, opened };
      });
      const first = yield* tab("first");
      const second = yield* tab("second");
      for (const { client, opened } of [first, second]) {
        opened.send("hello");
        expect(text(yield* client.nextFrame)).toBe("hello");
      }
      const closed = new Promise<void>((resolve) => second.opened.on("close", () => resolve()));
      second.client.socket.terminate();
      yield* tab("third");
      yield* tab("fourth");
      yield* tab("fifth");
      yield* Effect.promise(() => closed);
      expect(first.opened.readyState).toBe(NodeWS.WebSocket.OPEN);

      // Four are here now, so a sixth is turned away instead of ending one of them.
      const sixth = yield* connect(0, undefined, "sixth-0123456789abcdef");
      yield* Effect.promise(
        () => new Promise<void>((resolve) => sixth.socket.on("close", () => resolve())),
      );
      expect(first.opened.readyState).toBe(NodeWS.WebSocket.OPEN);
    }).pipe(Effect.scoped),
);

it.live("a busy machine is let go while the client is away, and waits for one that is slow", () =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { connect } = yield* serve(peer.origin);
    const slow = yield* connect(0);
    yield* slow.next;
    slow.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
    const upstream = yield* Effect.promise(() => peer.first);
    const closed = new Promise<void>((resolve) => upstream.on("close", () => resolve()));
    const chunk = new Uint8Array(64 * 1024);
    for (let sent = 0; sent < 800; sent++) upstream.send(chunk);
    for (let seen = 0; seen < 4; seen++) yield* slow.nextFrame;
    // Reading has stopped, so most of the 50 MB is still at the machine that sent it.
    expect(upstream.bufferedAmount).toBeGreaterThan(20 * 1024 * 1024);
    expect(upstream.readyState).toBe(NodeWS.WebSocket.OPEN);

    slow.socket.terminate();
    yield* Effect.promise(() => closed);
    const back = yield* connect(0);
    yield* back.next;
    let bytes = 0;
    let last = yield* back.nextFrame;
    while (last?.kind !== HeldFrameKind.Close) {
      bytes += last?.payload.byteLength ?? 0;
      last = yield* back.nextFrame;
    }
    expect(text(last)).toBe('{"code":1013,"reason":"too far behind"}');
    expect(bytes).toBeLessThan(1024 * 1024);
  }).pipe(Effect.scoped),
);

it.effect("a linked socket outlives link checks, and unlinking the machine ends it", () =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { connect, sql } = yield* serve(peer.origin);
    const client = yield* connect(0);
    yield* client.next;
    client.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
    const upstream = yield* Effect.promise(() => peer.first);
    upstream.send("before");
    expect(text(yield* client.nextFrame)).toBe("before");
    yield* TestClock.adjust("5 minutes");
    upstream.send("still linked");
    expect(text(yield* client.nextFrame)).toBe("still linked");

    yield* sql`DELETE FROM peer_environment_links`;
    yield* TestClock.adjust("1 minute");
    expect(text(yield* client.nextFrame)).toBe('{"code":1008,"reason":"not linked"}');
  }).pipe(Effect.scoped),
);

it.effect(
  "a client that stays silent for an hour is let go, even if its connection looks open",
  () =>
    Effect.gen(function* () {
      const peer = yield* servePeer;
      const { connect } = yield* serve(peer.origin);
      const client = yield* connect(0);
      yield* client.next;
      client.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
      const upstream = yield* Effect.promise(() => peer.first);
      upstream.send("before");
      yield* client.nextFrame;
      const closed = new Promise<void>((resolve) => upstream.on("close", () => resolve()));
      yield* TestClock.adjust("59 minutes");
      upstream.send("still held");
      expect(text(yield* client.nextFrame)).toBe("still held");
      yield* TestClock.adjust("2 minutes");
      yield* Effect.promise(() => closed);
    }).pipe(Effect.scoped),
);

it.live("signing a device out ends what is held for it while it is away", () =>
  Effect.gen(function* () {
    const peer = yield* servePeer;
    const { auth, connect, session } = yield* serve(peer.origin);
    const client = yield* connect(0);
    yield* client.next;
    client.socket.send(openFrame(new HeldOutbox(), `${peer.origin.replace("http", "ws")}/ws`));
    const upstream = yield* Effect.promise(() => peer.first);
    const closed = new Promise<void>((resolve) => upstream.on("close", () => resolve()));
    client.socket.terminate();
    expect(upstream.readyState).toBe(NodeWS.WebSocket.OPEN);
    yield* auth.revokeSession(session.sessionId);
    yield* Effect.promise(() => closed);
  }).pipe(Effect.scoped),
);
