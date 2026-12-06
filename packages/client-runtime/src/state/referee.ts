import {
  type EnvironmentId,
  type RefereePresent,
  type RefereeQueuedJob,
  type RefereeStatus,
  WS_METHODS,
} from "@t3tools/contracts";
import type { AsyncResult, Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

export function makeRefereeStatusAtomFamily<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
): (target: {
  readonly environmentId: EnvironmentId;
  readonly input: {};
}) => Atom.Atom<AsyncResult.AsyncResult<RefereeStatus, unknown>> {
  return createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:referee:status",
    tag: WS_METHODS.refereeSubscribe,
    // The server runs dp only while subscribed, so the last reader leaving must unsubscribe at once.
    idleTtlMs: 0,
  });
}

export interface RefereeOverview {
  readonly tone: "calm" | "warning";
  readonly head: RefereeQueuedJob | null;
  /** Null when nothing runs; "gates" only when every running job is a gate. */
  readonly runningLabelKind: "gates" | "jobs" | null;
  /** The mode is set by hand and the next job waits on something automatic mode could change. */
  readonly suggestModeAuto: boolean;
}

export function refereeOverview(status: RefereePresent): RefereeOverview {
  const head = status.queue[0] ?? null;
  return {
    tone: status.queuedCount > 0 ? "warning" : "calm",
    head,
    runningLabelKind:
      status.runningCount === 0
        ? null
        : status.runningGateCount === status.runningCount
          ? "gates"
          : "jobs",
    suggestModeAuto: status.mode.held && (head?.blocking === "mode" || head?.blocking === "memory"),
  };
}
