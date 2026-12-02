import { request } from "@t3tools/client-runtime/rpc";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  HOST_MONITOR_WS_METHODS,
  type HostMonitorSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { resolveSnapshotReceivedAt, type SnapshotReceipt } from "./hostMonitor.logic";

const HOST_MONITOR_POLL_INTERVAL_MS = 2_000;

/** No new sample for this many sample intervals means the server sampler has stalled. */
const STALE_AFTER_SAMPLES = 5;

const EMPTY_INPUT = {} as const;

const receiptByEnvironment = new Map<EnvironmentId, SnapshotReceipt>();

const baseSnapshotAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:host-monitor:snapshot",
  tag: HOST_MONITOR_WS_METHODS.getSnapshot,
  staleTimeMs: 0,
  // Stop polling as soon as the page closes or pauses.
  idleTtlMs: 0,
  // Asks only for a sample newer than the shown one; `unchanged` keeps the shown answer as is.
  execute: (_input, _emit, previous) => {
    const shown = Option.getOrNull(previous);
    if (shown?.kind !== "snapshot") {
      return request(HOST_MONITOR_WS_METHODS.getSnapshot, {});
    }
    return request(HOST_MONITOR_WS_METHODS.getSnapshot, {
      sinceVersion: shown.snapshot.version,
    }).pipe(Effect.map((answer) => (answer.kind === "unchanged" ? shown : answer)));
  },
});

/** Polls again 2 s after each answer settles, so a slow host never stacks requests. */
const pollingSnapshotFamily = Atom.family((environmentId: EnvironmentId) => {
  const base = baseSnapshotAtom({ environmentId, input: EMPTY_INPUT });
  return Atom.transform(
    base,
    (get) => {
      const value = get(base);
      const answer = AsyncResult.getOrElse(value, () => null);
      if (!value.waiting && answer?.kind !== "unavailable") {
        const handle = setTimeout(() => get.refresh(base), HOST_MONITOR_POLL_INTERVAL_MS);
        get.addFinalizer(() => clearTimeout(handle));
      }
      if (answer?.kind === "snapshot") {
        const observedAt =
          value._tag === "Success"
            ? value.timestamp
            : value._tag === "Failure"
              ? (Option.getOrNull(value.previousSuccess)?.timestamp ?? 0)
              : 0;
        const receipt = resolveSnapshotReceivedAt(
          receiptByEnvironment.get(environmentId) ?? null,
          answer.snapshot,
          observedAt,
        );
        receiptByEnvironment.set(environmentId, receipt);
      }
      return value;
    },
    { initialValueTarget: base },
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:host-monitor:${environmentId}`));
});

/** A snapshot and when this browser received it. */
export interface ReceivedSnapshot {
  readonly snapshot: HostMonitorSnapshot;
  readonly receivedAt: number;
}

export type HostMonitorView =
  | { readonly status: "loading" | "warmingUp"; readonly stale: boolean }
  | { readonly status: "unavailable"; readonly reason: string; readonly stale: boolean }
  | (ReceivedSnapshot & {
      readonly status: "ready";
      /** Whether the latest poll failed. */
      readonly stale: boolean;
    });

/** The host monitor answer for `environmentId`, polled while read; `null` stops polling. */
export function useHostMonitorSnapshot(environmentId: EnvironmentId | null): HostMonitorView {
  const query = useEnvironmentQuery(
    environmentId === null ? null : pollingSnapshotFamily(environmentId),
  );
  const answer = query.data;
  const stale = query.error !== null;
  switch (answer?.kind) {
    case "snapshot": {
      const receipt = environmentId === null ? undefined : receiptByEnvironment.get(environmentId);
      const receivedAt =
        receipt !== undefined &&
        receipt.version === answer.snapshot.version &&
        receipt.sampledAt === answer.snapshot.sampledAt &&
        receipt.receivedAt > 0
          ? receipt.receivedAt
          : query.dataUpdatedAt;
      return {
        status: "ready",
        snapshot: answer.snapshot,
        receivedAt,
        stale,
      };
    }
    case "unavailable":
      return { status: "unavailable", reason: answer.reason, stale };
    case "warmingUp":
      return { status: "warmingUp", stale };
    default:
      return { status: "loading", stale };
  }
}

/** Whether `shown` may be out of date: the latest poll failed or the sampler stopped. */
export function isSnapshotStale(
  shown: ReceivedSnapshot,
  pollFailed: boolean,
  now: number,
): boolean {
  return (
    pollFailed || now - shown.receivedAt > STALE_AFTER_SAMPLES * shown.snapshot.sampleIntervalMs
  );
}
