import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";

export interface ThreadRowPermissions {
  readonly canOperateThread: boolean;
  readonly triageOnly: boolean;
  readonly canLocalArchiveOrDelete: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  /** The machine has Thread groups on and this connection may change its threads. */
  readonly canGroupThreads: boolean;
}

export const DEFAULT_THREAD_ROW_PERMISSIONS: ThreadRowPermissions = {
  canOperateThread: false,
  triageOnly: true,
  canLocalArchiveOrDelete: false,
  canShareWithGuest: false,
  canMoveThreads: false,
  canGroupThreads: false,
};

function samePermissions(left: ThreadRowPermissions, right: ThreadRowPermissions): boolean {
  return (
    left.canOperateThread === right.canOperateThread &&
    left.triageOnly === right.triageOnly &&
    left.canLocalArchiveOrDelete === right.canLocalArchiveOrDelete &&
    left.canShareWithGuest === right.canShareWithGuest &&
    left.canMoveThreads === right.canMoveThreads &&
    left.canGroupThreads === right.canGroupThreads
  );
}

function sessionHasOperateScope(result: AsyncResult.AsyncResult<AuthSessionState, unknown>) {
  const session = AsyncResult.getOrElse(result, () => null);
  return (
    result._tag !== "Failure" &&
    session !== null &&
    sessionGrantsScope(session, AuthOrchestrationOperateScope)
  );
}

export function createThreadRowPermissionsAtom(input: {
  readonly environmentIdsAtom: Atom.Atom<Iterable<EnvironmentId>>;
  readonly configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly guestSharePermissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly moveThreadPermissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly isDeletedSandboxAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<ReadonlyMap<EnvironmentId, ThreadRowPermissions>> {
  let previous = new Map<EnvironmentId, ThreadRowPermissions>();
  return Atom.make((get) => {
    const configs = get(input.configsAtom);
    const next = new Map<EnvironmentId, ThreadRowPermissions>();
    let changed = false;
    for (const environmentId of get(input.environmentIdsAtom)) {
      const session = get(input.sessionStateAtom(environmentId));
      const config = configs.get(environmentId);
      const canOperateThread = sessionHasOperateScope(session);
      const canLocalArchiveOrDelete =
        !canOperateThread &&
        (input.isDeletedSandboxAtom ? get(input.isDeletedSandboxAtom(environmentId)) : false);
      // Until the host answers, only settle, snooze and their undo are offered: they can queue.
      const triageOnly =
        !canLocalArchiveOrDelete &&
        !sessionDeniesScope(session, AuthOrchestrationOperateScope) &&
        !canOperateThread;
      const computed: ThreadRowPermissions = {
        canOperateThread,
        triageOnly,
        canLocalArchiveOrDelete,
        canShareWithGuest: canShareWithGuest(
          get(input.guestSharePermissionAtom(environmentId)),
          config,
        ),
        canMoveThreads:
          get(input.moveThreadPermissionAtom(environmentId)) && offersLinkedEnvironments(config),
        canGroupThreads: canOperateThread && config?.settings.threadGroupsEnabled === true,
      };
      const prior = previous.get(environmentId);
      if (prior !== undefined && samePermissions(prior, computed)) {
        next.set(environmentId, prior);
      } else {
        next.set(environmentId, computed);
        changed = true;
      }
    }
    if (changed || next.size !== previous.size) {
      previous = next;
    }
    return previous;
  }).pipe(Atom.withLabel("thread-row-permissions"));
}
