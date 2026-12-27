// oxlint-disable effecttsgo/node-builtin-import -- worker threads and native watches implement the platform watch boundary.
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// For each change in a watched folder, libuv on Windows looks the file up on the watching thread,
// and NTFS holds that lookup while the file is being flushed. The server watches the folders its
// own and Codex's databases live in, so a slow disk would stall every request for whole seconds.

type ToWorker =
  | {
      readonly type: "watch";
      readonly id: number;
      readonly path: string;
      readonly recursive: boolean;
    }
  | { readonly type: "close"; readonly id: number };

type FromWorker =
  | { readonly type: "ready" | "close"; readonly id: number }
  | {
      readonly type: "event";
      readonly id: number;
      readonly event: string;
      readonly filename: string | null;
    }
  | {
      readonly type: "error";
      readonly id: number;
      readonly error: { readonly message: string; readonly code?: string };
    };

// Inline source runs from bundles, asar archives and single-executable builds without module files.
const workerSource = `
const { parentPort } = require("node:worker_threads");
const { watch } = require("node:fs");
const watchers = new Map();
const post = (message) => parentPort.postMessage(message);
const fail = (id, error) => {
  watchers.delete(id);
  post({ type: "error", id, error: { message: String(error && error.message), code: error && error.code } });
};
parentPort.on("message", ({ type, id, path, recursive }) => {
  if (type === "close") {
    watchers.get(id)?.close();
    watchers.delete(id);
    post({ type: "close", id });
    return;
  }
  try {
    const watcher = watch(path, { recursive }, (event, filename) => post({ type: "event", id, event, filename }));
    watcher.on("error", (error) => fail(id, error));
    watchers.set(id, watcher);
    post({ type: "ready", id });
  } catch (error) {
    fail(id, error);
  }
});
`;

type Listener = (event: string, filename: string | null) => void;

class WorkerWatcher extends NodeEvents.EventEmitter {
  /** Resolves once the watch is registered and rejects when it cannot be. */
  readonly ready: Promise<void>;
  readonly setReady: () => void;
  readonly #failReady: (error: Error) => void;
  readonly listener: Listener;
  readonly #close: () => Promise<void>;

  constructor(listener: Listener, close: () => Promise<void>) {
    super();
    const ready = Promise.withResolvers<void>();
    this.ready = ready.promise;
    // The same failure is emitted as "error", so nobody has to wait for `ready` too.
    this.ready.catch(() => {});
    this.setReady = ready.resolve;
    this.#failReady = ready.reject;
    this.listener = listener;
    this.#close = close;
  }

  fail(error: Error): void {
    this.#failReady(error);
    this.emit("error", error);
  }

  /** Resolves once Windows has released the folder, so that it can be deleted. */
  close(): Promise<void> {
    return this.#close();
  }
}

class WatchWorker {
  readonly #worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
  readonly #watchers = new Map<number, WorkerWatcher>();
  readonly #closing = new Map<number, () => void>();
  #nextId = 0;
  dead = false;

  constructor() {
    this.#worker.on("message", (message: FromWorker) => this.#onMessage(message));
    this.#worker.on("error", (error) => this.#fail(error));
    this.#worker.on("exit", (code) => this.#fail(new Error(`Watch worker exited (${code})`)));
    this.#syncRef();
  }

  watch(path: string, recursive: boolean, listener: Listener): WorkerWatcher {
    const id = ++this.#nextId;
    const watcher = new WorkerWatcher(listener, () => this.#close(id));
    this.#watchers.set(id, watcher);
    this.#syncRef();
    this.#post({ type: "watch", id, path, recursive });
    return watcher;
  }

  #close(id: number): Promise<void> {
    const watcher = this.#watchers.get(id);
    if (watcher === undefined) return Promise.resolve();
    this.#watchers.delete(id);
    return new Promise((resolve) => {
      this.#closing.set(id, () => {
        watcher.emit("close");
        resolve();
      });
      this.#post({ type: "close", id });
    });
  }

  #onMessage(message: FromWorker): void {
    if (message.type === "close") {
      const closed = this.#closing.get(message.id);
      this.#closing.delete(message.id);
      this.#syncRef();
      closed?.();
      return;
    }
    const watcher = this.#watchers.get(message.id);
    if (watcher === undefined) return;
    switch (message.type) {
      case "ready":
        watcher.setReady();
        break;
      case "event":
        watcher.listener(message.event, message.filename);
        break;
      case "error":
        this.#watchers.delete(message.id);
        this.#syncRef();
        watcher.fail(Object.assign(new Error(message.error.message), message.error));
        break;
    }
  }

  #fail(error: Error): void {
    if (this.dead) return;
    this.dead = true;
    for (const closed of this.#closing.values()) closed();
    this.#closing.clear();
    const watchers = [...this.#watchers.values()];
    this.#watchers.clear();
    for (const watcher of watchers) watcher.fail(error);
  }

  #post(message: ToWorker): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    this.#worker.postMessage(message);
  }

  #syncRef(): void {
    if (this.#watchers.size + this.#closing.size > 0) this.#worker.ref();
    else this.#worker.unref();
  }
}

let shared: WatchWorker | undefined;

/** `fs.watch` with the native watch on a worker thread. */
export const watch = (
  path: string,
  options: { readonly recursive?: boolean | undefined },
  listener: Listener,
): WorkerWatcher => {
  if (shared === undefined || shared.dead) shared = new WatchWorker();
  return shared.watch(path, options.recursive ?? false, listener);
};

// Maps native events as Effect's own `watch` does.
const makeBackend = (fileSystem: FileSystem.FileSystem): FileSystem.WatchBackend["Service"] => ({
  register: (path, info, options) => {
    const directory = info.type === "Directory" ? path : NodePath.dirname(path);
    const watchError = (cause: unknown) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "watch",
        pathOrDescriptor: path,
        cause,
      });
    return Option.some(
      Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
        Effect.gen(function* () {
          // Looking up a file that is being flushed must not hold back other events or a failure.
          const runLookup = yield* FiberSet.makeRuntime<never>();
          const watcher = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const watcher = watch(path, { recursive: options?.recursive }, (event, filename) => {
                if (!filename) return;
                if (event !== "rename") {
                  Queue.offerUnsafe(queue, { _tag: "Update", path: filename });
                  return;
                }
                runLookup(
                  fileSystem.stat(NodePath.resolve(directory, filename)).pipe(
                    Effect.matchEffect({
                      onSuccess: () => Queue.offer(queue, { _tag: "Create", path: filename }),
                      onFailure: () => Queue.offer(queue, { _tag: "Remove", path: filename }),
                    }),
                  ),
                );
              });
              watcher.on("error", (cause) =>
                Queue.failCauseUnsafe(queue, Cause.fail(watchError(cause))),
              );
              watcher.on("close", () => Queue.endUnsafe(queue));
              return watcher;
            }),
            (watcher) => Effect.promise(() => watcher.close()),
          );
          yield* Effect.tryPromise({ try: () => watcher.ready, catch: watchError });
          options?.onReady?.();
        }),
      ),
    );
  },
});

/** Moves the file system's watches to the worker on Windows. */
export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    if (!(yield* HostProcess.isWindows)) return fileSystem;
    const backend = makeBackend(fileSystem);
    return FileSystem.make({
      ...fileSystem,
      watch: (path, options) =>
        fileSystem
          .watch(path, options)
          .pipe(Stream.provideService(FileSystem.WatchBackend, backend)),
    });
  }),
);
