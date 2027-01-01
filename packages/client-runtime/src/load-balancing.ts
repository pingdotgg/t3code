import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { resolveSelectableModel } from "@t3tools/shared/model";

interface InstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
}

interface ModelOption {
  readonly slug: string;
  readonly name: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly isCustom?: boolean;
  readonly isUnavailable?: boolean;
}

/** A machine automatic routing may use, with the provider instances that can run there now. */
export interface MachineModels<
  Entry extends InstanceEntry = InstanceEntry,
  Option extends ModelOption = ModelOption,
> {
  readonly environmentId: EnvironmentId;
  readonly instances: ReadonlyArray<{
    readonly entry: Entry;
    readonly options: ReadonlyArray<Option>;
  }>;
}

/** The machines that offer every selected model, or none when no machine does. */
export function environmentsOfferingModels(
  machines: ReadonlyArray<MachineModels>,
  selections: ReadonlyArray<Pick<ModelSelection, "instanceId" | "model">>,
  currentEnvironmentId: EnvironmentId | null,
): EnvironmentId[] {
  if (selections.length === 0) return [];
  // A selection names only the instance; its driver is the one the current machine gives that id.
  const drivers = new Map(
    machines
      .find(({ environmentId }) => environmentId === currentEnvironmentId)
      ?.instances.map(({ entry }) => [entry.instanceId, entry.driverKind]),
  );
  const offering = (exact: boolean) =>
    machines
      .filter(({ instances }) =>
        selections.every(({ instanceId, model }) =>
          instances.some((instance) => {
            const { entry } = instance;
            if (
              entry.instanceId !== instanceId ||
              (drivers.get(instanceId) ?? entry.driverKind) !== entry.driverKind
            )
              return false;
            const resolved = resolveSelectableModel(entry.driverKind, model, instance.options);
            return exact ? resolved === model : resolved !== null;
          }),
        ),
      )
      .map(({ environmentId }) => environmentId);
  // An alias can name a different model on another machine, so the model itself wins.
  const exact = offering(true);
  return exact.length > 0 ? exact : offering(false);
}

/** Adds what the other machines offer to the current machine's picker lists. */
export function mergeMachineModels<Entry extends InstanceEntry, Option extends ModelOption>(input: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<Entry>;
  readonly optionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<Option>>;
  readonly machines: ReadonlyArray<MachineModels<Entry, Option>>;
  /** Models hidden on the current machine stay hidden when another machine shows them. */
  readonly hiddenModels: (instanceId: ProviderInstanceId) => ReadonlyArray<string>;
}) {
  const entries = new Map(input.entries.map((entry) => [entry.instanceId, entry]));
  const optionsByInstance = new Map(input.optionsByInstance);
  const runnable = new Set(
    input.machines
      .find(({ environmentId }) => environmentId === input.environmentId)
      ?.instances.map(({ entry }) => entry.instanceId),
  );
  const listedByInstance = new Map<ProviderInstanceId, Map<string, Option>>();
  for (const { environmentId, instances } of input.machines) {
    if (environmentId === input.environmentId) continue;
    for (const { entry, options } of instances) {
      const { instanceId } = entry;
      const known = entries.get(instanceId);
      // A selection names only the instance, so one id cannot stand for two drivers.
      if (known && known.driverKind !== entry.driverKind) continue;
      let listed = listedByInstance.get(instanceId);
      if (!listed) {
        const local = runnable.has(instanceId) ? (optionsByInstance.get(instanceId) ?? []) : [];
        listed = new Map(local.map((option) => [option.slug, option]));
        listedByInstance.set(instanceId, listed);
        if (!runnable.has(instanceId)) entries.set(instanceId, entry);
      }
      const hidden = new Set(input.hiddenModels(instanceId));
      for (const option of options) {
        if (!option.isCustom && hidden.has(option.slug)) continue;
        const held = listed.get(option.slug);
        if (!held || held.isUnavailable) listed.set(option.slug, option);
      }
    }
  }
  for (const [instanceId, listed] of listedByInstance)
    optionsByInstance.set(instanceId, [...listed.values()]);
  return { entries: [...entries.values()], optionsByInstance };
}

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const { environmentId, resources, receivedAt, weight, alwaysOn } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    if (resources.availableMemoryBytes <= resources.totalMemoryBytes * 0.05) continue;
    // Free memory in GiB, on a log scale so a large machine's memory cannot outweigh a busy CPU.
    const memoryAvailable = Math.log1p(resources.availableMemoryBytes / 1024 ** 3);
    // Above linear so a preferred machine keeps winning over a larger idle one.
    const score =
      weight ** 1.5 * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
