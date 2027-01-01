import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

import { rawAsset } from "../rawAsset.ts";

const SAFE_LOOSE_REF_PATTERN = /^refs\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

const DISALLOWED_CONFIG_ENV_KEYS = new Set([
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_NAMESPACE",
  "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

const OPTIONAL_NULL_CONFIG_ENV_KEYS = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]);
const GIT_BOOL_VALUES = new Set(["true", "false", "1", "0", "yes", "no", "on", "off"]);

const workerSource = rawAsset("vcs/looseCheckpointRef.raw.cjs");

interface WorkerReply {
  readonly id: number;
  readonly oid: string | null;
}

interface ActiveWorker {
  readonly worker: NodeWorkerThreads.Worker;
  readonly pending: Map<number, (oid: string | null) => void>;
}

function isSafeLooseCheckpointRef(ref: string): boolean {
  if (!SAFE_LOOSE_REF_PATTERN.test(ref) || ref.includes("..")) return false;
  for (const segment of ref.split("/")) {
    if (segment === "." || segment.endsWith(".lock")) return false;
  }
  return true;
}

function hasCustomGitConfigEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const isWin = platform === "win32";
  for (const [rawKey, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    const key = isWin ? rawKey.toUpperCase() : rawKey;
    if (DISALLOWED_CONFIG_ENV_KEYS.has(key)) return true;
    if (key === "GIT_CONFIG_NOSYSTEM" && !GIT_BOOL_VALUES.has(value.toLowerCase())) return true;
    if (OPTIONAL_NULL_CONFIG_ENV_KEYS.has(key)) {
      const normalized = isWin ? value.toLowerCase() : value;
      if (normalized !== "/dev/null" && (!isWin || normalized !== "nul")) return true;
    }
  }
  return false;
}

/** Rejects `..` after a non-`..` segment, where lexical resolution can disagree with symlinks. */
function hasUnsafeParentTraversal(target: string): boolean {
  const segments = target.split(/[\\/]+/);
  let seenNonParent = segments[0] === "";
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (seenNonParent) return true;
    } else {
      seenNonParent = true;
    }
  }
  return false;
}

class LooseCheckpointRefWorkerClient {
  #active: ActiveWorker | null = null;
  #nextId = 1;

  #ensureWorker(): ActiveWorker | null {
    if (this.#active !== null) return this.#active;
    try {
      const worker = new NodeWorkerThreads.Worker(workerSource, { eval: true });
      const pending = new Map<number, (oid: string | null) => void>();
      const instance: ActiveWorker = { worker, pending };
      worker.unref();
      worker.on("message", (reply: WorkerReply) => {
        const resolve = pending.get(reply.id);
        if (resolve === undefined) return;
        pending.delete(reply.id);
        if (pending.size === 0) {
          worker.unref();
        }
        resolve(reply.oid);
      });
      const failInstance = () => {
        if (this.#active === instance) {
          this.#active = null;
        }
        const callbacks = [...pending.values()];
        pending.clear();
        worker.unref();
        for (const callback of callbacks) callback(null);
      };
      worker.on("error", failInstance);
      worker.once("exit", failInstance);
      this.#active = instance;
      return instance;
    } catch {
      return null;
    }
  }

  resolve(cwd: string, checkpointRef: string): Effect.Effect<string | null> {
    return Effect.callback<string | null>((resume) => {
      const instance = this.#ensureWorker();
      if (instance === null) {
        resume(Effect.succeed(null));
        return;
      }
      const { worker, pending } = instance;
      const id = this.#nextId++;
      if (pending.size === 0) {
        worker.ref();
      }
      pending.set(id, (oid) => resume(Effect.succeed(oid)));
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads Worker has no targetOrigin.
        worker.postMessage({ id, cwd, checkpointRef });
      } catch {
        pending.delete(id);
        if (pending.size === 0) {
          worker.unref();
        }
        resume(Effect.succeed(null));
        return;
      }
      return Effect.sync(() => {
        pending.delete(id);
        if (pending.size === 0) {
          worker.unref();
        }
      });
    });
  }
}

const sharedWorker = new LooseCheckpointRefWorkerClient();

/**
 * Resolves a loose SHA-1 checkpoint ref directly from Git's on-disk metadata and verifies its
 * loose commit object in a worker thread without spawning Git. Returns `null` on any uncertainty
 * (packed refs, packed objects, reftable, SHA-256, custom config/env, subdirectories, or corrupt
 * metadata) so the caller falls back to `git rev-parse --verify --quiet <ref>^{commit}`.
 */
export const resolveLooseCheckpointCommit = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly checkpointRef: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}) {
  const { cwd, checkpointRef, env, platform } = input;
  if (!isSafeLooseCheckpointRef(checkpointRef)) return null;
  if (hasCustomGitConfigEnv(env, platform)) return null;
  if (hasUnsafeParentTraversal(cwd)) return null;
  return yield* sharedWorker.resolve(cwd, checkpointRef);
});
