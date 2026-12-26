import * as Equal from "effect/Equal";

/** Applies only the entries `local` changed since `baseline` over what other tabs stored. */
export function mergeTabRecord<V>(
  stored: Readonly<Record<string, V>> | undefined,
  local: Readonly<Record<string, V>>,
  baseline: Readonly<Record<string, V>>,
  mergeChanged?: (value: V, previous: V, stored: V | undefined, key: string) => V,
): Record<string, V> {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(local), ...Object.keys(baseline)])) {
    if (Equal.equals(local[key], baseline[key])) continue;
    const value = local[key];
    if (value === undefined) delete merged[key];
    else if (mergeChanged && baseline[key] !== undefined)
      merged[key] = mergeChanged(value, baseline[key], stored?.[key], key);
    else merged[key] = value;
  }
  return merged;
}
