/**
 * The server-config subscription flags of every session. The requests native sends before
 * JavaScript loads are built from the same object, so they match what the session asks for.
 */
export const serverConfigOptions = {
  omitKeybindings: true,
  usageLimitSources: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
} as const;
