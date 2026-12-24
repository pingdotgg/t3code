/** The machine after the current one in the list, skipping those that cannot be picked. */
export function nextEnvironmentId<
  T extends { readonly environmentId: string; readonly unavailableReason?: string | null },
>(environments: ReadonlyArray<T>, currentId: string | null): T["environmentId"] | null {
  if (environments.length < 2) return null;
  const index = environments.findIndex((environment) => environment.environmentId === currentId);
  for (let step = 1; step <= environments.length; step++) {
    const next = environments[(index + step) % environments.length];
    if (next && next.environmentId !== currentId && !next.unavailableReason) {
      return next.environmentId;
    }
  }
  return null;
}
