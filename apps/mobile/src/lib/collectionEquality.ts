/** `previous` when `next` holds the same values, so readers that compare by identity skip work. */
export function keepSameSet<S extends ReadonlySet<unknown>>(previous: S | undefined, next: S): S {
  if (previous === undefined || previous.size !== next.size) return next;
  for (const value of previous) if (!next.has(value)) return next;
  return previous;
}

/** `previous` when `next` has the same keys, each holding the identical value. */
export function keepSameMap<M extends ReadonlyMap<unknown, unknown>>(
  previous: M | undefined,
  next: M,
): M {
  if (previous === undefined || previous.size !== next.size) return next;
  for (const [key, value] of previous) {
    if (next.get(key) !== value || (value === undefined && !next.has(key))) return next;
  }
  return previous;
}
