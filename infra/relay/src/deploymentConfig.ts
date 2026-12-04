export const MANAGED_ENDPOINT_ZONE_OWNER_STAGE = "prod";

/**
 * Mirrors how Alchemy's physical-name helper sanitizes a name after adding the
 * stage, so resources named explicitly match the ones it names.
 */
function relayStageSlug(stage: string): string {
  return stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function relayResourceNameForStage(name: string, stage: string): string {
  return `${name}-${relayStageSlug(stage)}`;
}

export function relayOwnsManagedEndpointZone(stage: string): boolean {
  return stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE;
}
