/** Tandem's core tools (docs/internals/23_tandem-core-tools.md): names instead of pixels. */
import { DesktopControlError } from "@t3tools/contracts/desktopControl";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  TandemActElementInput,
  TandemActElementResult,
  TandemListTabsInput,
  TandemListTabsResult,
  TandemListWindowsInput,
  TandemListWindowsResult,
  TandemManageTabInput,
  TandemManageTabResult,
  TandemManageWindowInput,
  TandemManageWindowResult,
  TandemReadScreenInput,
  TandemReadScreenOutput,
  TandemToolError,
} from "@t3tools/contracts/tandemCoreTools";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as TandemCoreTools from "../../../desktopControl/TandemCoreTools.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  TandemCoreTools.TandemCoreTools,
  ThreadManagementService.ThreadManagementService,
];

const failure = Schema.Union([TandemToolError, DesktopControlError, OrchestratorMcpFailure]);

export const TandemReadScreenTool = Tool.make("tandem_read_screen", {
  description:
    "Read the user's Mac as text: displays, front app, window title, browser URL, focused field, open dialogs with their buttons, windows and clickable elements. Call it first and after acting, instead of a screenshot; set includeScreenshot only for visual content text can't carry. Element ids like e-12 go to tandem_act_element and last until a later read drops them; window ids go to tandem_manage_window. It changes nothing on screen.",
  parameters: TandemReadScreenInput,
  success: TandemReadScreenOutput,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Read the screen")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

const TandemActElementTool = Tool.make("tandem_act_element", {
  description:
    "Press, focus or fill one control on the user's Mac by elementId from tandem_read_screen, or by targetName and role, optionally waiting for the result. Use it for buttons, links, fields and dialog buttons; use desktop_act for dragging, drawing, key presses or canvases with no elements. Returns the element acted on, whether waitFor matched and what changed. It acts for real, so a press can send, delete or buy.",
  parameters: TandemActElementInput,
  success: TandemActElementResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Act on an element")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

const TandemListWindowsTool = Tool.make("tandem_list_windows", {
  description:
    "List app windows across the user's displays with windowId, app, title, displayId, bounds, minimized and frontmost. Use it to find a window before tandem_manage_window, or when tandem_read_screen cut its window list. Filter by app or displayId; total and truncated say whether more matched. It changes nothing.",
  parameters: TandemListWindowsInput,
  success: TandemListWindowsResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "List windows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

const TandemManageWindowTool = Tool.make("tandem_manage_window", {
  description:
    "Focus, move, resize, tile or maximize a window on the user's Mac, or switch desktop space. Target it by windowId from tandem_list_windows, or app plus titleContains; displayId sends it to another display. Returns the window's new bounds, so two calls put two windows side by side. It rearranges the user's screen but closes nothing.",
  parameters: TandemManageWindowInput,
  success: TandemManageWindowResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Arrange a window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

const TandemListTabsTool = Tool.make("tandem_list_tabs", {
  description:
    "List open tabs in Brave, Chrome or Safari on the user's Mac with windowIndex, tabIndex, title, URL and which is showing. Use it to find a tab before tandem_manage_tab, filtering with query rather than reading them all. Indexes start at 1 and shift when tabs open or close. It changes nothing and does not read page contents.",
  parameters: TandemListTabsInput,
  success: TandemListTabsResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "List browser tabs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

const TandemManageTabTool = Tool.make("tandem_manage_tab", {
  description:
    "Open, close, activate or navigate a tab in Brave, Chrome or Safari on the user's Mac. Get windowIndex and tabIndex from tandem_list_tabs right before closing or activating, since they shift. Returns the affected tab, or null after close. Closing or navigating can lose what was typed into the page.",
  parameters: TandemManageTabInput,
  success: TandemManageTabResult,
  failure,
  dependencies,
})
  .annotate(Tool.Title, "Manage a browser tab")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsWhileTandemExtendedToolsOn);

export const TandemReadScreenToolkit = Toolkit.make(TandemReadScreenTool);
export const TandemListToolkit = Toolkit.make(TandemListWindowsTool, TandemListTabsTool);
export const TandemWriteToolkit = Toolkit.make(
  TandemActElementTool,
  TandemManageWindowTool,
  TandemManageTabTool,
);
