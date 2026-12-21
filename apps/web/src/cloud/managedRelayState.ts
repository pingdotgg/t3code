import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  createManagedRelayQueryManager,
  createManagedRelayT3ChatLinkRequest,
  deregisterManagedRelayEnvironment,
  HOST_REQUEST_MUTE_MS,
  hostRequestNotice,
  hostRequestPollMs,
  type HostRequestNoticeState,
  ManagedRelay,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  unlinkManagedRelayT3Chat,
} from "@t3tools/client-runtime/relay";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_MANAGED_TUNNEL_LIMIT,
  T3CHAT_PLAN_TUNNEL_LIMITS,
  type RelayClientDeviceRecord,
  type RelayClientEnvironmentRecord,
  type RelayHostRequest,
  type RelayT3ChatLinkResponse,
} from "@t3tools/contracts/relay";
import type { EnvironmentId } from "@t3tools/contracts";
import { deadlineAfter, secondTick } from "@t3tools/client-runtime/clock";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useRef, useSyncExternalStore } from "react";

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

export const createManagedRelayT3ChatLinkRequestCommand = createRuntimeCommand(
  managedRelayAtomRuntime,
  {
    label: "web:managed-relay:create-t3chat-link-request",
    scheduler: managedRelayMutationScheduler,
    concurrency: accountSerial,
    execute: (input: { readonly accountId: string }, registry) =>
      createManagedRelayT3ChatLinkRequest(registry, input),
  },
);

export const unlinkManagedRelayT3ChatCommand = createRuntimeCommand(managedRelayAtomRuntime, {
  label: "web:managed-relay:unlink-t3chat",
  scheduler: managedRelayMutationScheduler,
  concurrency: accountSerial,
  execute: (input: { readonly accountId: string }, registry) =>
    unlinkManagedRelayT3Chat(registry, input),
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

export function useHostRequestNotice(accountId: string) {
  const state = useAtomValue(noticeState(accountId));
  const list = managedRelayQueryManager.hostRequestListAtom(accountId);
  const requests = AsyncResult.getOrElse(useAtomValue(list), () => []);
  const refresh = useAtomRefresh(list);
  const view = useWorkingThreadPopout()?.window;
  const { visible } = useSyncExternalStore(
    (listener) => subscribeDocumentActivity(listener, view),
    () => getDocumentActivity(view),
  );
  const now = secondTick.getSnapshot();
  const notice = hostRequestNotice(state, requests, now);
  const interval = visible ? hostRequestPollMs(state, notice, now) : null;

  const lastCheck = useRef<number | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll the relay only while this window is visible
  useEffect(() => {
    if (lastCheck.current === null) lastCheck.current = performance.now();
    if (!interval) return;
    let timer: number;
    const poll = () => {
      lastCheck.current = performance.now();
      timer = window.setTimeout(poll, interval);
      refresh();
    };
    const remaining = lastCheck.current + interval - performance.now();
    if (remaining <= 0) poll();
    else timer = window.setTimeout(poll, Math.ceil(remaining));
    return () => window.clearTimeout(timer);
  }, [interval, refresh]);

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
          updateNotice(accountId, { approval });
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

const EMPTY_T3CHAT_LINK_ATOM = Atom.make(
  AsyncResult.success<RelayT3ChatLinkResponse>({ available: false, link: null }),
).pipe(Atom.keepAlive, Atom.withLabel("managed-relay:web:t3chat-link:null"));

export function useManagedRelayT3ChatLink() {
  const session = useAtomValue(managedRelaySessionAtom);
  const accountId = session?.accountId ?? null;
  const atom = accountId
    ? managedRelayQueryManager.t3ChatLinkAtom(accountId)
    : EMPTY_T3CHAT_LINK_ATOM;
  const snapshot = readManagedRelaySnapshotState(useAtomValue(atom));
  const refresh = () => {
    if (accountId) {
      managedRelayQueryManager.refreshT3ChatLink(appAtomRegistry, accountId);
    }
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

/** How this account can raise its tunnel cap: link T3 Chat, or upgrade the linked plan. */
export type ManagedTunnelUpgrade = "link" | "pro" | "premier" | null;

// Mirrors the relay's cap: a manual override is exact, otherwise the T3 Chat plan raises the default.
function managedTunnelCap(t3Chat: RelayT3ChatLinkResponse): {
  readonly limit: number;
  readonly upgrade: ManagedTunnelUpgrade;
} {
  if (t3Chat.maxTunnelsOverride !== undefined) {
    return { limit: t3Chat.maxTunnelsOverride, upgrade: null };
  }
  if (!t3Chat.available) return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: null };
  switch (t3Chat.link?.plan) {
    case "premier":
      return { limit: T3CHAT_PLAN_TUNNEL_LIMITS.premier, upgrade: null };
    case "pro":
      return { limit: T3CHAT_PLAN_TUNNEL_LIMITS.pro, upgrade: "premier" };
    case "free":
      return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: "pro" };
    case undefined:
      return { limit: DEFAULT_MANAGED_TUNNEL_LIMIT, upgrade: "link" };
  }
}

/** Refetches the account's environments and T3 Chat plan after a tunnel changes. */
export function refreshManagedTunnelUsage() {
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  if (!accountId) return;
  managedRelayQueryManager.refreshEnvironments(appAtomRegistry, accountId);
  managedRelayQueryManager.refreshT3ChatLink(appAtomRegistry, accountId);
}

/** Managed tunnels on this account and its cap. Null fields are still loading or failed. */
export function useManagedTunnelUsage() {
  const environments = useManagedRelayEnvironments();
  const t3Chat = useManagedRelayT3ChatLink();
  const used =
    environments.accountId === null
      ? null
      : (environments.data?.filter(
          (environment) => environment.endpoint.providerKind === "cloudflare_tunnel",
        ).length ?? null);
  const cap = t3Chat.accountId !== null && t3Chat.data ? managedTunnelCap(t3Chat.data) : null;
  const firstLoad = (query: { accountId: string | null; data: unknown; isPending: boolean }) =>
    query.accountId !== null && query.data === null && query.isPending;
  return {
    used,
    limit: cap?.limit ?? null,
    upgrade: cap?.upgrade ?? null,
    loading: firstLoad(environments) || firstLoad(t3Chat),
    refresh: refreshManagedTunnelUsage,
  };
}
