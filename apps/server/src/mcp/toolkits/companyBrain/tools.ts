import {
  CompanyBrainCollection,
  CompanyBrainCollectionId,
  CompanyBrainFields,
  CompanyBrainRecord,
  CompanyBrainRecordId,
  CompanyBrainRecordSummary,
} from "@t3tools/contracts/companyBrain";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as CompanyBrain from "../../../companyBrain/CompanyBrain.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    CompanyBrain.CompanyBrain,
  ],
};
const projectId = Schema.optional(ProjectId).annotate({
  description: "The company's project. Defaults to your thread's.",
});

const CompanyBrainFindTool = Tool.make("t3_brain_find", {
  ...shared,
  description:
    "Look up the company's records: people, companies, deals, investors, candidates, and notes kept in company/. Without collection, lists the collections. With collection, lists its records, filtered by query against names and fields. With recordId, returns that record with its notes.",
  parameters: Schema.Struct({
    projectId,
    collection: Schema.optional(CompanyBrainCollectionId),
    recordId: Schema.optional(CompanyBrainRecordId),
    query: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  success: Schema.Struct({
    collections: Schema.Array(CompanyBrainCollection),
    records: Schema.Array(CompanyBrainRecordSummary),
    record: Schema.NullOr(CompanyBrainRecord),
  }),
}).annotate(Tool.Destructive, false);

const CompanyBrainSaveTool = Tool.make("t3_brain_save", {
  ...shared,
  description:
    "Create or update a company record. Without recordId, creates one named title. set changes only the fields you pass; note logs what happened (a call, an email sent, a next step) at the top of the record's log. A new collection name creates that collection.",
  parameters: Schema.Struct({
    projectId,
    collection: CompanyBrainCollectionId,
    recordId: Schema.optional(CompanyBrainRecordId),
    title: Schema.optional(TrimmedNonEmptyString),
    set: Schema.optional(CompanyBrainFields).annotate({
      description: 'Fields to add or change, such as { stage: "meeting", email: "ada@acme.com" }.',
    }),
    unset: Schema.optional(Schema.Array(Schema.String)),
    body: Schema.optional(Schema.String).annotate({
      description: "Replaces the record's whole Markdown text, including its log.",
    }),
    note: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Struct({
    collection: CompanyBrainCollectionId,
    id: CompanyBrainRecordId,
    path: Schema.String,
    title: Schema.String,
  }),
}).annotate(Tool.Destructive, false);

export const TeamActivityView = Schema.Literals([
  "everyone",
  "person",
  "employee",
  "project",
  "machine",
]);

const TeamActivityThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  status: Schema.String,
  waitingOn: Schema.NullOr(Schema.Literals(["approval", "answer"])),
  startedBy: Schema.String,
  memberId: Schema.NullOr(Schema.String),
  employee: Schema.NullOr(Schema.String),
  employeeId: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});

export const TeamActivityTool = Tool.make("t3_team_activity", {
  ...shared,
  description:
    "See what the company's people and AI employees are working on across its machines, one view at a time. everyone: each person and employee with their latest threads. person: one teammate's threads (memberId; omit for the owner). employee: one AI employee's threads (employeeId). project: everyone's threads in workProjectId. machine: every thread on one machine. Check before starting work that could overlap someone else's; read a thread with t3_thread_read and its environmentId.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId,
    view: TeamActivityView,
    memberId: Schema.optional(TrimmedNonEmptyString),
    employeeId: Schema.optional(TrimmedNonEmptyString),
    workProjectId: Schema.optional(ProjectId),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  }),
  success: Schema.Struct({
    groups: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["owner", "member", "employee", "project", "machine"]),
        id: Schema.NullOr(Schema.String),
        name: Schema.String,
        active: Schema.Int,
        threads: Schema.Array(TeamActivityThread),
      }),
    ),
    /** Company machines this one could not read: not linked from here, or offline. */
    unreachable: Schema.Array(Schema.String),
  }),
}).annotate(Tool.Destructive, false);
const BotMessageTool = Tool.make("t3_bot_message", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...shared.dependencies, OrchestratorMcpService.OrchestratorMcpService],
  description:
    'Message a teammate: another AI employee in company/agents/. They work on it in their own thread with their instructions, and their answer wakes this thread, so end your turn after sending. Find teammates with t3_brain_find, collection "agents". To follow up in their thread, use t3_thread_send with the returned childThreadId.',
  parameters: Schema.Struct({
    bot: CompanyBrainRecordId.annotate({ description: "The teammate's record id in agents." }),
    message: TrimmedNonEmptyString.check(Schema.isMaxLength(60_000)),
  }),
  success: OrchestratorMcpDelegateTaskResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CompanyBrainToolkit = Toolkit.make(
  CompanyBrainFindTool,
  CompanyBrainSaveTool,
  TeamActivityTool,
  BotMessageTool,
);
