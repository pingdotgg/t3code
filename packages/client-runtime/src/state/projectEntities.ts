import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentProject } from "./models.ts";
import { scopeProject } from "./models.ts";
import { isScratchProject } from "./projects.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { arrayElementsEqual, parseProjectKey, projectKey, projectRefsEqual } from "./entities.ts";

const EMPTY_PROJECTS: ReadonlyArray<OrchestrationProjectShell> = Object.freeze([]);
const NO_SCRATCH_PROJECTS: ReadonlyMap<EnvironmentId, EnvironmentProject> = new Map();
const EMPTY_PROJECT_INDEX: ReadonlyMap<ProjectId, OrchestrationProjectShell> = new Map();

/** Trouble on this device, in T3 Connect or with an outdated server has its own message. */
function isMachineUnreachable({
  _tag,
  reason,
  hop,
  failureCause,
}: ConnectionAttemptError): boolean {
  if (failureCause === "not_linked" || failureCause === "different_install") return true;
  if (_tag === "ConnectionBlockedError" || hop === "relay") return false;
  return reason !== "session-pending" && reason !== "approval-pending";
}

export function createEnvironmentProjectAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly serverConfigValueAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "scratchWorkspaceRoot"> | null>;
  readonly serverConfigLoadedAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly shellStateValueAtom?: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly connectionStateAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
}) {
  const environmentOfflineAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const target = get(input.catalogValueAtom).entries.get(environmentId)?.target;
      if (!input.connectionStateAtom || target?._tag === "PrimaryConnectionTarget") return false;
      const { network, lastFailure } = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      return network !== "offline" && lastFailure !== null && isMachineUnreachable(lastFailure);
    }).pipe(Atom.withLabel(`environment-offline:${environmentId}`)),
  );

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

  const projectAtomFamily = Atom.family((key: string) => {
    const ref = parseProjectKey(key);
    let previousSource: OrchestrationProjectShell | null = null;
    let previousIsScratch = false;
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
      const offline = source !== null && get(environmentOfflineAtom(ref.environmentId));
      if (
        source === previousSource &&
        scratch === previousIsScratch &&
        offline === (previousValue?.offline ?? false)
      ) {
        return previousValue;
      }
      previousSource = source;
      previousIsScratch = scratch;
      previousValue =
        source === null
          ? null
          : {
              ...scopeProject(ref.environmentId, source),
              ...(scratch ? { isScratch: true as const } : {}),
              ...(offline ? { offline } : {}),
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

  const cachedScratchProjectAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): EnvironmentProject | null => {
      const root = input.serverConfigValueAtom
        ? get(input.serverConfigValueAtom(environmentId))?.scratchWorkspaceRoot
        : null;
      if (root == null) return null;
      const source = get(environmentProjectsAtom(environmentId)).find(
        (project) => project.archivedAt == null && isScratchProject(project, root),
      );
      return source === undefined
        ? null
        : get(projectAtomFamily(projectKey({ environmentId, projectId: source.id })));
    }).pipe(Atom.withLabel(`environment-cached-scratch-project:${environmentId}`)),
  );

  const disconnectedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) =>
        input.connectionStateAtom !== undefined &&
        AsyncResult.getOrElse(
          get(input.connectionStateAtom(environmentId)),
          () => AVAILABLE_CONNECTION_STATE,
        ).phase !== "connected",
    ).pipe(Atom.withLabel(`environment-disconnected:${environmentId}`)),
  );

  let previousOfflineScratch = NO_SCRATCH_PROJECTS;
  /** Cached scratch projects of disconnected environments only, so connected ones cost no search. */
  const offlineScratchProjectsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentProject>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (!get(disconnectedAtom(environmentId))) continue;
      const project = get(cachedScratchProjectAtom(environmentId));
      if (project !== null) next.set(environmentId, project);
    }
    if (!arrayElementsEqual([...previousOfflineScratch.values()], [...next.values()])) {
      previousOfflineScratch = next;
    }
    return previousOfflineScratch;
  }).pipe(Atom.withLabel("environment-offline-scratch-projects"));

  /**
   * True once every enabled disconnected environment has finished loading its cached server
   * config and its cached shell (including when nothing was saved or loading failed), so
   * `offlineScratchProjectsAtom` will not miss a cached scratch project.
   */
  const offlineScratchProjectsReadyAtom = Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (!catalog.isReady) return false;
    // Read every disconnected environment so their cached loads run in parallel.
    let allLoaded = true;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      if (!get(disconnectedAtom(environmentId))) continue;
      if (input.serverConfigLoadedAtom && !get(input.serverConfigLoadedAtom(environmentId))) {
        allLoaded = false;
      }
      // Any state after the cache read is a new object.
      if (
        input.shellStateValueAtom &&
        get(input.shellStateValueAtom(environmentId)) === EMPTY_SHELL_STATE
      ) {
        allLoaded = false;
      }
    }
    return allLoaded;
  }).pipe(Atom.withLabel("environment-offline-scratch-projects-ready"));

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
    cachedScratchProjectAtom,
    offlineScratchProjectsAtom,
    offlineScratchProjectsReadyAtom,
    projectAtom: (ref: ScopedProjectRef) => projectAtomFamily(projectKey(ref)),
  };
}
