import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { MemoryInspectHostResult, MemoryStopRunMcpResult } from "@t3tools/contracts/memoryMonitor";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as MemoryMonitor from "../../../resourceTelemetry/memoryMonitor/MemoryMonitor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { describedField } from "../../advertisedJsonSchema.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  MemoryMonitor.MemoryMonitor,
];

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
};

const MemoryInspectHostTool = Tool.make("memory_inspect_host", {
  ...shared,
  description:
    "Inspect this machine's free memory, swap, pressure level, 2-minute trend, and the Hub agent threads and commands (tests, builds, dev servers, helpers) using the most RAM with growth rates. Use this first when warned about memory or when the machine feels slow; do not use it to stop processes (use memory_stop_run for that). Returns bounded host and thread summaries plus concrete ways to cut usage, and run IDs like '42108:1735421000123456' for memory_stop_run. Read-only.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optionalKey(
      describedField(
        ThreadId,
        "Optional Hub thread ID to focus on, e.g. 'thread:project:...:...' or 'mcp:...'. Omit for all threads.",
      ),
    ),
    detail: Schema.optionalKey(
      Schema.Literals(["concise", "full"]).annotate({
        description:
          "Response detail: 'concise' (default) omits per-process trees; 'full' includes up to 10 top processes per run.",
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })).annotate({
        description: "Maximum threads and top commands to return, from 1 to 20 (default 8).",
      }),
    ),
  }),
  success: MemoryInspectHostResult,
})
  .annotate(Tool.Title, "Inspect host memory")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const MemoryStopRunTool = Tool.make("memory_stop_run", {
  ...shared,
  description:
    "Stop one runaway test run, build, dev server, or command started by a Hub agent thread to free RAM before the machine crashes. Use after memory_inspect_host gives you a stoppable runId (like '42108:1735421000123456'); never use it to stop the agent itself, helper MCP/LSP servers, or the user's own apps (all are refused). Sends SIGTERM then SIGKILL after 3s to verified processes in that run's tree, posts a note in the thread explaining what stopped and why, and returns freed-memory estimate.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    runId: describedField(
      TrimmedNonEmptyString,
      "Opaque run ID returned by memory_inspect_host, formatted as '<pid>:<startMicros>' (e.g. '42108:1735421000123456').",
    ),
    threadId: Schema.optionalKey(
      describedField(
        ThreadId,
        "Hub thread ID owning the run. Defaults to your own thread; delegated subagents may only stop runs in their own thread.",
      ),
    ),
    reason: Schema.optionalKey(
      describedField(
        TrimmedNonEmptyString,
        "Short reason recorded in the thread note, e.g. 'vitest grew past 6 GB'.",
      ),
    ),
    idempotencyKey: Schema.optionalKey(
      describedField(
        TrimmedNonEmptyString,
        "Caller-chosen key so retrying the same stop returns the recorded outcome without signaling again.",
      ),
    ),
  }),
  success: MemoryStopRunMcpResult,
})
  .annotate(Tool.Title, "Stop an agent memory run")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const MemoryToolkit = Toolkit.make(MemoryInspectHostTool, MemoryStopRunTool);
