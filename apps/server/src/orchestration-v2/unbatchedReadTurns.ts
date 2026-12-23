const READS_PER_SWEEP = 5;

/**
 * Shares a scheduled sweep's pull request reads on hosts that answer one per request, each read
 * several API requests there. Reading every due one at once is what runs a host's per-minute
 * request limit out, so a sweep reads the few longest unread and leaves the rest to the next.
 */
export function makeUnbatchedReadTurns() {
  // A count, not a time: reads picked in one sweep must still be told apart in the next.
  const turnOf = new Map<string, number>();
  let turn = 0;
  return {
    select: (due: ReadonlyArray<string>): ReadonlySet<string> => {
      const longestUnread = [...new Set(due)]
        .map((key) => ({ key, turn: turnOf.get(key) ?? 0 }))
        .sort((left, right) => left.turn - right.turn)
        .slice(0, READS_PER_SWEEP);
      const selected = new Set<string>();
      for (const { key } of longestUnread) {
        selected.add(key);
        turnOf.set(key, ++turn);
      }
      return selected;
    },
    retain: (keys: { readonly has: (key: string) => boolean }): void => {
      for (const key of turnOf.keys()) {
        if (!keys.has(key)) turnOf.delete(key);
      }
    },
  };
}
