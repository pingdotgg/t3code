import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

export function createVoiceLiveEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    startSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:voice-live:start",
      tag: WS_METHODS.voiceLiveStartSession,
    }),
    executeTool: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:voice-live:execute-tool",
      tag: WS_METHODS.voiceLiveExecuteTool,
    }),
    closeSession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:voice-live:close",
      tag: WS_METHODS.voiceLiveCloseSession,
    }),
    events: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:voice-live:events",
      tag: WS_METHODS.voiceLiveSubscribeEvents,
      idleTtlMs: 0,
      // Deliver every spoken hand-back without coalescing chunks.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
  };
}
