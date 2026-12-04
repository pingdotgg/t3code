import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { type BootServiceStatus, type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { bootServiceView, type BootServiceView } from "./bootServiceState.logic";

export type { BootServiceView } from "./bootServiceState.logic";

const INSTALLING_POLL_MS = 2_000;

const statusQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:boot-service:status",
  tag: WS_METHODS.bootServiceGetStatus,
  staleTimeMs: 30_000,
});

// The factory's own interval also polls a read still loading or failed; only a turn-on under
// way changes by itself, so an idle settings page sends nothing.
const pollWhileInstalling = <E>(
  self: Atom.Atom<AsyncResult.AsyncResult<BootServiceStatus, E>>,
): Atom.Atom<AsyncResult.AsyncResult<BootServiceStatus, E>> =>
  Atom.transform(
    self,
    (get) => {
      const result = get(self);
      if (AsyncResult.isSuccess(result) && !result.waiting && result.value._tag === "installing") {
        const handle = setTimeout(() => get.refresh(self), INSTALLING_POLL_MS);
        get.addFinalizer(() => clearTimeout(handle));
      }
      return result;
    },
    { initialValueTarget: self },
  );

const polledStatus = Atom.family((environmentId: EnvironmentId) =>
  statusQuery({ environmentId, input: {} }).pipe(pollWhileInstalling),
);

export const bootServiceStatusQuery = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: Record<string, never>;
}) => polledStatus(target.environmentId);

export const setBootServiceEnabled = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boot-service:set-enabled",
  tag: WS_METHODS.bootServiceSetEnabled,
  onSuccess: ({ environmentId }, registry) =>
    Effect.sync(() => registry.refresh(bootServiceStatusQuery({ environmentId, input: {} }))),
});

/** The view, with what the row needs to retry and to word a status it does not have yet. */
export function useBootServiceStatus(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
  const supported = environment?.serverConfig?.environment.capabilities.bootServiceControl === true;
  const query = useEnvironmentQuery(
    connected && supported ? bootServiceStatusQuery({ environmentId, input: {} }) : null,
  );
  return {
    view: bootServiceView({
      connected,
      supported,
      status: query.data,
      failed: query.error !== null,
    }),
    platform: environment?.serverConfig?.environment.platform.os ?? null,
    isPending: query.isPending,
    refresh: query.refresh,
  };
}

/** @public */
export function useBootServiceView(environmentId: EnvironmentId): BootServiceView {
  return useBootServiceStatus(environmentId).view;
}

/**
 * Where the switch lives: the machine's details on the Environments map.
 *
 * @public
 */
export function bootServiceSettingsLink(environmentId: EnvironmentId) {
  return {
    to: "/settings/connections",
    search: { machine: environmentId },
  } as const;
}
