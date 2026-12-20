const ICON_SEARCH_LIMIT = 60;

export function searchIconNames(
  names: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<string> | undefined {
  const filter = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!filter) return undefined;
  const matches = names.includes(filter) ? [filter] : [];
  for (const name of names) {
    if (matches.length === ICON_SEARCH_LIMIT) break;
    if (name !== filter && name.includes(filter)) matches.push(name);
  }
  return matches;
}
