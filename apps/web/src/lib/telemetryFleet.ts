import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import {
  isTelemetryTierBelow,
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
  type LocalTelemetryChoice,
  type TelemetryHost,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "./telemetryFleet.logic";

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

type PrimaryTelemetryLock = TelemetryHost & { readonly status: ServerTelemetryStatus };

const hostsAtom = telemetryHostsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/**
 * The lock of this device's own computer: the desktop app's server, or the server this page was
 * opened from. Undefined until that computer reports a status. While it is offline the last
 * lock it reported stays: a disconnect must not let this device send what the lock held back.
 */
const primaryLockStateAtom = Atom.make((get): PrimaryTelemetryLock | null | undefined => {
  const primary = get(primaryEnvironmentIdAtom);
  const host = get(hostsAtom).find((candidate) => candidate.environmentId === primary);
  if (host?.status === undefined) {
    return Option.getOrUndefined(get.self<PrimaryTelemetryLock | null | undefined>());
  }
  return host.status.lockedBy === undefined ? null : { ...host, status: host.status };
}).pipe(Atom.withLabel("web-primary-telemetry-lock-state"));

/**
 * This device's own computer, when an environment variable or a managed policy locks its level.
 * The lock is that computer's, so it is never saved as this device's choice and never spreads to
 * other computers.
 */
export const primaryTelemetryLockAtom = Atom.make(
  (get): PrimaryTelemetryLock | null => get(primaryLockStateAtom) ?? null,
).pipe(Atom.withLabel("web-primary-telemetry-lock"));

// The lock level from the last session, for the time before the own computer reports again: a
// saved remote computer can connect first. Storage can be blocked, which only drops this.
const LOCK_TIER_KEY = "t3code:telemetry-primary-lock";
const readStoredLockTier = (): TelemetryTier | undefined => {
  try {
    const stored = window.localStorage.getItem(LOCK_TIER_KEY);
    return stored !== null && isTelemetryTier(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
};
const storeLockTier = (tier: TelemetryTier | undefined): void => {
  try {
    if (tier === undefined) window.localStorage.removeItem(LOCK_TIER_KEY);
    else window.localStorage.setItem(LOCK_TIER_KEY, tier);
  } catch {}
};

// The level the user chose for this device. A lock on its own computer caps what it sends: a
// person who set DO_NOT_TRACK there does not expect this device to give its IDs to other
// computers. The cap only lowers, and it is never saved as a choice.
let chosenTier: TelemetryTier | null = null;
const applyDeviceTier = () => {
  const state = appAtomRegistry.get(primaryLockStateAtom);
  if (state !== undefined) storeLockTier(state?.status.effectiveTier);
  const lock = state === undefined ? readStoredLockTier() : state?.status.effectiveTier;
  setClientTelemetryTier(
    chosenTier !== null && lock !== undefined && isTelemetryTierBelow(lock, chosenTier)
      ? lock
      : chosenTier,
  );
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
