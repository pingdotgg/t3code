import { CONTEXT_AGENT_WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime.ts";

export function createContextAgentBoardEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // A context-agent thread's board while a view of it is mounted.
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:board",
      tag: CONTEXT_AGENT_WS_METHODS.subscribeBoard,
      idleTtlMs: 0,
    }),
  };
}
