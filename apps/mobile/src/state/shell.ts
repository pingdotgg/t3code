import {
  createEnvironmentCachesReadAtom,
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
  createShellEnvironmentAtoms,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { startupShellsAtom } from "./startup-shells";

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime, {
  placeholders: startupShellsAtom,
  hostAnsweredAtom: environmentCatalog.hostAnsweredAtom,
});
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

const EMPTY_ENVIRONMENT_SHELL_STATE_ATOM = Atom.make<EnvironmentShellState>(EMPTY_SHELL_STATE);

const shellStatus = (state: EnvironmentShellState) => state.status;
const shellHasError = (state: EnvironmentShellState) => Option.isSome(state.error);
// The empty placeholder stands until the environment has read its cached shell.
const shellCacheRead = (state: EnvironmentShellState) => state !== EMPTY_SHELL_STATE;
// Only a live shell has current rows: cached rows, and rows kept through a disconnect, can predate a removal.
const shellSynced = (state: EnvironmentShellState) => state.status === "live";

const shellCacheReadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => shellCacheRead(get(environmentShell.stateValueAtom(environmentId)))),
);

/**
 * True once every enabled environment has read its cached shell. A list that paints before
 * then gets the cached rows of one environment at a time.
 */
export const shellCachesReadAtom = createEnvironmentCachesReadAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  readAtom: shellCacheReadAtom,
});

/** Whether the shell applied this thread's removal (archived or deleted) in this session. */
export function useShellRemovedThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  return useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_SHELL_STATE_ATOM
      : environmentShell.stateValueAtom(environmentId),
    (state) => threadId !== null && state.removedAt.has(threadId),
  );
}

export function useEnvironmentShellReadiness(environmentId: EnvironmentId | null) {
  const atom =
    environmentId === null
      ? EMPTY_ENVIRONMENT_SHELL_STATE_ATOM
      : environmentShell.stateValueAtom(environmentId);
  return {
    status: useAtomValue(atom, shellStatus),
    hasError: useAtomValue(atom, shellHasError),
    cacheRead: useAtomValue(atom, shellCacheRead),
    synced: useAtomValue(atom, shellSynced),
  };
}
