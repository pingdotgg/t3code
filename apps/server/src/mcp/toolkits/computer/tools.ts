import {
  ComputerActionItem,
  ComputerCaptureDiagnostic,
  ComputerControlError,
  ComputerControlState,
  ComputerElement,
  ComputerWindow,
  CuaApplication,
  CuaHostStatus,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  PreviewAutomationRecordingCheckpointStatus,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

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
  screenshot: Schema.optionalKey(
    Schema.Struct({
      data: Schema.String,
      mimeType: Schema.String,
      width: Schema.Number,
      height: Schema.Number,
    }),
  ),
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
  hint: Schema.optionalKey(Schema.String),
});

export const ComputerAppToolResult = Schema.Struct({
  ok: Schema.Boolean,
  detail: Schema.String,
  apps: Schema.optionalKey(Schema.Array(CuaApplication)),
  windows: Schema.optionalKey(Schema.Array(ComputerWindow)),
});

const ComputerStatusTool = Tool.make("computer_status", {
  description:
    "Check Computer Use readiness, control owner, open native windows, and apps on this machine or a linked environment. For browsers use preview_*; for mobile simulators use device_*.",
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
    "Capture a native app window or desktop screenshot plus accessibility refs (c-<gen>-<idx>). Use for native desktop apps only; use preview_* for browsers and web pages.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    app: Schema.optional(
      Schema.String.annotate({
        description: "App name, bundle ID, or 'desktop' for primary display.",
      }),
    ),
    windowId: Schema.optional(
      Schema.String.annotate({ description: "Specific window ID from computer_status." }),
    ),
    query: Schema.optional(
      Schema.String.annotate({ description: "Filter accessibility elements by text." }),
    ),
    includeImage: Schema.optional(Schema.Boolean),
    includeTree: Schema.optional(Schema.Boolean),
    maxElements: Schema.optional(Schema.Number),
    maxImageDimension: Schema.optional(Schema.Number),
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

const ComputerActTool = Tool.make("computer_act", {
  description:
    "Run 1-12 batched actions (click, type, key, scroll, drag, move, wait) against a native app window or desktop. Prefer refs from computer_snapshot; halts on first error. Use computer_app to launch/focus apps and preview_* for browsers.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    actions: Schema.Array(ComputerActionItem),
    app: Schema.optional(
      Schema.String.annotate({ description: "Target app name, bundle ID, or 'desktop'." }),
    ),
    windowId: Schema.optional(Schema.String.annotate({ description: "Target window ID." })),
    dispatch: Schema.optional(Schema.Literals(["background", "foreground"])),
    batchId: Schema.optional(Schema.String.annotate({ description: "Optional idempotency key." })),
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
  description:
    "List, launch, focus, or quit a native desktop application on this machine or a linked environment.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["list", "launch", "focus", "quit"]),
    app: Schema.optional(Schema.String.annotate({ description: "App name or bundle ID." })),
    windowId: Schema.optional(Schema.String.annotate({ description: "Window ID to focus." })),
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
  description:
    "Pause computer control for the user (e.g. sign-in, 2FA, CAPTCHA), ask the user inline to resume paused control (action='request_resume'), or check control status. Only the user can approve resuming control.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["pause", "request_resume", "status"]),
    reason: Schema.optional(
      Schema.String.annotate({
        description: "Why you are handing control to the user or asking to resume.",
      }),
    ),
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
  message: Schema.optional(Schema.String),
});

const ComputerRecordTool = Tool.make("computer_record", {
  description:
    "Record Computer Use proof video with checkpoints: action='start' (optional title), 'checkpoint' (title, status, optional brief detail), or 'stop' to publish an inline proof card.",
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
  ComputerActTool,
  ComputerAppTool,
  ComputerHandoffTool,
  ComputerRecordTool,
);

export const ComputerSnapshotToolkit = Toolkit.make(ComputerSnapshotTool);
