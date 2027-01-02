import {
  CLIENT_LABS_SETTING_KEYS,
  isTelemetryTier,
  type TelemetryTier,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { setClientLabsReader, setClientTelemetryTier } from "~/cloud/publicConfig";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  persistClientSettingsUpdate,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

import {
  createTelemetryFleet,
  deviceTelemetryTier,
  type LocalTelemetryChoice,
  nextPrimaryTelemetryLock,
  type PrimaryTelemetryLock,
  TELEMETRY_PRIMARY_LOCK_STORAGE_KEY,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "@t3tools/client-runtime/telemetry-fleet";

/** This browser's saved choice. `null` until the settings load, and while they cannot be read. */
function readLocalTelemetryChoice(): LocalTelemetryChoice {
  if (!getClientSettingsHydratedSnapshot()) return null;
  const { telemetryTier, telemetryTierUpdatedAt } = getClientSettings();
  return { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt };
}

function subscribeLocalTelemetryChoice(listener: () => void): () => void {
  const stops = [subscribeClientSettings(listener), subscribeClientSettingsHydration(listener)];
  return () => stops.forEach((stop) => stop());
}

setClientLabsReader(() => {
  const settings = getClientSettings();
  return CLIENT_LABS_SETTING_KEYS.filter((key) => settings[key]);
});

const hostsAtom = telemetryHostsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

const primaryLockStateAtom = Atom.make((get) =>
  nextPrimaryTelemetryLock(
    get(hostsAtom),
    get(primaryEnvironmentIdAtom),
    Option.getOrUndefined(get.self<PrimaryTelemetryLock | null | undefined>()),
  ),
).pipe(Atom.withLabel("web-primary-telemetry-lock-state"));

/**
 * This device's own computer, when an environment variable or a managed policy locks its level.
 * The lock is that computer's, so it is never saved as this device's choice and never spreads to
 * other computers.
 */
export const primaryTelemetryLockAtom = Atom.make(
  (get): PrimaryTelemetryLock | null => get(primaryLockStateAtom) ?? null,
).pipe(Atom.withLabel("web-primary-telemetry-lock"));

// Storage can be blocked, which only drops the lock level from the last session.
const readStoredLockTier = (): TelemetryTier | undefined => {
  try {
    const stored = window.localStorage.getItem(TELEMETRY_PRIMARY_LOCK_STORAGE_KEY);
    return stored !== null && isTelemetryTier(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
};
const storeLockTier = (tier: TelemetryTier | undefined): void => {
  try {
    if (tier === undefined) window.localStorage.removeItem(TELEMETRY_PRIMARY_LOCK_STORAGE_KEY);
    else window.localStorage.setItem(TELEMETRY_PRIMARY_LOCK_STORAGE_KEY, tier);
  } catch {}
};

// The level the user chose for this device, before a lock on its own computer caps it.
let chosenTier: TelemetryTier | null = null;
const applyDeviceTier = () => {
  const state = appAtomRegistry.get(primaryLockStateAtom);
  if (state !== undefined) storeLockTier(state?.status.effectiveTier);
  const lock = state === undefined ? readStoredLockTier() : state?.status.effectiveTier;
  setClientTelemetryTier(deviceTelemetryTier(chosenTier, lock));
};

export const telemetryFleet = createTelemetryFleet({
  registry: appAtomRegistry,
  hostsAtom,
  writeHost: telemetryHostWriter(appAtomRegistry, serverEnvironment.setTelemetryTier),
  readLocal: readLocalTelemetryChoice,
  subscribeLocal: subscribeLocalTelemetryChoice,
  saveLocal: ({ tier, updatedAt }) =>
    persistClientSettingsUpdate((current) => ({
      ...current,
      telemetryTier: tier,
      telemetryTierUpdatedAt: updatedAt,
    })).then(() => true),
  applyLocalEffects: (tier) => {
    chosenTier = tier;
    applyDeviceTier();
  },
});

// Hosted startup and the app can overlap. Keep one set of listeners until both release it.
const telemetryAtom = Atom.make((get) => {
  get.addFinalizer(telemetryFleet.start());
  get.subscribe(primaryLockStateAtom, applyDeviceTier, { immediate: true });
});

/** Keeps this device and its computers in step, and this device under a lock on its own computer. */
export function startTelemetry(): () => void {
  return appAtomRegistry.mount(telemetryAtom);
}
