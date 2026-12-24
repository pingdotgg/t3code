import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type { EnvironmentProject } from "./state/models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  type ProjectGroupingSettings,
} from "./state/projectGrouping.ts";
import { executeAtomQuery } from "./state/runtime.ts";

export const DEFAULT_LOAD_WEIGHT = 50;

export const LOAD_PREFERENCES = [
  { value: 100, label: msg("Prefer") },
  { value: DEFAULT_LOAD_WEIGHT, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

export type LoadPreference = (typeof LOAD_PREFERENCES)[number]["value"];

export function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === DEFAULT_LOAD_WEIGHT) return DEFAULT_LOAD_WEIGHT;
  if (weight === 0) return 0;
  return weight < DEFAULT_LOAD_WEIGHT ? 25 : 100;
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

interface HostLoadAtoms<E> {
  readonly hostResources: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<HostResourcesSnapshot, E>>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}

/** Asks each machine how busy it is now, and picks one. */
export async function pickLoadBalancedEnvironment<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: HostLoadAtoms<E>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly weights: Readonly<Record<string, number>>;
  readonly now: () => number;
  readonly signal?: AbortSignal;
}): Promise<EnvironmentId | null> {
  const { registry, server, weights } = input;
  const candidates = await Promise.all(
    input.environmentIds.map(async (environmentId) => {
      const result = await executeAtomQuery(
        registry,
        server.hostResources({ environmentId, input: {} }),
        {
          refresh: true,
          reportFailure: false,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
      );
      return {
        environmentId,
        resources: result._tag === "Success" ? result.value : null,
        receivedAt: input.now(),
        weight: weights[environmentId] ?? DEFAULT_LOAD_WEIGHT,
        alwaysOn: registry.get(server.configValueAtom(environmentId))?.environment.alwaysOn,
      };
    }),
  );
  return chooseLoadBalancedEnvironment(candidates, input.now()) as EnvironmentId | null;
}

interface NewThreadPlacement {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly checking?: true;
}

/**
 * Where the app itself put the next new thread, with load balancing on. The draft that opens there
 * may still move to a less busy machine; picking a machine by hand clears this.
 */
export const newThreadPlacementAtom = Atom.make<NewThreadPlacement | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("new-thread-placement"),
);

/**
 * The checkout of `project` on the machine with the most room, for a draft the app placed. Null
 * keeps the draft where it is: no other machine can take it, or the user picked one meanwhile.
 */
export async function balanceNewThread<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly server: HostLoadAtoms<E>;
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly grouping: ProjectGroupingSettings;
  readonly weights: Readonly<Record<string, number>>;
  /** Whether that checkout's machine can run the thread's provider. */
  readonly isReady: (project: EnvironmentProject) => boolean;
  readonly now: () => number;
}): Promise<EnvironmentProject | null> {
  const { project, registry } = input;
  const checking: NewThreadPlacement = {
    environmentId: project.environmentId,
    projectId: project.id,
    checking: true,
  };
  registry.set(newThreadPlacementAtom, checking);
  const groupKey = deriveLogicalProjectKeyFromSettings(project, input.grouping);
  const targets = new Map<EnvironmentId, EnvironmentProject>();
  for (const candidate of [project, ...input.projects]) {
    if (
      !targets.has(candidate.environmentId) &&
      (input.weights[candidate.environmentId] ?? DEFAULT_LOAD_WEIGHT) > 0 &&
      (candidate === project ||
        (isPickableProjectMember(candidate) &&
          deriveLogicalProjectKeyFromSettings(candidate, input.grouping) === groupKey)) &&
      input.isReady(candidate)
    ) {
      targets.set(candidate.environmentId, candidate);
    }
  }
  const others = [...targets.keys()].some((id) => id !== project.environmentId);
  const picked = others
    ? await pickLoadBalancedEnvironment({
        registry,
        server: input.server,
        environmentIds: [...targets.keys()],
        weights: input.weights,
        now: input.now,
      })
    : null;
  if (registry.get(newThreadPlacementAtom) !== checking) return null;
  registry.set(newThreadPlacementAtom, null);
  return picked === null || picked === project.environmentId ? null : (targets.get(picked) ?? null);
}
