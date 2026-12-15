import {
  InferenceServerId,
  NonNegativeInt,
  OrchestratorMcpFailure,
  ThreadId,
  TRAINING_LOG_MAX_BYTES,
  TrainingArtifactId,
  TrainingCancelJobInput,
  TrainingCreateDatasetInput,
  TrainingDatasetId,
  TrainingDatasetPreview,
  TrainingDatasetSummary,
  TrainingEvalComparison,
  TrainingEvalRunId,
  TrainingGetJobInput,
  TrainingGetJobResult,
  TrainingJobId,
  TrainingJobSnapshot,
  TrainingPreviewDatasetInput,
  TrainingRunEvalInput,
  TrainingStartJobInput,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TrainingService from "../../../training/TrainingService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const TrainingPreviewDatasetTool = Tool.make("training_preview_dataset", {
  description:
    "Preview a fine-tuning dataset extracted from durable thread transcripts, returning example counts, split sizes, redacted sample records, and the mandatory secret redaction audit report without writing files.",
  parameters: TrainingPreviewDatasetInput,
  success: TrainingDatasetPreview,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Preview training dataset")
  .annotate(Tool.Readonly, true);

const TrainingCreateDatasetTool = Tool.make("training_create_dataset", {
  description:
    "Materialize a redacted SFT or DPO fine-tuning dataset (train/valid/test JSONL + manifest with SHA-256 provenance) from durable thread transcripts into the configured training storage directory.",
  parameters: TrainingCreateDatasetInput,
  success: TrainingDatasetSummary,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Create training dataset")
  .annotate(Tool.Destructive, false);

const TrainingStartJobTool = Tool.make("training_start_job", {
  description:
    "Queue and start a local MLX fine-tuning job (LoRA/DoRA/Full) against a materialized dataset. Automatically coordinates exclusive local GPU access and drains local inference servers when pauseLocalInference is enabled.",
  parameters: TrainingStartJobInput,
  success: TrainingJobSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Start fine-tuning job")
  .annotate(Tool.Destructive, true);

const TrainingGetJobTool = Tool.make("training_get_job", {
  description:
    "Read the current snapshot of a fine-tuning job, including status, latest metrics, bounded metric history, truncation warning count, and completed artifact metadata.",
  parameters: TrainingGetJobInput,
  success: TrainingGetJobResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Get fine-tuning job")
  .annotate(Tool.Readonly, true);

const TrainingCancelJobTool = Tool.make("training_cancel_job", {
  description:
    "Cancel a queued or running local fine-tuning job by terminating its process group cleanly and releasing the local GPU lease.",
  parameters: TrainingCancelJobInput,
  success: TrainingJobSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Cancel fine-tuning job")
  .annotate(Tool.Destructive, true);

const TrainingRunEvalTool = Tool.make("training_run_eval", {
  description:
    "Run a base-vs-tuned evaluation suite (`heldout_perplexity` or `local_coding`) on a fine-tuned training artifact and persist the comparison report.",
  parameters: TrainingRunEvalInput,
  success: TrainingEvalComparison,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Run training eval comparison")
  .annotate(Tool.Destructive, true);

const TrainingManageTool = Tool.make("training_manage", {
  description:
    "Manage training curation, datasets, jobs, artifacts, and evals (`capabilities`, `list_curated`, `set_curated`, `list_datasets`, `get_dataset`, `convert_dpo_to_sft`, `delete_dataset`, `list_jobs`, `get_job_logs`, `list_artifacts`, `fuse_artifact`, `serve_artifact`, `stop_served_artifact`, `register_artifact`, `list_evals`, `get_eval`).",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "capabilities",
      "list_curated",
      "set_curated",
      "list_datasets",
      "get_dataset",
      "convert_dpo_to_sft",
      "delete_dataset",
      "list_jobs",
      "get_job_logs",
      "list_artifacts",
      "fuse_artifact",
      "serve_artifact",
      "stop_served_artifact",
      "register_artifact",
      "list_evals",
      "get_eval",
    ]),
    threadId: Schema.optional(ThreadId),
    curated: Schema.optional(Schema.Boolean),
    bucketName: Schema.optional(TrimmedNonEmptyString),
    note: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    datasetId: Schema.optional(TrainingDatasetId),
    jobId: Schema.optional(TrainingJobId),
    tailBytes: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: TRAINING_LOG_MAX_BYTES })),
    ),
    offsetBytes: Schema.optional(NonNegativeInt),
    artifactId: Schema.optional(TrainingArtifactId),
    mode: Schema.optional(Schema.Literals(["adapter", "fused"])),
    autoRegisterInInference: Schema.optional(Schema.Boolean),
    displayName: Schema.optional(TrimmedNonEmptyString),
    serverId: Schema.optional(InferenceServerId),
    evalRunId: Schema.optional(TrainingEvalRunId),
  }),
  success: Schema.Struct({ result: Schema.Unknown }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TrainingService.TrainingService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Manage local model training")
  .annotate(Tool.Destructive, true);

export const TrainingToolkit = Toolkit.make(
  TrainingPreviewDatasetTool,
  TrainingCreateDatasetTool,
  TrainingStartJobTool,
  TrainingGetJobTool,
  TrainingCancelJobTool,
  TrainingRunEvalTool,
  TrainingManageTool,
);
