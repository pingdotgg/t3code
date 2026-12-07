import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { CLOUD_ACCOUNT_DRIVERS, ROUTED_ACCOUNT_DRIVERS } from "@t3tools/shared/usageLimits";
import {
  isProviderInstancePickerReady,
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../providerInstances";

const usable = (entry: ProviderInstanceEntry) =>
  entry.isAvailable &&
  entry.status !== "disabled" &&
  entry.snapshot.auth.status !== "unauthenticated";

/**
 * One account per routed driver to stand for it in a picker: a usable account first, then a
 * ready one, then `preferred`, then the driver's default.
 */
function driverAccounts(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  drivers: ReadonlySet<string>,
  preferred?: ProviderInstanceId,
): Map<ProviderDriverKind, ProviderInstanceEntry> {
  const rank = (entry: ProviderInstanceEntry) =>
    (usable(entry) ? 8 : 0) +
    (isProviderInstancePickerReady(entry) ? 4 : 0) +
    (entry.instanceId === preferred ? 2 : 0) +
    (entry.isDefault ? 1 : 0);
  const byDriver = new Map<ProviderDriverKind, ProviderInstanceEntry>();
  for (const entry of entries) {
    if (!drivers.has(entry.driverKind) || !isProviderInstancePickerVisible(entry)) {
      continue;
    }
    const current = byDriver.get(entry.driverKind);
    if (!current || rank(entry) > rank(current)) byDriver.set(entry.driverKind, entry);
  }
  return byDriver;
}

const asDriver = (entry: ProviderInstanceEntry): ProviderInstanceEntry => ({
  ...entry,
  displayName: PROVIDER_DISPLAY_NAMES[entry.driverKind] ?? entry.displayName,
  accentColor: undefined,
});

function canShareDriverModels(
  standIn: ProviderInstanceEntry,
  sibling: ProviderInstanceEntry,
  lock?: {
    readonly lockedProvider?: ProviderDriverKind | null | undefined;
    readonly lockedContinuationGroupKey?: string | null | undefined;
  },
): boolean {
  if (
    sibling.driverKind !== standIn.driverKind ||
    sibling.instanceId === standIn.instanceId ||
    !isProviderInstancePickerVisible(sibling) ||
    !usable(sibling)
  ) {
    return false;
  }
  if (!lock?.lockedProvider) return true;
  if (lock.lockedContinuationGroupKey) {
    return sibling.continuationGroupKey === lock.lockedContinuationGroupKey;
  }
  return standIn.driverKind !== "antigravity";
}

function withSiblingDriverModels(
  standIn: ProviderInstanceEntry,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  lock?: {
    readonly lockedProvider?: ProviderDriverKind | null | undefined;
    readonly lockedContinuationGroupKey?: string | null | undefined;
  },
): ProviderInstanceEntry {
  const seen = new Set(standIn.models.map((model) => model.slug));
  let merged = standIn.models;
  for (const sibling of entries) {
    if (!canShareDriverModels(standIn, sibling, lock)) {
      continue;
    }
    for (const model of sibling.models) {
      if (seen.has(model.slug)) continue;
      if (merged === standIn.models) merged = [...standIn.models];
      seen.add(model.slug);
      (merged as Array<(typeof standIn.models)[number]>).push(model);
    }
  }
  return merged === standIn.models ? standIn : { ...standIn, models: merged };
}

/**
 * The usable account of a condensed driver that offers `model`, so picking a sibling-only model
 * from the driver's merged list resolves to an instance that carries its capabilities and catalog.
 */
export function resolveAutoPickedModelInstance(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  instanceId: ProviderInstanceId,
  model: string,
): ProviderInstanceId {
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  if (entry === undefined || !ROUTED_ACCOUNT_DRIVERS.has(entry.driverKind)) return instanceId;
  const offersModel = (candidate: ProviderInstanceEntry) =>
    candidate.models.length === 0 ||
    candidate.models.some((item) => item.slug === model || item.aliases?.includes(model));
  if (offersModel(entry)) return instanceId;
  return (
    entries.find(
      (sibling) =>
        sibling.driverKind === entry.driverKind &&
        sibling.instanceId !== instanceId &&
        isProviderInstancePickerVisible(sibling) &&
        usable(sibling) &&
        offersModel(sibling),
    )?.instanceId ?? instanceId
  );
}

/**
 * The picker rail for a draft that starts a cloud environment: one entry per cloud-capable driver,
 * labeled as the driver because the manager routes to the account with the most usage left. The entry
 * is a real local instance so its id rides along as the provision hint, with the hint's own models.
 * Ready whenever the hint is not known signed out: the box, not this host, runs the agent.
 */
export function cloudProviderEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  return [...driverAccounts(entries, CLOUD_ACCOUNT_DRIVERS).values()].map((entry) => ({
    ...asDriver(entry),
    status: usable(entry) ? "ready" : entry.status,
  }));
}

/**
 * The picker rail of an environment that picks each chat's account itself
 * (`autoPickProviderAccounts`): each routed driver once, in place of its accounts. The selected
 * account stands for its driver when usable, so a thread shows the account it runs on, and carries
 * every model offered by any usable account of that driver so account routing can pick one.
 */
export function accountPickedProviderEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  selectedInstanceId: ProviderInstanceId,
  lock?: {
    readonly lockedProvider?: ProviderDriverKind | null | undefined;
    readonly lockedContinuationGroupKey?: string | null | undefined;
  },
): ReadonlyArray<ProviderInstanceEntry> {
  const accounts = driverAccounts(entries, ROUTED_ACCOUNT_DRIVERS, selectedInstanceId);
  const shown = new Set<ProviderDriverKind>();
  return entries.flatMap((entry) => {
    const account = accounts.get(entry.driverKind);
    if (account === undefined) return [entry];
    if (shown.has(entry.driverKind)) return [];
    shown.add(entry.driverKind);
    return [asDriver(withSiblingDriverModels(account, entries, lock))];
  });
}

/**
 * The model picker's rail and selection for a composer: the cloud drivers while its draft will
 * start a cloud environment, or each driver once while its environment picks accounts, where a
 * draft still pinned to another account of a driver shows as that driver's row; otherwise the
 * composer's own instances.
 */
export function cloudProviderPicker(input: {
  readonly startsCloudEnvironment: boolean;
  readonly autoPickAccounts: boolean;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedInstanceId: ProviderInstanceId;
  readonly lockedProvider?: ProviderDriverKind | null | undefined;
  readonly lockedContinuationGroupKey?: string | null | undefined;
}) {
  const { entries, selectedProvider, selectedInstanceId } = input;
  const instanceEntries = input.startsCloudEnvironment
    ? cloudProviderEntries(entries)
    : input.autoPickAccounts
      ? accountPickedProviderEntries(entries, selectedInstanceId, {
          lockedProvider: input.lockedProvider,
          lockedContinuationGroupKey: input.lockedContinuationGroupKey,
        })
      : entries;
  const condensedDriver =
    input.startsCloudEnvironment ||
    (input.autoPickAccounts && ROUTED_ACCOUNT_DRIVERS.has(selectedProvider));
  const activeInstanceId =
    (condensedDriver
      ? instanceEntries.find((entry) => entry.driverKind === selectedProvider)?.instanceId
      : undefined) ?? selectedInstanceId;
  return { instanceEntries, activeInstanceId };
}
