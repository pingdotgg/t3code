import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const ComputerInput = Schema.Struct({
  action: Schema.Literals([
    "start",
    "screenshot",
    "click",
    "double_click",
    "scroll",
    "type",
    "key",
    "stop",
  ]),
  control: Schema.optional(Schema.Boolean),
  x: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 }))),
  y: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 }))),
  delta: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: -2000, maximum: 2000 }))),
  text: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))),
  key: Schema.optional(
    Schema.Literals([
      "enter",
      "tab",
      "escape",
      "backspace",
      "space",
      "left",
      "right",
      "up",
      "down",
      "cmd+a",
      "cmd+l",
      "cmd+z",
    ]),
  ),
});

export const ComputerFrame = Schema.Struct({
  app: Schema.String,
  control: Schema.Boolean,
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
});

export const ComputerTool = Tool.make("computer_use", {
  description:
    "Use a Mac app or browser window the user picks. Start with action=start (control=true to request input). The user can decline or allow viewing only. Each step returns a window screenshot. Click or scroll at x,y in its pixels (top left origin), delta positive down. Use text for type, key for key. Stop when done. Never retry a denial.",
  parameters: ComputerInput,
  success: Schema.Union([ComputerFrame, Schema.Struct({ stopped: Schema.Literal(true) })]),
  failure: OrchestratorMcpFailure,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Use a Mac window")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ComputerToolkit = Toolkit.make(ComputerTool);
