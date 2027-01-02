const ICON_SEARCH_LIMIT = 60;

export function searchIconNames(
  names: ReadonlyArray<string>,
  query: string,
): ReadonlyArray<string> | undefined {
  // Kebab-cased Lucide names split before every number but keep its digits together:
  // Grid2x2 is "grid-2x-2" and ArrowDown01, "arrow-down-0-1" on lucide.dev, is "arrow-down-01".
  const filter = query
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, "-")
    .replaceAll(/([a-z])(?=\d)/g, "$1-")
    .replaceAll(/(\d)-(?=\d)/g, "$1");
  if (!filter) return undefined;
  const matches = names.includes(filter) ? [filter] : [];
  for (const name of names) {
    if (matches.length === ICON_SEARCH_LIMIT) break;
    if (name !== filter && name.includes(filter)) matches.push(name);
  }
  if (matches.length === 0) {
    // A Lucide component name such as GitPullRequest has no separators.
    const compact = filter.replaceAll("-", "");
    const component = names.find((name) => name.replaceAll("-", "") === compact);
    if (component) return [component];
  }
  return matches;
}
