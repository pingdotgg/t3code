export function needsFleetConnection(
  environmentId: string,
  savedEnvironments: readonly { readonly environmentId: string }[] = [],
) {
  const savedIds = new Set(savedEnvironments.map((environment) => environment.environmentId));
  return !savedIds.has(environmentId);
}
