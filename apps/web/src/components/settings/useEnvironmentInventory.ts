import { useAtomValue } from "@effect/atom-react";
import {
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import { threadShellIsActive } from "@t3tools/client-runtime/state/models";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  isListedThreadLineage,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { type EnvironmentPresentation, useRetainedRelayEnvironments } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells, olderSettledThreads } from "~/state/threads";
import type { EnvironmentFamily } from "./environmentList.logic";

const OS_NAMES = { darwin: "macOS", linux: "Linux", windows: "Windows", unknown: null };
const OS_FAMILIES = {
  darwin: "mac",
  linux: "linux",
  windows: "windows",
  unknown: "other",
} as const;
/** About four minutes of CPU history at the five second sample interval. */
const CPU_HISTORY_SAMPLES = 44;
const NO_HISTORY: readonly number[] = [];

function routeHost(address: string | null) {
  if (address === null) return null;
  return URL.parse(address)?.host || address;
}

const inventoryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const environment = get(environmentPresentations.presentationAtom(environmentId));
    if (!environment?.entry.enabled || environment.connection.phase === "unsupported") return null;
    const connected = environment.connection.phase === "connected";
    const prepared = connected
      ? Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(environmentId)))
      : null;
    const route = prepared
      ? connectionRoutes(environment.entry).find(
          (candidate) => connectionRouteId(candidate.target) === connectionRouteId(prepared.target),
        )
      : undefined;
    const readable =
      connected &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationReadScope,
      );
    const resources = readable
      ? selectEnvironmentQueryData(
          get(serverEnvironment.liveHostResources({ environmentId, input: {} })),
        )
      : null;

    // A cached shell can still tell us how many threads the machine held, but not its current work.
    // The count reads the machine's own threads, not the sidebar list: a task delegated here is
    // listed under its parent on another machine, and hidden tags must not change a total.
    // Subagents stay out: the server sends them only while they work, so they would move the total.
    let threads: number | null = null;
    let active: number | null = null;
    let latestThread: string | null = null;
    if ((!connected || readable) && get(environmentShell.hasSnapshotAtom(environmentId))) {
      const held = get(environmentThreadShells.environmentThreadsAtom(environmentId)).filter(
        (thread) => thread.archivedAt === null && isListedThreadLineage(thread.lineage),
      );
      threads =
        held.length +
        unloadedOlderSettledCount({
          olderSettled: (id) => get(olderSettledThreads.olderSettledAtom(id)),
          scopes: [{ environmentId, projectIds: null }],
          threads: held.map((source) => ({ environmentId, source })),
        });
      const live = connected && get(environmentShell.statusAtom(environmentId)) === "live";
      const running = live ? held.filter(threadShellIsActive) : [];
      if (live) active = running.length;
      // A running thread says more about the machine than a newer idle one.
      let latest: (typeof held)[number] | undefined;
      for (const thread of running.length > 0 ? running : held) {
        if (latest === undefined || DateTime.isGreaterThan(thread.updatedAt, latest.updatedAt)) {
          latest = thread;
        }
      }
      latestThread = latest?.title ?? null;
    }

    const base = {
      descriptor: prepared?.descriptor,
      route: route ? connectionRouteKind(route) : null,
      routeDetail: route ? routeHost(connectionRouteAddress(route)) : null,
      resources,
      threads,
      active,
      latestThread,
    };
    const previous = Option.getOrNull(
      get.self<(typeof base & { readonly cpuHistory: readonly number[] }) | null>(),
    );
    const cpu = resources?.cpuUtilization ?? null;
    let cpuHistory = resources === null ? NO_HISTORY : (previous?.cpuHistory ?? NO_HISTORY);
    if (
      resources !== null &&
      cpu !== null &&
      previous?.resources?.sampledAt !== resources.sampledAt
    ) {
      cpuHistory = [...cpuHistory, cpu].slice(-CPU_HISTORY_SAMPLES);
    }
    const next = { ...base, cpuHistory };
    return previous && shallow(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`inventory:${environmentId}`)),
);
const inventoryListAtom = environmentAtomList("inventory:list", inventoryAtom);

export function useEnvironmentInventory(environments: readonly EnvironmentPresentation[]) {
  const ids = environmentIdsKey(environments.map(({ environmentId }) => environmentId));
  const inventory = useAtomValue(inventoryListAtom(ids));
  const relay = useRetainedRelayEnvironments();
  return environments.map((environment, index) => {
    const data = inventory[index];
    const status = Option.getOrNull(relay.get(environment.environmentId)?.status ?? Option.none());
    const checkedAt = status?.status === "online" ? Date.parse(status.checkedAt) : NaN;
    const descriptor =
      environment.serverConfig?.environment ?? data?.descriptor ?? status?.descriptor;
    const platform = descriptor?.platform;
    const machine = resolveEnvironmentMachineKind(
      environment.serverConfig ?? (descriptor ? { environment: descriptor } : null),
    );
    const family: EnvironmentFamily = !platform
      ? "other"
      : machine === "server" || machine === "cloud"
        ? "server"
        : OS_FAMILIES[platform.os];
    return {
      environment,
      os: platform ? OS_NAMES[platform.os] : null,
      arch: platform && platform.arch !== "other" ? platform.arch : null,
      machine,
      family,
      route: data?.route ?? null,
      routeDetail: data?.routeDetail ?? null,
      threads: data?.threads ?? null,
      active: data?.active ?? null,
      latestThread: data?.latestThread ?? null,
      resources: data?.resources ?? null,
      cpuHistory: data?.cpuHistory ?? NO_HISTORY,
      relaySeenAt: Number.isFinite(checkedAt) ? checkedAt : null,
    };
  });
}
