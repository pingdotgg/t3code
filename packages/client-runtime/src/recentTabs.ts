/** Open tabs viewed before the active one, most recent last, after the active tab or tabs change. */
export function nextRecentTabIds(
  recentIds: readonly string[],
  previousActiveId: string | null,
  activeId: string | null,
  openIds: ReadonlySet<string>,
): string[] {
  return [
    ...recentIds.filter((id) => id !== previousActiveId),
    ...(previousActiveId === null ? [] : [previousActiveId]),
  ].filter((id) => id !== activeId && openIds.has(id));
}

/** The tab viewed last among those still open. */
export function lastViewedTabId(
  recentIds: readonly string[],
  openIds: ReadonlySet<string>,
): string | undefined {
  return recentIds.findLast((id) => openIds.has(id));
}
