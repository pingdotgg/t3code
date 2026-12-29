import { DesktopControlError } from "@t3tools/contracts/desktopControl";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  TandemCaptureMediaInput,
  TandemCaptureMediaResult,
  TandemListRoutinesInput,
  TandemListRoutinesResult,
  TandemRoutineError,
  TandemRunRoutineInput,
  TandemRunRoutineResult,
  TandemSaveRoutineInput,
  TandemSaveRoutineResult,
} from "@t3tools/contracts/tandemRoutines";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as TandemRoutines from "../../../desktopControl/TandemRoutines.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpCallBudget from "../../McpCallBudget.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  McpCallBudget.McpCallBudget,
  TandemRoutines.TandemRoutines,
  ThreadManagementService.ThreadManagementService,
];

const failure = Schema.Union([TandemRoutineError, DesktopControlError, OrchestratorMcpFailure]);

const ListRoutinesTool = Tool.make("tandem_list_routines", {
  description:
    "List the named desktop routines saved on this Mac, with their steps and revision. Use it before tandem_run_routine or tandem_save_routine to find a name; it does not run anything. Returns `routines` sorted by name, `total` and `truncated`; each routine has a UUID `id` and a slug `name` such as `datto-rmm-components`. Read-only.",
  parameters: TandemListRoutinesInput,
  success: TandemListRoutinesResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "List Tandem routines")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemRoutinesOn);

const SaveRoutineTool = Tool.make("tandem_save_routine", {
  description:
    "Create, update or remove a named routine: desktop_act commands kept on this Mac to replay later. Save one when the user asks to record a task, using steps that have worked; for a one-off action call desktop_act instead. Steps are checked before saving, and the result is the routine with its id and `revision`; pass that as `expectedRevision` to avoid overwriting a newer version. Update replaces only the fields you send, and remove deletes the routine for good.",
  parameters: TandemSaveRoutineInput,
  success: TandemSaveRoutineResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Save a Tandem routine")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemRoutinesOn);

const RunRoutineTool = Tool.make("tandem_run_routine", {
  description:
    "Replay a saved routine on the user's Mac, running its desktop_act steps in order with the same rules, including the user's stop. Use it when a routine already covers the task; check the screen is where the routine expects first, and use desktop_act for anything not saved. Takes the routine's name or id and returns `routineName`, `revision`, `stepsRun` and, if it ended early, `stopped`. It clicks and types for real, and the run stops at the first step that fails.",
  parameters: TandemRunRoutineInput,
  success: TandemRunRoutineResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Run a Tandem routine")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemRoutinesOn);

const CaptureMediaTool = Tool.make("tandem_capture_media", {
  description:
    "Save a screenshot (JPEG) or a silent clip of up to 15 seconds (MOV) of one display of the user's Mac to a file. Use it when you need something to attach or share, such as a Slack upload or t3_attachment_prepare_upload; to look at the screen yourself call desktop_observe. Returns the absolute `filePath`, `mimeType` and `sizeBytes`, with `width` and `height` for screenshots and `durationSeconds` for clips. It writes into The Hub's tandem-captures folder, where the oldest files are removed past 50 files or 100 MB.",
  parameters: TandemCaptureMediaInput,
  success: TandemCaptureMediaResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Capture the screen to a file")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemRoutinesOn);

export const TandemRoutinesToolkit = Toolkit.make(
  ListRoutinesTool,
  SaveRoutineTool,
  RunRoutineTool,
  CaptureMediaTool,
);
