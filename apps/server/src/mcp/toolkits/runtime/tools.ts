import {
  OrchestratorMcpFailure,
  ProjectId,
  RuntimePathCheckSummary,
  RuntimeRunState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    RuntimeService.RuntimeService,
  ],
};

const Source = Schema.Literals(["auto", "chosen"]);

const RuntimeReadTool = Tool.make("t3_runtime_read", {
  ...shared,
  description:
    "Read whether a project's runtime is running. checkPaths also verifies its folders are shared.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    checkPaths: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    runtimeId: Schema.NullOr(Schema.String),
    state: Schema.optionalKey(RuntimeRunState),
    source: Schema.optionalKey(Source),
    message: Schema.optionalKey(Schema.String),
    pathCheck: Schema.optionalKey(RuntimePathCheckSummary),
  }),
}).annotate(Tool.Destructive, false);

const RuntimeControlTool = Tool.make("t3_runtime_control", {
  ...shared,
  description:
    "Start or stop a project's runtime. Stop ends every session running in it, including yours if you run there.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    action: Schema.Literals(["start", "stop"]),
  }),
  success: Schema.Struct({
    runtimeId: Schema.String,
    state: RuntimeRunState,
    source: Source,
    message: Schema.optionalKey(Schema.String),
  }),
}).annotate(Tool.Destructive, true);

export const RuntimeToolkit = Toolkit.make(RuntimeReadTool, RuntimeControlTool);
