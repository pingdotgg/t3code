import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { AgentChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComputerActionItem,
  ComputerCaptureDiagnostic,
  ComputerControlError,
  ComputerControlState,
  ComputerElement,
  ComputerWindow,
} from "@t3tools/contracts/computer";
import { CuaApplication, CuaHostStatus } from "@t3tools/contracts/cua";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { PreviewAutomationRecordingCheckpointStatus } from "@t3tools/contracts/previewAutomation";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ComputerControlService from "../../../computer/ComputerControlService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ExternalBrowserGateway from "../../../preview/ExternalBrowserGateway.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { RecordingProofOutputSchema } from "../recordingProofSchema.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ComputerControlService.ComputerControlService,
  ServerSettings.ServerSettingsService,
  ExternalBrowserGateway.ExternalBrowserGateway,
];

const ComputerToolFailure = Schema.Union([ComputerControlError, OrchestratorMcpFailure]);

export const ComputerStatusResult = Schema.Struct({
  enabled: Schema.Boolean,
  host: CuaHostStatus,
  control: ComputerControlState,
  windows: Schema.Array(ComputerWindow),
  apps: Schema.Array(CuaApplication),
  pairedExternalBrowsers: Schema.Array(Schema.String),
  hint: Schema.optionalKey(Schema.String),
});

const ImageScreenshot = Schema.Struct({
  data: Schema.String,
  mimeType: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
});

export const ComputerSnapshotToolResult = Schema.Struct({
  target: Schema.String,
  appName: Schema.optionalKey(Schema.String),
  windowId: Schema.optionalKey(Schema.String),
  windowTitle: Schema.optionalKey(Schema.String),
  generation: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  scaleFactor: Schema.Number,
  elements: Schema.Array(ComputerElement),
  treeMarkdown: Schema.optionalKey(Schema.String),
  captureDiagnostic: ComputerCaptureDiagnostic,
  diagnosticHint: Schema.optionalKey(Schema.String),
  screenshot: Schema.optionalKey(ImageScreenshot),
  capturedAt: Schema.String,
  hint: Schema.optionalKey(Schema.String),
});

export const ComputerActToolResult = Schema.Struct({
  ok: Schema.Boolean,
  completedCount: Schema.Number,
  failedIndex: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
  generation: Schema.Number,
  replayedFromBatchId: Schema.optionalKey(Schema.Boolean),
  unverified: Schema.optionalKey(
    Schema.Array(Schema.Number).annotate({
      description: "Actions sent but unconfirmed. Check the screenshot before repeating one.",
    }),
  ),
  hint: Schema.optionalKey(Schema.String),
  /** The window after the actions, when `snapshot` was set. Its refs replace earlier ones. */
  snapshot: Schema.optionalKey(
    Schema.Struct({
      windowId: Schema.optionalKey(Schema.String),
      windowTitle: Schema.optionalKey(Schema.String),
      generation: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
      scaleFactor: Schema.Number,
      elements: Schema.Array(ComputerElement),
      captureDiagnostic: ComputerCaptureDiagnostic,
      diagnosticHint: Schema.optionalKey(Schema.String),
      capturedAt: Schema.String,
    }),
  ),
  snapshotError: Schema.optionalKey(Schema.String),
  screenshot: Schema.optionalKey(ImageScreenshot),
});

export const ComputerAppToolResult = Schema.Struct({
  ok: Schema.Boolean,
  detail: Schema.String,
  apps: Schema.optionalKey(Schema.Array(CuaApplication)),
  windows: Schema.optionalKey(Schema.Array(ComputerWindow)),
});

/** The act result's nudge to keep retries in the background, so the agent rarely takes the user's focus. */
export const computerActRetryHint = (
  unverified: ReadonlyArray<number> | undefined,
  dispatch: "background" | "foreground" | undefined,
): string | undefined =>
  unverified !== undefined && unverified.length > 0 && dispatch !== "foreground"
    ? 'If the screenshot shows it did not land, retry the same way in the background first. dispatch:"foreground" takes the user\'s focus; use it only when that retry fails too.'
    : undefined;

const ComputerStatusTool = Tool.make("computer_status", {
  description:
    "Check desktop control, apps and windows. Use preview_* for browsers and device_* for simulators.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
  }),
  success: ComputerStatusResult,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Computer status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.computerToolsEnabled);

export const ComputerSnapshotTool = Tool.make("computer_snapshot", {
  description:
    "Capture a native window and accessibility refs. Use app name, bundle ID or 'desktop'. Filter elements by query.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    app: Schema.optional(Schema.String),
    windowId: Schema.optional(Schema.String),
    query: Schema.optional(Schema.String),
    includeImage: Schema.optional(Schema.Boolean),
    includeTree: Schema.optional(Schema.Boolean),
    maxElements: Schema.optional(Schema.Finite),
    maxImageDimension: Schema.optional(Schema.Finite),
  }),
  success: ComputerSnapshotToolResult,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Snapshot computer")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.computerToolsEnabled);

export const ComputerActTool = Tool.make("computer_act", {
  description:
    "Run 1-12 native actions until first error. Prefer computer_snapshot refs. Use batchId for idempotent retries. Set snapshot:true to see the window after the actions. type with clear:true replaces a field's text; set gives a slider, stepper or pop-up its value by ref. drag with toWindowId drops in another window, with toX/toY from that window's snapshot. That drag and clicks with modifiers (cmd adds to a selection) need dispatch:\"foreground\". Runs in the background without taking the user's focus; hover menus do not open there. dispatch:\"foreground\" takes the user's focus; it is a last resort.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    actions: Schema.Array(ComputerActionItem),
    app: Schema.optional(Schema.String),
    windowId: Schema.optional(Schema.String),
    dispatch: Schema.optional(Schema.Literals(["background", "foreground"])),
    batchId: Schema.optional(Schema.String),
    snapshot: Schema.optional(Schema.Boolean),
  }),
  success: ComputerActToolResult,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Act on computer")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.computerToolsEnabled);

const ComputerAppTool = Tool.make("computer_app", {
  description: "Manage a native app by name, bundle ID or windowId.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["list", "launch", "focus", "quit"]),
    app: Schema.optional(Schema.String),
    windowId: Schema.optional(Schema.String),
  }),
  success: ComputerAppToolResult,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Manage desktop app")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.computerToolsEnabled);

const ComputerHandoffTool = Tool.make("computer_handoff", {
  description: "Pause for user sign-in, 2FA or CAPTCHA. Only the user can approve request_resume.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["pause", "request_resume", "status"]),
    reason: Schema.optional(Schema.String),
  }),
  success: ComputerControlState,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Computer handoff")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.computerToolsEnabled);

export const ComputerRecordToolResult = Schema.Struct({
  ok: Schema.Boolean,
  action: Schema.Literals(["start", "checkpoint", "stop"]),
  id: Schema.optional(Schema.String),
  path: Schema.optional(Schema.String),
  startedAt: Schema.optional(Schema.String),
  offsetMs: Schema.optional(Schema.Int),
  checkpointCount: Schema.optional(Schema.Int),
  recordingProof: Schema.optional(RecordingProofOutputSchema),
  /** An outside client's recording, ready to send to a thread. */
  attachment: Schema.optional(AgentChatFileAttachment),
  message: Schema.optional(Schema.String),
});

const ComputerRecordTool = Tool.make("computer_record", {
  description:
    "Record desktop proof. Checkpoint with title and status. Stop publishes inline proof.",
  parameters: Schema.Struct({
    action: Schema.Literals(["start", "checkpoint", "stop"]),
    title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
    status: Schema.optional(PreviewAutomationRecordingCheckpointStatus),
    detail: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(280))),
    showInChat: Schema.optional(Schema.Boolean),
  }),
  success: ComputerRecordToolResult,
  failure: ComputerToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Record computer proof")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.localComputerToolsEnabled);

export const ComputerStandardToolkit = Toolkit.make(
  ComputerStatusTool,
  ComputerAppTool,
  ComputerHandoffTool,
  ComputerRecordTool,
);

/** Tools whose result can carry a screenshot, which McpHttpServer returns as image content. */
export const ComputerImageToolkit = Toolkit.make(ComputerSnapshotTool, ComputerActTool);
