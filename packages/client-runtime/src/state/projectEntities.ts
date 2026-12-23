import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import { writtenSshRepositoryKey } from "@t3tools/shared/git";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentProject } from "./models.ts";
import { scopeProject } from "./models.ts";
import { isScratchProject } from "./projects.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual, parseProjectKey, projectKey, projectRefsEqual } from "./entities.ts";

const EMPTY_PROJECTS: ReadonlyArray<OrchestrationProjectShell> = Object.freeze([]);
const EMPTY_PROJECT_INDEX: ReadonlyMap<ProjectId, OrchestrationProjectShell> = new Map();

function groupingKeys(identity: RepositoryIdentity) {
  const key = repositoryGroupingKeyOf(identity);
  const { remoteUrl } = identity.origin ?? identity.locator;
  return { key, written: writtenSshRepositoryKey(key, remoteUrl) };
}

/** The key names a short SSH host as written, so another machine's ssh config may map it. */
function isUnmapped(identity: RepositoryIdentity): boolean {
  // Most hosts have a dot, which saves parsing their remote.
  if (/^[^/]*\./u.test(repositoryGroupingKeyOf(identity))) return false;
  const { key, written } = groupingKeys(identity);
  return key === written;
}

export function createEnvironmentProjectAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly serverConfigValueAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "scratchWorkspaceRoot"> | null>;
}) {
  const environmentProjectsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyArray<OrchestrationProjectShell> =>
        get(input.snapshotAtom(environmentId))?.projects ?? EMPTY_PROJECTS,
    ).pipe(Atom.withLabel(`environment-projects:${environmentId}`)),
  );

  const environmentProjectIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ProjectId, OrchestrationProjectShell> => {
      const projects = get(environmentProjectsAtom(environmentId));
      if (projects.length === 0) {
        return EMPTY_PROJECT_INDEX;
      }
      return new Map(projects.map((project) => [project.id, project] as const));
    }).pipe(Atom.withLabel(`environment-project-index:${environmentId}`)),
  );

  const environmentProjectRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedProjectRef> = [];
    return Atom.make((get) => {
      const next = get(environmentProjectsAtom(environmentId)).map((project) => ({
        environmentId,
        projectId: project.id,
      }));
      if (projectRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-project-refs:${environmentId}`));
  });

  // Written repository key to the key machines that map its host agree on; null when they do not.
  // It reads every project, so only a project that no mapping reached may ask for it.
  let previousMappedKeys: ReadonlyMap<string, string | null> = new Map();
  const mappedRepositoryKeysAtom = Atom.make((get) => {
    const next = new Map<string, string | null>();
    const environmentIds = [...enabledEnvironmentIds(get(input.catalogValueAtom))];
    for (const environmentId of environmentIds.length > 1 ? environmentIds : []) {
      for (const { repositoryIdentity } of get(environmentProjectsAtom(environmentId))) {
        if (!repositoryIdentity) continue;
        const { key, written } = groupingKeys(repositoryIdentity);
        if (written === null || written === key) continue;
        const known = next.get(written);
        next.set(written, known === undefined || known === key ? key : null);
      }
    }
    if (
      next.size === previousMappedKeys.size &&
      [...next].every(([written, key]) => previousMappedKeys.get(written) === key)
    ) {
      return previousMappedKeys;
    }
    previousMappedKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-project-mapped-repository-keys"));

  const projectAtomFamily = Atom.family((key: string) => {
    const ref = parseProjectKey(key);
    let previousSource: OrchestrationProjectShell | null = null;
    let previousIsScratch = false;
    let previousSharedKey: string | null = null;
    let previousValue: EnvironmentProject | null = null;
    return Atom.make((get) => {
      const source = get(environmentProjectIndexAtom(ref.environmentId)).get(ref.projectId) ?? null;
      const scratch =
        source !== null &&
        isScratchProject(
          source,
          input.serverConfigValueAtom
            ? get(input.serverConfigValueAtom(ref.environmentId))?.scratchWorkspaceRoot
            : null,
        );
      const sharedKey =
        source?.repositoryIdentity && isUnmapped(source.repositoryIdentity)
          ? (get(mappedRepositoryKeysAtom).get(
              repositoryGroupingKeyOf(source.repositoryIdentity),
            ) ?? null)
          : null;
      if (
        source === previousSource &&
        scratch === previousIsScratch &&
        sharedKey === previousSharedKey
      ) {
        return previousValue;
      }
      previousSource = source;
      previousIsScratch = scratch;
      previousSharedKey = sharedKey;
      previousValue =
        source === null
          ? null
          : {
              ...scopeProject(ref.environmentId, source),
              ...(scratch ? { isScratch: true as const } : {}),
              ...(sharedKey === null ? {} : { sharedRepositoryKey: sharedKey }),
            };
      return previousValue;
    }).pipe(Atom.withLabel(`environment-project:${key}`));
  });

  let previousProjectRefs: ReadonlyArray<ScopedProjectRef> = [];
  const projectRefsAtom = Atom.make((get) => {
    const refs: ScopedProjectRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentProjectRefsAtom(environmentId)));
    }
    if (projectRefsEqual(previousProjectRefs, refs)) {
      return previousProjectRefs;
    }
    previousProjectRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-project-refs"));

  let previousProjects: ReadonlyArray<EnvironmentProject> = [];
  const projectsAtom = Atom.make((get) => {
    const next = get(projectRefsAtom).flatMap((ref) => {
      const project = get(projectAtomFamily(projectKey(ref)));
      return project === null ? [] : [project];
    });
    if (arrayElementsEqual(previousProjects, next)) {
      return previousProjects;
    }
    previousProjects = next;
    return previousProjects;
  }).pipe(Atom.withLabel("environment-project-list"));

  const projectConfigsReadyAtom = Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (!catalog.isReady) return false;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      if (input.serverConfigValueAtom && get(input.serverConfigValueAtom(environmentId)) === null) {
        return false;
      }
    }
    return true;
  }).pipe(Atom.withLabel("environment-project-configs-ready"));

  return {
    environmentProjectsAtom,
    environmentProjectIndexAtom,
    environmentProjectRefsAtom,
    projectRefsAtom,
    projectsAtom,
    projectConfigsReadyAtom,
    projectAtom: (ref: ScopedProjectRef) => projectAtomFamily(projectKey(ref)),
  };
}
