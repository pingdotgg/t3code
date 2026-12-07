import {
  LAN_GROUP_RETURN_REASON_MAX_LENGTH,
  LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX,
  LanGroupAttachmentId,
  LanGroupTaskChangeId,
  LanGroupTaskId,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { LanGroupJobThreads } from "../../../lanGroup/ai/jobThreads.ts";
import { LanGroupClient } from "../../../lanGroup/ports/LanGroupClient.ts";
import { LanGroupUplink } from "../../../lanGroup/ports/LanGroupUplink.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const member = Schema.String.annotate({ description: "The member's name as the group shows it." });

const LanGroupDelegateTarget = Schema.Union([
  Schema.Struct({ type: Schema.Literal("group-ai") }),
  Schema.Struct({ type: Schema.Literal("member-ai"), member }),
  Schema.Struct({ type: Schema.Literal("member"), member }),
]);

const LanGroupDelegateTool = Tool.make("lan_group_delegate", {
  description:
    "Hand part of your LAN group task to someone in the group as a new task: the group AI (`group-ai`), a member's own AI (`member-ai`), or a person (`member`). Say what to do and how to check it is done. `afterParent: true` waits until your task is done; false starts now. `attachmentIds` passes on files of your task. Returns the new task's id, or why the group refused.",
  parameters: Schema.Struct({
    target: LanGroupDelegateTarget,
    title: TrimmedNonEmptyString,
    details: Schema.optionalKey(Schema.String),
    acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
    afterParent: Schema.Boolean,
    attachmentIds: Schema.optionalKey(Schema.Array(LanGroupAttachmentId)),
  }),
  success: Schema.Struct({ taskId: LanGroupTaskId }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LanGroupJobThreads,
    LanGroupClient,
    LanGroupUplink,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideLanGroupJobThreads);

const LanGroupProposeTaskChangeTool = Tool.make("lan_group_propose_task_change", {
  description: `Propose to change or delete a task on your LAN group's board, e.g. one you handed out with \`lan_group_delegate\`. \`change.kind: "update"\` names only the fields to change (\`assignee\` as in \`lan_group_delegate\`); \`"delete"\` takes the task off the board. Say why in \`reason\`. The task's requester or the group owner agrees or not in the group chat; you hear how it went in this thread. Only a task that has not started, or whose AI failed, can change. At most ${LAN_GROUP_TASK_CHANGE_PROPOSALS_MAX} proposals per round of your own task. Returns the proposal's id, or why the group refused.`,
  parameters: Schema.Struct({
    taskId: LanGroupTaskId,
    change: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("update"),
        title: Schema.optionalKey(TrimmedNonEmptyString),
        details: Schema.optionalKey(Schema.String),
        acceptanceCriteria: Schema.optionalKey(Schema.Array(Schema.String)),
        assignee: Schema.optionalKey(LanGroupDelegateTarget),
      }),
      Schema.Struct({ kind: Schema.Literal("delete") }),
    ]),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(LAN_GROUP_RETURN_REASON_MAX_LENGTH)),
  }),
  success: Schema.Struct({ proposalId: LanGroupTaskChangeId }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LanGroupJobThreads,
    LanGroupClient,
    LanGroupUplink,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenOutsideLanGroupJobThreads);

export const LanGroupToolkit = Toolkit.make(LanGroupDelegateTool, LanGroupProposeTaskChangeTool);
