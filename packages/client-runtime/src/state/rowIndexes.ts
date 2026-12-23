/**
 * Finds matching rows again without rereading the unchanged start of the list. The result is kept
 * under the first row, so it is freed with the thread; older history loading in front replaces it.
 */
export function makeRowIndexes<Row extends object>(matches: (row: Row) => boolean) {
  const byFirstRow = new WeakMap<
    Row,
    { readonly rows: ReadonlyArray<Row>; readonly indexes: ReadonlyArray<number> }
  >();
  return (rows: ReadonlyArray<Row>): ReadonlyArray<number> => {
    const first = rows[0];
    if (first === undefined) return [];
    const previous = byFirstRow.get(first);
    if (previous?.rows === rows) return previous.indexes;
    const indexes: number[] = [];
    let index = 0;
    if (previous !== undefined) {
      while (index < rows.length && rows[index] === previous.rows[index]) index += 1;
      for (const matched of previous.indexes) {
        if (matched >= index) break;
        indexes.push(matched);
      }
    }
    for (; index < rows.length; index += 1) {
      const row = rows[index]!;
      byFirstRow.delete(row);
      if (matches(row)) indexes.push(index);
    }
    byFirstRow.set(first, { rows, indexes });
    return indexes;
  };
}
