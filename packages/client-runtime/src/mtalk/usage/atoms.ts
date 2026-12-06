import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../../state/runtime.ts";

export function createUsageSourceAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    setHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:set",
      tag: WS_METHODS.mtalkUsageHostSet,
    }),
    clearHost: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:host:clear",
      tag: WS_METHODS.mtalkUsageHostClear,
    }),
    detect: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:detect",
      tag: WS_METHODS.mtalkUsageDetect,
    }),
    addDetected: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:usage:addDetected",
      tag: WS_METHODS.mtalkUsageAddDetected,
    }),
  };
}
