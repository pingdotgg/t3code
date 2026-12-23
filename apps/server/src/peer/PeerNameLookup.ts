// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- the lookup worker process is an external runtime boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as Context from "effect/Context";
import type * as Undici from "undici";

import { loadUndici, makeHttp1Dispatcher } from "../outboundHttp.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import type { PeerNameLookupReply, PeerNameLookupRequest } from "./peerNameLookupWorker.ts";

/** A lookup that took longer than this marks its name as slow. */
const SLOW_AFTER_MS = 1_000;
/** How long a name stays marked slow without being looked up again. */
const SLOW_MEMORY_MS = 10 * 60_000;
/** The longest a peer request waits to connect; a queued lookup nobody asked for since is dropped. */
const ABANDONED_AFTER_MS = 10_000;

export interface PeerNameResolver {
  /** Resolves `host` with the system resolver; rejects with its error. Never cancelled. */
  readonly lookup: (
    host: string,
    options: NodeDns.LookupAllOptions,
  ) => Promise<ReadonlyArray<NodeDns.LookupAddress>>;
  /** How many lookups it runs at once. */
  readonly concurrent: number;
  /**
   * Starts what lookups need. Pending while that is still starting; rejects when it was
   * closed before it ran, so nothing that waited on it starts it again.
   */
  readonly ready?: () => Promise<void> | undefined;
}

/** Replaces the worker process. Tests set it to hold a lookup the way a slow resolver does. */
export const Resolver = Context.Reference<PeerNameResolver | undefined>(
  "t3/peer/PeerNameLookup/Resolver",
  { defaultValue: () => undefined },
);

// libuv runs name lookups on half of its threads. On Windows, libuv eagerly creates every
// threadpool thread with an 8 MiB committed stack on the first lookup (~2 GiB for 256
// threads), so keep the Windows pool smaller while preserving headroom for slow peers.
const DEFAULT_WORKER_THREADS = 256;
const WINDOWS_WORKER_THREADS = 32;
/** How long an idle lookup worker stays alive after its last lookup settles. */
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 60_000;

const workerThreadsForPlatform = (platform: NodeJS.Platform): number =>
  platform === "win32" ? WINDOWS_WORKER_THREADS : DEFAULT_WORKER_THREADS;

export const WORKER_CONCURRENT = DEFAULT_WORKER_THREADS / 2;

interface RunningWorker {
  readonly process:
    | NodeChildProcess.ChildProcess
    | ReturnType<ReturnType<typeof SpawnWorker.makeSpawnPiped>>;
  /** Settles once the process exists or could not be made; unset when the start did not wait. */
  starting: Promise<void> | undefined;
  /** Rejects `starting` for a start that is closed before the process exists. */
  cancelStart: () => void;
  readonly asked: Map<
    number,
    {
      readonly resolve: (addresses: ReadonlyArray<NodeDns.LookupAddress>) => void;
      readonly reject: (error: Error) => void;
    }
  >;
}

/**
 * Resolves peer names in an isolated worker process so stalled system lookups cannot block
 * other outbound requests. Starts on first lookup, exits after an idle period, and restarts
 * when needed or if it ends.
 */
export const makeWorkerResolver = (host: {
  readonly executable: string;
  readonly isExecutable: boolean;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly idleTimeoutMs?: number;
  readonly onWorkerExit?: (pid: number | undefined) => void;
}) => {
  const workerThreads = workerThreadsForPlatform(host.platform);
  const concurrent = workerThreads / 2;
  const idleTimeoutMs = host.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  // The worker's launcher thread relays every lookup, so no other launch may hold it.
  const spawnOnWindows = SpawnWorker.makeSpawnPiped();
  let worker: RunningWorker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // Without a worker, names resolve in this process, as they did before there was one.
  let cannotStart = false;
  let nextId = 0;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  // The worker ends once its input closes and it holds no lookups, which is the case here.
  const stopIdleWorker = () => {
    idleTimer = undefined;
    const idle = worker;
    if (idle === undefined || idle.asked.size > 0) return;
    worker = undefined;
    idle.process.stdin?.end();
  };

  const scheduleIdleShutdown = () => {
    clearIdleTimer();
    idleTimer = setTimeout(stopIdleWorker, idleTimeoutMs);
    idleTimer.unref();
  };

  const launch = () => {
    const args = [...(host.isExecutable ? [] : [entry]), "__peer-name-lookup"];
    const env = {
      ...host.environment,
      ELECTRON_RUN_AS_NODE: "1",
      UV_THREADPOOL_SIZE: String(workerThreads),
    };
    if (host.platform !== "win32") {
      return NodeChildProcess.spawn(host.executable, args, {
        stdio: ["pipe", "pipe", "ignore"],
        env,
      });
    }
    // CreateProcess holds the thread that calls it, for seconds on a busy machine, so a
    // launcher thread makes the call and this one goes on serving clients.
    const child = spawnOnWindows(host.executable, args, { windowsHide: true, env });
    // The worker starts nothing of its own, so ending it needs no taskkill.
    child.killsTree = false;
    child.stderr.resume();
    return child;
  };

  const start = (): RunningWorker => {
    const started = launch();
    const asked: RunningWorker["asked"] = new Map();
    const running: RunningWorker = {
      process: started,
      asked,
      starting: undefined,
      cancelStart: () => {},
    };
    if (host.platform === "win32") {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      // Nobody may be waiting on it when it is cancelled.
      promise.catch(() => {});
      running.starting = promise;
      running.cancelStart = () => {
        running.starting = undefined;
        reject(
          Object.assign(new Error("The peer name lookup worker was closed."), {
            code: "EAI_AGAIN",
          }),
        );
      };
      const settled = () => {
        running.starting = undefined;
        resolve();
      };
      started.once("error", settled);
      started.once("spawn", () => {
        settled();
        // Whoever asked for the start may have given up on it since.
        if (worker === running && asked.size === 0) scheduleIdleShutdown();
      });
    }
    const ended = () => {
      if (worker === running) {
        worker = undefined;
        clearIdleTimer();
      }
      const error = Object.assign(new Error("The peer name lookup worker ended."), {
        code: "EAI_AGAIN",
      });
      for (const waiting of asked.values()) waiting.reject(error);
      asked.clear();
    };
    started.on("error", () => {
      cannotStart = started.pid === undefined;
      ended();
    });
    started.on("exit", () => {
      ended();
      host.onWorkerExit?.(started.pid);
    });
    // A write to a worker that just ended fails here; `exit` already settled its lookups.
    started.stdin?.on("error", () => {});
    if (started.stdout !== null) {
      NodeReadline.createInterface({ input: started.stdout }).on("line", (line) => {
        const reply = JSON.parse(line) as PeerNameLookupReply;
        const waiting = asked.get(reply.id);
        asked.delete(reply.id);
        if ("addresses" in reply) waiting?.resolve(reply.addresses);
        else waiting?.reject(Object.assign(new Error(reply.message), { code: reply.code }));
        if (worker === running && asked.size === 0) scheduleIdleShutdown();
      });
    }
    return running;
  };

  const lookup: PeerNameResolver["lookup"] = (name, options) =>
    cannotStart
      ? NodeDns.promises.lookup(name, options)
      : new Promise((resolve, reject) => {
          clearIdleTimer();
          const current = (worker ??= start());
          const request: PeerNameLookupRequest = { id: nextId++, host: name, options };
          current.asked.set(request.id, { resolve, reject });
          current.process.stdin?.write(`${JSON.stringify(request)}\n`);
        });

  const ready = () => (cannotStart ? undefined : (worker ??= start()).starting);

  const close = () => {
    clearIdleTimer();
    const current = worker;
    worker = undefined;
    current?.cancelStart();
    current?.process.kill();
  };

  return { lookup, concurrent, ready, close, pid: () => worker?.process.pid };
};

/** Whether a connection to `hostname`, as a URL gives it, looks the name up. */
export const isName = (hostname: string) =>
  NodeNet.isIP(hostname.startsWith("[") ? hostname.slice(1, -1) : hostname) === 0;

type Waiter = (
  error: NodeJS.ErrnoException | null,
  addresses: ReadonlyArray<NodeDns.LookupAddress>,
) => void;
interface Pending {
  readonly waiters: Array<Waiter>;
  readonly options: NodeDns.LookupAllOptions;
  askedAt: number;
  startedAt: number | undefined;
}

/**
 * The name lookup of connections to peers. A lookup cannot be cancelled when its request gives
 * up, so each name has one at a time and the rest queue, never refused. Names whose last
 * lookup was slow go last and share a quarter of the slots.
 */
export const make = (resolver: PeerNameResolver, now: () => number) => {
  const limit = Math.max(1, resolver.concurrent);
  const slowLimit = Math.max(1, Math.floor(limit / 4));
  const pending = new Map<string, Pending>();
  const slowAt = new Map<string, number>();
  let starting: { readonly since: number } | undefined;
  let startedMillis = 0;

  const start = (host: string, entry: Pending) => {
    const startedAt = now();
    entry.startedAt = startedAt;
    const settle: Waiter = (error, addresses) => {
      const settledAt = now();
      pending.delete(host);
      if (settledAt - startedAt > SLOW_AFTER_MS) slowAt.set(host, settledAt);
      else slowAt.delete(host);
      for (const waiter of entry.waiters) waiter(error, addresses);
      admit();
    };
    resolver.lookup(host, entry.options).then(
      (addresses) => settle(null, addresses),
      (error: NodeJS.ErrnoException) => settle(error, []),
    );
  };

  const admit = () => {
    const time = now();
    for (const [host, at] of slowAt) {
      if (time - at > SLOW_MEMORY_MS && !pending.has(host)) slowAt.delete(host);
    }
    let running = 0;
    let slowRunning = 0;
    const waiting: Array<[string, Pending]> = [];
    for (const [host, entry] of pending) {
      if (entry.startedAt !== undefined) {
        running += 1;
        if (slowAt.has(host) || time - entry.startedAt > SLOW_AFTER_MS) slowRunning += 1;
      } else if (time - entry.askedAt > ABANDONED_AFTER_MS) {
        pending.delete(host);
        const abandoned = Object.assign(new Error(`${host} was not looked up in time`), {
          code: "EAI_AGAIN",
        });
        for (const waiter of entry.waiters) waiter(abandoned, []);
      } else {
        waiting.push([host, entry]);
      }
    }
    // Names wait unstarted for a resolver that is still starting, so the time its start takes
    // is not held against them as slowness.
    if (starting === undefined && waiting.length > 0) {
      const ready = resolver.ready?.();
      if (ready !== undefined) {
        const began = { since: time };
        starting = began;
        const done = () => {
          starting = undefined;
          startedMillis += now() - began.since;
        };
        ready.then(
          () => {
            done();
            admit();
          },
          (error: NodeJS.ErrnoException) => {
            done();
            // No lookup was started, so whoever still waits is told now rather than left to
            // start the resolver again after its owner closed it.
            for (const [host, entry] of pending) {
              if (entry.startedAt !== undefined) continue;
              pending.delete(host);
              for (const waiter of entry.waiters) waiter(error, []);
            }
          },
        );
      }
    }
    if (starting !== undefined) return;
    for (const slow of [false, true]) {
      for (const [host, entry] of waiting) {
        if (slowAt.has(host) !== slow) continue;
        if (running >= limit || (slow && slowRunning >= slowLimit)) break;
        running += 1;
        if (slow) slowRunning += 1;
        start(host, entry);
      }
    }
  };

  /** What a socket calls for a host name; it is never called for an address. */
  const lookup: NodeNet.LookupFunction = (hostname, options, callback) => {
    // Every connection of one client asks with the same family and hints.
    const entry = pending.get(hostname) ?? {
      waiters: [],
      options: { ...options, all: true },
      askedAt: 0,
      startedAt: undefined,
    };
    pending.set(hostname, entry);
    entry.askedAt = now();
    entry.waiters.push((error, addresses) => {
      const [first] = addresses;
      if (error !== null || first === undefined) {
        return callback(error ?? Object.assign(new Error(hostname), { code: "ENOTFOUND" }), "");
      }
      return options.all === true
        ? callback(null, [...addresses])
        : callback(null, first.address, first.family);
    });
    admit();
  };

  /** How long names have waited for the resolver to start, in all and up to now. */
  const startingMillis = () =>
    startedMillis + (starting === undefined ? 0 : now() - starting.since);

  return { lookup, startingMillis };
};

/**
 * A fetch for requests to peers whose connections resolve names with `lookup`. A request that
 * goes through a proxy leaves its name to the proxy, as with the global fetch. It is undici's
 * own fetch: Node's built-in one rejects a dispatcher from another undici version.
 */
export const makeFetch = (
  lookup: NodeNet.LookupFunction,
  proxy?: Undici.EnvHttpProxyAgent.Options,
) => {
  const undici = loadUndici();
  const dispatcher = makeHttp1Dispatcher(undici, { connect: { lookup } }, proxy);
  const fetch = ((input, init) =>
    undici.fetch(
      input as Undici.RequestInfo,
      { ...init, dispatcher } as Undici.RequestInit,
    )) as typeof globalThis.fetch;
  return { fetch, close: () => dispatcher.destroy() };
};
