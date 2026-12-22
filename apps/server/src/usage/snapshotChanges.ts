/** Runs of `[start, count]` positions in the base's paths followed by the paths the changes add. */
type SnapshotOrder = Array<[start: number, count: number]>;

/**
 * Tracks a saved snapshot so a later save can write only what differs from it. Removed paths stay in
 * the base file until a quarter of its rows are obsolete.
 */
export function snapshotBase<Entry extends object>(
  id: string,
  files: ReadonlyMap<string, Entry>,
  rowsOf: (entry: Entry) => number,
) {
  const positions = new Map<string, number>();
  const entries = new WeakSet<Entry>();
  let baseRows = 0;
  for (const [path, entry] of files) {
    positions.set(path, positions.size);
    entries.add(entry);
    baseRows += rowsOf(entry);
  }
  return {
    id,
    /** Undefined when the base must be rewritten because little of it is still current. */
    changes(current: ReadonlyMap<string, Entry>) {
      const files = new Map<string, Entry>();
      const order: SnapshotOrder = [];
      let added = 0;
      let unchangedRows = 0;
      let changedRows = 0;
      for (const [path, entry] of current) {
        if (entries.has(entry)) unchangedRows += rowsOf(entry);
        else {
          changedRows += rowsOf(entry);
          files.set(path, entry);
        }
        const position = positions.get(path) ?? positions.size + added++;
        const run = order.at(-1);
        if (run !== undefined && run[0] + run[1] === position) run[1] += 1;
        else order.push([position, 1]);
      }
      if (
        changedRows * 4 >= unchangedRows + changedRows ||
        (baseRows - unchangedRows) * 4 >= baseRows
      )
        return undefined;
      const removed = [...positions.keys()].filter((path) => !current.has(path));
      return { files, order, removed };
    },
  };
}

/** `paths` are the saved ones, including any entry that no longer decodes, since `order` counts them. */
export function applySnapshotChanges<Entry>(
  base: { readonly files: ReadonlyMap<string, Entry>; readonly paths: readonly string[] },
  changes: {
    readonly files: ReadonlyMap<string, Entry>;
    readonly paths: readonly string[];
    readonly order: unknown;
  },
): Map<string, Entry> {
  if (!Array.isArray(changes.order)) return new Map([...base.files, ...changes.files]);
  const known = new Set(base.paths);
  const paths = [...base.paths, ...changes.paths.filter((path) => !known.has(path))];
  const files = new Map<string, Entry>();
  for (const [start, count] of changes.order as SnapshotOrder) {
    for (const path of paths.slice(start, start + count)) {
      const entry = changes.files.get(path) ?? base.files.get(path);
      if (entry !== undefined) files.set(path, entry);
    }
  }
  return files;
}
