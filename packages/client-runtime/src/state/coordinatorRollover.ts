import { type EnvironmentId, type ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const COORDINATOR_ROLLOVER_IDLE_TTL_MS = 2 * 60_000;

export function createCoordinatorRolloverAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const getStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:coordinator-rollover:status",
    tag: WS_METHODS.coordinatorRolloverGetStatus,
    staleTimeMs: 5_000,
    idleTtlMs: COORDINATOR_ROLLOVER_IDLE_TTL_MS,
  });

  const refreshStatus = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(getStatus({ environmentId, input: { threadId } })));

  const trigger = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:coordinator-rollover:trigger",
    tag: WS_METHODS.coordinatorRolloverTrigger,
    onSuccess: (target, registry) =>
      refreshStatus(target.environmentId, target.input.threadId, registry),
  });

  return {
    getStatus,
    trigger,
  };
}
