// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- IPC and timer callbacks implement the spawner boundary, as in the native spawner.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";
import type {
  LauncherEvent,
  LauncherRequest,
  LauncherSpawnRequest,
} from "./processLauncherWorker.ts";

// A launcher that misses either is treated as hung; neither happens to a healthy one.
const READY_TIMEOUT = "10 seconds";
const SPAWN_REPLY_TIMEOUT = "10 seconds";

/**
 * Exposes the active Linux process-launcher helper PID so callers such as port discovery can
 * recognize direct children spawned through the helper instead of directly from the server.
 */
export class ProcessLauncher extends Context.Reference<{
  readonly currentPid: Effect.Effect<number | undefined>;
  readonly pids: Effect.Effect<ReadonlySet<number>>;
}>("t3/process/ProcessLauncher", {
  defaultValue: () => ({ currentPid: Effect.undefined, pids: Effect.succeed(new Set<number>()) }),
}) {}

/** A child of the launcher, presented to the native spawner as a Node ChildProcess. */
class HostedChild
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: NodeStream.Writable | null = null;
  stdout: NodeStream.Readable | null = null;
  stderr: NodeStream.Readable | null = null;
  readonly stdio: Array<NodeStream.Readable | NodeStream.Writable | null | undefined> = [];
  referenced = true;
  lost = false;
  /** Its pipes are handed over and the native spawner owns it. */
  started = false;
  /** No longer awaited: its spawn failed, timed out or it exited. */
  settled = false;
  readonly launcher: Launcher;
  readonly detached: boolean;
  /** The fds requested as pipes, each of which must arrive before the child counts as started. */
  readonly pipes: ReadonlyArray<number>;

  constructor(launcher: Launcher, options: NodeChildProcess.SpawnOptions) {
    super();
    this.launcher = launcher;
    this.detached = options.detached === true;
    this.pipes = stdioModes(options.stdio).flatMap((mode, fd) => (isPipe(mode) ? [fd] : []));
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.pid === undefined || this.settled) return false;
    try {
      process.kill(this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  ref(): void {
    this.referenced = true;
    syncRef(this.launcher);
  }

  unref(): void {
    this.referenced = false;
    syncRef(this.launcher);
  }

  fail(error: Error): void {
    this.settled = true;
    this.emit("error", error);
  }

  lose(error: Error): void {
    this.lost = true;
    this.settled = true;
    this.pid = undefined;
    for (const stream of this.stdio) stream?.destroy();
    this.emit("lost", error);
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.settled = true;
    this.exitCode = code;
    this.signalCode = signal;
    // Node destroys stdin at exit and drains output nobody reads, so pipes never hold a child.
    this.stdin?.destroy();
    this.emit("exit", code, signal);
    process.nextTick(() => {
      for (const stream of [this.stdout, this.stderr]) {
        if (
          stream &&
          stream.listenerCount("data") === 0 &&
          stream.listenerCount("readable") === 0
        ) {
          stream.resume();
        }
      }
    });
  }
}

const stdioModes = (stdio: NodeChildProcess.SpawnOptions["stdio"]) =>
  typeof stdio === "string" || stdio === undefined ? Array<typeof stdio>(3).fill(stdio) : stdio;

const isPipe = (mode: unknown) =>
  mode === undefined || mode === null || mode === "pipe" || mode === "overlapped";

// The launcher's own stdin and stdout are /dev/null, so only pipes and "ignore" mean the same there.
const isHostable = (stdio: NodeChildProcess.SpawnOptions["stdio"]) =>
  stdioModes(stdio).every((mode) => isPipe(mode) || mode === "ignore");

interface Launcher {
  readonly worker: NodeChildProcess.ChildProcess;
  readonly children: Map<number, HostedChild>;
  /** Timed-out requests whose PID may still arrive, with their process group ownership. */
  readonly abandoned: Map<number, boolean>;
  readonly ready: Deferred.Deferred<boolean>;
  readonly exited: Deferred.Deferred<void>;
  closed: boolean;
  retirementTimer?: NodeJS.Timeout;
  /** Counts messages from the launcher, so a slow server is not mistaken for a hung launcher. */
  heard: number;
}

const syncRef = (launcher: Launcher) => {
  if ([...launcher.children.values()].some((child) => child.referenced)) {
    launcher.worker.channel?.ref();
  } else {
    launcher.worker.channel?.unref();
  }
};

const killChild = (pid: number, detached: boolean) => {
  try {
    process.kill(detached ? -pid : pid, "SIGKILL");
  } catch {
    // The child is already gone.
  }
};

const launcherArguments = Effect.fn("ProcessLauncher.launcherArguments")(function* () {
  // A single executable has no sibling script, so it hosts the launcher as a hidden subcommand.
  if (yield* HostProcess.IsExecutable) return ["__process-launcher"];
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  return [
    ...(fromSource ? ["--experimental-strip-types"] : []),
    yield* path
      .fromFileUrl(
        new URL(fromSource ? "../process-launcher.ts" : "./process-launcher.mjs", import.meta.url),
      )
      .pipe(Effect.orDie),
  ];
});

// On Linux, libuv forks the whole server for every spawn and blocks the event loop while the
// kernel copies its page tables, so commands are launched by a small long-lived helper instead.
// The helper passes each child's pipes back, so the native spawner keeps all of its semantics.
export const make = Effect.fn("ProcessLauncher.make")(function* (
  replyTimeout: Duration.Input = SPAWN_REPLY_TIMEOUT,
) {
  const fallback = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* HostProcess.Platform) !== "linux") {
    return Context.make(ChildProcessSpawner.ChildProcessSpawner, fallback).pipe(
      Context.add(ProcessLauncher, ProcessLauncher.defaultValue()),
    );
  }

  const executablePath = yield* HostProcess.ExecutablePath;
  const args = yield* launcherArguments();
  const replyTimeoutMillis = Duration.toMillis(replyTimeout);
  const launchers = new Set<Launcher>();
  let current: Launcher | undefined;
  // A launcher that never starts will not start next time either; stop forking for it.
  let unavailable = false;
  let warned = false;
  let shutDown = false;
  let nextId = 0;

  const close = (launcher: Launcher, hung = false) => {
    if (launcher.closed) return false;
    launcher.closed = true;
    clearTimeout(launcher.retirementTimer);
    launchers.delete(launcher);
    if (current === launcher) current = undefined;
    const ready = Deferred.isDoneUnsafe(launcher.ready);
    if (!ready) unavailable = true;
    Deferred.doneUnsafe(launcher.ready, Exit.succeed(false));
    const error = new Error(
      hung ? "The process launcher did not respond." : "The process launcher exited.",
    );
    const retain: number[] = [];
    for (const [id, child] of launcher.children) {
      if (child.settled) continue;
      if (shutDown && child.started && !child.referenced) {
        retain.push(id);
        child.lose(error);
        continue;
      }
      if (child.pid !== undefined) killChild(child.pid, child.detached);
      if (child.started) {
        child.exit(null, "SIGKILL");
      } else {
        for (const stream of child.stdio) stream?.destroy();
        child.fail(error);
      }
    }
    launcher.children.clear();
    launcher.abandoned.clear();
    if (launcher.worker.connected) {
      if (retain.length > 0) {
        launcher.worker.send({ type: "shutdown", retain } satisfies LauncherRequest, (error) => {
          if (error) launcher.worker.kill("SIGKILL");
        });
        return true;
      }
      launcher.worker.disconnect();
    }
    // A hung launcher may never notice the disconnect.
    if (hung || !ready) launcher.worker.kill("SIGKILL");
    return false;
  };

  const closeWhenDrained = (launcher: Launcher) => {
    if (launcher.closed || launcher === current || launcher.children.size > 0) return;
    if (launcher.abandoned.size === 0) {
      close(launcher);
    } else {
      launcher.retirementTimer ??= setTimeout(
        () => close(launcher, true),
        replyTimeoutMillis,
      ).unref();
    }
  };

  const abandon = (launcher: Launcher, id: number, child: HostedChild) => {
    if (current === launcher) current = undefined;
    launcher.children.delete(id);
    if (child.pid === undefined) launcher.abandoned.set(id, child.detached);
    else killChild(child.pid, child.detached);
    for (const stream of child.stdio) stream?.destroy();
    child.fail(
      Object.assign(new Error("The process launcher did not respond."), { code: "ETIMEDOUT" }),
    );
    syncRef(launcher);
    closeWhenDrained(launcher);
  };

  const onEvent = (
    launcher: Launcher,
    event: LauncherEvent,
    socket: NodeNet.Socket | undefined,
  ) => {
    launcher.heard++;
    if (event.type === "ready") {
      Deferred.doneUnsafe(launcher.ready, Exit.succeed(true));
      return;
    }
    const child = launcher.children.get(event.id);
    if (child === undefined) {
      socket?.destroy();
      const detached = launcher.abandoned.get(event.id);
      if (detached !== undefined && (event.type === "pid" || event.type === "error")) {
        launcher.abandoned.delete(event.id);
        if (event.type === "pid") killChild(event.pid, detached);
        closeWhenDrained(launcher);
      }
      return;
    }
    switch (event.type) {
      case "stdio":
        if (child.settled) socket?.destroy();
        else if (socket) {
          child.stdio[event.fd] = socket;
          if (event.fd === 0) {
            // Unlike Node's own stdin pipe this socket also reads, and an unread write resets it.
            socket.on("error", () => {});
            child.stdin = socket;
          } else if (event.fd === 1) child.stdout = socket;
          else if (event.fd === 2) child.stderr = socket;
        }
        break;
      case "pid":
        child.pid = event.pid;
        break;
      case "spawn":
        // A lost handle would otherwise read as a command that printed nothing.
        if (child.pipes.some((fd) => child.stdio[fd] == null)) {
          if (child.pid !== undefined) killChild(child.pid, child.detached);
          for (const stream of child.stdio) stream?.destroy();
          child.fail(new Error("The process launcher did not hand over the command's pipes."));
          break;
        }
        child.started = true;
        child.emit("spawn");
        break;
      case "exit":
        launcher.children.delete(event.id);
        syncRef(launcher);
        if (!child.settled) child.exit(event.code, event.signal);
        closeWhenDrained(launcher);
        break;
      case "error":
        if (child.pid !== undefined || child.settled) break;
        launcher.children.delete(event.id);
        syncRef(launcher);
        child.fail(Object.assign(new Error(event.error.message), event.error));
        closeWhenDrained(launcher);
        break;
    }
  };

  const launch = (): Launcher | undefined => {
    if (unavailable || shutDown) return undefined;
    if (current !== undefined) return current;
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    delete env.NODE_OPTIONS;
    // `node --watch` children would report their imports over the launcher's IPC channel.
    delete env.WATCH_REPORT_DEPENDENCIES;
    let worker: NodeChildProcess.ChildProcess;
    try {
      worker = NodeChildProcess.spawn(executablePath, args, {
        cwd: "/",
        env,
        // Inheriting stderr lets libuv put the server's copy of the same fd into blocking mode.
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch {
      // Node throws some errnos, such as ENOMEM, instead of emitting "error".
      unavailable = true;
      return undefined;
    }
    const launcher: Launcher = {
      worker,
      children: new Map(),
      abandoned: new Map(),
      ready: Deferred.makeUnsafe(),
      exited: Deferred.makeUnsafe(),
      closed: false,
      heard: 0,
    };
    worker.unref();
    worker.channel?.unref();
    worker.on("message", (event: LauncherEvent, socket: NodeNet.Socket | undefined) =>
      onEvent(launcher, event, socket),
    );
    worker.on("error", () => close(launcher));
    worker.once("disconnect", () => close(launcher));
    worker.once("exit", () => {
      close(launcher);
      Deferred.doneUnsafe(launcher.exited, Exit.void);
    });
    launchers.add(launcher);
    current = launcher;
    return launcher;
  };

  const spawnProcess = (
    command: string,
    commandArgs: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ): NodeChildProcessSpawner.SpawnedChildProcess => {
    const launcher = current;
    // Lost or replaced between the readiness check and the spawn; rare enough to fork for.
    if (
      launcher === undefined ||
      launcher.closed ||
      !Deferred.isDoneUnsafe(launcher.ready) ||
      !isHostable(options.stdio)
    ) {
      return NodeChildProcess.spawn(command, [...commandArgs], options);
    }
    const id = ++nextId;
    const child = new HostedChild(launcher, options);
    launcher.children.set(id, child);
    syncRef(launcher);
    const request: LauncherSpawnRequest = {
      type: "spawn",
      id,
      command,
      args: commandArgs,
      // The launcher runs in `/` with its own environment; children inherit the server's.
      options: { ...options, cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env },
    };
    launcher.worker.send(request, (error) => {
      if (error) close(launcher);
    });
    // The native spawner waits for the reply uninterruptibly, so a hung launcher must not hold it.
    // Hung means silent for a whole window; replies queued behind a busy server count once read.
    const watch = (heard: number) =>
      setTimeout(
        () =>
          setImmediate(() => {
            if (child.started || child.settled) return;
            if (launcher.heard === heard) abandon(launcher, id, child);
            else watch(launcher.heard);
          }),
        replyTimeoutMillis,
      ).unref();
    watch(launcher.heard);
    return child;
  };

  // The trampoline keeps a hung cwd or PATH entry from stalling the launcher, and with it every command.
  // Fresh: the server has already built this layer around the forking spawner.
  const hosted = Context.get(
    yield* Layer.build(
      Layer.fresh(NonBlockingSpawner.layer).pipe(
        Layer.provide(NodeChildProcessSpawner.layerWithSpawn(spawnProcess)),
      ),
    ),
    ChildProcessSpawner.ChildProcessSpawner,
  );

  const warnUnavailable = Effect.suspend(() => {
    if (!unavailable || warned || shutDown) return Effect.void;
    warned = true;
    return Effect.logWarning("The process launcher did not start; commands fork the server.");
  });

  const isReady = Effect.suspend(() => {
    const launcher = launch();
    if (launcher === undefined) return Effect.as(warnUnavailable, false);
    return Deferred.await(launcher.ready).pipe(
      Effect.timeoutOption(READY_TIMEOUT),
      Effect.map(Option.getOrElse(() => false)),
      Effect.tap((ready) => {
        if (ready) return Effect.void;
        close(launcher);
        return warnUnavailable;
      }),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      shutDown = true;
      const active = current;
      const closing = [...launchers].filter((launcher) => close(launcher) || launcher !== active);
      yield* Effect.forEach(
        closing,
        (launcher) =>
          Deferred.await(launcher.exited).pipe(
            Effect.timeoutOption(replyTimeout),
            Effect.tap((exited) =>
              Effect.sync(() => {
                if (Option.isNone(exited)) launcher.worker.kill("SIGKILL");
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }),
  );
  // Start while the server is still small; the launcher's own fork is the last full-size one.
  launch();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.flatMap(isReady, (ready) => (ready ? hosted : fallback).spawn(command)),
  );
  return Context.make(ChildProcessSpawner.ChildProcessSpawner, spawner).pipe(
    Context.add(ProcessLauncher, {
      currentPid: Effect.sync(() => current?.worker.pid),
      pids: Effect.sync(() => new Set([...launchers].flatMap(({ worker }) => worker.pid ?? []))),
    }),
  );
});

/** Replaces the ChildProcessSpawner in context, which stays the fallback when the launcher cannot start. */
export const layer = Layer.effectContext(make());

/** The server's one spawner: memoized, so every build site shares a single launcher. */
export const layerServer = layer.pipe(Layer.provide(NonBlockingSpawner.layer));
