// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI runtime loads.
import * as NodeFS from "node:fs";

const LIBUV_DEFAULT_THREADS = 4;
const LIBUV_MAX_THREADS = 1024;
// Half of these run lookups: enough for every name of a long list of linked peers at once.
const SERVER_THREADS = 128;

// libuv reads the variable with atoi: anything that is not a positive number means one thread.
const configuredThreads = (value: string | undefined) => {
  if (value === undefined) return LIBUV_DEFAULT_THREADS;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) || parsed < 1 ? 1 : Math.min(parsed, LIBUV_MAX_THREADS);
};

let threads = configuredThreads(process.env.UV_THREADPOOL_SIZE);

/**
 * Node resolves host names with getaddrinfo on libuv's thread pool, where a lookup cannot be
 * cancelled and a slow resolver holds its thread for seconds. The default pool runs two at a
 * time, so a few slow names stall every outbound request. libuv sizes the pool once, when the
 * first job is queued: call this before anything reads a file or resolves a name asynchronously.
 */
export function growNameLookupThreads(): void {
  // libuv reads the process environment itself.
  const env = process.env;
  if (env.UV_THREADPOOL_SIZE !== undefined) return;
  env.UV_THREADPOOL_SIZE = String(SERVER_THREADS);
  NodeFS.stat(".", () => {});
  // Agents and tools this server spawns keep their own default.
  delete env.UV_THREADPOOL_SIZE;
  threads = SERVER_THREADS;
}

/** How many name lookups libuv runs at once: it keeps half the pool for file and crypto work. */
export const concurrentNameLookups = () => Math.floor((threads + 1) / 2);
