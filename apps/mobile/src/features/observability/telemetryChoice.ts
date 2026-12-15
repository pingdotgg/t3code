import type { TelemetryChoice } from "@t3tools/client-runtime/state/telemetry-fleet";

import type { Preferences } from "../../persistence/mobile-preferences";

/**
 * The phone's telemetry choice. Before the three levels it had a switch for crash reports and one
 * for connection traces; either one turned off still reads as Off until the user chooses a level.
 */
export function mobileTelemetryChoice(preferences: Preferences): TelemetryChoice {
  if (preferences.telemetryTier !== undefined) {
    return { tier: preferences.telemetryTier, updatedAt: preferences.telemetryTierUpdatedAt };
  }
  const optedOut =
    preferences.crashReportsEnabled === false || preferences.connectionTracesEnabled === false;
  return { tier: optedOut ? "off" : "minimal" };
}
