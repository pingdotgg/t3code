import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as NativeApps from "../../../nativeApps/NativeApps.ts";
import { actions } from "../../../nativeApps/grants.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const NativeAppAccess = Context.Reference<boolean>("t4/mcp/NativeAppAccess", {
  defaultValue: () => false,
});

const request = Tool.make("t4_native_app", {
  description:
    "Ask this Linux host's owner to open KCalc (calculator) or display a plain-text note (show-note, note required). Use only when requested. Wait for the window to close. Never retry a declined request.",
  parameters: Schema.Struct({
    action: Schema.Literals(actions),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  }),
  success: Schema.Struct({ closed: Schema.Boolean }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    NativeApps.NativeApps,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, () => {
    const fiber = Fiber.getCurrent();
    return !!fiber && Context.get(fiber.context, NativeAppAccess);
  });

export const NativeAppsToolkit = Toolkit.make(request);
