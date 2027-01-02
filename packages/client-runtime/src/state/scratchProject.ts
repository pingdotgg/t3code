import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentProject } from "./models.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";
import { shouldRetryThreadOutboxDelivery } from "./threadOutbox.ts";

type ScratchServerConfig = Pick<ServerConfig, "scratchWorkspaceRoot"> | null | undefined;

/** Cached scratch projects of disconnected environments (`offlineScratchProjectsAtom`). */
export type OfflineScratchProjects = ReadonlyMap<EnvironmentId, EnvironmentProject>;

/**
 * Whether an environment shows "No project" and can start on it now. A connected one creates the
 * project on demand; a disconnected one needs it cached.
 */
export function scratchProjectAvailability(input: {
  readonly connected: boolean;
  readonly serverConfig: ScratchServerConfig;
  readonly offlineProject: EnvironmentProject | null | undefined;
}): { readonly offered: boolean; readonly ready: boolean } {
  const hasRoot = (input.serverConfig?.scratchWorkspaceRoot ?? null) !== null;
  const cached = input.offlineProject != null;
  return { offered: hasRoot || cached, ready: input.connected ? hasRoot : cached };
}

/**
 * The environments that offer "No project", and those to start it on: the connected ones, else
 * those with the project cached.
 */
export function scratchEnvironments<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  },
>(
  environments: ReadonlyArray<T>,
  serverConfigOf: (environmentId: EnvironmentId) => ScratchServerConfig,
  offlineProjects: OfflineScratchProjects,
): { readonly offering: ReadonlyArray<T>; readonly ready: ReadonlyArray<T> } {
  const offering: T[] = [];
  const connected: T[] = [];
  const cached: T[] = [];
  for (const environment of environments) {
    const isConnected = environment.connectionState === "connected";
    const { offered, ready } = scratchProjectAvailability({
      connected: isConnected,
      serverConfig: serverConfigOf(environment.environmentId),
      offlineProject: offlineProjects.get(environment.environmentId),
    });
    if (offered) offering.push(environment);
    if (ready) (isConnected ? connected : cached).push(environment);
  }
  return { offering, ready: connected.length > 0 ? connected : cached };
}

/**
 * Uses the disconnected environment's cached project, else runs `open`. `readCached` is read only
 * when `open` fails on the transport.
 */
export async function openScratchProjectOrCached<E>(input: {
  readonly offlineProject: EnvironmentProject | null | undefined;
  readonly readCached: () => EnvironmentProject | null;
  readonly open: () => Promise<AtomCommandResult<EnvironmentProject, E>>;
}): Promise<AtomCommandResult<EnvironmentProject, E>> {
  if (input.offlineProject != null) return AsyncResult.success(input.offlineProject);
  const result = await input.open();
  if (
    result._tag === "Success" ||
    isAtomCommandInterrupted(result) ||
    !shouldRetryThreadOutboxDelivery(squashAtomCommandFailure(result))
  ) {
    return result;
  }
  const cached = input.readCached();
  return cached === null ? result : AsyncResult.success(cached);
}
