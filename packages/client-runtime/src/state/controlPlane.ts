import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  environmentSessionGenerationAtom,
  runAtomCommand,
} from "./runtime.ts";

function settled<A, E>(result: AtomCommandResult<A, E>): Effect.Effect<A, E> {
  return result._tag === "Success" ? Effect.succeed(result.value) : Effect.failCause(result.cause);
}

export function createControlPlaneEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const attentionListCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:attention-list",
    tag: WS_METHODS.controlPlaneAttentionList,
  });
  const agentProfilesCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:agent-profiles",
    tag: WS_METHODS.controlPlaneAgentProfiles,
  });
  const mcpApprovalsListCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:mcp-approvals-list",
    tag: WS_METHODS.controlPlaneMcpApprovalsList,
  });
  const mcpAuditListCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:mcp-audit-list",
    tag: WS_METHODS.controlPlaneMcpAuditList,
  });
  const memorySearchCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:memory-search",
    tag: WS_METHODS.controlPlaneMemorySearch,
  });
  const previewControlGetCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:preview-control-get",
    tag: WS_METHODS.controlPlanePreviewControlGet,
  });
  const continuitySnapshotCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:continuity-snapshot",
    tag: WS_METHODS.controlPlaneContinuitySnapshot,
  });
  const continuityAuditListCmd = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:control-plane:continuity-audit-list",
    tag: WS_METHODS.controlPlaneContinuityAuditList,
  });

  const makeGuardedQueryFamily = <Input, Success, Failure>(
    label: string,
    command: Parameters<
      typeof runAtomCommand<
        { readonly environmentId: EnvironmentId; readonly input: Input },
        Success,
        Failure
      >
    >[1],
  ) => {
    const byKey = Atom.family((serializedKey: string) => {
      const target = JSON.parse(serializedKey) as {
        readonly environmentId: EnvironmentId;
        readonly input: Input;
      };
      return Atom.make((get) => {
        get(environmentSessionGenerationAtom(runtime, target.environmentId));
        return Effect.promise(() =>
          runAtomCommand(get.registry, command, target, { reportFailure: false }),
        ).pipe(Effect.flatMap(settled));
      }).pipe(Atom.setIdleTTL(15_000), Atom.withLabel(`${label}:${serializedKey}`));
    });
    return (target: { readonly environmentId: EnvironmentId; readonly input: Input }) =>
      byKey(JSON.stringify({ environmentId: target.environmentId, input: target.input }));
  };

  return {
    attentionList: makeGuardedQueryFamily("control-plane:attention-list", attentionListCmd),
    agentProfiles: makeGuardedQueryFamily("control-plane:agent-profiles", agentProfilesCmd),
    mcpApprovalsList: makeGuardedQueryFamily(
      "control-plane:mcp-approvals-list",
      mcpApprovalsListCmd,
    ),
    mcpAuditList: makeGuardedQueryFamily("control-plane:mcp-audit-list", mcpAuditListCmd),
    memorySearch: makeGuardedQueryFamily("control-plane:memory-search", memorySearchCmd),
    previewControlGet: makeGuardedQueryFamily(
      "control-plane:preview-control-get",
      previewControlGetCmd,
    ),
    treeUsage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:tree-usage",
      tag: WS_METHODS.controlPlaneTreeUsage,
    }),
    stretchContinue: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:stretch-continue",
      tag: WS_METHODS.controlPlaneStretchContinue,
    }),
    mcpApprovalDecide: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:mcp-approval-decide",
      tag: WS_METHODS.controlPlaneMcpApprovalDecide,
    }),
    memoryNote: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:memory-note",
      tag: WS_METHODS.controlPlaneMemoryNote,
    }),
    memoryRetract: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:memory-retract",
      tag: WS_METHODS.controlPlaneMemoryRetract,
    }),
    memoryRestore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:memory-restore",
      tag: WS_METHODS.controlPlaneMemoryRestore,
    }),
    previewControlTake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:preview-control-take",
      tag: WS_METHODS.controlPlanePreviewControlTake,
    }),
    previewControlRelease: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:preview-control-release",
      tag: WS_METHODS.controlPlanePreviewControlRelease,
    }),
    continuitySnapshot: makeGuardedQueryFamily(
      "control-plane:continuity-snapshot",
      continuitySnapshotCmd,
    ),
    continuityAuditList: makeGuardedQueryFamily(
      "control-plane:continuity-audit-list",
      continuityAuditListCmd,
    ),
    continuityEvaluate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:continuity-evaluate",
      tag: WS_METHODS.controlPlaneContinuityEvaluate,
    }),
    continuityContractUpsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:continuity-contract-upsert",
      tag: WS_METHODS.controlPlaneContinuityContractUpsert,
    }),
    continuityContractRevoke: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:continuity-contract-revoke",
      tag: WS_METHODS.controlPlaneContinuityContractRevoke,
    }),
    continuityAdmitOnce: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:continuity-admit-once",
      tag: WS_METHODS.controlPlaneContinuityAdmitOnce,
    }),
    continuityFeedbackRecord: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:control-plane:continuity-feedback-record",
      tag: WS_METHODS.controlPlaneContinuityFeedbackRecord,
    }),
  };
}
