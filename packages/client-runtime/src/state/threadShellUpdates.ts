import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";

type Row = OrchestrationV2ThreadShell;
const appliedRows = new WeakMap<object, { readonly source: Row; readonly row: Row }>();

/**
 * `apply(source)`, or the row it gave last time for the same `update` and `source`, so a change
 * to one thread leaves the rows of the others waiting as they are. Held per update, not per row:
 * readers can briefly see different updates for one row.
 */
export function applyOnce(update: object, source: Row, apply: (source: Row) => Row): Row {
  const held = appliedRows.get(update);
  if (held?.source === source) return held.row;
  const row = apply(source);
  appliedRows.set(update, { source, row });
  return row;
}
