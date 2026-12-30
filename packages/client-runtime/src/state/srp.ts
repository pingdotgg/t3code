import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

/**
 * SRP project state and the proposal flow, shared by every client: reading
 * state and generating a proposal write nothing; applying writes `.srp/`
 * only for the exact proposal a person approved.
 */
export function createSrpEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    projectState: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:srp:project-state",
      tag: WS_METHODS.srpGetProjectState,
      staleTimeMs: 30_000,
      idleTtlMs: 5 * 60_000,
    }),
    generateProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:srp:generate-proposal",
      tag: WS_METHODS.srpGenerateProposal,
    }),
    applyProposal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:srp:apply-proposal",
      tag: WS_METHODS.srpApplyProposal,
    }),
    // Search over imported/generated documentation in `.srp/`; reads only.
    searchKnowledge: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:srp:search-knowledge",
      tag: WS_METHODS.srpSearchKnowledge,
    }),
  };
}
