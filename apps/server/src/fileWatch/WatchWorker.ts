// @effect-diagnostics nodeBuiltinImport:off - worker threads and Node's watch API implement the platform watch boundary.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

// libuv closes a macOS directory watch by stopping its thread's FSEventStream and waiting while
// fseventsd rebuilds it, seconds when fseventsd is busy. A worker thread has its own stream, so only
// the worker waits. inotify and ReadDirectoryChangesW close without waiting and keep Effect's watch.

/** Main thread to worker. `id` names one watch; the worker keeps its FSWatcher under it. */
type ToWorker =
  | {
      readonly type: "watch";
      readonly id: number;
      readonly path: string;
      readonly recursive: boolean;
    }
  | { readonly type: "close"; readonly id: number };

interface SerializedError {
  readonly message: string;
  readonly [key: string]: unknown;
}

/** Worker to main thread. `event` and `filename` are Node's own `fs.watch` arguments. */
type FromWorker =
  | { readonly type: "ready"; readonly id: number }
  | {
      readonly type: "event";
      readonly id: number;
      readonly event: string;
      readonly filename: string;
    }
  | { readonly type: "error"; readonly id: number; readonly error: SerializedError }
  | { readonly type: "close"; readonly id: number };

// Inline source runs from bundles, asar archives and single-executable builds without module files.
const workerSource = `
const { parentPort } = require("node:worker_threads");
const NodeFS = require("node:fs");
const watchers = new Map();
const post = (message) => parentPort.postMessage(message);
const serialize = (error) => {
  const out = { message: String(error && error.message) };
  for (const key of ["code", "errno", "syscall", "path", "filename"]) {
    if (error && error[key] !== undefined) out[key] = error[key];
  }
  return out;
};
parentPort.on("message", (request) => {
  const { id } = request;
  if (request.type === "close") {
    watchers.get(id)?.close();
    return;
  }
  let watcher;
  try {
    watcher = NodeFS.watch(request.path, { recursive: request.recursive }, (event, filename) => {
      if (filename) post({ type: "event", id, event, filename: String(filename) });
    });
  } catch (error) {
    post({ type: "error", id, error: serialize(error) });
    return;
  }
  watchers.set(id, watcher);
  watcher.on("error", (error) => post({ type: "error", id, error: serialize(error) }));
  watcher.on("close", () => {
    watchers.delete(id);
    post({ type: "close", id });
  });
  post({ type: "ready", id });
});
`;

const toError = ({ message, ...properties }: SerializedError) =>
  Object.assign(new Error(message), properties);

interface WatchListener {
  readonly ready: () => void;
  readonly event: (event: string, filename: string) => void;
  readonly error: (error: Error) => void;
  readonly closed: () => void;
}

class WatchHost {
  readonly #worker: NodeWorkerThreads.Worker;
  readonly #listeners = new Map<number, WatchListener>();
  #nextId = 0;
  #lost = false;

  constructor(onLost: () => void) {
    this.#worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
    const lose = (error: Error) => {
      if (this.#lost) return;
      this.#lost = true;
      onLost();
      const listeners = [...this.#listeners.values()];
      this.#listeners.clear();
      for (const listener of listeners) listener.error(error);
    };
    this.#worker.on("message", (message: FromWorker) => this.#onMessage(message));
    this.#worker.on("error", lose);
    this.#worker.on("exit", () => lose(new Error("The file watch thread exited.")));
    this.#worker.unref();
  }

  /** Starts a watch and returns what ends it. Closing never waits for the worker. */
  watch(path: string, recursive: boolean, listener: WatchListener): () => void {
    if (this.#lost) {
      listener.error(new Error("The file watch thread exited."));
      return () => undefined;
    }
    const id = ++this.#nextId;
    this.#listeners.set(id, listener);
    this.#syncRef();
    this.#post({ type: "watch", id, path, recursive });
    return () => {
      if (!this.#listeners.delete(id) || this.#lost) return;
      this.#syncRef();
      this.#post({ type: "close", id });
    };
  }

  terminate(): void {
    this.#lost = true;
    this.#listeners.clear();
    void this.#worker.terminate();
  }

  // A watch keeps the process alive, as Node's own persistent watch does, and nothing else does.
  #syncRef(): void {
    if (this.#listeners.size > 0) this.#worker.ref();
    else this.#worker.unref();
  }

  #post(message: ToWorker): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker port has no origin.
    this.#worker.postMessage(message);
  }

  #onMessage(message: FromWorker): void {
    const listener = this.#listeners.get(message.id);
    if (listener === undefined) return;
    switch (message.type) {
      case "ready":
        listener.ready();
        break;
      case "event":
        listener.event(message.event, message.filename);
        break;
      case "error":
        listener.error(toError(message.error));
        break;
      case "close":
        this.#listeners.delete(message.id);
        this.#syncRef();
        listener.closed();
        break;
    }
  }
}

// Effect's `watchNode`, with the FSWatcher in the worker. Events keep its meaning: a "rename" is a
// Create or Remove depending on whether the entry still exists, a "change" is an Update.
const watchInWorker = (
  host: () => WatchHost | undefined,
  path: string,
  info: FileSystem.File.Info,
  options: FileSystem.WatchOptions | undefined,
) => {
  const directory = info.type === "Directory" ? path : NodePath.dirname(path);
  const watchError = (cause: unknown) =>
    PlatformError.systemError({
      module: "FileSystem",
      _tag: "Unknown",
      method: "watch",
      pathOrDescriptor: path,
      cause,
    });
  return Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
    Effect.gen(function* () {
      // Whether the watch is armed. A watch that fails first never is.
      const armed = yield* Deferred.make<boolean>();
      const settle = (ok: boolean) => Deferred.doneUnsafe(armed, Exit.succeed(ok));
      const hostNow = host();
      if (hostNow === undefined) {
        return yield* watchError(new Error("The file watch thread could not start."));
      }
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          hostNow.watch(path, options?.recursive ?? false, {
            ready: () => settle(true),
            event: (event, filename) => {
              if (event === "rename") {
                NodeFS.stat(NodePath.resolve(directory, filename), (error) => {
                  Queue.offerUnsafe(queue, { _tag: error ? "Remove" : "Create", path: filename });
                });
              } else if (event === "change") {
                Queue.offerUnsafe(queue, { _tag: "Update", path: filename });
              }
            },
            error: (error) => {
              Queue.failCauseUnsafe(queue, Cause.fail(watchError(error)));
              settle(false);
            },
            closed: () => {
              Queue.endUnsafe(queue);
              settle(false);
            },
          }),
        ),
        // The close is a message, so this returns while the worker is still blocked in it.
        (close) => Effect.sync(close),
      );
      if (yield* Deferred.await(armed)) options?.onReady?.();
    }),
  );
};

/** Hosts every macOS directory watch in one worker thread, started on the first watch. */
const layer = Layer.effect(
  FileSystem.WatchBackend,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") return FileSystem.WatchBackend.of({ register: () => Option.none() });
    let current: WatchHost | undefined;
    yield* Effect.addFinalizer(() => Effect.sync(() => current?.terminate()));
    // A host that cannot start leaves the watch to Effect's own, on this thread.
    const host = () => {
      try {
        return (current ??= new WatchHost(() => {
          current = undefined;
        }));
      } catch {
        return undefined;
      }
    };
    return FileSystem.WatchBackend.of({
      register: (path, info, options) =>
        host() === undefined
          ? Option.none()
          : Option.some(watchInWorker(host, path, info, options)),
    });
  }),
);

/** The platform services the server runs on, with `FileSystem.watch` served by `layer`. */
export const layerNodeServices = NodeServices.layer.pipe(Layer.provide(layer));
