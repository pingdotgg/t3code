import { ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { SakubanCompileContextResult, SakubanRunScope } from "@t3tools/contracts/sakuban";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as SakubanService from "../../../sakuban/SakubanService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, SakubanService.SakubanService],
};

const SakubanSectionSummary = Schema.Struct({
  ref: Schema.String,
  title: Schema.String,
  level: Schema.Number,
  status: Schema.NullOr(Schema.String),
});

const SakubanChapterSummary = Schema.Struct({
  key: Schema.String,
  path: Schema.String,
  title: Schema.String,
  sections: Schema.Array(SakubanSectionSummary),
});

const SakubanSectionsTool = Tool.make("t3_sakuban_sections", {
  ...shared,
  description:
    "List all Sakuban specification chapters and sections (refs, titles, levels, and statuses) for a project.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    specDir: Schema.String,
    chapters: Schema.Array(SakubanChapterSummary),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const SakubanContextTool = Tool.make("t3_sakuban_context", {
  ...shared,
  description:
    "Compile the deterministic Sakuban specification context for a target section ref and scope ('slice' or 'chain').",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: ProjectId,
    sectionRef: TrimmedNonEmptyString,
    scope: Schema.optional(SakubanRunScope),
  }),
  success: SakubanCompileContextResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const SakubanToolkit = Toolkit.make(SakubanSectionsTool, SakubanContextTool);
