// oxlint-disable effecttsgo/node-builtin-import -- Exercise real Unix sockets in a disposable directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HostedSite from "./HostedSite.ts";
import { connect, makeExchange } from "./MusePersonal.ts";

const makeDirectory = () =>
  Effect.acquireRelease(
    Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t4-muse-personal-socket-")),
    ),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );

const writeConfig = (directory: string, socketDirectory = directory) =>
  Effect.promise(async () => {
    const file = NodePath.join(directory, "connection.json");
    await NodeFSP.writeFile(
      file,
      JSON.stringify({
        projectId: "personal",
        host: "example.ts.net:10000",
        keyHash: "a".repeat(64),
        connector: "T4 Personal 12345678",
        setupChat: "https://muse.ai/thread/setup",
        socketDirectory,
      }),
    );
    return file;
  });

const museServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, HostedSite.layer);

const canConnect = (socketPath: string) =>
  new Promise<boolean>((resolve, reject) => {
    const socket = NodeNet.createConnection({ path: socketPath });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", reject);
  });

it.effect("reclaims a stale pilot socket before binding", () =>
  Effect.gen(function* () {
    const directory = yield* makeDirectory();
    const socketPath = NodePath.join(directory, "pilot.sock");
    yield* Effect.promise(() =>
      NodeUtil.promisify(NodeChildProcess.execFile)(process.execPath, [
        "-e",
        'require("node:net").createServer().listen(process.argv[1], () => process.exit(0));',
        socketPath,
      ]),
    );
    assert.isTrue((yield* Effect.promise(() => NodeFSP.lstat(socketPath))).isSocket());
    const configFile = yield* writeConfig(directory);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* connect(configFile, NodePath.join(directory, "attachments")).pipe(
          Effect.provide(museServices),
        );
        assert.isTrue(yield* Effect.promise(() => canConnect(socketPath)));
      }),
    );
    assert.isFalse(
      yield* Effect.promise(() =>
        NodeFSP.lstat(socketPath).then(
          () => true,
          () => false,
        ),
      ),
    );
  }),
);

it.effect("keeps a pilot socket with a live listener instead of deleting it", () =>
  Effect.gen(function* () {
    const directory = yield* makeDirectory();
    const socketPath = NodePath.join(directory, "pilot.sock");
    const server = NodeNet.createServer((socket) => socket.destroy());
    yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(socketPath, resolve);
          }),
      ),
      () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    const configFile = yield* writeConfig(directory);
    const result = yield* Effect.scoped(
      connect(configFile, NodePath.join(directory, "attachments")).pipe(
        Effect.provide(museServices),
        Effect.result,
      ),
    );
    assert.equal(result._tag, "Failure");
    assert.isTrue(yield* Effect.promise(() => canConnect(socketPath)));
  }),
);

it.effect("refuses to replace a socket path that is not a socket", () =>
  Effect.gen(function* () {
    const directory = yield* makeDirectory();
    const socketPath = NodePath.join(directory, "pilot.sock");
    yield* Effect.promise(() => NodeFSP.writeFile(socketPath, "keep me"));
    const configFile = yield* writeConfig(directory);
    const result = yield* Effect.scoped(
      connect(configFile, NodePath.join(directory, "attachments")).pipe(
        Effect.provide(museServices),
        Effect.result,
      ),
    );
    assert.equal(result._tag, "Failure");
    assert.equal(yield* Effect.promise(() => NodeFSP.readFile(socketPath, "utf8")), "keep me");
  }),
);

const answer = (threadId: string) => ({ agent: "museBot", threadId, done: true, text: "42" });
it.effect("isolates concurrent replies and rejects incorrect, incomplete and replayed calls", () =>
  Effect.gen(function* () {
    const sent = yield* Queue.unbounded<string>();
    const exchange = makeExchange((_id, ticket) => Queue.offer(sent, ticket).pipe(Effect.asVoid));
    const first = yield* exchange.request(ThreadId.make("one"), "question").pipe(Effect.forkChild);
    const a = yield* Queue.take(sent);
    const second = yield* exchange.request(ThreadId.make("two"), "other").pipe(Effect.forkChild);
    const b = yield* Queue.take(sent);
    assert.notEqual(a, b);
    for (const invalid of [
      answer("one"),
      { ...answer(a), agent: "other" },
      { ...answer(a), done: false },
      { ...answer(a), extra: true },
      { ...answer(a), text: " " },
    ])
      assert.isFalse(exchange.accept(invalid));
    assert.isTrue(exchange.accept(answer(b)));
    assert.isFalse(exchange.accept(answer(b)));
    assert.isTrue(exchange.accept({ ...answer(a), text: "27" }));
    assert.equal(yield* Fiber.join(first), "27");
    assert.equal(yield* Fiber.join(second), "42");
  }),
);

it.effect("expires the reply on cancellation, delivery failure and timeout without resending", () =>
  Effect.gen(function* () {
    const sent = yield* Queue.unbounded<string>();
    const exchange = makeExchange((_id, ticket, text) =>
      Queue.offer(sent, ticket).pipe(
        Effect.andThen(text === "fail" ? Effect.fail("failed") : Effect.void),
      ),
    );
    for (const mode of ["stop", "fail", "timeout"]) {
      const fiber = yield* exchange.request(ThreadId.make("thread"), mode).pipe(Effect.forkChild);
      const ticket = yield* Queue.take(sent);
      if (mode === "stop") yield* Fiber.interrupt(fiber);
      if (mode === "timeout") yield* TestClock.adjust("15 minutes");
      yield* Fiber.await(fiber);
      assert.isFalse(exchange.accept(answer(ticket)));
    }
    assert.equal(yield* Queue.size(sent), 0);
  }),
);

it.effect("holds the browser page until the reply and releases it on interruption", () =>
  Effect.gen(function* () {
    const sent = yield* Queue.unbounded<string>();
    const closed: string[] = [];
    const exchange = makeExchange((_id, ticket) =>
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          closed.push(ticket);
        }),
      ).pipe(Effect.andThen(Queue.offer(sent, ticket)), Effect.asVoid),
    );
    const first = yield* exchange.request(ThreadId.make("thread"), "first").pipe(Effect.forkChild);
    const ticket = yield* Queue.take(sent);
    assert.deepEqual(closed, []);
    assert.isTrue(exchange.accept(answer(ticket)));
    yield* Fiber.join(first);
    assert.deepEqual(closed, [ticket]);
    const second = yield* exchange.request(ThreadId.make("thread"), "next").pipe(Effect.forkChild);
    const other = yield* Queue.take(sent);
    yield* Fiber.interrupt(second);
    assert.deepEqual(closed, [ticket, other]);
  }),
);

it.effect("emits a delivery confirmation and one delay notice without repeating dispatch", () =>
  Effect.gen(function* () {
    const sent = yield* Queue.unbounded<string>();
    const notices = yield* Queue.unbounded<string>();
    const exchange = makeExchange((_id, ticket) => Queue.offer(sent, ticket).pipe(Effect.asVoid));
    const id = ThreadId.make("test-notices");
    const reply = yield* exchange
      .request(id, "private", [], undefined, id, (message) =>
        Queue.offer(notices, message).pipe(Effect.asVoid),
      )
      .pipe(Effect.forkChild);
    const ticket = yield* Queue.take(sent);
    assert.match(yield* Queue.take(notices), /Sent to Muse/);
    yield* TestClock.adjust("91 seconds");
    assert.match(yield* Queue.take(notices), /Still waiting/);
    yield* TestClock.adjust("3 minutes");
    assert.equal(yield* Queue.size(notices), 0);
    assert.equal(yield* Queue.size(sent), 0);
    assert.isTrue(exchange.accept(answer(ticket)));
    assert.equal(yield* Fiber.join(reply), "42");
  }),
);

it.effect("forwards direct approval callbacks from MusePersonal.request to the sender", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const sent = yield* Queue.unbounded<string>();
    const exchange = makeExchange(
      (_id, ticket, _text, _attachments, _authorize, _attId, callbacks) =>
        Effect.gen(function* () {
          yield* Queue.offer(sent, ticket);
          if (callbacks?.requestApproval) {
            const handle = yield* callbacks.requestApproval({
              action: "Send email",
              reason: "Confirm sending to jane@acme.com",
            });
            const result = yield* handle.decision;
            seen.push(result.decision);
          }
        }),
    );
    const id = ThreadId.make("test-approval");
    const reply = yield* exchange
      .request(id, "Send the email", [], undefined, id, undefined, () =>
        Effect.succeed({
          requestId: "req:1" as never,
          decision: Effect.succeed({ decision: "accept" as const }),
          cancel: Effect.void,
        }),
      )
      .pipe(Effect.forkChild);
    const ticket = yield* Queue.take(sent);
    assert.isTrue(exchange.accept(answer(ticket)));
    assert.equal(yield* Fiber.join(reply), "42");
    assert.deepEqual(seen, ["accept"]);
  }),
);
