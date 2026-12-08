import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";
export function createWorkstreamCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    rename: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:rename",
      tag: WS_METHODS.mtalkWorkstreamsRename,
    }),
    forget: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:forget",
      tag: WS_METHODS.mtalkWorkstreamsForget,
    }),
    evidence: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:evidence",
      tag: WS_METHODS.mtalkWorkstreamsEvidence,
    }),
    digest: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:digest",
      tag: WS_METHODS.mtalkWorkstreamsDigest,
    }),
    status: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:status",
      tag: WS_METHODS.mtalkWorkstreamsStatus,
    }),
    place: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:place",
      tag: WS_METHODS.mtalkWorkstreamsPlace,
    }),
    briefRead: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:brief-read",
      tag: WS_METHODS.mtalkWorkstreamsBriefRead,
    }),
    briefWrite: createEnvironmentRpcCommand(runtime, {
      label: "workstreams:brief-write",
      tag: WS_METHODS.mtalkWorkstreamsBriefWrite,
    }),
  };
}
