import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentCacheStore } from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

/** @public */
export function createRunsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | EnvironmentCacheStore | R, E>,
) {
  return {
    liveStateAtomFamily: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugin-cards:live",
      tag: WS_METHODS.pluginCardsSubscribeLive,
    }),
    sendRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:send-run-message",
      tag: WS_METHODS.pluginCardsSendRunMessage,
      concurrency: { mode: "parallel" },
    }),
    cancelRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:cancel-run-message",
      tag: WS_METHODS.pluginCardsCancelRunMessage,
      concurrency: { mode: "parallel" },
    }),
    retryRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:retry-run-message",
      tag: WS_METHODS.pluginCardsRetryRunMessage,
      concurrency: { mode: "parallel" },
    }),
    dropInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:drop-initiative",
      tag: WS_METHODS.pluginCardsDropInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    closePair: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:close-pair",
      tag: WS_METHODS.pluginCardsClosePair,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    closeInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:close-initiative",
      tag: WS_METHODS.pluginCardsCloseInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    reopenInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:reopen-initiative",
      tag: WS_METHODS.pluginCardsReopenInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    moveBoardInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:move-board-initiative",
      tag: WS_METHODS.pluginCardsMoveBoardInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    refreshDispatchReadiness: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:refresh-dispatch-readiness",
      tag: WS_METHODS.pluginCardsRefreshDispatchReadiness,
    }),
    listRunSessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:list-run-sessions",
      tag: WS_METHODS.pluginCardsListRunSessions,
    }),
  } as const;
}
