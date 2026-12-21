import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  buildProjectGroups,
  memberIconFallbacks,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { WS_METHODS, type EnvironmentId, type ScopedProjectRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell, environmentSnapshotAtom, expectsPrimaryEnvironment } from "./shell";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { AsyncResult, Atom } from "effect/reactivity";
import { useProjectRailStore } from "../projectRailStore";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";

export const environmentProjects = createEnvironmentProjectAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: environmentSnapshotAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const projectSnapshotEnvironmentIdsAtom = Atom.make((get) => {
  const ids = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].filter(
    (id) =>
      get(environmentShell.hasSnapshotAtom(id)) &&
      get(serverEnvironment.configValueAtom(id)) !== null,
  );
  const previous = Option.getOrNull(get.self<readonly EnvironmentId[]>());
  if (
    previous !== null &&
    ids.length === previous.length &&
    ids.every((id, index) => id === previous[index])
  ) {
    return previous;
  }
  return ids;
}).pipe(Atom.withLabel("web-project-snapshot-environment-ids"));

// Share one lookup across sidebar rows, thread chips and headers without rebuilding it on thread updates.
export const projectIconFallbacksByKeyAtom = Atom.family((settings: ProjectGroupingSettings) =>
  Atom.make((get) => {
    const groups = buildProjectGroups({
      projects: get(environmentProjects.projectsAtom),
      settings,
      preferredEnvironmentId: get(primaryEnvironmentIdAtom),
      groupScratchProjects: true,
    });
    const byKey = new Map<string, ReadonlyArray<EnvironmentProject>>();
    for (const group of groups) {
      if (group.members.length < 2) continue;
      const members = group.members.map(({ project }) => project);
      for (const member of members) {
        byKey.set(
          `${member.environmentId}:${member.id}`,
          memberIconFallbacks(members, group.representative, member),
        );
      }
    }
    return byKey;
  }).pipe(Atom.withLabel("web-project-icon-fallbacks")),
);

const EMPTY_ICON_FALLBACKS = [] as const;

export function useProjectIconFallbacks(
  project: EnvironmentProject | null,
  settings: ProjectGroupingSettings,
) {
  const key = project ? `${project.environmentId}:${project.id}` : null;
  const matches = useAtomValue(projectIconFallbacksByKeyAtom(settings), (byKey) =>
    key === null ? undefined : byKey.get(key),
  );
  return matches ?? EMPTY_ICON_FALLBACKS;
}

export function tapProjectRailVisibility<A, E, R>(
  resolveProjectRef: (result: A) => ScopedProjectRef | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        const ref = resolveProjectRef(result);
        if (ref !== null) useProjectRailStore.getState().setVisible([ref], true);
      }),
    ),
  );
}

const rawProjectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
});

export const projectEnvironment = {
  ...rawProjectEnvironment,
  create: {
    ...rawProjectEnvironment.create,
    run: (...[registry, target]: Parameters<typeof rawProjectEnvironment.create.run>) =>
      tapProjectRailVisibility(
        () => ({ environmentId: target.environmentId, projectId: target.input.projectId }),
        rawProjectEnvironment.create.run(registry, target),
      ),
  },
  createNew: {
    ...rawProjectEnvironment.createNew,
    run: (...[registry, target]: Parameters<typeof rawProjectEnvironment.createNew.run>) =>
      tapProjectRailVisibility(
        (result) => ({ environmentId: target.environmentId, projectId: result.projectId }),
        rawProjectEnvironment.createNew.run(registry, target),
      ),
  },
  createFromThread: {
    ...rawProjectEnvironment.createFromThread,
    run: (...[registry, target]: Parameters<typeof rawProjectEnvironment.createFromThread.run>) =>
      tapProjectRailVisibility(
        (result) => ({ environmentId: target.environmentId, projectId: result.projectId }),
        rawProjectEnvironment.createFromThread.run(registry, target),
      ),
  },
  openScratch: {
    ...rawProjectEnvironment.openScratch,
    run: (...[registry, target]: Parameters<typeof rawProjectEnvironment.openScratch.run>) =>
      tapProjectRailVisibility(
        (project) => ({ environmentId: project.environmentId, projectId: project.id }),
        rawProjectEnvironment.openScratch.run(registry, target),
      ),
  },
};
export const projectContentSearch = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:projects:search-contents",
  tag: WS_METHODS.projectsSearchContents,
  staleTimeMs: 5_000,
  idleTtlMs: 60_000,
});

export const defaultProjectFallbackReadyAtom = Atom.family((projectKey: string | null) =>
  Atom.make((get) => {
    const remembered = projectKey === null ? null : parseScopedProjectKey(projectKey);
    if (!remembered) return true;
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return false;
    if (
      expectsPrimaryEnvironment() &&
      !Array.from(catalog.entries.values()).some(
        (entry) => entry.target._tag === "PrimaryConnectionTarget",
      )
    )
      return false;
    const entry = catalog.entries.get(remembered.environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return true;
    if (get(environmentShell.statusAtom(remembered.environmentId)) === "live") return true;
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(remembered.environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    return (
      connection.phase === "offline" ||
      connection.phase === "blocked" ||
      (connection.phase === "backoff" && connection.attempt > 2)
    );
  }).pipe(Atom.withLabel(`web-default-project-fallback-ready:${projectKey}`)),
);
