import {
  type EnvironmentId,
  type HostResourcesSnapshot,
  type ProjectId,
  type ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { type AsyncResult, Atom } from "effect/reactivity";

const HOST_RESOURCES_FRESH_MS = 15_000;

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const { environmentId, resources, receivedAt, weight } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > HOST_RESOURCES_FRESH_MS ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    if (memoryAvailable <= 0.05) continue;
    const score = weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable;
    if (score > bestScore) {
      selected = environmentId;
      bestScore = score;
    }
  }
  return selected;
}

/** Snaps a stored weight onto Prefer, Normal, Less often, or Manual only. */
export function loadPreferenceForWeight(weight: number | undefined): 100 | 50 | 25 | 0 {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

/** Whether a machine can run the draft's provider for its copy of the project. Null matches any. */
export function canLoadBalanceProvider(input: {
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly settings: ServerConfig["settings"] | undefined;
  readonly projectId: ProjectId | null;
  readonly instanceId: ProviderInstanceId | null;
  readonly driver: string | null;
}): boolean {
  const { settings } = input;
  return (input.providers ?? []).some(
    (provider) =>
      (input.instanceId === null || provider.instanceId === input.instanceId) &&
      (input.driver === null || provider.driver === input.driver) &&
      (settings
        ? resolveProjectProviderInstanceEnabled(settings, input.projectId, provider.instanceId)
        : provider.enabled) &&
      provider.installed &&
      provider.status !== "error" &&
      provider.auth.status !== "unauthenticated" &&
      provider.availability !== "unavailable",
  );
}

/**
 * Host resources for a newline-joined list of machines, keyed by content because callers
 * derive the list every render. Pass the result to `selectLoadBalancedEnvironment`.
 */
export function createHostResourcesAtom(
  hostResources: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>>,
) {
  return Atom.family((environmentIdsKey: string) =>
    Atom.make((get) => {
      // @effect-diagnostics-next-line globalDate:off -- an atom read, outside any Effect.
      const evaluatedAt = Date.now();
      const resources = (
        environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
      ).map((environmentId) => {
        const result = get(hostResources({ environmentId, input: {} }));
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: result._tag === "Success" ? result.timestamp : 0,
          pending: result._tag === "Initial" || result.waiting,
          failed: result._tag === "Failure",
        };
      });
      // Re-read when the next fresh snapshot ages out, so a frozen evaluatedAt never selects it.
      const nextExpiry = Math.min(
        ...resources
          .map((resource) => resource.receivedAt + HOST_RESOURCES_FRESH_MS)
          .filter((expiresAt) => expiresAt >= evaluatedAt),
      );
      if (Number.isFinite(nextExpiry)) {
        // @effect-diagnostics-next-line globalTimers:off -- an atom read, outside any Effect.
        const timer = setTimeout(() => get.refreshSelf(), nextExpiry - evaluatedAt + 1);
        get.addFinalizer(() => clearTimeout(timer));
      }
      return { evaluatedAt, resources };
    }),
  );
}

export function selectLoadBalancedEnvironment(
  snapshot: Atom.Type<ReturnType<ReturnType<typeof createHostResourcesAtom>>>,
  weights: Readonly<Record<string, number>>,
) {
  const pending = snapshot.resources.some((resource) => resource.pending);
  const environmentId = chooseLoadBalancedEnvironment(
    snapshot.resources.map((resource) => ({
      ...resource,
      weight: weights[resource.environmentId] ?? 50,
    })),
    snapshot.evaluatedAt,
  ) as EnvironmentId | null;
  return {
    pending,
    environmentId,
    failed:
      !pending && environmentId === null && snapshot.resources.some((resource) => resource.failed),
  };
}
