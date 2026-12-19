import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const councilListSessions = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:council:list-sessions",
  tag: WS_METHODS.councilListSessions,
  staleTimeMs: 5_000,
  idleTtlMs: 5 * 60_000,
});

export const councilGetSession = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:council:get-session",
  tag: WS_METHODS.councilGetSession,
  staleTimeMs: 5_000,
  idleTtlMs: 5 * 60_000,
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
