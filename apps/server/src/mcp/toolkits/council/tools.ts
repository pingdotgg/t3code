import {
  CouncilMessage,
  CouncilMode,
  CouncilParticipant,
  CouncilSession,
  CouncilSessionId,
  CouncilSessionSnapshot,
  CouncilSessionStatus,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as CouncilAskService from "../../../council/CouncilAskService.ts";
import * as CouncilBackforthService from "../../../council/CouncilBackforthService.ts";
import * as CouncilStore from "../../../council/CouncilStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const CouncilModelRef = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});

const readDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CouncilStore.CouncilStore,
];

const askDependencies = [...readDependencies, CouncilAskService.CouncilAskService];
const backforthDependencies = [
  ...readDependencies,
  CouncilBackforthService.CouncilBackforthService,
];

const CouncilAskTool = Tool.make("council_ask", {
  description:
    "Ask another model for an independent review or second opinion in a Council session. Check `orchestrator_capabilities` for valid `instanceId` and `model`. Omit `projectId`/`hostThreadId` for this thread.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString,
    question: TrimmedNonEmptyString,
    reviewerModel: CouncilModelRef,
    hostAnswer: Schema.optional(Schema.String),
    projectId: Schema.optional(ProjectId),
    hostThreadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
    timeoutMs: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    session: CouncilSession,
    reviewer: CouncilParticipant,
    reply: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: askDependencies,
})
  .annotate(Tool.Title, "Ask a Council reviewer")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const CouncilBackforthTool = Tool.make("council_backforth", {
  description:
    "Run a multi-round Council critique or debate across 2 or more models (`participants[0]` acts as host). Check `orchestrator_capabilities` for models. Omit `projectId`/`hostThreadId` for this thread.",
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString,
    question: TrimmedNonEmptyString,
    participants: Schema.Array(CouncilModelRef).check(Schema.isMinLength(2)),
    maxRounds: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
    projectId: Schema.optional(ProjectId),
    hostThreadId: Schema.optional(ThreadId),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
    timeoutMs: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    session: CouncilSession,
    participants: Schema.Array(CouncilParticipant),
    roundsCompleted: NonNegativeInt,
    messages: Schema.Array(CouncilMessage),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: backforthDependencies,
})
  .annotate(Tool.Title, "Run a Council back-and-forth debate")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const CouncilGetSessionTool = Tool.make("council_get_session", {
  description:
    "Read one Council session snapshot: status, participants, transcript, findings, and latest event sequence.",
  parameters: Schema.Struct({
    sessionId: CouncilSessionId,
  }),
  success: CouncilSessionSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Get Council session")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const CouncilListSessionsTool = Tool.make("council_list_sessions", {
  description: "List Council sessions for a project. Omit `projectId` for this thread's project.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    mode: Schema.optional(CouncilMode),
    status: Schema.optional(CouncilSessionStatus),
    limit: Schema.optional(PositiveInt),
  }),
  success: Schema.Struct({
    sessions: Schema.Array(CouncilSession),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "List Council sessions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const CouncilToolkit = Toolkit.make(
  CouncilAskTool,
  CouncilBackforthTool,
  CouncilGetSessionTool,
  CouncilListSessionsTool,
);
