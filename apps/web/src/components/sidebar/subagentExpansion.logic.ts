/**
 * Subagent branch expansion. A branch is open when the user opened it, or when something forces
 * it open (the route's ancestors, a filter's matches) and the user has not collapsed it in the
 * current context. A collapse remembers its context, so a new route or filter opens it again.
 */
export type SubagentOverrides = ReadonlyMap<string, true | string>;

/** The route's key, plus the active filter's token when a filter reveals branches. */
export function subagentExpansionContext(
  activeKey: string | null,
  revealToken: string | null,
): string | null {
  return revealToken === null ? activeKey : `${activeKey ?? ""}\n${revealToken}`;
}

export function expandedSubagentKeys(
  overrides: SubagentOverrides,
  forced: Iterable<string>,
  context: string | null,
): Set<string> {
  const expanded = new Set(
    [...overrides].filter(([, value]) => value === true).map(([key]) => key),
  );
  for (const key of forced) {
    if (overrides.get(key) !== context) expanded.add(key);
  }
  return expanded;
}

export function toggledSubagentOverrides(
  overrides: SubagentOverrides,
  expanded: ReadonlySet<string>,
  forced: ReadonlySet<string>,
  context: string | null,
  key: string,
): Map<string, true | string> {
  const next = new Map(overrides);
  if (!expanded.has(key)) next.set(key, true);
  else if (context !== null && forced.has(key)) next.set(key, context);
  else next.delete(key);
  return next;
}
