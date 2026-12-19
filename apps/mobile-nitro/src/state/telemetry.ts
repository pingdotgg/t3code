import {
  createTelemetryFleet,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "@t3tools/client-runtime/state/telemetry-fleet";

import { environmentPresentations } from "./environments.ts";
import { preferencesAtom, preferencesLoadedAtom, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

/**
 * This client sends no telemetry of its own: it has no crash reporter and no connection traces.
 * Its level is the choice it applies to the computers it reaches.
 */
export const telemetryFleet = createTelemetryFleet({
  registry: appAtomRegistry,
  hostsAtom: telemetryHostsAtom({
    presentationsAtom: environmentPresentations.presentationsAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
  }),
  writeHost: telemetryHostWriter(appAtomRegistry, serverEnvironment.setTelemetryTier),
  readLocal: () => {
    if (!appAtomRegistry.get(preferencesLoadedAtom)) return null;
    const { telemetryTier, telemetryTierUpdatedAt } = appAtomRegistry.get(preferencesAtom);
    return { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt ?? undefined };
  },
  subscribeLocal: (listener) => {
    const stops = [
      appAtomRegistry.subscribe(preferencesAtom, listener),
      appAtomRegistry.subscribe(preferencesLoadedAtom, listener),
    ];
    return () => stops.forEach((stop) => stop());
  },
  saveLocal: ({ tier, updatedAt }) =>
    savePreferences({ telemetryTier: tier, telemetryTierUpdatedAt: updatedAt }).then(() => true),
  applyLocalEffects: () => {},
});
