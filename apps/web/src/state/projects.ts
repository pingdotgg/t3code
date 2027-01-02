import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { createEnvironmentProjectAtoms } from "@t3tools/client-runtime/state/projects";
import { createProjectEnvironmentAtoms } from "@t3tools/client-runtime/state/projects";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  buildProjectGroups,
  memberIconFallbacks,
  sameProjects,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell, environmentSnapshotAtom, expectsPrimaryEnvironment } from "./shell";
import { parseScopedProjectKey } from "@t3tools/client-runtime/environment";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { serverEnvironment } from "./server";
import { environmentThreadDetails } from "./threads";

export const environmentProjects = createEnvironmentProjectAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: environmentSnapshotAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
});

// Share one lookup across sidebar rows, thread chips and headers without rebuilding it on thread updates.
export const projectIconFallbacksByKeyAtom = Atom.family((settings: ProjectGroupingSettings) =>
  Atom.make((get): ReadonlyMap<string, ReadonlyArray<EnvironmentProject>> => {
    const groups = buildProjectGroups({
      projects: get(environmentProjects.projectsAtom),
      settings,
      preferredEnvironmentId: get(primaryEnvironmentIdAtom),
      groupScratchProjects: true,
    });
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>>(),
    );
    const byKey = new Map<string, ReadonlyArray<EnvironmentProject>>();
    let unchanged = previous !== null;
    for (const group of groups) {
      if (group.members.length < 2) continue;
      const members = group.members.map(({ project }) => project);
      for (const member of members) {
        const key = `${member.environmentId}:${member.id}`;
        const next = memberIconFallbacks(members, group.representative, member);
        const prior = previous?.get(key);
        const fallbacks = prior !== undefined && sameProjects(prior, next) ? prior : next;
        if (fallbacks !== prior) unchanged = false;
        byKey.set(key, fallbacks);
      }
    }
    return previous !== null && unchanged && byKey.size === previous.size ? previous : byKey;
  }).pipe(Atom.withLabel("web-project-icon-fallbacks")),
);

const EMPTY_ICON_FALLBACKS = [] as const;
const EMPTY_ICON_FALLBACKS_BY_KEY_ATOM = Atom.make<
  ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>
>(new Map()).pipe(Atom.withLabel("web-project-icon-fallbacks:empty"));

export function useProjectIconFallbacks(
  project: Pick<EnvironmentProject, "environmentId" | "id"> | null,
  settings: ProjectGroupingSettings,
) {
  const key = project ? `${project.environmentId}:${project.id}` : null;
  const matches = useAtomValue(
    key === null ? EMPTY_ICON_FALLBACKS_BY_KEY_ATOM : projectIconFallbacksByKeyAtom(settings),
    (byKey) => (key === null ? undefined : byKey.get(key)),
  );
  return matches ?? EMPTY_ICON_FALLBACKS;
}

export const projectEnvironment = createProjectEnvironmentAtoms(connectionAtomRuntime, {
  projectAtom: environmentProjects.projectAtom,
  workspaceMutationIdAtom: environmentThreadDetails.workspaceMutationIdAtom,
});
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
