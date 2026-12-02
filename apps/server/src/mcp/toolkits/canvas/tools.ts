import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { CANVAS_SHOW_TOOL_NAME, HTML_RENDER_MAX_TITLE_LENGTH } from "@t3tools/shared/htmlRender";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as Canvas from "../../../canvas/Canvas.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { HtmlPreviewTool, HtmlRenderToolkit } from "../html/tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Canvas.Canvas,
];

const Frame = Schema.String.annotate({
  description: "Frame id or HTML file name from canvas_read.",
});

const CanvasReadTool = Tool.make("canvas_read", {
  description:
    "Find the thread's design canvas, list its HTML frames, and learn how to add or place frames.",
  success: Schema.Struct({
    folder: Schema.String,
    frames: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        file: Schema.String,
        name: Schema.String,
        x: Schema.Int,
        y: Schema.Int,
        width: Schema.Int,
        height: Schema.Int,
      }),
    ),
    indexError: Schema.optional(Schema.String),
    guide: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read design canvas")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CanvasScreenshotTool = Tool.make("canvas_screenshot", {
  description: "Capture a PNG of a design canvas frame at its saved size.",
  parameters: Schema.Struct({ frame: Frame }),
  success: HtmlPreviewTool.successSchema,
  failure: OrchestratorMcpFailure,
  dependencies,
})
  .annotate(Tool.Title, "Capture canvas frame")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CanvasShowTool = Tool.make(CANVAS_SHOW_TOOL_NAME, {
  description: "Show a frozen copy of a design canvas frame inline in this thread.",
  parameters: Schema.Struct({
    frame: Frame,
    title: Schema.optional(
      Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
      ).annotate({ description: "Defaults to the frame's name." }),
    ),
  }),
  success: HtmlRenderToolkit.tools.html_render.successSchema,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Show canvas frame")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CanvasScreenshotToolkit = Toolkit.make(CanvasScreenshotTool);
export const CanvasStandardToolkit = Toolkit.make(CanvasReadTool, CanvasShowTool);
export const CanvasToolkit = Toolkit.make(CanvasReadTool, CanvasScreenshotTool, CanvasShowTool);
