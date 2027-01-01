const ICON_SEARCH_LIMIT = 60;

export function searchIconNames(
  names: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<string> | undefined {
  // Kebab-cased Lucide names split before every number: Grid2x2 is "grid-2x-2".
  const filter = query
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, "-")
    .replaceAll(/([a-z])(?=\d)/g, "$1-");
  if (!filter) return undefined;
  const matches = names.includes(filter) ? [filter] : [];
  for (const name of names) {
    if (matches.length === ICON_SEARCH_LIMIT) break;
    if (name !== filter && name.includes(filter)) matches.push(name);
  }
  return matches;
}
