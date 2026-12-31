import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  BrowserNavigationTarget,
  PreviewAutomationActInput,
  PreviewAutomationCompactSnapshot,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingCheckpointInput,
  PreviewAutomationRecordingCheckpointResult,
  PreviewAutomationRecordingStartInput,
  PreviewAutomationRecordingStatus,
  PreviewAutomationRecordingStopInput,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationActBatchResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationSnapshotPixels,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { RecordingProofOutputSchema } from "../recordingProofSchema.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const presentationFields = { toolIcon: Schema.optional(ToolActivityIcon) };

const PreviewActionResult = Schema.Struct(presentationFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "Report tab state: owner, dialog, URL, title, loading and viewport. No tab (`tabId:null`): try `preview_open`. `tabs`: thread tabs; `profiles`: logins; `externalHosts`: the user's own browsers. Read any tab; act on yours or unclaimed tabs without human control.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewAutomationStatus,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// `url` already covers websites, so open only adds the dev-server target.
const EnvironmentPortTarget = BrowserNavigationTarget.members[1];

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Open a preview tab in this thread and show it. For a dev server, pass `target` instead of `url`. `open=false` keeps it in the background. Reuses your current tab unless `tabId` or `reuseExistingTab=false` says otherwise. Parallel subagents in one session must each use `reuseExistingTab=false`, then their own returned `tabId`. For the user's own browser and its logins, pass a `browserHostId` from `preview_status.externalHosts`; with several and none named, ask which.",
    parameters: PreviewAutomationOpenInput.mapFields(
      (fields) => ({ ...fields, target: Schema.optional(EnvironmentPortTarget) }),
      { unsafePreserveChecks: true },
    ),
    success: Schema.Struct({
      ...PreviewAutomationStatus.fields,
      snapshot: Schema.optional(PreviewAutomationCompactSnapshot),
    }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, ServerSettings.ServerSettingsService],
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description:
      "Answer a preview_status dialog. Firefox and Safari dialogs do not wait: call this before the action that opens one. Only users sign in to HTTP prompts. Dismiss via authChallengeId.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewAutomationStatus,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description: "Navigate by url or target {kind:'environment-port',port} for a dev server.",
    parameters: PreviewAutomationNavigateInput,
    success: Schema.Struct({
      ...PreviewAutomationStatus.fields,
      snapshot: Schema.optional(PreviewAutomationCompactSnapshot),
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "CSS viewport only. Use fill, freeform with width and height, or preset with optional orientation.",
    parameters: PreviewAutomationResizeInput,
    success: Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description: "Override prefers-color-scheme. system resets it.",
    parameters: PreviewAutomationSetColorSchemeInput,
    success: Schema.Struct({
      ...PreviewAutomationSetColorSchemeResult.fields,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Use it only when the current request asks for browser work, including checking an edit in the browser. Never use it unasked to verify your own edit, or to repeat a snapshot from an earlier turn. Works on a tab the user is driving. Returns page state, elements, diagnostics, and screenshot size. Target one element with `locator='aria-ref=<ref>'` from `accessibilityTree`, even in frames (the user's own browser snapshots only the top frame and open shadow roots). Refs die on navigation, a new snapshot, or handoff. Text caps near 20 KB; on your own or an unclaimed tab, `preview_evaluate` reads more. To show a screenshot when asked: `save=true`, then embed ![alt](screenshotPath).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "Default false. True only to see the page.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description: "Write PNG, return `screenshotPath`.",
        }),
      ),
    }),
    success: Schema.Union([
      PreviewAutomationSnapshot,
      PreviewAutomationSnapshotMetadata,
      PreviewAutomationSnapshotPixels,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Pass action or actions (sequential, stop on error). Use locator='aria-ref=<ref>' from the latest snapshot or x,y. Click 1-3 times. Type literal text (clear replaces). Select native values by value or label, click custom options. Drag source to target. Upload absolute paths to a file input or pending picker ([] cancels). Press key with modifiers after focusing. Scroll by deltaX/Y (right/down), optionally within locator. Only on an `ext:` tab in the user's own browser, `handoff` with a `reason` waits while they sign in, solve a CAPTCHA or pay.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({
        ...presentationFields,
        /** False when the wait ended first: the user still has the tab. */
        resumed: Schema.Boolean,
        message: Schema.optional(Schema.String),
        tabId: Schema.optional(Schema.String),
        url: Schema.optional(Schema.NullOr(Schema.String)),
        title: Schema.optional(Schema.NullOr(Schema.String)),
        snapshot: Schema.optional(PreviewAutomationCompactSnapshot),
        closed: Schema.optional(Schema.Boolean),
      }),
      Schema.Struct({
        ...PreviewAutomationActBatchResult.fields,
        ...presentationFields,
      }),
      Schema.Struct({
        ...PreviewAutomationSelectResult.fields,
        snapshot: Schema.optional(PreviewAutomationCompactSnapshot),
        closed: Schema.optional(Schema.Boolean),
        ...presentationFields,
      }),
      Schema.Struct({
        ...presentationFields,
        snapshot: Schema.optional(PreviewAutomationCompactSnapshot),
        closed: Schema.optional(Schema.Boolean),
        // Where a scroll ended, so it can be checked without a snapshot.
        scrollX: Schema.optional(Schema.Finite),
        scrollY: Schema.optional(Schema.Finite),
        container: Schema.optional(
          Schema.Struct({ scrollLeft: Schema.Finite, scrollTop: Schema.Finite }),
        ),
      }),
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run page JS on tabs you own or can claim (64 KB result). Write only on request. For human-controlled tabs use preview_snapshot. Show results via html_render.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description: "Wait for all supplied conditions.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description: "Start tab video. A title enables inline playback.",
    parameters: PreviewAutomationRecordingStartInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingStatus.fields,
      maxSizeBytes: Schema.Int,
      note: Schema.optional(Schema.String),
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

const PreviewRecordingCheckpointTool = safeBrowserTool(
  Tool.make("preview_recording_checkpoint", {
    description: "Mark a verified step (default passed). Keep detail to one short line.",
    parameters: PreviewAutomationRecordingCheckpointInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingCheckpointResult.fields,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Mark recording checkpoint"),
);

const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description: "Stop tab video (50 MiB max). Inline by default with title or checkpoints.",
    parameters: PreviewAutomationRecordingStopInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingArtifact.fields,
      recordingProof: Schema.optional(RecordingProofOutputSchema),
      message: Schema.optional(Schema.String),
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Stop browser recording"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingCheckpointTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingCheckpointTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
