import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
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

/**
 * Where the app itself put the next new thread, with load balancing on. The draft that opens there
 * takes this over with `adoptNewThreadPlacement`.
 */
export const newThreadPlacementAtom = Atom.make<{
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("new-thread-placement"));

interface DraftBalance {
  /** The app picks this draft's machine; false once the user picked one. */
  readonly auto: boolean;
  readonly checking: boolean;
}

const MANUAL: DraftBalance = { auto: false, checking: false };

/** Who picks a new-thread draft's machine, by the draft's id. */
export const draftBalanceAtom = Atom.family((draftId: string) =>
  Atom.make(MANUAL).pipe(Atom.keepAlive, Atom.withLabel(`draft-balance:${draftId}`)),
);

/** Whether `project` is where the app put a new thread, which then balances from there on. */
export function adoptNewThreadPlacement(
  registry: AtomRegistry.AtomRegistry,
  draftId: string,
  project: Pick<EnvironmentProject, "environmentId" | "id">,
): boolean {
  const placement = registry.get(newThreadPlacementAtom);
  if (placement?.environmentId !== project.environmentId || placement.projectId !== project.id)
    return false;
  registry.set(newThreadPlacementAtom, null);
  registry.set(draftBalanceAtom(draftId), { auto: true, checking: false });
  return true;
}

/** The user picked the machine: nothing moves this draft any more. */
export function keepDraftMachine(registry: AtomRegistry.AtomRegistry, draftId: string): void {
  registry.set(newThreadPlacementAtom, null);
  registry.set(draftBalanceAtom(draftId), MANUAL);
}

interface BalanceScope {
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly grouping: ProjectGroupingSettings;
}

/** `project`'s checkouts, one for each machine, its own first. */
export function projectMachines({
  grouping,
  project,
  projects,
}: BalanceScope): ReadonlyMap<EnvironmentId, EnvironmentProject> {
  const groupKey = deriveLogicalProjectKeyFromSettings(project, grouping);
  const machines = new Map([[project.environmentId, project]]);
  for (const candidate of projects) {
    if (
      !machines.has(candidate.environmentId) &&
      isPickableProjectMember(candidate) &&
      deriveLogicalProjectKeyFromSettings(candidate, grouping) === groupKey
    ) {
      machines.set(candidate.environmentId, candidate);
    }
  }
  return machines;
}

/**
 * How long a send may look for a less busy machine and wait for its project. Resolves to null, so
 * the send races it and starts where the draft is.
 */
export const balancedSendDeadline = (): Promise<null> =>
  Effect.runPromise(Effect.as(Effect.sleep("2 seconds"), null));

/**
 * The checkout of `project` on the machine with the most room, for a draft whose machine the app
 * picks. Null keeps the draft where it is: no other machine can take it, or the user picked one
 * meanwhile.
 */
export async function balanceDraft<E>(
  input: BalanceScope & {
    readonly draftId: string;
    readonly registry: AtomRegistry.AtomRegistry;
    readonly server: HostLoadAtoms<E>;
    readonly weights: Readonly<Record<string, number>>;
    /** Whether that checkout's machine can run the thread's provider. */
    readonly isReady: (project: EnvironmentProject) => boolean;
    readonly now: () => number;
  },
): Promise<EnvironmentProject | null> {
  const { project, registry } = input;
  const atom = draftBalanceAtom(input.draftId);
  if (!registry.get(atom).auto) return null;
  const targets = new Map(
    [...projectMachines(input)].filter(
      ([environmentId, candidate]) =>
        (input.weights[environmentId] ?? DEFAULT_LOAD_WEIGHT) > 0 && input.isReady(candidate),
    ),
  );
  if (![...targets.keys()].some((id) => id !== project.environmentId)) return null;
  const checking: DraftBalance = { auto: true, checking: true };
  registry.set(atom, checking);
  const picked = await pickLoadBalancedEnvironment({
    registry,
    server: input.server,
    environmentIds: [...targets.keys()],
    weights: input.weights,
    now: input.now,
  });
  if (registry.get(atom) !== checking) return null;
  registry.set(atom, { auto: true, checking: false });
  return picked === null || picked === project.environmentId ? null : (targets.get(picked) ?? null);
}
