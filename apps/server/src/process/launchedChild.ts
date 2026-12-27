// oxlint-disable effecttsgo/node-builtin-import -- the Claude SDK's spawn hook takes a ChildProcess-shaped object.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import { exitSignalFromCause } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

export interface LaunchOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly detached?: boolean | undefined;
  /** One entry per fd; piped fds past 2 are written by the caller. */
  readonly stdio: ReadonlyArray<"pipe" | "ignore">;
}

export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: LaunchOptions,
) => NodeChildProcess.ChildProcess | LaunchedChild;

/** Unlike the launcher, it can also pass one of this process's own fds on. */
export const spawnNative = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<LaunchOptions, "stdio"> & {
    readonly stdio: ReadonlyArray<"pipe" | "ignore" | number>;
  },
): NodeChildProcess.ChildProcess =>
  NodeChildProcess.spawn(command, args, { ...options, stdio: [...options.stdio] });

/** A ChildProcess whose streams exist at once and connect when the command starts. */
class LaunchedChild extends NodeEvents.EventEmitter {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdio: ReadonlyArray<NodeStream.PassThrough | null>;
  pendingSignal: NodeJS.Signals | undefined;
  /** Abandons a launch whose path checks still wait; one past them completes and gets the signal. */
  cancelLaunch: () => void = () => {};

  constructor(stdio: LaunchOptions["stdio"]) {
    super();
    this.stdio = stdio.map((mode) => (mode === "pipe" ? new NodeStream.PassThrough() : null));
  }

  get stdin() {
    return this.stdio[0] ?? null;
  }

  get stdout() {
    return this.stdio[1] ?? null;
  }

  get stderr() {
    return this.stdio[2] ?? null;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.killed = true;
    if (this.pid === undefined) {
      this.pendingSignal = signal;
      this.cancelLaunch();
      return true;
    }
    try {
      process.kill(this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

// Output is always read, as a ChildProcess pipe would be; a destroyed reader discards it.
const write = (target: NodeStream.PassThrough, chunk: Uint8Array) =>
  Effect.callback<void>((resume) => {
    if (target.destroyed || target.write(chunk)) return resume(Effect.void);
    const done = () => {
      target.off("drain", done).off("close", done);
      resume(Effect.void);
    };
    target.on("drain", done).on("close", done);
  });

/**
 * A `child_process.spawn` for callers that must hold the child at once, such as the Claude
 * SDK's spawn hook, that starts the command through `spawner`. On Linux the server's spawner is
 * the process launcher, so the server is never forked. `pid` is set when "spawn" fires.
 */
export const makeLaunch =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]): Spawn =>
  (command, args, options) => {
    const child = new LaunchedChild(options.stdio);
    const { signal } = options;
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    const inputs = child.stdio.flatMap((stream, fd) =>
      stream !== null && fd !== 1 && fd !== 2 ? [[fd, stream] as const] : [],
    );
    const launch = Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          env: options.env,
          detached: options.detached ?? false,
          stdin: options.stdio[0] ?? "ignore",
          stdout: options.stdio[1] ?? "ignore",
          stderr: options.stdio[2] ?? "ignore",
          additionalFds: Object.fromEntries(
            inputs.filter(([fd]) => fd > 2).map(([fd]) => [`fd${fd}`, { type: "input" as const }]),
          ),
        }),
      );
      for (const [fd, stream] of inputs) {
        // Like a closed pipe, a failed input discards what is written after it.
        yield* Stream.run(
          EffectNodeStream.fromReadable({ evaluate: () => stream, onError: () => undefined }),
          fd === 0 ? handle.stdin : handle.getInputFd(fd),
        ).pipe(
          Effect.catch(() => Effect.sync(() => stream.resume())),
          Effect.forkScoped,
        );
      }
      const outputs = yield* Effect.forEach(
        [
          [handle.stdout, child.stdout],
          [handle.stderr, child.stderr],
        ] as const,
        ([output, target]) =>
          target === null
            ? Effect.void
            : Stream.runForEach(output, (chunk) => write(target, chunk)).pipe(
                Effect.ignore,
                Effect.ensuring(Effect.sync(() => target.end())),
              ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.forkScoped);
      child.pid = handle.pid;
      child.emit("spawn");
      if (child.pendingSignal !== undefined) child.kill(child.pendingSignal);
      const [code, exitSignal] = yield* handle.exitCode.pipe(
        Effect.map((code): [number | null, NodeJS.Signals | null] => [code, null]),
        Effect.catch((error) =>
          Effect.succeed<[number | null, NodeJS.Signals | null]>([
            null,
            exitSignalFromCause(error) ?? "SIGKILL",
          ]),
        ),
      );
      signal?.removeEventListener("abort", abort);
      child.exitCode = code;
      child.signalCode = exitSignal;
      // Node destroys a child's stdin on exit; ending each input closes its pipe.
      for (const [, stream] of inputs) stream.end();
      child.emit("exit", code, exitSignal);
      yield* Fiber.await(outputs);
    }).pipe(
      Effect.scoped,
      Effect.catch((error) =>
        Effect.sync(() => {
          signal?.removeEventListener("abort", abort);
          for (const stream of child.stdio) stream?.end();
          child.emit("error", error.cause instanceof Error ? error.cause : error);
        }),
      ),
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          signal?.removeEventListener("abort", abort);
          child.signalCode = child.pendingSignal ?? "SIGTERM";
          for (const stream of child.stdio) stream?.end();
          // kill() can land here synchronously, and a ChildProcess never emits inside it.
          process.nextTick(() => child.emit("exit", null, child.signalCode));
        }),
      ),
    );
    const fiber = Effect.runFork(
      Effect.provideService(launch, NonBlockingSpawner.InterruptiblePathChecks, true),
      { uninterruptible: true },
    );
    child.cancelLaunch = () => fiber.interruptUnsafe();
    if (signal?.aborted) child.kill();
    return child;
  };
