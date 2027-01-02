import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { McpCapabilityUnavailableError } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadArtifactService from "../../../orchestration-v2/ThreadArtifactService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Orchestrator.OrchestratorV2,
  ThreadArtifactService.ThreadArtifactService,
];

export class ArtifactThreadRequiredError extends Schema.TaggedError<ArtifactThreadRequiredError>()(
  "ArtifactThreadRequiredError",
  {},
) {
  override get message(): string {
    return "Pass threadId: this MCP client is not running inside a T3 thread.";
  }
}

export class ArtifactThreadNotFoundError extends Schema.TaggedError<ArtifactThreadNotFoundError>()(
  "ArtifactThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class ArtifactRemoveFailedError extends Schema.TaggedError<ArtifactRemoveFailedError>()(
  "ArtifactRemoveFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove the artifact from the thread.";
  }
}

const RemoveThreadArtifactTool = Tool.make("remove_thread_artifact", {
  description:
    "Remove a Claude artifact from a thread's Artifacts list. The artifact itself is not changed.",
  parameters: Schema.Struct({
    threadId: Schema.optional(
      ThreadId.annotate({ description: "Thread to act on. Omit for this thread." }),
    ),
    artifactId: TrimmedNonEmptyString.annotate({
      description: "The id or slug the publish returned.",
    }),
  }),
  success: Schema.Struct({
    wasListed: Schema.Boolean.annotate({
      description: "False when the thread did not list the artifact to begin with.",
    }),
  }),
  failure: Schema.Union([
    OrchestratorMcpFailure,
    McpCapabilityUnavailableError,
    ArtifactThreadRequiredError,
    ArtifactThreadNotFoundError,
    ArtifactRemoveFailedError,
  ]),
  dependencies,
})
  .annotate(Tool.Title, "Remove artifact from thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const ArtifactsToolkit = Toolkit.make(RemoveThreadArtifactTool);
