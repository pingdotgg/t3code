// Count shared rows once, including turn items also referenced by the visible projection.
export function estimateRetainedBytes(root: object, limit: number): number {
  const pending = [root];
  const seen = new Set<object>();
  let bytes = 0;
  while (pending.length > 0) {
    const row = pending.pop()!;
    if (seen.has(row)) continue;
    seen.add(row);
    const fields: readonly unknown[] = Array.isArray(row) ? row : Object.values(row);
    bytes += 32 + 8 * fields.length;
    if (bytes > limit) return bytes;
    for (const field of fields) {
      if (typeof field === "string") {
        bytes += 2 * field.length;
        if (bytes > limit) return bytes;
      } else if (typeof field === "object" && field !== null) {
        pending.push(field);
      }
    }
  }
  return bytes;
}
