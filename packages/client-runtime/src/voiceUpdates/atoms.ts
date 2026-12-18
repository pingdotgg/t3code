import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";
import type * as Persistence from "../platform/persistence.ts";

/**
 * Voice updates per environment: a chat's state and the two guarded commands. The live events come
 * from `layerVoiceUpdates`, which keeps one subscription per environment.
 */
export function createVoiceUpdatesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    threadState: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:voice-updates:thread-state",
      tag: WS_METHODS.voiceUpdatesGetThreadState,
      staleTimeMs: 0,
    }),
    setThreadState: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:voice-updates:set-thread-state",
      tag: WS_METHODS.voiceUpdatesSetThreadState,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
      },
    }),
    // One answer per card at a time.
    answerConsent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:voice-updates:answer-consent",
      tag: WS_METHODS.voiceUpdatesAnswerConsent,
      scheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
  };
}

export type VoiceUpdatesEnvironmentAtoms = ReturnType<typeof createVoiceUpdatesEnvironmentAtoms>;
