import {
  BoundaryPolicyScope,
  BoundaryTargetKind,
  DecisionItem,
  DecisionItemId,
  DecisionKind,
  DecisionStatus,
  PolicyEvaluateResult,
  PolicyOperationKind,
  Sha256Hex,
} from "@t3tools/contracts/decisionQueue";
import { IsoDateTime, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as PolicyKernelService from "../../../t4/policy/PolicyKernelService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    PolicyKernelService.PolicyKernelService,
  ],
};

const PolicyCheckTool = Tool.make("t4_policy_check", {
  ...shared,
  description: "Check whether a boundary action is allowed, denied, or requires an owner decision.",
  parameters: Schema.Struct({
    scope: Schema.optional(BoundaryPolicyScope),
    companyId: Schema.optional(TrimmedNonEmptyString),
    targetKind: BoundaryTargetKind,
    targetId: TrimmedNonEmptyString,
    operation: Schema.optional(PolicyOperationKind),
    involvesFileSharing: Schema.optional(Schema.Boolean),
  }),
  success: PolicyEvaluateResult,
}).annotate(Tool.Destructive, false);

const DecisionRequestTool = Tool.make("t4_decision_request", {
  ...shared,
  description:
    "Submit a durable decision request to the owner's Decision Queue with a payload preview.",
  parameters: Schema.Struct({
    kind: DecisionKind,
    companyId: Schema.optional(TrimmedNonEmptyString),
    actorAgent: Schema.optional(TrimmedNonEmptyString),
    targetKind: BoundaryTargetKind,
    targetId: TrimmedNonEmptyString,
    targetLabel: TrimmedNonEmptyString,
    summary: TrimmedNonEmptyString,
    proposedAction: TrimmedNonEmptyString,
    payloadPreview: Schema.String,
    payload: Schema.optional(Schema.Unknown),
    privateContent: Schema.optional(Schema.String),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    id: DecisionItemId,
    status: DecisionStatus,
    payloadHash: Sha256Hex,
    createdAt: IsoDateTime,
  }),
}).annotate(Tool.Destructive, false);

const DecisionStatusTool = Tool.make("t4_decision_status", {
  ...shared,
  description:
    "Check the status of a decision submitted by this thread or agent. Private content stays redacted until approved.",
  parameters: Schema.Struct({
    decisionId: DecisionItemId,
    actorAgent: Schema.optional(TrimmedNonEmptyString),
  }),
  success: DecisionItem,
}).annotate(Tool.Destructive, false);

export const DecisionQueueToolkit = Toolkit.make(
  PolicyCheckTool,
  DecisionRequestTool,
  DecisionStatusTool,
);
