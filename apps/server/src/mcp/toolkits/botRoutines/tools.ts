import {
  BotRoutineProposal,
  BotRoutineProposalItems,
} from "@t3tools/contracts/botRoutineProposals";
import {
  IsoDateTime,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ScheduledTask, ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotRoutines from "../../../bots/BotRoutines.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** The only tool for a bot's own routines; listed only in a bot's threads. */
export const BOT_ROUTINES_TOOL = "bot_routines";

const BotRoutinesTool = Tool.make(BOT_ROUTINES_TOOL, {
  description:
    "Manage your own routines (scheduled tasks you own). `list`; `save` creates, or edits `taskId`; `pause`/`resume`/`delete` need `taskId` (pause needs `reason`); `read_memory`/`write_memory` keep a short note per routine between runs. `propose` sends one or more routines in `routines` (each with `title`, `prompt`, `schedule`, optional `taskId` to edit one) and a short `reason` to your owner, who approves them with one click in their main chat with you; use it when this turn may not change routines directly. You can own a limited number of routines; each change is recorded as yours.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "list",
      "save",
      "pause",
      "resume",
      "delete",
      "read_memory",
      "write_memory",
      "propose",
    ]),
    taskId: Schema.optionalKey(ScheduledTaskId),
    title: Schema.optionalKey(TrimmedNonEmptyString),
    prompt: Schema.optionalKey(TrimmedNonEmptyString),
    schedule: Schema.optionalKey(ScheduledTaskUpsertSchedule),
    timeZone: Schema.optionalKey(TrimmedNonEmptyString).annotate({
      description: "IANA zone the schedule runs in, such as Europe/Berlin.",
    }),
    expiresAt: Schema.optionalKey(IsoDateTime),
    runsRemaining: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    modelOverride: Schema.optionalKey(ModelSelection),
    costCapUsd: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
    reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
    memory: Schema.optionalKey(Schema.String),
    routines: Schema.optionalKey(BotRoutineProposalItems).annotate({
      description: "For `propose`: the routines exactly as they should be made.",
    }),
  }),
  success: Schema.Struct({
    routines: Schema.optionalKey(Schema.Array(ScheduledTask)),
    routine: Schema.optionalKey(ScheduledTask),
    memory: Schema.optionalKey(Schema.String),
    proposal: Schema.optionalKey(BotRoutineProposal),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotRoutines.BotRoutines,
    BotService.BotService,
    BotThreads.BotThreads,
  ],
})
  .annotate(Tool.Title, "Manage my routines")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BotRoutinesToolkit = Toolkit.make(BotRoutinesTool);
