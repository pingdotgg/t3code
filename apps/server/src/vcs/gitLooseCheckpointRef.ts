import * as NodeWorkerThreads from "node:worker_threads";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { rawAsset } from "../rawAsset.ts";

// A disk that stops answering must not hold up the lookups of other repositories behind it.
const LOOKUP_TIMEOUT = Duration.seconds(5);

type FromWorker = "ready" | { readonly id: number; readonly commit: string | null };

class LooseRefWorker {
  readonly #worker = new NodeWorkerThreads.Worker(rawAsset("vcs/looseCheckpointRef.raw.cjs"), {
    eval: true,
  });
  readonly #pending = new Map<number, (commit: string | null) => void>();
  readonly #started = Promise.withResolvers<void>();
  /** Resolves once the worker answers lookups, or has stopped. */
  readonly started = this.#started.promise;
  #nextId = 0;
  ready = false;
  stopped = false;

  constructor() {
    this.#worker.on("message", (message: FromWorker) => {
      if (message === "ready") {
        this.ready = true;
        this.#started.resolve();
        return;
      }
      this.#pending.get(message.id)?.(message.commit);
      this.#pending.delete(message.id);
    });
    this.#worker.on("error", () => this.stop());
    this.#worker.on("exit", () => this.stop());
    // Last, because a "message" listener makes the worker hold the process open again.
    this.#worker.unref();
  }

  lookup(cwd: string, ref: string): Effect.Effect<string | null> {
    return Effect.callback((resume) => {
      if (this.stopped) return resume(Effect.succeed(null));
      const id = ++this.#nextId;
      this.#pending.set(id, (commit) => resume(Effect.succeed(commit)));
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      this.#worker.postMessage({ id, cwd, ref });
      return Effect.sync(() => this.#pending.delete(id));
    });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.#started.resolve();
    for (const answer of this.#pending.values()) answer(null);
    this.#pending.clear();
    void this.#worker.terminate();
  }
}

/**
 * Reads checkpoint refs from disk on one worker, because waiting for a Git process takes many
 * event-loop turns on a busy server. The worker stops with the scope.
 */
export const makeLooseCheckpointRefs = Effect.gen(function* () {
  // Git on Windows also checks who owns the repository, which Node cannot.
  const supported = !(yield* HostProcess.isWindows);
  let current: LooseRefWorker | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => current?.stop()));

  const worker = () => {
    if (current === undefined || current.stopped) current = new LooseRefWorker();
    return current;
  };

  return {
    /** Waits for the worker, which `resolve` starts but never waits for. */
    start: Effect.promise(() => worker().started),
    /** The commit a loose ref names, or null when Git has to answer. */
    resolve: Effect.fnUntraced(function* (cwd: string, ref: string) {
      if (!supported || !ref.startsWith("refs/t3/") || ref.includes("..")) return null;
      const active = worker();
      if (!active.ready) return null;
      const commit = yield* active.lookup(cwd, ref).pipe(Effect.timeoutOption(LOOKUP_TIMEOUT));
      if (Option.isNone(commit)) active.stop();
      return Option.getOrNull(commit);
    }),
  };
});
