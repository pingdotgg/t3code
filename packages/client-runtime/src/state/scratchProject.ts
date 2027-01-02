import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  availableScratchWorkspaceRoot,
  canCreateProjectInEnvironment,
} from "../operations/projects.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { shouldRetryThreadOutboxDelivery } from "./threadOutbox.ts";

type ScratchServerConfig = Pick<ServerConfig, "scratchWorkspaceRoot"> | null | undefined;

interface ScratchEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connectionState: EnvironmentConnectionPhase;
}

export function findCachedScratchProject(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
): EnvironmentProject | null {
  return (
    projects.find(
      (project) =>
        project.environmentId === environmentId &&
        project.isScratch === true &&
        project.archivedAt == null,
    ) ?? null
  );
}

/** A connected environment creates its scratch project on demand; a disconnected one needs it cached. */
export function canOpenScratchProject(
  environment: ScratchEnvironment,
  serverConfig: ScratchServerConfig,
  projects: ReadonlyArray<EnvironmentProject>,
): boolean {
  return canCreateProjectInEnvironment(environment.connectionState)
    ? availableScratchWorkspaceRoot(environment.connectionState, serverConfig) !== null
    : findCachedScratchProject(projects, environment.environmentId) !== null;
}

/** Environments to start without a project on: the connected ones, else those with it cached. */
export function scratchReadyEnvironments<T extends ScratchEnvironment>(
  environments: ReadonlyArray<T>,
  serverConfigOf: (environmentId: EnvironmentId) => ScratchServerConfig,
  projects: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<T> {
  const ready = environments.filter((environment) =>
    canOpenScratchProject(environment, serverConfigOf(environment.environmentId), projects),
  );
  const connected = ready.filter((environment) =>
    canCreateProjectInEnvironment(environment.connectionState),
  );
  return connected.length > 0 ? connected : ready;
}

/** Runs `open`, or uses the cached project while disconnected or when the transport fails. */
export async function openScratchProjectOrCached<E>(input: {
  readonly connected: boolean;
  readonly cached: EnvironmentProject | null;
  readonly open: () => Promise<AtomCommandResult<EnvironmentProject, E>>;
}): Promise<AtomCommandResult<EnvironmentProject, E>> {
  const { cached } = input;
  if (cached !== null && !input.connected) return AsyncResult.success(cached);
  const result = await input.open();
  return cached !== null &&
    result._tag === "Failure" &&
    !isAtomCommandInterrupted(result) &&
    shouldRetryThreadOutboxDelivery(squashAtomCommandFailure(result))
    ? AsyncResult.success(cached)
    : result;
}
