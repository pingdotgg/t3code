/**
 * Keeps a clear apart from the writes of a store that may finish them in any order: a clear runs
 * once the writes in flight are done, and writes made meanwhile run after it. Writes wait for
 * nothing else, not even each other.
 */
export function createClearBarrier() {
  const writes = new Set<Promise<unknown>>();
  let active: Promise<unknown> | undefined;
  let clears = 0;

  return {
    isClearing: () => active !== undefined,
    /** How many clears have started, to tell whether one overtook a read. */
    clearCount: () => clears,
    write: async (run: () => Promise<void>): Promise<void> => {
      while (active !== undefined) await active;
      const write = run();
      const settled = write.catch(() => undefined);
      writes.add(settled);
      try {
        await write;
      } finally {
        writes.delete(settled);
      }
    },
    clear: (run: () => Promise<void>): Promise<void> => {
      clears += 1;
      const clear = Promise.all([active, ...writes])
        .then(run)
        .finally(() => {
          if (active === settled) active = undefined;
        });
      const settled = clear.catch(() => undefined);
      active = settled;
      return clear;
    },
  };
}
