import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  type NetworkStatus,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentProject } from "./models.ts";
import { scopeProject } from "./models.ts";
import { isScratchProject } from "./projects.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { arrayElementsEqual, parseProjectKey, projectKey, projectRefsEqual } from "./entities.ts";

const EMPTY_PROJECTS: ReadonlyArray<OrchestrationProjectShell> = Object.freeze([]);
const EMPTY_PROJECT_INDEX: ReadonlyMap<ProjectId, OrchestrationProjectShell> = new Map();

/** Trouble on this device, in T3 Connect or with an outdated server has its own message. */
function isMachineUnreachable({ reason, hop, failureCause }: ConnectionAttemptError): boolean {
  if (failureCause === "not_linked" || failureCause === "different_install") return true;
  switch (reason) {
    case "network":
    case "timeout":
    case "transport":
    case "endpoint-unavailable":
    case "remote-unavailable":
      return hop !== "relay";
    default:
      return false;
  }
}

export function createEnvironmentProjectAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  readonly serverConfigValueAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<ServerConfig, "scratchWorkspaceRoot"> | null>;
  readonly connectionStateAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  /** For clients with a primary server, whose connection state never reports this device offline. */
  readonly networkStatusValueAtom?: Atom.Atom<NetworkStatus>;
}) {
  // While an attempt has not failed yet, or the sign-in still loads, the last answer stands. It is
  // kept and updated without a mounted picker, or a reopened one would show an outdated answer.
  const environmentOfflineAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!input.connectionStateAtom) return false;
      const { network, phase, lastFailure } = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const deviceOffline =
        network === "offline" ||
        (input.networkStatusValueAtom && get(input.networkStatusValueAtom) === "offline");
      if (deviceOffline || phase === "available" || phase === "connected") return false;
      const signInLoading =
        lastFailure?.reason === "session-pending" && lastFailure.failureCause === undefined;
      return lastFailure === null || signInLoading
        ? Option.getOrElse(get.self<boolean>(), () => false)
        : isMachineUnreachable(lastFailure);
    }).pipe(
      Atom.keepAlive,
      Atom.setLazy(false),
      Atom.withLabel(`environment-offline:${environmentId}`),
    ),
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
    let previousOffline = false;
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
        offline === previousOffline
      ) {
        return previousValue;
      }
      previousSource = source;
      previousIsScratch = scratch;
      previousOffline = offline;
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
