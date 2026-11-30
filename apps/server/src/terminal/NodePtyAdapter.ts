import * as NodeModule from "node:module";
import * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

export class NodePtyModuleLoadError extends Schema.TaggedError<NodePtyModuleLoadError>()(
  "NodePtyModuleLoadError",
  {
    platform: Schema.String,
    architecture: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load node-pty for ${this.platform}-${this.architecture}.`;
  }
}

class NodePtyCancelError extends Schema.TaggedError<NodePtyCancelError>()("NodePtyCancelError", {
  terminalPid: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to cancel Windows terminal startup for ${this.terminalPid}.`;
  }
}

type NodePtyModuleLoader = () => Promise<typeof import("node-pty")>;

// node-pty's native addon stays external; single-executables need require to resolve disk modules and spawn helpers.
const requireForNodePty = NodeModule.createRequire(import.meta.url);

const loadNodePty: NodePtyModuleLoader = () =>
  Promise.resolve().then(() => requireForNodePty("node-pty") as typeof import("node-pty"));

export const NodePtyModuleLoaderRef = Context.Reference<NodePtyModuleLoader>(
  "server/terminal/NodePtyModuleLoader",
  { defaultValue: () => loadNodePty },
);

let didEnsureSpawnHelperExecutable = false;

const resolveNodePtySpawnHelperPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
  const packageDir = path.dirname(packageJsonPath);
  const candidates = [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "build", "Debug", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${platform}-${architecture}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}).pipe(Effect.orElseSucceed(() => null));

const ensureNodePtySpawnHelperExecutable = Effect.fn(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return;
  if (didEnsureSpawnHelperExecutable) return;

  const helperPath = yield* resolveNodePtySpawnHelperPath;
  if (helperPath && (yield* fs.exists(helperPath))) {
    yield* fs.chmod(helperPath, 0o755).pipe(Effect.orElseSucceed(() => undefined));
  }
  // Set only after the repair finishes, so a check cut off by the spawn deadline runs again.
  didEnsureSpawnHelperExecutable = true;
});

// node-pty has no public readiness event; ready_datapipe sets pid before our listener.
// Deferred pipe creation: https://github.com/microsoft/node-pty/pull/885
const waitForWindowsPid = (
  process: NodePtyProcess,
  output: unknown,
  sockets: readonly NodeNet.Socket[],
  shell: string,
) =>
  Effect.callback<void, PtyAdapter.PtySpawnError>((resume) => {
    const hasPid = () => Number.isInteger(process.pid) && process.pid > 0;
    const failure = (cause: unknown) =>
      Effect.fail(new PtyAdapter.PtySpawnError({ adapter: "node-pty", shell, cause }));

    if (hasPid()) {
      resume(Effect.void);
      return;
    }

    if (!(output instanceof NodeNet.Socket)) {
      resume(failure(new Error("Windows PTY readiness socket is unavailable.")));
      return;
    }

    const onReady = () => {
      cleanup();
      resume(
        hasPid()
          ? Effect.void
          : failure(new Error("Windows PTY became ready without a valid PID.")),
      );
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(failure(cause));
    };
    const onClose = () => onError(new Error("Windows PTY closed before its PID was available."));
    let stopExit = () => {};
    const cleanup = () => {
      output.off("ready_datapipe", onReady);
      for (const socket of sockets) socket.off("error", onError);
      output.off("close", onClose);
      stopExit();
    };
    output.once("ready_datapipe", onReady);
    for (const socket of sockets) socket.once("error", onError);
    output.once("close", onClose);
    stopExit = process.onExit(({ exitCode }) =>
      onError(
        new Error(`Windows PTY exited before its PID was available (exit code ${exitCode}).`),
      ),
    );
    return Effect.sync(cleanup);
  });

// The private agent cancels pending connections before a child exists; public kill waits for first output.
// The agent may leave pipes open, so close them even if kill throws.
const killStartingWindowsPty = (
  process: import("node-pty").IPty,
  agent: unknown,
  sockets: readonly NodeNet.Socket[],
) =>
  Effect.try({
    try: () => {
      try {
        if (
          typeof agent === "object" &&
          agent !== null &&
          "kill" in agent &&
          typeof agent.kill === "function"
        ) {
          agent.kill();
        } else {
          process.kill();
        }
      } finally {
        for (const socket of sockets) socket.destroy();
      }
    },
    catch: (cause) => new NodePtyCancelError({ terminalPid: process.pid, cause }),
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to cancel Windows terminal startup", {
        terminalPid: process.pid,
        cause: error,
      }),
    ),
  );

const MAX_PENDING_STARTUP_SEQUENCE = 256;
const LEADING_STARTUP_SEQUENCE =
  /^(?:\u001b\[[\x20-\x3f]*[\x40-\x7e]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\))/;
const INCOMPLETE_STARTUP_SEQUENCE = /^\u001b(?:\[[\x20-\x3f]*|\][^\u0007\u001b]*\u001b?)?$/;

const isAlternateScreenEnter = (sequence: string) =>
  sequence.startsWith("\u001b[?") &&
  sequence.endsWith("h") &&
  sequence
    .slice(3, -1)
    .split(";")
    .some((part) => {
      const mode = Number(part);
      return mode === 47 || mode === 1047 || mode === 1049;
    });

// ConPTY initializes every new PTY with CSI 2 J, which erases active viewport rows in place
// instead of scrolling them into scrollback, wiping the tail of restored session history.
// Rewriting that initial erase to CSI 22 J preserves active rows in scrollback on Ghostty
// while remaining a no-op on an empty screen.
function createWindowsInitialClearRewriter() {
  let done = false;
  let pending = "";

  const push = (chunk: string): string => {
    if (done) return chunk;
    const input = pending + chunk;
    pending = "";
    let index = 0;

    while (index < input.length) {
      const rest = input.slice(index);
      const match = LEADING_STARTUP_SEQUENCE.exec(rest);
      if (match) {
        const sequence = match[0];
        if (sequence === "\u001b[2J") {
          done = true;
          return `${input.slice(0, index)}\u001b[22J${input.slice(index + sequence.length)}`;
        }
        if (isAlternateScreenEnter(sequence)) {
          done = true;
          return input;
        }
        index += sequence.length;
        continue;
      }
      if (rest.length <= MAX_PENDING_STARTUP_SEQUENCE && INCOMPLETE_STARTUP_SEQUENCE.test(rest)) {
        pending = rest;
        return input.slice(0, index);
      }
      done = true;
      return input;
    }

    return input;
  };

  const flush = (): string => {
    done = true;
    const remainder = pending;
    pending = "";
    return remainder;
  };

  return { push, flush };
}

class NodePtyProcess implements PtyAdapter.PtyProcess {
  private readonly process: import("node-pty").IPty;
  private readonly platform: NodeJS.Platform;
  private exitEvent: PtyAdapter.PtyExitEvent | undefined;
  private readonly dataFlushers = new Set<() => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  private readonly exitSubscription: import("node-pty").IDisposable;

  constructor(process: import("node-pty").IPty, platform: NodeJS.Platform) {
    this.process = process;
    this.platform = platform;
    this.exitSubscription = process.onExit((event) => {
      if (this.exitEvent) return;
      this.exitEvent = { exitCode: event.exitCode, signal: event.signal ?? null };
      this.exitSubscription.dispose();
      for (const flush of this.dataFlushers) flush();
      this.dataFlushers.clear();
      for (const listener of this.exitListeners) listener(this.exitEvent);
      this.exitListeners.clear();
    });
  }

  get pid(): number {
    return this.process.pid;
  }

  write(data: string | Buffer): void {
    this.process.write(data);
  }

  resize(cols: number, rows: number): void {
    this.process.resize(cols, rows);
  }

  kill(signal?: string): void {
    // node-pty terminates the Windows process tree without a POSIX signal.
    this.process.kill(this.platform === "win32" ? undefined : signal);
  }

  onData(callback: (data: string) => void): () => void {
    if (this.platform !== "win32") {
      const disposable = this.process.onData(callback);
      return () => {
        disposable.dispose();
      };
    }

    const rewriter = createWindowsInitialClearRewriter();
    const flush = () => {
      const tail = rewriter.flush();
      if (tail.length > 0) callback(tail);
    };
    this.dataFlushers.add(flush);
    const disposable = this.process.onData((data) => {
      const rewritten = rewriter.push(data);
      if (rewritten.length > 0) callback(rewritten);
    });
    return () => {
      this.dataFlushers.delete(flush);
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.exitEvent) {
      callback(this.exitEvent);
      return () => {};
    }
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  disposeExitSubscription(): void {
    this.exitSubscription.dispose();
    this.dataFlushers.clear();
    this.exitListeners.clear();
  }
}

const make = Effect.fn("NodePtyAdapter.make")(function* () {
  const loadNodePtyModule = yield* NodePtyModuleLoaderRef;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const nodePty = yield* Effect.tryPromise({
    try: loadNodePtyModule,
    catch: (cause) =>
      new NodePtyModuleLoadError({
        platform,
        architecture,
        cause,
      }),
  }).pipe(Effect.orDie);

  const ensureSpawnHelperExecutable = ensureNodePtySpawnHelperExecutable().pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, architecture),
    Effect.orElseSucceed(() => undefined),
    // Terminal startup runs uninterruptibly; a stalled helper check must not hold its locks.
    Effect.interruptible,
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.void }),
  );

  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("NodePtyAdapter.spawn")(function* (input) {
      yield* ensureSpawnHelperExecutable;
      // ConPTY ignores node-pty's name option for TERM; set it explicitly to avoid missing/16-color values.
      const env =
        platform === "win32" && input.env["TERM"] === undefined
          ? { ...input.env, TERM: "xterm-256color" }
          : input.env;
      const ptyProcess = yield* Effect.try({
        try: () => {
          const nativeProcess = nodePty.spawn(input.shell, input.args ?? [], {
            cwd: input.cwd,
            cols: input.cols,
            rows: input.rows,
            env,
            name: "xterm-256color",
          });
          return { nativeProcess, process: new NodePtyProcess(nativeProcess, platform) };
        },
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({
            adapter: "node-pty",
            shell: input.shell,
            cause,
          }),
      });
      if (platform === "win32") {
        const { nativeProcess, process } = ptyProcess;
        const agent = "_agent" in nativeProcess ? nativeProcess._agent : undefined;
        const output = "_socket" in nativeProcess ? nativeProcess._socket : undefined;
        const sockets = [
          output,
          typeof agent === "object" && agent !== null && "inSocket" in agent
            ? agent.inSocket
            : undefined,
        ].filter((socket) => socket instanceof NodeNet.Socket);
        // A failing wait removes its readiness listener before teardown. Keep both pipes
        // covered across that handoff and for any queued errors after destroy().
        const ignorePipeError = () => {};
        for (const socket of sockets) socket.on("error", ignorePipeError);

        yield* waitForWindowsPid(process, output, sockets, input.shell).pipe(
          // Terminal startup runs uninterruptibly under its thread lock; a stalled pipe must not hold it.
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: "5 seconds",
            orElse: () =>
              Effect.fail(
                new PtyAdapter.PtySpawnError({
                  adapter: "node-pty",
                  shell: input.shell,
                  cause: new Error("Windows PTY timed out waiting for its PID."),
                }),
              ),
          }),
          Effect.onExit((exit) =>
            exit._tag === "Success"
              ? Effect.sync(() => {
                  for (const socket of sockets) socket.off("error", ignorePipeError);
                })
              : Effect.sync(() => process.disposeExitSubscription()).pipe(
                  Effect.andThen(killStartingWindowsPty(nativeProcess, agent, sockets)),
                ),
          ),
        );
      }
      return ptyProcess.process;
    }),
  });
});

export const layer = Layer.effect(PtyAdapter.PtyAdapter, make());
