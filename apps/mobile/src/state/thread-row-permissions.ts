import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { supportsCaptainAvatars } from "@t3tools/client-runtime/state/captain";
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
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  /** The machine has Thread groups on and this connection may change its threads. */
  readonly canGroupThreads: boolean;
  /** The machine has T3 Captains on, so its threads can become captains. */
  readonly captainsEnabled: boolean;
  readonly canEditCaptainAvatar: boolean;
}

export const DEFAULT_THREAD_ROW_PERMISSIONS: ThreadRowPermissions = {
  canOperateThread: false,
  triageOnly: true,
  canShareWithGuest: false,
  canMoveThreads: false,
  canGroupThreads: false,
  captainsEnabled: false,
  canEditCaptainAvatar: false,
};

function samePermissions(left: ThreadRowPermissions, right: ThreadRowPermissions): boolean {
  return (
    left.canOperateThread === right.canOperateThread &&
    left.triageOnly === right.triageOnly &&
    left.canShareWithGuest === right.canShareWithGuest &&
    left.canMoveThreads === right.canMoveThreads &&
    left.canGroupThreads === right.canGroupThreads &&
    left.captainsEnabled === right.captainsEnabled &&
    left.canEditCaptainAvatar === right.canEditCaptainAvatar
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
  /** Until it is true every environment has the defaults, and no session is asked for. */
  readonly launchFreshAtom: Atom.Atom<boolean>;
  readonly environmentIdsAtom: Atom.Atom<Iterable<EnvironmentId>>;
  readonly configsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
  readonly guestSharePermissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  readonly moveThreadPermissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<ReadonlyMap<EnvironmentId, ThreadRowPermissions>> {
  let previous = new Map<EnvironmentId, ThreadRowPermissions>();
  return Atom.make((get) => {
    const configs = get(input.launchFreshAtom) ? get(input.configsAtom) : null;
    const permissionsOf = (environmentId: EnvironmentId): ThreadRowPermissions => {
      if (configs === null) return DEFAULT_THREAD_ROW_PERMISSIONS;
      const session = get(input.sessionStateAtom(environmentId));
      const config = configs.get(environmentId);
      const canOperateThread = sessionHasOperateScope(session);
      // Until the host answers, only settle, snooze and their undo are offered: they can queue.
      const triageOnly =
        !sessionDeniesScope(session, AuthOrchestrationOperateScope) && !canOperateThread;
      return {
        canOperateThread,
        triageOnly,
        canShareWithGuest: canShareWithGuest(
          get(input.guestSharePermissionAtom(environmentId)),
          config,
        ),
        canMoveThreads:
          get(input.moveThreadPermissionAtom(environmentId)) && offersLinkedEnvironments(config),
        canGroupThreads: canOperateThread && config?.settings.threadGroupsEnabled === true,
        captainsEnabled: config?.settings.captainsEnabled === true,
        canEditCaptainAvatar: canOperateThread && supportsCaptainAvatars(config),
      };
    };
    const next = new Map<EnvironmentId, ThreadRowPermissions>();
    let changed = false;
    for (const environmentId of get(input.environmentIdsAtom)) {
      const computed = permissionsOf(environmentId);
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
