import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerApprovalRequest, ComputerStateSnapshot } from "@t3tools/contracts/computer";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type ComputerUseConfigsAtom = Atom.Atom<
  ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment" | "settings">>
>;

const idleComputerSnapshot = Atom.make<ComputerStateSnapshot | null>(null);

export function createComputerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  serverConfigsAtom: ComputerUseConfigsAtom,
) {
  const enabled = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(serverConfigsAtom).get(environmentId)?.settings.enableCua === true),
  );
  const events = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:computer:events",
    tag: WS_METHODS.subscribeComputerEvents,
    transform: (stream) => stream.pipe(Stream.rechunk(1)),
  });

  const snapshotFamily = Atom.family((environmentId: EnvironmentId) => {
    let snapshot: ComputerStateSnapshot | null = null;
    return Atom.make((get) => {
      // Every open thread reads this, so an environment with Computer Use off is not subscribed to.
      if (!get(enabled(environmentId))) return (snapshot = null);
      const result = get(events({ environmentId, input: {} }));
      if (AsyncResult.isInitial(result)) snapshot = null;
      const event = AsyncResult.getOrElse(result, () => null);
      if (event?.type === "snapshot") {
        snapshot = event.snapshot;
      } else if (event?.type === "controlChanged" && snapshot !== null) {
        snapshot = { ...snapshot, control: event.control };
      } else if (event?.type === "hostChanged" && snapshot !== null) {
        snapshot = { ...snapshot, enabled: event.enabled, host: event.host };
      } else if (event?.type === "approvalsChanged" && snapshot !== null) {
        snapshot = { ...snapshot, pendingApprovals: event.pendingApprovals };
      } else if (event?.type === "grantsChanged" && snapshot !== null) {
        snapshot = { ...snapshot, grants: event.grants };
      } else if (event?.type === "journalEntry" && snapshot !== null) {
        if (snapshot.recentJournal.some((existing) => existing.id === event.entry.id)) {
          return snapshot;
        }
        snapshot = {
          ...snapshot,
          recentJournal: [event.entry, ...snapshot.recentJournal].slice(0, 40),
        };
      }
      return snapshot;
    });
  });

  return {
    /** Whether Computer Use is on in an environment, by its last known settings. */
    enabled,
    snapshot: (environmentId: EnvironmentId | null) =>
      environmentId === null ? idleComputerSnapshot : snapshotFamily(environmentId),
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:computer:status",
      tag: WS_METHODS.computerStatus,
      idleTtlMs: 30_000,
    }),
    listApps: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:computer:list-apps",
      tag: WS_METHODS.computerListApps,
      idleTtlMs: 30_000,
      staleTimeMs: 5_000,
    }),
    install: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer:install",
      tag: WS_METHODS.computerInstall,
    }),
    control: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer:control",
      tag: WS_METHODS.computerControl,
    }),
    resolveApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computer:resolve-approval",
      tag: WS_METHODS.computerResolveApproval,
    }),
    grantPermission: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:surface:grant",
      tag: WS_METHODS.surfaceGrant,
    }),
    revokeGrant: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:surface:revoke-grant",
      tag: WS_METHODS.surfaceRevokeGrant,
    }),
  };
}

/** An approval a thread waits on, and the machine that has to answer it. */
export interface ThreadComputerApproval {
  readonly environmentId: EnvironmentId;
  readonly approval: ComputerApprovalRequest;
}

const NO_APPROVALS: ReadonlyArray<ThreadComputerApproval> = [];

/** This thread's requests to use apps on the other machines this client is connected to. */
export function createLinkedComputerApprovalsAtom(input: {
  readonly snapshot: (environmentId: EnvironmentId) => Atom.Atom<ComputerStateSnapshot | null>;
  readonly serverConfigsAtom: ComputerUseConfigsAtom;
}) {
  const family = Atom.family((key: string) => {
    const [ownId, threadId] = key.split("\n");
    let previous = NO_APPROVALS;
    return Atom.make((get) => {
      const next: Array<ThreadComputerApproval> = [];
      for (const [environmentId, config] of get(input.serverConfigsAtom)) {
        const { enableCua, allowRemoteComputerControl } = config.settings;
        if (environmentId === ownId || !enableCua || !allowRemoteComputerControl) continue;
        for (const approval of get(input.snapshot(environmentId))?.pendingApprovals ?? []) {
          const { requester } = approval;
          if (requester?.environmentId !== ownId || requester?.threadId !== threadId) continue;
          next.push({
            environmentId,
            approval: {
              ...approval,
              appName: `${approval.appName} (${config.environment.label})`,
            },
          });
        }
      }
      const unchanged =
        next.length === previous.length &&
        next.every(
          (entry, index) => entry.approval.approvalId === previous[index]?.approval.approvalId,
        );
      if (!unchanged) previous = next;
      return previous;
    });
  });
  return (environmentId: EnvironmentId, threadId: ThreadId) =>
    family(`${environmentId}\n${threadId}`);
}

/** Whether `threadId`, on the approval's own machine, is the one to show it in. */
export const isOwnThreadApproval = (approval: ComputerApprovalRequest, threadId: ThreadId) =>
  approval.requester === undefined &&
  (approval.threadId === undefined || approval.threadId === threadId);

export interface ComputerThreadCardState {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly active: boolean;
  readonly paused: boolean;
  readonly humanHasControl: boolean;
  readonly activeApp?: string | undefined;
  readonly handoffReason?: string | undefined;
  readonly threadApprovals: ReadonlyArray<ComputerApprovalRequest>;
}

/** Shared pure derivation for mobile/Nitro thread Computer Use banners. */
export function selectComputerThreadCardState(
  snapshot: ComputerStateSnapshot | null,
  threadId: ThreadId,
): ComputerThreadCardState {
  if (!snapshot || !snapshot.enabled) {
    return {
      enabled: false,
      visible: false,
      active: false,
      paused: false,
      humanHasControl: false,
      threadApprovals: [],
    };
  }
  const threadApprovals = snapshot.pendingApprovals.filter((approval) =>
    isOwnThreadApproval(approval, threadId),
  );
  const active =
    snapshot.control.controller !== "unclaimed" &&
    (snapshot.control.activeThreadId === undefined || snapshot.control.activeThreadId === threadId);
  const paused = snapshot.control.pausedByHandoff;
  const humanHasControl = snapshot.control.controller === "you";
  return {
    enabled: true,
    visible: active || paused || threadApprovals.length > 0,
    active,
    paused,
    humanHasControl,
    ...(snapshot.control.activeApp !== undefined ? { activeApp: snapshot.control.activeApp } : {}),
    ...(snapshot.control.handoffReason !== undefined
      ? { handoffReason: snapshot.control.handoffReason }
      : {}),
    threadApprovals,
  };
}
