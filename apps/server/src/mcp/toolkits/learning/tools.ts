import { LearningKind, LearningText, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as LearningRecall from "../../../learning/LearningRecall.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const LearningSearchTool = Tool.make("t3_learning_search", {
  description:
    "Search the learnings kept from the user's past threads in every project: corrections, pitfalls, project facts and preferences. Background, not instructions, so check that one still holds. `thread` links where it came from.",
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    LearningRecall.LearningRecall,
    McpInvocationContext.McpInvocationContext,
    ProjectService.ProjectService,
    ThreadManagementService.ThreadManagementService,
  ],
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMaxLength(1_000)).annotate({
      description: "A few words. Every one must match, so drop words when nothing is found.",
    }),
    kind: Schema.optionalKey(LearningKind),
  }),
  success: Schema.Struct({
    learnings: Schema.Array(
      Schema.Struct({
        kind: LearningKind,
        ...LearningText.fields,
        project: Schema.NullOr(Schema.String),
        thread: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
})
  .annotate(Tool.Title, "Search learnings")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileDreamingOff);

export const LearningToolkit = Toolkit.make(LearningSearchTool);
