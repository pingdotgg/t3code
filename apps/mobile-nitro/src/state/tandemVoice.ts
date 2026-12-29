import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Which voices TruSphere lets this environment's signed-in user pick. */
export const tandemVoiceAvailability = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-voice-availability",
  tag: WS_METHODS.desktopTandemVoiceAvailability,
  staleTimeMs: 30_000,
});

/** Tandem's reply voice and Kokoro's install state. */
export const tandemVoiceState = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-voice-state",
  tag: WS_METHODS.desktopTandemVoiceState,
  staleTimeMs: 0,
});

export const tandemVoicePreview = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-voice-preview",
  tag: WS_METHODS.desktopTandemVoicePreview,
});
