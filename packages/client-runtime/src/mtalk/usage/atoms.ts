import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../../state/runtime.ts";

export function createUsageSourceAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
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
