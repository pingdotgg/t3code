export function rememberSearchQuery(history: ReadonlyArray<string>, value: string) {
  const query = value.trim();
  return query.length === 0
    ? history
    : [query, ...history.filter((previous) => previous !== query)].slice(0, 10);
}

export function readSearchQueryHistory(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((query): query is string => typeof query === "string")
        .map((query) => query.trim())
        .filter(Boolean),
    ),
  ].slice(0, 10);
}
