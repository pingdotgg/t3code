import {
  DesktopActInput,
  DesktopActResult,
  DesktopControlError,
  DesktopObserveInput,
  DesktopObserveResult,
  DesktopRememberInput,
  DesktopRememberResult,
  DesktopStepInput,
  DesktopStepResult,
} from "@t3tools/contracts/desktopControl";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as Actor from "../../../desktopControl/Actor.ts";
import * as DesktopControl from "../../../desktopControl/DesktopControl.ts";
import * as TandemMemory from "../../../desktopControl/TandemMemory.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  DesktopControl.DesktopControl,
  TandemMemory.TandemMemory,
  ThreadManagementService.ThreadManagementService,
];

const failure = Schema.Union([DesktopControlError, OrchestratorMcpFailure]);

export const DesktopObserveTool = Tool.make("desktop_observe", {
  description:
    "Screenshot one display of the user's Mac (the machine The Hub's server runs on), with the front app, the pointer, every display's size and every ink mark still on screen. The screenshot shows your own cursor and ink too. Call before desktop_act and again after it to check the result. Coordinates for desktop_act are this screenshot's pixels.",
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
    "Use the user's Mac like a person at the keyboard: click, type, press keys, scroll, drag and open apps, with your own on-screen cursor while the user's pointer stays where they left it. Also draws ink on screen (points with labels, text, circles, arrows, highlights) to show the user things; ink stays until you clear it. Every line is checked before any runs; the batch stops at the first line that fails. The user can stop you at any moment; a stop ends your turn and refuses desktop tools until their next message.",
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

const DesktopRememberTool = Tool.make("desktop_remember", {
  description:
    "Write, replace or remove one entry of Tandem memory, the note on this Mac that later threads get with their first desktop call. Write when something works after a failure (an app's real name for open, where its window lives, a faster shortcut); fix or remove entries that prove wrong; reuse a key over adding a near-duplicate. Apps, displays, shortcuts and techniques only: no people, message contents or credentials.",
  parameters: DesktopRememberInput,
  success: DesktopRememberResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Remember for Tandem")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemMemoryOn);

const DesktopStepTool = Tool.make("desktop_step", {
  description:
    "Hand routine desktop steps to Tandem's actor, a fast vision model: for each step it finds the target on screen, clicks or types, and checks the expected result, without sending you screenshots. Use it for steps like opening an app, clicking a sidebar item or typing in a composer; describe targets in words, not pixels. It hands back with a reason when a target is missing or ambiguous, or when the screen doesn't show what you expected; then look with desktop_observe and decide. A user stop works as in desktop_act.",
  parameters: DesktopStepInput,
  success: DesktopStepResult,
  failure,
  dependencies: [...dependencies, Actor.Actor],
})
  .annotate(Tool.Title, "Hand steps to Tandem's actor")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWithTandemActor);

export const DesktopObserveToolkit = Toolkit.make(DesktopObserveTool);
export const DesktopStepToolkit = Toolkit.make(DesktopStepTool);
export const DesktopActToolkit = Toolkit.make(DesktopActTool, DesktopRememberTool);
