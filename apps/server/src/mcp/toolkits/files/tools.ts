import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as FilesTrashActions from "../../../vanator/files/FilesTrashActions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  FilesTrashActions.FilesTrashActions,
];

const FilesTrashFailure = Schema.Union([FilesTrashActions.FilesTrashError, OrchestratorMcpFailure]);

const FilesTrashToolResult = Schema.Struct({
  trashed: Schema.Array(Schema.String),
  approved: Schema.Boolean,
});

export const FilesTrashTool = Tool.make("files_trash", {
  description:
    "Move existing files or directories to the Windows Recycle Bin. Pass explicit absolute paths. Paths outside the thread workspace require user approval before trashing.",
  parameters: Schema.Struct({
    paths: Schema.Array(Schema.String).annotate({
      description:
        "Explicit absolute Windows paths of existing files or directories to move to the Recycle Bin.",
    }),
  }),
  success: FilesTrashToolResult,
  failure: FilesTrashFailure,
  dependencies,
})
  .annotate(Tool.Title, "Move files to Recycle Bin")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutFilesTrash);

export const FilesTrashToolkit = Toolkit.make(FilesTrashTool);
