import { WS_METHODS, type CouncilSubscribeInput, type EnvironmentId } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const councilChanges = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:council:subscribe",
  tag: WS_METHODS.councilSubscribe,
  idleTtlMs: 30_000,
});

const councilChangeKeys = new WeakMap<
  ReturnType<typeof councilChanges>,
  Atom.Atom<string | null>
>();

function councilChangeKey(
  environmentId: EnvironmentId,
  input: CouncilSubscribeInput,
): Atom.Atom<string | null> {
  const source = councilChanges({ environmentId, input });
  const existing = councilChangeKeys.get(source);
  if (existing !== undefined) return existing;
  const derived = Atom.map(source, (result) =>
    AsyncResult.isSuccess(result)
      ? `${result.value.projectId}:${result.value.sessionId}:${result.value.sequence}`
      : null,
  );
  councilChangeKeys.set(source, derived);
  return derived;
}

export const councilListSessions = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:council:list-sessions",
  tag: WS_METHODS.councilListSessions,
  staleTimeMs: 5_000,
  idleTtlMs: 5 * 60_000,
  refreshTrigger: ({ environmentId, input }) =>
    councilChangeKey(environmentId, { projectId: input.projectId }),
});

export const councilGetSession = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:council:get-session",
  tag: WS_METHODS.councilGetSession,
  staleTimeMs: 5_000,
  idleTtlMs: 5 * 60_000,
  refreshTrigger: ({ environmentId, input }) =>
    councilChangeKey(environmentId, { sessionId: input.sessionId }),
});

export const councilAsk = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:ask",
  tag: WS_METHODS.councilAsk,
});

export const councilBackforth = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:backforth",
  tag: WS_METHODS.councilBackforth,
});

export const councilHandoff = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:handoff",
  tag: WS_METHODS.councilHandoff,
});

export const councilResolveHandoff = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:resolve-handoff",
  tag: WS_METHODS.councilResolveHandoff,
});

export const councilLoopStart = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:loop-start",
  tag: WS_METHODS.councilLoopStart,
});

export const councilLoopApprovePlan = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:loop-approve-plan",
  tag: WS_METHODS.councilLoopApprovePlan,
});

export const councilLoopResolve = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:council:loop-resolve",
  tag: WS_METHODS.councilLoopResolve,
});
