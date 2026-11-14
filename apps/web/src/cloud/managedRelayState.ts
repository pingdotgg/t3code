import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { createManagedRelayQueryManager, deregisterManagedRelayEnvironment, HOST_REQUEST_MUTE_MS, hostRequestNotice, hostRequestPollMs, type HostRequestNoticeState, ManagedRelay, managedRelaySessionAtom, readManagedRelaySnapshotState } from "@t2code/client-runtime/relay";
import { createAtomCommandScheduler, createRuntimeCommand, revalidateOnMount, runAtomCommand } from "@t2code/client-runtime/state/runtime";
import { DEFAULT_MANAGED_TUNNEL_LIMIT, type RelayClientDeviceRecord, type RelayClientEnvironmentRecord, type RelayHostRequest } from "@t2code/contracts/relay";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { deadlineAfter, secondTick } from "@t2code/client-runtime/clock";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { isElectron } from "../env";
import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { useWorkingThreadPopout } from "../threadPopoutStore";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { relayEnvironmentDiscovery } from "../state/relay";

const managedRelayAtomRuntime = Atom.runtime(
  Layer.effect(
    ManagedRelay.ManagedRelayClient,
    runtime.contextEffect.pipe(
      Effect.map((context) => Context.get(context, ManagedRelay.ManagedRelayClient)),
    ),
  ),
);

const managedRelayQueryManager = createManagedRelayQueryManager(managedRelayAtomRuntime, {
  onHostLinked: (registry) =>
    void runAtomCommand(registry, relayEnvironmentDiscovery.refreshAfterMutation, undefined),
});

const managedRelayMutationScheduler = createAtomCommandScheduler();

export const deregisterManagedRelayEnvironmentCommand = createRuntimeCommand(
  managedRelayAtomRuntime,
  {
    label: "web:managed-relay:deregister-environment",
    scheduler: managedRelayMutationScheduler,
    concurrency: {
      mode: "serial",
      key: (input: { readonly accountId: string; readonly environmentId: EnvironmentId }) =>
        input.accountId,
    },
    execute: (input, registry) => deregisterManagedRelayEnvironment(registry, input),
  },
);

const accountSerial = {
  mode: "serial",
  key: (input: { readonly accountId: string }) => input.accountId,
} as const;

export const createManagedRelayT2ChatLinkRequestCommand = createRuntimeCommand(
  managedRelayAtomRuntime,
  {
    label: "web:managed-relay:create-t3chat-link-request",
    scheduler: managedRelayMutationScheduler,
    concurrency: accountSerial,
    execute: (input: { readonly accountId: string }, registry) =>
      createManagedRelayT2ChatLinkRequest(registry, input),
  },
);

export const unlinkManagedRelayT2ChatCommand = createRuntimeCommand(managedRelayAtomRuntime, {
  label: "web:managed-relay:unlink-t3chat",
  scheduler: managedRelayMutationScheduler,
  concurrency: accountSerial,
  execute: (input: { readonly accountId: string }, registry) =>
    unlinkManagedRelayT2Chat(registry, input),
});

const muteKey = (accountId: string) => `t3code:host-request-mute-until:${accountId}`;
const noticeState = Atom.family((accountId: string) =>
  Atom.make<HostRequestNoticeState>({
    mutedUntil: readLocalStorageValue(muteKey(accountId), 0, Schema.Finite),
    review: null,
    approval: null,
  }).pipe(Atom.keepAlive),
);

function updateNotice(accountId: string, patch: Partial<HostRequestNoticeState>) {
  appAtomRegistry.update(noticeState(accountId), (state) => ({ ...state, ...patch }));
}

function mute(accountId: string, rejectedId?: string) {
  const mutedUntil = deadlineAfter(HOST_REQUEST_MUTE_MS);
  const { review } = appAtomRegistry.get(noticeState(accountId));
  updateNotice(accountId, {
    mutedUntil,
    review: rejectedId && review?.requestId !== rejectedId ? review : null,
  });
  writeLocalStorageValue(muteKey(accountId), mutedUntil, 0, Schema.Finite);
}

const pollingHostRequests = Atom.family(({ accountId, ms }: { accountId: string; ms: number }) =>
  managedRelayQueryManager
    .hostRequestListAtom(accountId)
    .pipe(revalidateOnMount(ms), Atom.withRefresh(ms)),
);

export function useHostRequestNotice(accountId: string) {
  const state = useAtomValue(noticeState(accountId));
  const list = managedRelayQueryManager.hostRequestListAtom(accountId);
  const requests = AsyncResult.getOrElse(useAtomValue(list), () => []);
  const view = useWorkingThreadPopout()?.window;
  const { visible } = useSyncExternalStore(
    (listener) => subscribeDocumentActivity(listener, view),
    () => getDocumentActivity(view),
  );
  const now = secondTick.getSnapshot();
  const notice = hostRequestNotice(state, requests, now);
  const ms = hostRequestPollMs(state, notice, now);
  useAtomMount(visible ? pollingHostRequests({ accountId, ms }) : list);

  return {
    notice,
    review: (review: RelayHostRequest | null) => updateNotice(accountId, { review }),
    mute: () => mute(accountId),
  };
}

export const decideManagedRelayHostRequestCommand = createRuntimeCommand(managedRelayAtomRuntime, {
  label: "web:managed-relay:decide-host-request",
  scheduler: managedRelayMutationScheduler,
  concurrency: accountSerial,
  execute: (input: Parameters<typeof managedRelayQueryManager.decideHostRequest>[1], registry) =>
    managedRelayQueryManager.decideHostRequest(registry, input).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (!isElectron) return;
          const { accountId, request, decision } = input;
          if (decision === "reject") return mute(accountId, request.requestId);
          const approval = { requestId: request.requestId, at: secondTick.getSnapshot() };
          const { review } = appAtomRegistry.get(noticeState(accountId));
          updateNotice(accountId, {
            approval,
            review: review?.requestId === request.requestId ? null : review,
          });
        }),
      ),
    ),
});

const EMPTY_HOST_REQUESTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayHostRequest>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:host-requests:null"));

/** Pending and approved machine requests. Polls while a component reads it. */
export function useManagedRelayHostRequests() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const atom = accountId
    ? managedRelayQueryManager.hostRequestsAtom(accountId)
    : EMPTY_HOST_REQUESTS_ATOM;
  const snapshot = readManagedRelaySnapshotState(useAtomValue(atom));
  const refresh = () => {
    if (accountId) managedRelayQueryManager.refreshHostRequests(appAtomRegistry, accountId);
  };
  return { ...snapshot, accountId, refresh };
}

const EMPTY_ENVIRONMENTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientEnvironmentRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:environments:null"));

const EMPTY_DEVICES_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientDeviceRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:devices:null"));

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

export function useManagedRelayDevices() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId ? managedRelayQueryManager.devicesAtom(accountId) : EMPTY_DEVICES_ATOM;
  const result = useAtomValue(atom);
  const snapshot = readManagedRelaySnapshotState(result);
  const refresh = () => {
    if (accountId) {
      managedRelayQueryManager.refreshDevices(appAtomRegistry, accountId);
    }
  };

  return {
    ...snapshot,
    accountId,
    refresh,
  };
}

// Mirrors the relay's cap without manual overrides, which the relay does not expose.
const MANAGED_TUNNEL_CAP = DEFAULT_MANAGED_TUNNEL_LIMIT;

/** Refetches the account's environments after a tunnel changes. */
export function refreshManagedTunnelUsage() {
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  if (!accountId) return;
  managedRelayQueryManager.refreshEnvironments(appAtomRegistry, accountId);
}

/** Managed tunnels on this account. Null means still loading or failed. */
export function useManagedTunnelUsage() {
  const environments = useManagedRelayEnvironments();
  const used =
    environments.accountId === null
      ? null
      : (environments.data?.filter(
          (environment) => environment.endpoint.providerKind === "cloudflare_tunnel",
        ).length ?? null);
  return {
    used,
    limit: MANAGED_TUNNEL_CAP,
    upgrade: null as ManagedTunnelUpgrade | null,
    loading: environments.accountId !== null && environments.data === null && environments.isPending,
    refresh: refreshManagedTunnelUsage,
  };
}
