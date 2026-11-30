/**
 * The dock tabs to keep mounted: those visited that the host still offers, then the open one, in
 * the order first visited. The same array comes back while nothing changes.
 */
export function kinMountedTabs<Id extends string>(
  previous: ReadonlyArray<Id>,
  active: Id,
  offered: ReadonlyArray<Id>,
): ReadonlyArray<Id> {
  const kept = previous.filter((id) => id === active || offered.includes(id));
  const next = kept.includes(active) ? kept : [...kept, active];
  return next.length === previous.length && next.every((id, at) => id === previous[at])
    ? previous
    : next;
}
