import { compactWireEnabled } from "../rpc/compactWire.ts";

/**
 * Asks a server for record arrays as columns (`orchestrationV2Columns.ts` in contracts). Read per
 * request, so the Labs switch applies from the next one. A server that ignores the flag answers
 * in rows, and the decoder reads both.
 */
export const acceptColumnsInput = () =>
  compactWireEnabled() ? { acceptColumns: true as const } : {};

/** The HTTP query form of `acceptColumnsInput`. */
export const columnsQuery = () => (compactWireEnabled() ? { columns: "1" } : {});
