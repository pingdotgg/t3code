import {
  type BackgroundActivityProfile,
  type BackgroundActivitySettings,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  normalizeBackgroundActivitySettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import { msg, type Msg } from "gt-i18n";

export const BACKGROUND_ACTIVITY_PROFILES = [
  "balanced",
  "performance",
  "battery-saver",
] as const satisfies ReadonlyArray<BackgroundActivityProfile>;

export const BACKGROUND_ACTIVITY_PROFILE_LABELS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
};

export type BackgroundActivityProfileOption = BackgroundActivityProfile | "advanced";

export const BACKGROUND_ACTIVITY_PROFILE_OPTION_LABELS: Record<
  BackgroundActivityProfileOption,
  string | Msg
> = {
  ...BACKGROUND_ACTIVITY_PROFILE_LABELS,
  advanced: msg({ context: "background activity power profile" })`Advanced`,
};

export const BACKGROUND_ACTIVITY_PROFILE_DESCRIPTIONS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Pauses probes for idle clients, locked hosts, or low power mode."),
  performance: msg(
    "Allows scoped background probes while any subscribed client remains connected.",
  ),
  "battery-saver": msg("Also pauses background probes when the host or client is on battery."),
};

/** Settings that match no profile exactly, such as a changed interval, count as advanced. */
export function resolveBackgroundActivityProfileOption(
  settings: ServerSettings,
): BackgroundActivityProfileOption {
  const resolved = resolveServerBackgroundActivitySettings(settings);
  const normalized = normalizeBackgroundActivitySettings({
    schemaVersion: 1,
    profile: "custom",
    baseProfile: resolved.profile,
    overrides: {
      automaticGitFetchInterval: resolved.automaticGitFetchInterval,
      providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
      hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
      hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
      pauseWhenHostLocked: resolved.pauseWhenHostLocked,
      pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
      pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
      pauseWhenOnBattery: resolved.pauseWhenOnBattery,
    },
  });
  return normalized.profile === "custom" ? "advanced" : normalized.profile;
}

/** Picks a profile and drops the advanced overrides, as web's profile menu does. */
export function backgroundActivityProfileSettings(profile: BackgroundActivityProfile): {
  readonly backgroundActivity: BackgroundActivitySettings;
} {
  return { backgroundActivity: { schemaVersion: 1, profile, overrides: {} } };
}
