import {
  CLIENT_LABS_SETTING_KEYS,
  DEFAULT_CLIENT_SETTINGS,
  isTelemetryTier,
  lowerTelemetryTier,
  type ClientSettings,
  type TelemetryTier,
} from "@t3tools/contracts/settings";
import { setClientLabsReader, setClientTelemetryTier } from "~/cloud/publicConfig";
import {
  readBrowserClientSettings,
  subscribeBrowserClientSettingsWrites,
} from "~/clientPersistenceStorage";

// The lock level from the last session, for the time before the own computer reports again: a
// saved remote computer can connect first. Storage can be blocked, which only drops this.
const LOCK_TIER_KEY = "t3code:telemetry-primary-lock";
export const readStoredLockTier = (): TelemetryTier | undefined => {
  try {
    const stored = window.localStorage.getItem(LOCK_TIER_KEY);
    return stored !== null && isTelemetryTier(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
};
export const storeLockTier = (tier: TelemetryTier | undefined): void => {
  try {
    if (tier === undefined) window.localStorage.removeItem(LOCK_TIER_KEY);
    else window.localStorage.setItem(LOCK_TIER_KEY, tier);
  } catch {}
};

function applyTier(
  tier: TelemetryTier | null,
  lock: TelemetryTier | undefined,
  settings: () => ClientSettings,
) {
  setClientLabsReader(() => {
    const current = settings();
    return CLIENT_LABS_SETTING_KEYS.filter((key) => current[key]);
  });
  setClientTelemetryTier(
    tier !== null && lock !== undefined ? lowerTelemetryTier(lock, tier) : tier,
  );
}

let live = false;

export function applyDeviceTelemetry(
  tier: TelemetryTier | null,
  lock: TelemetryTier | undefined,
  settings: () => ClientSettings,
) {
  live = true;
  applyTier(tier, lock, settings);
}

/** Before the settings store starts, read the same saved consent without mounting UI services. */
export function watchSavedTelemetry() {
  const update = () => {
    if (live) return;
    try {
      const settings = readBrowserClientSettings() ?? DEFAULT_CLIENT_SETTINGS;
      applyTier(settings.telemetryTier, readStoredLockTier(), () => settings);
    } catch {
      setClientTelemetryTier(null);
    }
  };
  update();
  return subscribeBrowserClientSettingsWrites(update);
}
