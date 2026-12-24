import { BrokerSandboxExecInput, BrokerSandboxExecResult } from "@t3tools/contracts/brokerSandbox";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SandboxServiceStatus } from "@t3tools/contracts/sandboxService";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as BrokerSandboxes from "../../../workspace/BrokerSandboxes.ts";
import * as SandboxService from "../../../workspace/SandboxService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SandboxExecTool = Tool.make("sandbox_exec", {
  description:
    "Run a shell command inside the external sandbox bound to this conversation. Use shell commands to read or write sandbox files. The command never runs on the T3 server. Execution stops after 20 seconds; stdout and stderr are limited to 16 KiB each. Available only in a full-access conversation.",
  parameters: Schema.Struct({ command: BrokerSandboxExecInput.fields.command }),
  success: BrokerSandboxExecResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    BrokerSandboxes.BrokerSandboxes,
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Run a sandbox command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SandboxServiceStatusTool = Tool.make("sandbox_service_status", {
  description:
    "Check this environment's configured sandbox gateway connections and recent worker heartbeats. Returns recorded resource counts and per-profile check timestamps. A worker heartbeat does not confirm that a sandbox can start. Does not create, execute in, or remove sandboxes.",
  success: SandboxServiceStatus,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [SandboxService.SandboxService, McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Check sandbox services")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SandboxToolkit = Toolkit.make(SandboxExecTool, SandboxServiceStatusTool);
