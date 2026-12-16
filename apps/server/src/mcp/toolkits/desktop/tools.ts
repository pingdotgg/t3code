import {
  DesktopActInput,
  DesktopActResult,
  DesktopControlError,
  DesktopObserveInput,
  DesktopObserveResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as BotThreads from "../../../bots/BotThreads.ts";
import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  DesktopControl.DesktopControl,
  BotThreads.BotThreads,
  ThreadManagementService.ThreadManagementService,
];

const failure = Schema.Union([DesktopControlError, OrchestratorMcpFailure]);

export const DesktopObserveTool = Tool.make("desktop_observe", {
  description:
    "Screenshot one display of the user's Mac (the machine TruHub's server runs on), with the front app, the pointer and every display's size. Call before desktop_act and again after it to check the result. Coordinates for desktop_act are this screenshot's pixels.",
  parameters: DesktopObserveInput,
  success: DesktopObserveResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "See the desktop")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const DesktopActTool = Tool.make("desktop_act", {
  description:
    "Click, type, press keys, scroll, drag and open apps on the user's Mac, like a person at the keyboard. Every line is checked before any runs; the batch stops at the first line that fails or is refused. The user stops you by pressing Escape. Never acts on TruHub's own windows.",
  parameters: DesktopActInput,
  success: DesktopActResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Use the desktop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

export const DesktopObserveToolkit = Toolkit.make(DesktopObserveTool);
export const DesktopActToolkit = Toolkit.make(DesktopActTool);
