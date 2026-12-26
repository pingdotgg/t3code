import {
  OrchestratorMcpFailure,
  OrchestratorMcpProviderFallbackPolicyResult,
  OrchestratorMcpProviderFallbackReadInput,
  OrchestratorMcpProviderFallbackUpdateInput,
  OrchestratorMcpProviderUsageLimitsInput,
  OrchestratorMcpProviderUsageLimitsResult,
  OrchestratorMcpRedeemResetCreditInput,
  OrchestratorMcpRedeemResetCreditResult,
  OrchestratorMcpTaskResumeFallbackInput,
  OrchestratorMcpTaskResumeFallbackResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as Settings from "../../../serverSettings.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const baseDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ServerEnvironment.ServerEnvironment,
  Settings.ServerSettingsService,
];

const ProviderFallbackReadTool = Tool.make("t3_provider_fallback_read", {
  description:
    "Read this environment's provider fallback policy: global settings and per-device overrides. Pass `deviceId` to also see that device's effective policy and whether it inherits global.",
  parameters: OrchestratorMcpProviderFallbackReadInput,
  success: OrchestratorMcpProviderFallbackPolicyResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: baseDependencies,
})
  .annotate(Tool.Title, "Read provider fallback policy")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ProviderFallbackUpdateTool = Tool.make("t3_provider_fallback_update", {
  description:
    "Edit this environment's provider fallback policy (global, or per-device with `deviceId`). Local full-access caller only. Omitted fields stay. With `deviceId`, set `clear: true` alone to inherit global. Pick `order` entries (`instanceId`, `model`, `options`) from `orchestrator_capabilities`. `autoRedeem` runs only when `enabled` is true.",
  parameters: OrchestratorMcpProviderFallbackUpdateInput,
  success: OrchestratorMcpProviderFallbackPolicyResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...baseDependencies,
    ThreadCommandExecutor.ThreadCommandExecutor,
    ProviderRegistry.ProviderRegistry,
  ],
})
  .annotate(Tool.Title, "Update provider fallback policy")
  .annotate(Tool.Destructive, true);

const ProviderUsageLimitsTool = Tool.make("t3_provider_usage_limits", {
  description:
    "Read this environment's provider usage limits (remaining and used percents, reset times) and currently offered reset credits with their `creditId`. Never exposes credentials or private auth metadata. Pass `refresh: true` to re-probe first.",
  parameters: OrchestratorMcpProviderUsageLimitsInput,
  success: OrchestratorMcpProviderUsageLimitsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...baseDependencies,
    ProviderRegistry.ProviderRegistry,
    UsageLimitSources.UsageLimitSources,
  ],
})
  .annotate(Tool.Title, "Read provider usage limits")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ProviderResetCreditRedeemTool = Tool.make("t3_provider_reset_credit_redeem", {
  description:
    "Redeem one specific currently offered reset credit when the user explicitly asks. Local full-access caller only. Copy `creditId` and either `instanceId` or (`sourceId` + `accountId`) from `t3_provider_usage_limits`; never guess an unoffered id.",
  parameters: OrchestratorMcpRedeemResetCreditInput,
  success: OrchestratorMcpRedeemResetCreditResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...baseDependencies,
    ThreadCommandExecutor.ThreadCommandExecutor,
    ProviderRegistry.ProviderRegistry,
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    UsageLimitSources.UsageLimitSources,
  ],
})
  .annotate(Tool.Title, "Redeem provider reset credit")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Idempotent, false);

const TaskResumeFallbackTool = Tool.make("task_resume_fallback", {
  description:
    "Manually resume an owned interrupted or usage-limited T3 subagent on the next eligible fallback provider/model, preserving its conversation context and restrictions. Pass `taskId` (or its child `threadId`). Not for provider-native subagents, completed tasks, or remote environments.",
  parameters: OrchestratorMcpTaskResumeFallbackInput,
  success: OrchestratorMcpTaskResumeFallbackResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Resume subagent with provider fallback")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ProviderFallbackToolkit = Toolkit.make(
  ProviderFallbackReadTool,
  ProviderFallbackUpdateTool,
  ProviderUsageLimitsTool,
  ProviderResetCreditRedeemTool,
  TaskResumeFallbackTool,
);
