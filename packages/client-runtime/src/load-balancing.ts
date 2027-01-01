import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";

import { isProviderSnapshotPickerReady } from "./state/providerInstanceDisplay.ts";

/** Whether Auto balance may start a thread on this provider. `settings` are its machine's. */
export function providerTakesBalancedThreads(
  provider: ServerProvider,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> | undefined,
  projectId: ProjectId | null,
): boolean {
  return (
    (settings ? resolveReportedProviderEnabled(settings, projectId, provider) : provider.enabled) &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

// A custom model lives in its own machine's settings, which the draft's machine does not read.
function asCatalogModel(model: ServerProvider["models"][number]) {
  return model.isCustom ? { ...model, isCustom: false } : model;
}

function withProvider<P extends ServerProvider>(base: P, other: P, otherIsRemote: boolean): P {
  const slugs = new Set(base.models.map((model) => model.slug));
  const models = other.models.filter((model) => !slugs.has(model.slug));
  const named = new Map(base.subProviders?.map((subProvider) => [subProvider.name, subProvider]));
  // A backend signed in on either machine can run its models there.
  const backends = (other.subProviders ?? []).filter((subProvider) => {
    const known = named.get(subProvider.name);
    return known === undefined
      ? true
      : known.unavailableReason !== undefined && subProvider.unavailableReason === undefined;
  });
  if (models.length === 0 && backends.length === 0) return base;
  const replaced = new Map(backends.map((subProvider) => [subProvider.name, subProvider]));
  return {
    ...base,
    models: [...base.models, ...(otherIsRemote ? models.map(asCatalogModel) : models)],
    ...(backends.length > 0
      ? {
          subProviders: [
            ...(base.subProviders ?? []).map(
              (subProvider) => replaced.get(subProvider.name) ?? subProvider,
            ),
            ...backends.filter((subProvider) => !named.has(subProvider.name)),
          ],
        }
      : {}),
  };
}

/**
 * What the model picker of an Auto balance draft offers: the draft machine's providers, with the
 * models the other machines it may run on offer. `others` holds, per machine, the providers that
 * take balanced threads. The draft's machine is returned as it came when they add nothing.
 */
export function mergeBalancedProviders<P extends ServerProvider>(
  local: ReadonlyArray<P>,
  others: ReadonlyArray<ReadonlyArray<P>>,
): {
  readonly providers: ReadonlyArray<P>;
  /** Instances another machine runs, whatever the draft machine's own settings say. */
  readonly runElsewhere: ReadonlySet<ProviderInstanceId>;
} {
  const runElsewhere = new Set<ProviderInstanceId>();
  const merged = [...local];
  const indexes = new Map(local.map((provider, index) => [provider.instanceId, index]));
  for (const provider of others.flat()) {
    const index = indexes.get(provider.instanceId);
    if (index === undefined) {
      indexes.set(provider.instanceId, merged.length);
      merged.push({ ...provider, models: provider.models.map(asCatalogModel) });
      runElsewhere.add(provider.instanceId);
      continue;
    }
    const current = merged[index]!;
    if (current.driver !== provider.driver) continue;
    runElsewhere.add(provider.instanceId);
    // An instance that cannot run here must not hide the models of a machine where it can.
    merged[index] =
      !isProviderSnapshotPickerReady(current) && isProviderSnapshotPickerReady(provider)
        ? withProvider({ ...provider, models: provider.models.map(asCatalogModel) }, current, false)
        : withProvider(current, provider, true);
  }
  return {
    providers: merged.every((provider, index) => provider === local[index]) ? local : merged,
    runElsewhere,
  };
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
