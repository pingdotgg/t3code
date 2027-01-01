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

/**
 * Recent searches cover the thread list, so they show only until the first query: emptying the
 * field brings the threads back, and closing search offers the recent searches again.
 */
export function recentSearchesDismissed(
  wasDismissed: boolean,
  search: { readonly active: boolean; readonly hasQuery: boolean },
): boolean {
  return search.hasQuery || (search.active && wasDismissed);
}
