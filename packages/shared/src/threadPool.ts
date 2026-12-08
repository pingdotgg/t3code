/**
 * A name lookup holds a libuv pool thread until the resolver answers, and a timeout cannot
 * cancel it, so libuv's default 4 let a few slow peer names stall every other lookup.
 * libuv reads the size on first use; the variable is removed again so children keep theirs.
 * Self-contained: `threadPoolPreload` runs its source before Node loads the entry module.
 */
export function sizeThreadPool(): void {
  if (process.env.UV_THREADPOOL_SIZE !== undefined) return;
  process.env.UV_THREADPOOL_SIZE = "32";
  process.getBuiltinModule("node:fs").stat(".", () => {});
  delete process.env.UV_THREADPOOL_SIZE;
}

/**
 * `node --import` value for entries Node loads as ESM: Node 22 and 23 start the pool while
 * loading one, before its code runs.
 */
export const threadPoolPreload = `data:text/javascript,${encodeURIComponent(`(${sizeThreadPool.toString()})()`)}`;
