import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createTelemetryFleet,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "@t3tools/client-runtime/state/telemetry-fleet";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { setClientTelemetryEnabled } from "./diagnosticsSetting";
import { setCrashReportsEnabled } from "./observe";
import { mobileTelemetryChoice } from "./telemetryChoice";

/** Crash reports and connection traces are on at Minimal and Full, and off until the level loads. */
export const telemetryFleet = createTelemetryFleet({
  registry: appAtomRegistry,
  hostsAtom: telemetryHostsAtom({
    presentationsAtom: environmentPresentations.presentationsAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
  }),
  writeHost: telemetryHostWriter(appAtomRegistry, serverEnvironment.setTelemetryTier),
  readLocal: () => {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    if (AsyncResult.isSuccess(preferences)) return mobileTelemetryChoice(preferences.value);
    // A read that failed may hide an opt-out, so it is Off with no time. Null is only for loading.
    return AsyncResult.isFailure(preferences) ? { tier: "off" } : null;
  },
  subscribeLocal: (listener) => appAtomRegistry.subscribe(mobilePreferencesAtom, listener),
  saveLocal: ({ tier, updatedAt }) =>
    runAtomCommand(
      appAtomRegistry,
      saveMobilePreferences,
      { telemetryTier: tier, telemetryTierUpdatedAt: updatedAt },
      { reportFailure: false },
    ).then(AsyncResult.isSuccess),
  applyLocalEffects: (tier) => {
    setClientTelemetryEnabled(tier !== null && tier !== "off");
    // An unknown level sends nothing and records no choice, so earlier reports are kept.
    if (tier !== null) void setCrashReportsEnabled(tier !== "off");
  },
});
