import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/** The projects and threads the agents on an environment worked on outside T3 Code. */
export function createAgentSessionEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Reads the agents' own history on that machine: only ask once the user wants to import. */
    scan: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:agent-sessions:scan",
      tag: WS_METHODS.agentSessionsScan,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
    }),
    importThreads: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-sessions:import",
      tag: WS_METHODS.agentSessionsImport,
    }),
  };
}
