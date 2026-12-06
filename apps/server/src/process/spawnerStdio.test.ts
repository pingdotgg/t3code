// @effect-diagnostics nodeBuiltinImport:off - the piped stdio is real unix sockets, the kind the launcher helper hands the server.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

const MORE_THAN_THE_STREAM_BUFFERS_BYTES = 1_000_000;
const NO_SUCH_PID = 2_147_483_647;

const fakeCommand = ChildProcess.make("fake", [], {
  additionalFds: { fd3: { type: "input" } },
});

const closed = (socket: NodeNet.Socket) =>
  new Promise<void>((resolve) => socket.once("close", () => resolve()));

const socketPair = (socketPath: string) =>
  Effect.gen(function* () {
    const listener = yield* Effect.acquireRelease(
      Effect.sync(() => NodeNet.createServer().listen(socketPath)),
      (server) => Effect.sync(() => server.close()),
    );
    const accepted = NodeEvents.EventEmitter.once(listener, "connection") as Promise<
      [NodeNet.Socket]
    >;
    const writer = NodeNet.connect(socketPath);
    const [server] = yield* Effect.promise(() => accepted);
    for (const socket of [server, writer]) socket.on("error", () => {});
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        server.destroy();
        writer.destroy();
      }),
    );
    return { server, writer };
  });

const runningCommand = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  const output = yield* socketPair(path.join(directory, "stdout"));
  const input = yield* socketPair(path.join(directory, "fd3"));
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    pid: NO_SUCH_PID,
    lost: false,
    exitCode: null,
    signalCode: null,
    stdin: null,
    stdout: output.server,
    stderr: null,
    stdio: [null, output.server, null, input.server],
    kill: () => true,
    ref: () => {},
    unref: () => {},
  });
  const context = yield* Layer.build(
    NodeChildProcessSpawner.layerWithSpawn(() => {
      process.nextTick(() => child.emit("spawn"));
      return child;
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  return {
    stdout: output.server,
    stdoutWriter: output.writer,
    input: input.server,
    spawner: Context.get(context, ChildProcessSpawner.ChildProcessSpawner),
    exit: (writerEnds: boolean) => {
      const bytes = Buffer.alloc(MORE_THAN_THE_STREAM_BUFFERS_BYTES);
      if (writerEnds) output.writer.end(bytes);
      else output.writer.write(bytes);
      child.emit("exit", 0, null);
    },
    lose: () => {
      child.lost = true;
      child.emit("lost", new Error("The proxy process exited"));
    },
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("spawner stdio", () => {
  it.live("closes the stdout of a command whose output nobody read", () =>
    Effect.gen(function* () {
      const running = yield* runningCommand;
      const stdoutClosed = closed(running.stdout);
      yield* Effect.gen(function* () {
        const handle = yield* running.spawner.spawn(fakeCommand);
        running.exit(true);
        yield* handle.exitCode;
      }).pipe(Effect.scoped);
      yield* Effect.promise(() => stdoutClosed);
      expect(running.stdout.destroyed).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "closes the stdout at once when a descendant keeps writing after the command exited",
    () =>
      Effect.gen(function* () {
        const running = yield* runningCommand;
        const writerClosed = closed(running.stdoutWriter);
        yield* Effect.gen(function* () {
          const handle = yield* running.spawner.spawn(fakeCommand);
          running.exit(false);
          yield* handle.exitCode;
        }).pipe(Effect.scoped);
        expect(running.stdout.destroyed).toBe(true);
        expect(running.input.destroyed).toBe(false);
        yield* Effect.promise(() => writerClosed);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("leaves the stdout of a command whose exit status was lost", () =>
    Effect.gen(function* () {
      const running = yield* runningCommand;
      yield* Effect.gen(function* () {
        const handle = yield* running.spawner.spawn(fakeCommand);
        running.lose();
        yield* Effect.ignore(handle.exitCode);
      }).pipe(Effect.scoped);
      expect(running.stdout.destroyed).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("still delivers all of a command's output when it is read after the command exited", () =>
    Effect.gen(function* () {
      const running = yield* runningCommand;
      const output = yield* Effect.gen(function* () {
        const handle = yield* running.spawner.spawn(fakeCommand);
        running.exit(true);
        yield* handle.exitCode;
        return yield* Stream.runFold(
          handle.stdout,
          () => 0,
          (bytes, chunk) => bytes + chunk.length,
        );
      }).pipe(Effect.scoped);
      expect(output).toBe(MORE_THAN_THE_STREAM_BUFFERS_BYTES);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
