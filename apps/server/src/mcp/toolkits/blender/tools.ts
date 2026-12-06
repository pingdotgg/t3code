import {
  BlenderJob,
  BlenderJobId,
  BlenderJobOutput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as Blender from "../../../blender/Blender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { BlenderOutputLinks } from "./outputLinks.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Blender.Blender,
    BlenderOutputLinks,
  ],
};

const WorkspacePath = Schema.String.check(Schema.isMaxLength(1024));
const Outputs = Schema.Array(BlenderJobOutput);
const TimeoutSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Blender.MAX_SCRIPT_TIMEOUT_SECONDS }),
);

export const BlenderJobView = Schema.Struct({
  jobId: BlenderJobId,
  status: BlenderJob.fields.status,
  input: Schema.String,
  progress: Schema.optionalKey(Schema.Number),
  failure: Schema.optionalKey(Schema.Struct({ reason: Schema.String, message: Schema.String })),
  /** The workspace `.blend` the job replaced. */
  saved: Schema.optionalKey(Schema.String),
  /** The end of what the job's Python printed. */
  log: Schema.optionalKey(Schema.String),
  /** Signed links to the preview GLB, still render PNG, and animation MP4. */
  links: Schema.optionalKey(
    Schema.Struct({
      preview: Schema.optionalKey(Schema.String),
      render: Schema.optionalKey(Schema.String),
      animation: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type BlenderJobView = typeof BlenderJobView.Type;

const BlenderInspectTool = Tool.make("blender_inspect", {
  ...shared,
  description:
    "Summarize a workspace .blend without changing it: objects (type, dimensions, selection), active camera, render engine, and animation range when animated.",
  parameters: Schema.Struct({ path: WorkspacePath }),
  success: Blender.SceneInspection,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBlender);

const BlenderEditTool = Tool.make("blender_edit", {
  ...shared,
  description:
    'Run Python (`bpy`) on a private copy of workspace .blend `path` (blank scene if missing). Saves to `saveAs ?? path` only if it succeeds. Default outputs ["preview"] refresh the open viewer. Waits for the result. Full access only.',
  parameters: Schema.Struct({
    path: WorkspacePath,
    code: Schema.String.check(Schema.isMaxLength(200_000)),
    saveAs: Schema.optionalKey(WorkspacePath),
    outputs: Schema.optionalKey(Outputs),
    timeoutSeconds: Schema.optionalKey(TimeoutSeconds),
  }),
  success: BlenderJobView,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBlender);

const BlenderRunTool = Tool.make("blender_run", {
  ...shared,
  description:
    'Start a Blender job and return it. With `script` (workspace .py, full access only): run it on `input` .blend or a blank scene, save to `saveAs` on success; `publish_preview()` streams previews. Without `script`: export a preview GLB of `input`, render its camera to a PNG (`outputs` ["render"]), or render its animation to an MP4 (`outputs` ["animation"]). Default outputs ["preview"].',
  parameters: Schema.Struct({
    input: Schema.optionalKey(WorkspacePath),
    script: Schema.optionalKey(WorkspacePath),
    saveAs: Schema.optionalKey(WorkspacePath),
    outputs: Schema.optionalKey(Outputs),
    timeoutSeconds: Schema.optionalKey(TimeoutSeconds),
  }),
  success: BlenderJobView,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBlender);

const BlenderJobTool = Tool.make("blender_job", {
  ...shared,
  description:
    "A Blender job's status, printed log and signed output links. Waits up to 30 s for it to finish.",
  parameters: Schema.Struct({ jobId: BlenderJobId }),
  success: BlenderJobView,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBlender);

const BlenderCancelTool = Tool.make("blender_cancel", {
  ...shared,
  description: "Cancel a queued or running Blender job and stop its processes.",
  parameters: Schema.Struct({ jobId: BlenderJobId }),
  success: BlenderJobView,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenUnlessBlender);

export const BlenderToolkit = Toolkit.make(
  BlenderInspectTool,
  BlenderEditTool,
  BlenderRunTool,
  BlenderJobTool,
  BlenderCancelTool,
);
