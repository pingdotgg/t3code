import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentProfileService from "../agentProfiles/AgentProfileService.ts";
import * as AttentionProjectionService from "../attention/AttentionProjectionService.ts";
import * as McpApprovalExecutor from "../mcpGovernance/McpApprovalExecutor.ts";
import * as McpApprovalService from "../mcpGovernance/McpApprovalService.ts";
import * as McpAuditStore from "../mcpGovernance/McpAuditStore.ts";
import * as McpPolicyService from "../mcpGovernance/McpPolicyService.ts";
import * as AgentMemoryService from "../memory/AgentMemoryService.ts";
import * as ProviderQuotaPoolService from "../quotaPool/ProviderQuotaPoolService.ts";
import * as StretchBudgetService from "../stretchBudgets/StretchBudgetService.ts";
import * as TreeObservatoryService from "../usage/TreeObservatoryService.ts";

const layerMcpGovernance = McpApprovalExecutor.layer.pipe(
  Layer.provideMerge(McpApprovalService.layer),
  Layer.provideMerge(McpAuditStore.layer),
  Layer.provideMerge(McpPolicyService.layer),
  Layer.provideMerge(AgentProfileService.layer),
);

/** Live layer composing all P0–P5 Agent Control Plane services. */
export const layer = Layer.mergeAll(
  TreeObservatoryService.layer,
  ProviderQuotaPoolService.layer,
  StretchBudgetService.layer,
  layerMcpGovernance,
  AttentionProjectionService.layer,
  AgentMemoryService.layer,
);

/** Mock layer for tool registration budget tests where handlers are never invoked. */
export const layerMock = Layer.mergeAll(
  Layer.mock(TreeObservatoryService.TreeObservatoryService)({}),
  Layer.mock(ProviderQuotaPoolService.ProviderQuotaPoolService)({}),
  Layer.mock(StretchBudgetService.StretchBudgetService)({
    resolveActiveStretchId: (rootThreadId) => Effect.succeed(`stretch:${rootThreadId}`),
  }),
  Layer.mock(AgentProfileService.AgentProfileService)({
    isToolGroupAllowed: () => true,
    buildProfileSystemPrompt: () => "",
    pickCrossFamilyReviewerProvider: () => null,
    exportPersonaPack: () => ({
      pack: {
        format: "mncode.persona-pack" as const,
        version: 1 as const,
        exportedAt: "1970-01-01T00:00:00.000Z",
        profiles: [],
      },
      json: "{}",
      redactedCount: 0,
    }),
  }),
  McpPolicyService.layer,
  Layer.mock(McpAuditStore.McpAuditStore)({}),
  Layer.mock(McpApprovalService.McpApprovalService)({}),
  Layer.mock(McpApprovalExecutor.McpApprovalExecutor)({
    registerTool: () => Effect.void,
    hasTool: () => Effect.succeed(false),
  }),
  Layer.mock(AttentionProjectionService.AttentionProjectionService)({}),
  Layer.mock(AgentMemoryService.AgentMemoryService)({}),
);
