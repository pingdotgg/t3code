import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Agent control of Studio: a Hub window connects as a host and answers the broker's requests. */
export function createStudioAutomationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const reportScheduler = createAtomCommandScheduler();
  const respondScheduler = createAtomCommandScheduler();
  return {
    requests: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:studio:automation-requests",
      tag: WS_METHODS.studioAutomationConnect,
      // Requests are commands, not cached data: drop the stream with its host so a remount cannot
      // replay them and the broker forgets the window promptly.
      idleTtlMs: 0,
      // Stream atoms publish only the last value per chunk; every request must reach the host.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
    report: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:studio:automation-report",
      tag: WS_METHODS.studioAutomationReport,
      scheduler: reportScheduler,
      concurrency: {
        mode: "latest",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.clientId, input.connectionId]),
      },
    }),
    respond: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:studio:automation-respond",
      tag: WS_METHODS.studioAutomationRespond,
      scheduler: respondScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.connectionId, input.requestId]),
      },
    }),
  };
}
