export function dictionary<T>(
  ...sources: readonly Readonly<Record<string, T>>[]
): Record<string, T> {
  return Object.assign(Object.create(null), ...sources);
}
