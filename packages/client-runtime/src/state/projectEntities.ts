import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  repositoryGroupingKeyOf,
  type RepositoryIdentity,
  type ScopedProjectRef,
} from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentProject } from "./models.ts";
import { scopeProject } from "./models.ts";
import { isScratchProject } from "./projects.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual, parseProjectKey, projectKey, projectRefsEqual } from "./entities.ts";

const EMPTY_PROJECTS: ReadonlyArray<OrchestrationProjectShell> = Object.freeze([]);
const EMPTY_PROJECT_INDEX: ReadonlyMap<ProjectId, OrchestrationProjectShell> = new Map();

// A remote whose short SSH host this environment's ssh config completes with a domain.
interface ShortHostRemote {
  readonly remoteUrl: string;
  readonly shortHostKey: string;
  readonly key: string;
}
const NO_SHORT_HOST_REMOTES: ReadonlyArray<ShortHostRemote> = Object.freeze([]);
const NO_SHORT_HOST_MATCHES: ReadonlyMap<string, ShortHostRemote | null> = new Map();
const EMPTY_PROJECT_SCAN = {
  index: EMPTY_PROJECT_INDEX,
  shortHostRemotes: NO_SHORT_HOST_REMOTES,
};

/** The remote a repository groups by, as its checkout writes it. */
const groupingRemoteUrlOf = (identity: RepositoryIdentity) =>
  identity.origin ? identity.origin.remoteUrl : identity.locator.remoteUrl;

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

  // One pass builds the index and notes the rare short-host remotes, so nothing walks twice.
  const environmentProjectScanAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const projects = get(environmentProjectsAtom(environmentId));
      if (projects.length === 0) {
        return EMPTY_PROJECT_SCAN;
      }
      const index = new Map<ProjectId, OrchestrationProjectShell>();
      let shortHostRemotes: ShortHostRemote[] | undefined;
      for (const project of projects) {
        index.set(project.id, project);
        const identity = project.repositoryIdentity;
        if (identity?.shortHostKey === undefined) continue;
        const remoteUrl = groupingRemoteUrlOf(identity);
        if (remoteUrl === undefined) continue;
        (shortHostRemotes ??= []).push({
          remoteUrl,
          shortHostKey: identity.shortHostKey,
          key: repositoryGroupingKeyOf(identity),
        });
      }
      return { index, shortHostRemotes: shortHostRemotes ?? NO_SHORT_HOST_REMOTES };
    }).pipe(Atom.withLabel(`environment-project-scan:${environmentId}`)),
  );

  const environmentProjectIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyMap<ProjectId, OrchestrationProjectShell> =>
        get(environmentProjectScanAtom(environmentId)).index,
    ).pipe(Atom.withLabel(`environment-project-index:${environmentId}`)),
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

  // One environment keys an SSH remote by its host as written (`git-server`) where another's ssh
  // config adds the domain. They share a group only when a single full name answers to that
  // remote URL: two servers behind it stay apart, and so does the short one. Keys alone would
  // not do: they drop the transport, and ssh config says nothing about an HTTPS `git-server`.
  let previousShortHostMatches = NO_SHORT_HOST_MATCHES;
  const shortHostMatchesAtom = Atom.make((get) => {
    let next: Map<string, ShortHostRemote | null> | undefined;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const remote of get(environmentProjectScanAtom(environmentId)).shortHostRemotes) {
        next ??= new Map();
        const known = next.get(remote.remoteUrl);
        next.set(
          remote.remoteUrl,
          known === undefined || known?.key === remote.key ? remote : null,
        );
      }
    }
    const matches = next ?? NO_SHORT_HOST_MATCHES;
    if (
      matches.size === previousShortHostMatches.size &&
      [...matches].every(
        ([remoteUrl, remote]) =>
          previousShortHostMatches.has(remoteUrl) &&
          previousShortHostMatches.get(remoteUrl)?.key === remote?.key,
      )
    ) {
      return previousShortHostMatches;
    }
    previousShortHostMatches = matches;
    return matches;
  }).pipe(Atom.withLabel("environment-project-short-host-matches"));

  const projectAtomFamily = Atom.family((key: string) => {
    const ref = parseProjectKey(key);
    let previousSource: OrchestrationProjectShell | null = null;
    let previousIsScratch = false;
    let previousGroupingKey: string | null = null;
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
      const identity = source?.repositoryIdentity ?? null;
      const remoteUrl = identity === null ? undefined : groupingRemoteUrlOf(identity);
      const match =
        identity === null || remoteUrl === undefined
          ? null
          : get(shortHostMatchesAtom).get(remoteUrl);
      const groupingKey =
        match && identity && repositoryGroupingKeyOf(identity) === match.shortHostKey
          ? match.key
          : null;
      if (
        source === previousSource &&
        scratch === previousIsScratch &&
        groupingKey === previousGroupingKey
      ) {
        return previousValue;
      }
      previousSource = source;
      previousIsScratch = scratch;
      previousGroupingKey = groupingKey;
      previousValue =
        source === null
          ? null
          : {
              ...scopeProject(ref.environmentId, source),
              ...(groupingKey !== null ? { repositoryGroupKey: groupingKey } : {}),
              ...(scratch ? { isScratch: true as const } : {}),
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
