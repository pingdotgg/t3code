import {
  WS_METHODS,
  type DeploymentListInput,
  type DeploymentListResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

/** One row's identity across list pages; hosts compare repositories case-insensitively. */
export function deploymentEntryKey(
  entry: Pick<DeploymentListResult["entries"][number], "projectId" | "host" | "repository" | "id">,
): string {
  return `${entry.projectId}\u0000${entry.host.toLowerCase()}\u0000${entry.repository.toLowerCase()}\u0000${entry.id}`;
}

/**
 * Lay a continuation page over the rows already held. A page only covers the repositories it
 * was asked to continue, so rows from other repositories stay; a row the page repeats replaces
 * the held one, so a state that moved between reads shows the newer words. Order stays
 * newest-updated first, which is how every reader hands them over.
 */
export function mergeDeploymentListPage(
  held: ReadonlyArray<DeploymentListResult["entries"][number]>,
  page: ReadonlyArray<DeploymentListResult["entries"][number]>,
): ReadonlyArray<DeploymentListResult["entries"][number]> {
  if (held.length === 0) return page;
  if (page.length === 0) return held;
  const byKey = new Map<string, DeploymentListResult["entries"][number]>();
  for (const entry of held) byKey.set(deploymentEntryKey(entry), entry);
  for (const entry of page) byKey.set(deploymentEntryKey(entry), entry);
  return [...byKey.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** Deployments are read-only: one listing query per environment, reused for a short while. */
export function createDeploymentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:deployments:list",
    tag: WS_METHODS.deploymentsList,
    staleTimeMs: 60_000,
  });
  return {
    list,
    refreshList(registry: AtomRegistry.AtomRegistry, target: DeploymentListTarget) {
      registry.refresh(list(target));
    },
  };
}

export interface DeploymentListTarget {
  readonly environmentId: EnvironmentId;
  readonly input: DeploymentListInput;
}

export interface MergedDeploymentList {
  /** One answer per environment that has one, in target order. */
  readonly answers: ReadonlyArray<readonly [EnvironmentId, DeploymentListResult]>;
  /** The first environment that failed outright; the others may still have answered. */
  readonly error: string | null;
  readonly isPending: boolean;
}

const NO_DEPLOYMENT_LISTS: MergedDeploymentList = { answers: [], error: null, isPending: false };

/**
 * One listing read across every environment at once: React cannot subscribe to a list of atoms
 * whose length changes, so the fan-out lives in one derived atom keyed by the targets. An
 * environment that fails contributes nothing rather than blanking the list. Retry reloads only
 * the environments that failed, so a read still in flight elsewhere is not restarted.
 */
export function createMergedDeploymentListAtoms<E>(
  {
    list,
    refreshList,
  }: {
    readonly list: (
      target: DeploymentListTarget,
    ) => Atom.Atom<AsyncResult.AsyncResult<DeploymentListResult, E>>;
    readonly refreshList: (
      registry: AtomRegistry.AtomRegistry,
      target: DeploymentListTarget,
    ) => void;
  },
  formatError: (cause: Cause.Cause<E>) => string,
) {
  const empty = Atom.make(NO_DEPLOYMENT_LISTS).pipe(
    Atom.withLabel("deployments:merged-list:empty"),
  );
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedDeploymentList => {
      const answers: Array<readonly [EnvironmentId, DeploymentListResult]> = [];
      let error: string | null = null;
      let isPending = false;
      for (const target of JSON.parse(key) as ReadonlyArray<DeploymentListTarget>) {
        const result = get(list(target));
        isPending ||= result.waiting;
        if (result._tag === "Failure" && error === null) error = formatError(result.cause);
        const value = Option.getOrNull(AsyncResult.value(result));
        if (value !== null) answers.push([target.environmentId, value]);
      }
      return { answers, error, isPending };
    }).pipe(Atom.withLabel(`deployments:merged-list:${key}`)),
  );
  return {
    atom: (targets: ReadonlyArray<DeploymentListTarget>) =>
      targets.length === 0 ? empty : family(JSON.stringify(targets)),
    refresh: (
      registry: AtomRegistry.AtomRegistry,
      targets: ReadonlyArray<DeploymentListTarget>,
    ) => {
      for (const target of targets) refreshList(registry, target);
    },
    retry: (registry: AtomRegistry.AtomRegistry, targets: ReadonlyArray<DeploymentListTarget>) => {
      for (const target of targets) {
        const atom = list(target);
        const result = registry.get(atom);
        if (result._tag === "Failure" && !result.waiting) registry.refresh(atom);
      }
    },
  };
}
