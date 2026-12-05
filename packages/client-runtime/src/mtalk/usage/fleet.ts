export function needsFleetConnection(
  environmentId: string,
  savedEnvironmentIds: ReadonlySet<string> | undefined,
) {
  return savedEnvironmentIds?.has(environmentId) !== true;
}
