import { BotSkillProposeInput } from "@t3tools/contracts/botSkills";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotSkills from "../../../bots/BotSkills.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

export const BotSkillsToolkit = Toolkit.make(
  Tool.make("t3_bot_skill_propose", {
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      BotSkills.BotSkills,
    ],
    description:
      "Propose a new version of one of your skills: a lowercase-hyphenated `name`, a one-line `description` of when to use it, the markdown `body`, and any supporting `files`. Send the whole skill, not a diff. It waits for your owner, and you keep running the last version they accepted, so tell the person it is waiting for approval.",
    parameters: BotSkillProposeInput,
    success: Schema.Struct({
      name: Schema.String,
      version: Schema.Int,
      status: Schema.Literal("pending"),
    }),
  })
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.botThreadsOnly),
);
