import { useAtomValue } from "@effect/atom-react";
import {
  approveManagedRelayHostRequest,
  createManagedRelayQueryManager,
  deregisterManagedRelayEnvironment,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  rejectManagedRelayHostRequest,
} from "@t3tools/client-runtime/relay";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayHostRequest,
  RelayHostRequestId,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import * as Runtime from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";

const managedRelayAtomRuntime = Atom.runtime(Runtime.layer);

const managedRelayQueryManager = createManagedRelayQueryManager(managedRelayAtomRuntime);

const managedRelayMutationScheduler = createAtomCommandScheduler();

export const deregisterManagedRelayEnvironmentCommand = createRuntimeCommand(
  managedRelayAtomRuntime,
  {
    label: "mobile:managed-relay:deregister-environment",
    scheduler: managedRelayMutationScheduler,
    concurrency: {
      mode: "serial",
      key: (input: { readonly accountId: string; readonly environmentId: EnvironmentId }) =>
        input.accountId,
    },
    execute: (input, registry) => deregisterManagedRelayEnvironment(registry, input),
  },
);

const EMPTY_ENVIRONMENTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientEnvironmentRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:mobile:environments:null"));

export function useManagedRelayEnvironments() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId
    ? managedRelayQueryManager.environmentsAtom(accountId)
    : EMPTY_ENVIRONMENTS_ATOM;
  const result = useAtomValue(atom);
  const snapshot = readManagedRelaySnapshotState(result);
  const refresh = () => {
    if (accountId) {
      managedRelayQueryManager.refreshEnvironments(appAtomRegistry, accountId);
    }
  };

  return {
    ...snapshot,
    accountId,
    refresh,
  };
}

export function refreshManagedRelayEnvironments(): void {
  const session = appAtomRegistry.get(managedRelaySessionAtom);
  if (session) {
    managedRelayQueryManager.refreshEnvironments(appAtomRegistry, session.accountId);
  }
}

/** Adds a machine for the exact key shown, or rejects it, then reloads requests and environments. */
export const decideManagedRelayHostRequestCommand = createRuntimeCommand(managedRelayAtomRuntime, {
  label: "mobile:managed-relay:decide-host-request",
  scheduler: managedRelayMutationScheduler,
  concurrency: { mode: "serial", key: (input: { readonly accountId: string }) => input.accountId },
  execute: (
    input: {
      readonly accountId: string;
      readonly requestId: RelayHostRequestId;
      readonly decision: "approve" | "reject";
      readonly hostKeyThumbprint: string;
    },
    registry,
  ) =>
    (input.decision === "approve"
      ? approveManagedRelayHostRequest(registry, input)
      : rejectManagedRelayHostRequest(registry, input)
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          managedRelayQueryManager.refreshHostRequests(registry, input.accountId);
          managedRelayQueryManager.refreshEnvironments(registry, input.accountId);
        }),
      ),
    ),
});

const EMPTY_HOST_REQUESTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayHostRequest>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:mobile:host-requests:null"));

/** Every request addressed to the signed-in account, including decided ones. */
export function useManagedRelayHostRequests() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId
    ? managedRelayQueryManager.hostRequestsAtom(accountId)
    : EMPTY_HOST_REQUESTS_ATOM;
  const snapshot = readManagedRelaySnapshotState(useAtomValue(atom));
  const refresh = () => {
    if (accountId) {
      managedRelayQueryManager.refreshHostRequests(appAtomRegistry, accountId);
    }
  };
  return { ...snapshot, accountId, refresh };
}

export function refreshManagedRelayHostRequests(): void {
  const session = appAtomRegistry.get(managedRelaySessionAtom);
  if (session) {
    managedRelayQueryManager.refreshHostRequests(appAtomRegistry, session.accountId);
  }
}
