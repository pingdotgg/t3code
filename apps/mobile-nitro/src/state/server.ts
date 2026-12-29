import { useAtomValue } from "@effect/atom-react";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import {
  createEnvironmentsWithScopeAtom,
  createEnvironmentSessionAtoms,
  sessionDeniesScope,
  sessionHasScope,
} from "@t3tools/client-runtime/state/session";
import { type AuthEnvironmentScope, type AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { appAtomRegistry } from "./registry.ts";

export { sessionHasScope };

export const environmentSession = createEnvironmentSessionAtoms(connectionAtomRuntime);

/**
 * Each environment's live server config: providers with their model catalogs (on demand covers
 * only slash commands and skills), usage limits and the shared settings such as model favorites.
 */
export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitRefreshedProviders: true,
});

export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);

export function readEnvironmentScope(
  environmentId: EnvironmentId,
  scope: AuthEnvironmentScope,
): boolean {
  return sessionHasScope(
    appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
    scope,
  );
}

const NO_SESSION_STATE_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>()).pipe(
  Atom.withLabel("nitro:session-state:none"),
);

/** Whether this session holds `scope` on the environment; false until the host answers. */
export function useEnvironmentScope(
  environmentId: EnvironmentId | null,
  scope: AuthEnvironmentScope,
): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => sessionHasScope(result, scope),
  );
}

const environmentsWithScopeAtom = createEnvironmentsWithScopeAtom(
  environmentSession.sessionStateAtom,
);

/** The environments where this session holds `scope`, once each host has answered. */
export function useEnvironmentsWithScope(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  scope: AuthEnvironmentScope,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(environmentsWithScopeAtom(environments, scope));
}

/** Unlike `!useEnvironmentScope`, stays false until the host has answered without the scope. */
export function useEnvironmentScopeDenied(
  environmentId: EnvironmentId | null,
  scope: AuthEnvironmentScope,
): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SESSION_STATE_ATOM
      : environmentSession.sessionStateAtom(environmentId),
    (result) => sessionDeniesScope(result, scope),
  );
}

const NO_SCHEDULED_TASKS_ATOM = Atom.make(AsyncResult.initial<ScheduledTaskListResult>()).pipe(
  Atom.withLabel("nitro:scheduled-tasks:none"),
);

export function useScheduledTaskTitle(
  environmentId: EnvironmentId,
  scheduledTaskId: ScheduledTaskId | undefined,
): string | undefined {
  return useAtomValue(
    scheduledTaskId === undefined
      ? NO_SCHEDULED_TASKS_ATOM
      : serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
    (result) => {
      if (scheduledTaskId === undefined) return undefined;
      const title = AsyncResult.getOrElse(result, () => null)
        ?.tasks.find((task) => task.id === scheduledTaskId)
        ?.title.trim();
      return title || undefined;
    },
  );
}
