import { useAtomValue } from "@effect/atom-react";
import { waitingMoveBlocker } from "@t3tools/client-runtime/connection";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type { M } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime);

/** The connected machines this app may send messages on. */
export const writableEnvironmentIdsAtom = Atom.make((get) =>
  get(connectedEnvironmentIdsAtom).filter((environmentId) =>
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
  ),
).pipe(Atom.withLabel("mobile-thread-handoff:writable-environments"));

/** Why a move that waits for the next message cannot go to `target` right now, or null. */
export function readWaitingMoveBlocker(
  target: { readonly environmentId: EnvironmentId; readonly label: string },
  m: M,
): string | null {
  return waitingMoveBlocker(
    target.environmentId,
    appAtomRegistry.get(connectedEnvironmentIdsAtom),
    appAtomRegistry.get(writableEnvironmentIdsAtom),
    m,
  );
}

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}
