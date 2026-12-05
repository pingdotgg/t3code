import {
  type EnvironmentId,
  type HostResourcesSnapshot,
  type ProjectId,
  type ProviderInstanceId,
  resolveReportedProviderEnabled,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { type AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentProject } from "./state/models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
} from "./state/projectGrouping.ts";

const HOST_RESOURCES_FRESH_MS = 15_000;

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
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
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
        ? resolveReportedProviderEnabled(settings, input.projectId, provider)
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
export function createHostResourcesAtom(server: {
  readonly hostResources: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<HostResourcesSnapshot, unknown>>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  return Atom.family((environmentIdsKey: string) =>
    Atom.make((get) => {
      // oxlint-disable-next-line effecttsgo/global-date -- An atom read runs outside any Effect.
      const evaluatedAt = Date.now();
      const resources = (
        environmentIdsKey === "" ? [] : (environmentIdsKey.split("\n") as EnvironmentId[])
      ).map((environmentId) => {
        const result = get(server.hostResources({ environmentId, input: {} }));
        return {
          environmentId,
          resources: result._tag === "Success" ? result.value : null,
          receivedAt: result._tag === "Success" ? result.timestamp : 0,
          alwaysOn: get(server.configValueAtom(environmentId))?.environment.alwaysOn,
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
        // oxlint-disable-next-line effecttsgo/global-timers -- An atom read runs outside any Effect.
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

/**
 * The project each machine would run a new thread in: the selected project on its own machine, and
 * the first project of the selected project's group on every other machine.
 */
export function balancedProjectCopies(
  selected: EnvironmentProject | null,
  projects: ReadonlyArray<EnvironmentProject>,
  grouping: ProjectGroupingSettings,
): ReadonlyMap<EnvironmentId, EnvironmentProject> {
  const copies = new Map<EnvironmentId, EnvironmentProject>();
  if (selected === null) return copies;
  copies.set(selected.environmentId, selected);
  const group = deriveLogicalProjectKeyFromSettings(selected, grouping);
  for (const project of projects) {
    if (
      !copies.has(project.environmentId) &&
      deriveLogicalProjectKeyFromSettings(project, grouping) === group
    ) {
      copies.set(project.environmentId, project);
    }
  }
  return copies;
}

/** The machines a draft may move to: connected, not Manual only, and able to run the draft. */
export function balancingCandidates<Copy extends { readonly environmentId: EnvironmentId }>(input: {
  readonly copies: Iterable<Copy>;
  readonly weights: Readonly<Record<string, number>>;
  readonly connected: (environmentId: EnvironmentId) => boolean;
  /** The draft's provider, model, and thread references work on this copy. */
  readonly runs: (copy: Copy) => boolean;
}): ReadonlyArray<Copy> {
  return [...input.copies].filter(
    (copy) =>
      (input.weights[copy.environmentId] ?? 50) > 0 &&
      input.connected(copy.environmentId) &&
      input.runs(copy),
  );
}

export type AutoBalanceStatus = "checking" | "unavailable" | "balanced";

/** What a draft's machine control says while Auto balance owns it; null shows the machine. */
export function autoBalanceStatus(input: {
  readonly automatic: boolean;
  readonly balanced: boolean;
  /** Something the draft holds (a branch, attachments) keeps it on the machine on screen. */
  readonly pinned: boolean;
  /** Host resources or an import are still being read. */
  readonly waiting: boolean;
  readonly hasWinner: boolean;
}): AutoBalanceStatus | null {
  if (!input.automatic) return null;
  if (input.balanced) return "balanced";
  if (input.pinned) return null;
  return input.waiting || input.hasWinner ? "checking" : "unavailable";
}
