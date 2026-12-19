// Hosts cannot reconstruct a formation split across environments. Keep recent
// observations across reconnects without retaining any shell objects.
const MAX_ORIGINS = 4096;
const entries = new Map<
  string,
  {
    readonly returnedAt: number;
    readonly first: string | undefined;
    readonly second: string | undefined;
  }
>();

export const originReturns = {
  get(key: string) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    entries.delete(key);
    entries.set(key, entry);
    return entry.returnedAt;
  },
  set(key: string, returnedAt: number, first: string | undefined, second: string | undefined) {
    entries.set(key, { returnedAt, first, second });
    if (entries.size > MAX_ORIGINS) entries.delete(entries.keys().next().value!);
  },
  forget(environmentId: string) {
    for (const [key, entry] of entries) {
      if (entry.first === environmentId || entry.second === environmentId) entries.delete(key);
    }
  },
};
