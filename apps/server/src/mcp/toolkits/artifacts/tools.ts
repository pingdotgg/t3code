import {
  ArtifactId,
  ArtifactNote,
  ArtifactTitle,
  ARTIFACT_EDIT_MAX_CHARS,
} from "@t3tools/contracts/artifacts";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ARTIFACT_PUBLISH_TOOL_NAME } from "@t3tools/shared/artifacts";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ArtifactStore from "../../../t4/artifacts/ArtifactStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ArtifactStore.ArtifactStore,
  ],
};

const ArtifactPublishTool = Tool.make(ARTIFACT_PUBLISH_TOOL_NAME, {
  ...shared,
  description:
    "Hand the user finished work to keep: a document, web page, slide deck, spreadsheet, PDF, image or diagram. It opens beside the chat, and T4 stores every version, so temp folders are fine. Write the file, then pass its path. Publish each revision too: the same path adds a version, or pass artifactId. Pages: styles, scripts, images and fonts beside the page are packed in. Not for code changes, notes to yourself, or a quick chart (html_render).",
  parameters: Schema.Struct({
    path: Schema.optional(TrimmedNonEmptyString).annotate({
      description: "Absolute path of the file.",
    }),
    content: Schema.optional(
      Schema.String.check(Schema.isMaxLength(ARTIFACT_EDIT_MAX_CHARS)),
    ).annotate({ description: "Instead of path: the text of a new file. Needs fileName." }),
    fileName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
      description: "With content, such as proposal.md or page.html.",
    }),
    title: ArtifactTitle,
    artifactId: Schema.optional(ArtifactId),
    baseVersion: Schema.optional(Schema.Int).annotate({
      description: "The version you revised. Required after the user edited it.",
    }),
    note: Schema.optional(ArtifactNote).annotate({ description: "What changed, in a few words." }),
  }),
  success: Schema.Struct({
    artifact: Schema.Struct({
      artifactId: ArtifactId,
      title: Schema.String,
      version: Schema.Int,
      fileName: Schema.String,
      attachmentId: Schema.String,
      mimeType: Schema.String,
      sizeBytes: Schema.Int,
    }),
    /** Where the stored copy is, for a link every client can open. */
    path: Schema.String,
    message: Schema.String,
  }),
})
  .annotate(Tool.Title, "Publish artifact")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ArtifactReadTool = Tool.make("t4_artifact_read", {
  ...shared,
  description:
    "Find or read artifacts, including the user's own edits. Without artifactId, lists the newest ones, filtered by query. With it, returns its versions and the path of the stored file, plus the text of a text file. Read before you revise one the user may have edited.",
  parameters: Schema.Struct({
    artifactId: Schema.optional(ArtifactId),
    version: Schema.optional(Schema.Int).annotate({ description: "Default: the newest." }),
    query: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  }),
  success: Schema.Struct({
    artifacts: Schema.Array(
      Schema.Struct({
        artifactId: ArtifactId,
        title: Schema.String,
        fileName: Schema.String,
        version: Schema.Int,
        lastEditedBy: Schema.Literals(["agent", "user"]),
        updatedAt: Schema.String,
      }),
    ),
    file: Schema.optional(
      Schema.Struct({
        version: Schema.Int,
        path: Schema.String,
        text: Schema.optional(Schema.String),
        truncated: Schema.optional(Schema.Boolean),
      }),
    ),
    versions: Schema.optional(
      Schema.Array(
        Schema.Struct({
          version: Schema.Int,
          by: Schema.Literals(["agent", "user"]),
          note: Schema.NullOr(Schema.String),
          createdAt: Schema.String,
        }),
      ),
    ),
  }),
})
  .annotate(Tool.Title, "Read artifacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

export const ArtifactsToolkit = Toolkit.make(ArtifactPublishTool, ArtifactReadTool);
