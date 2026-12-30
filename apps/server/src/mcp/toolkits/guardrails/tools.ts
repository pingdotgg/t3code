import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as BotThreads from "../../../bots/BotThreads.ts";
import * as GuardrailAuditService from "../../../guardrails/GuardrailAuditService.ts";
import {
  ScanInput,
  ScanResult,
  TraceInput,
  TraceResult,
  ExportInput,
  ExportResult,
} from "../../../guardrails/schemas.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    BotThreads.BotThreads,
    GuardrailAuditService.GuardrailAuditService,
  ],
};

const scan = Tool.make("guardrails_scan_changes", {
  ...shared,
  description:
    "Scan added lines for possible unrequested restrictions when reviewing local changes or a PR. Accepts Git branches or SHAs and optional local Hub thread IDs. Returns candidates, safety boundaries to verify, prompt and author context, counts and warnings. Use guardrails_trace_causes for origins. Read-only, with no checkout or edits.",
  parameters: ScanInput,
  success: ScanResult,
})
  .annotate(Tool.Title, "Scan changes for guardrails")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const trace = Tool.make("guardrails_trace_causes", {
  ...shared,
  description:
    "Investigate likely origins of guardrail candidates after a scan. Takes a local Git branch or SHA, repository-relative sample paths and optional Hub thread IDs. Returns ranked excerpts from instructions, review skills, agent conversations and repository precedent with suggested fixes. For diff detection use guardrails_scan_changes. Reads local evidence without editing files or switching revisions.",
  parameters: TraceInput,
  success: TraceResult,
})
  .annotate(Tool.Title, "Trace guardrail causes")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

const exportRules = Tool.make("guardrails_export_rules", {
  ...shared,
  description:
    "Generate ESLint or shell checks for brittle tests and banned imports after confirming mechanical violations. Accepts a repository-relative directory and optional Git branch or SHA. Returns proposed files, test and config snippets, and per-rule exemptions for existing files. For product decisions use guardrails_scan_changes and human review. Writes nothing and runs no generated code.",
  parameters: ExportInput,
  success: ExportResult,
})
  .annotate(Tool.Title, "Export guardrail lint rules")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.ownerThreadsOnly);

export const GuardrailsToolkit = Toolkit.make(scan, trace, exportRules);
