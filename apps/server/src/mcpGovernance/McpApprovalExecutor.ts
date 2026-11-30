import {
  type AgentProfile,
  EnvironmentId,
  type McpApprovalRecord,
  ProviderInstanceId,
  RuntimeMode,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import { McpSchema } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as AgentProfileService from "../agentProfiles/AgentProfileService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpApprovalService from "./McpApprovalService.ts";
import * as McpAuditStore from "./McpAuditStore.ts";
import * as McpPolicyService from "./McpPolicyService.ts";

export type ReplayMcpToolHandler = (
  payload: unknown,
  scope: McpInvocationContext.McpInvocationScope,
) => Effect.Effect<unknown, McpApprovalReplayError>;

export class McpApprovalReplayError extends Schema.TaggedError<McpApprovalReplayError>()(
  "McpApprovalReplayError",
  {
    approvalId: Schema.String,
    toolName: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `MCP approval "${this.approvalId}" replay of "${this.toolName}" failed: ${this.reason}`;
  }
}

export interface ExecutedApprovalResult {
  readonly approval: McpApprovalRecord;
  readonly toolResult: unknown;
}

const DEFAULT_REPLAY_CAPABILITIES: ReadonlyArray<McpInvocationContext.McpCapability> = [
  "orchestration",
  "worktree",
  "pull-requests",
  "issues",
];

function parseKnownCapability(value: string): McpInvocationContext.McpCapability | null {
  switch (value) {
    case "preview":
    case "orchestration":
    case "worktree":
    case "device":
    case "pull-requests":
    case "issues":
    case "background-wait":
      return value;
    default:
      return null;
  }
}

function extractToolErrorReason(toolResult: unknown): string | null {
  if (toolResult instanceof McpSchema.InputRequired) {
    return "Tool requested interactive client input during approval replay.";
  }
  if (
    typeof toolResult === "object" &&
    toolResult !== null &&
    Reflect.get(toolResult, "isError") === true
  ) {
    const content = Reflect.get(toolResult, "content");
    if (Array.isArray(content)) {
      const texts = content
        .map((part) =>
          typeof part === "object" && part !== null && typeof Reflect.get(part, "text") === "string"
            ? String(Reflect.get(part, "text"))
            : null,
        )
        .filter((text): text is string => text !== null && text.trim().length > 0);
      if (texts.length > 0) {
        return texts.join(" ").slice(0, 500);
      }
    }
    return "Tool returned an error result during approval replay.";
  }
  return null;
}

export class McpApprovalExecutor extends Context.Service<
  McpApprovalExecutor,
  {
    readonly registerTool: (toolName: string, handler: ReplayMcpToolHandler) => Effect.Effect<void>;
    readonly hasTool: (toolName: string) => Effect.Effect<boolean>;
    readonly executeApproved: (
      approvalId: string,
    ) => Effect.Effect<
      ExecutedApprovalResult,
      McpApprovalService.McpApprovalError | McpApprovalReplayError
    >;
  }
>()("t3/mcpGovernance/McpApprovalExecutor") {}

const make = Effect.gen(function* () {
  const approvals = yield* McpApprovalService.McpApprovalService;
  const auditStore = yield* McpAuditStore.McpAuditStore;
  const policyService = yield* McpPolicyService.McpPolicyService;
  const profileService = yield* AgentProfileService.AgentProfileService;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const mcpSessionsOption = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const serverEnvironmentOption = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const threadsOption = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
  const handlersRef = yield* Ref.make<ReadonlyMap<string, ReplayMcpToolHandler>>(new Map());

  const registerTool = Effect.fn("McpApprovalExecutor.registerTool")(function* (
    toolName: string,
    handler: ReplayMcpToolHandler,
  ) {
    yield* Ref.update(handlersRef, (current) => {
      const next = new Map(current);
      next.set(toolName, handler);
      return next;
    });
  });

  const hasTool = Effect.fn("McpApprovalExecutor.hasTool")(function* (toolName: string) {
    const map = yield* Ref.get(handlersRef);
    return map.has(toolName);
  });

  const executeApproved = Effect.fn("McpApprovalExecutor.executeApproved")(function* (
    approvalId: string,
  ) {
    const environmentId = Option.isSome(serverEnvironmentOption)
      ? yield* serverEnvironmentOption.value.getDescriptor.pipe(
          Effect.map((descriptor) => descriptor.environmentId),
          Effect.orElseSucceed(() => EnvironmentId.make("local")),
        )
      : EnvironmentId.make("local");

    return yield* approvals.consumeAndExecute({
      approvalId,
      verifyLiveScope: Effect.fn("McpApprovalExecutor.verifyLiveScope")(function* (approval) {
        if (approval.threadId === null) {
          return false;
        }
        const handlers = yield* Ref.get(handlersRef);
        if (!handlers.has(approval.toolName)) {
          return false;
        }
        if (Option.isSome(mcpSessionsOption)) {
          const liveSession = yield* mcpSessionsOption.value
            .read(approval.threadId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (liveSession === undefined) {
            return false;
          }
        }
        const group = McpPolicyService.toolGroupForMcpTool(approval.toolName);
        let resolvedProfile: AgentProfile | null = null;
        if (approval.agentProfileId !== null) {
          const profileResult = yield* profileService
            .resolveProfile(approval.agentProfileId)
            .pipe(Effect.result);
          if (profileResult._tag === "Failure") {
            return false;
          }
          const profile = profileResult.success;
          if (profile === null || !profileService.isToolGroupAllowed(profile, group)) {
            return false;
          }
          resolvedProfile = profile;
        }
        const settingsResult = yield* settingsService.getSettings.pipe(Effect.result);
        if (settingsResult._tag === "Failure") {
          return false;
        }
        // Fail closed unless we can verify a live, non-deleted thread's runtime_mode.
        let threadRuntimeMode: RuntimeMode | undefined;
        if (Option.isSome(threadsOption)) {
          const shellResult = yield* threadsOption.value
            .getThreadShell(approval.threadId)
            .pipe(Effect.result);
          if (
            shellResult._tag === "Failure" ||
            shellResult.success === null ||
            shellResult.success.deletedAt !== null
          ) {
            return false;
          }
          threadRuntimeMode = shellResult.success.runtimeMode;
        } else if (Option.isSome(sqlOption)) {
          // ControlPlaneLayer constructs before ThreadManagementService; read live runtime_mode directly from SQLite.
          const rowsResult = yield* sqlOption.value<{ readonly runtime_mode: string }>`
            SELECT runtime_mode
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${approval.threadId}
              AND deleted_at IS NULL
            LIMIT 1
          `.pipe(Effect.result);
          if (rowsResult._tag === "Failure") {
            return false;
          }
          const rawMode = rowsResult.success[0]?.runtime_mode;
          if (rawMode === undefined) {
            return false;
          }
          const decoded = decodeRuntimeMode(rawMode);
          if (Option.isNone(decoded)) {
            return false;
          }
          threadRuntimeMode = decoded.value;
        } else {
          return false;
        }
        const effectiveRuntimeMode = threadRuntimeMode;
        const evaluation = policyService.evaluatePolicy(settingsResult.success.mcpPolicy, {
          toolName: approval.toolName,
          toolGroup: group,
          externalServer: false,
          agentProfileId: approval.agentProfileId,
          initiator: approval.initiator,
          runtimeMode: effectiveRuntimeMode,
          sandboxed: McpPolicyService.isSandboxedPolicyContext({
            sandboxProfile: resolvedProfile?.sandboxProfile,
            runtimeMode: effectiveRuntimeMode,
          }),
          environmentId,
        });
        if (!evaluation.dryRun && evaluation.effectiveAction === "deny") {
          return false;
        }
        return true;
      }),
      executeStoredParams: Effect.fn("McpApprovalExecutor.executeStoredParams")(
        function* (params, executedApproval) {
          const handlers = yield* Ref.get(handlersRef);
          const handler = handlers.get(executedApproval.toolName);
          if (handler === undefined || executedApproval.threadId === null) {
            return yield* new McpApprovalReplayError({
              approvalId: executedApproval.approvalId,
              toolName: executedApproval.toolName,
              reason: "Tool handler or bound thread is unavailable for replay.",
            });
          }
          const liveSettings = yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new McpApprovalReplayError({
                  approvalId: executedApproval.approvalId,
                  toolName: executedApproval.toolName,
                  reason: `Unable to load live settings: ${cause.message}`,
                }),
            ),
          );
          const liveSession = Option.isSome(mcpSessionsOption)
            ? yield* mcpSessionsOption.value
                .read(executedApproval.threadId)
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
          if (Option.isSome(mcpSessionsOption) && liveSession === undefined) {
            return yield* new McpApprovalReplayError({
              approvalId: executedApproval.approvalId,
              toolName: executedApproval.toolName,
              reason: "Live thread MCP session is no longer active.",
            });
          }
          const capabilities = new Set<McpInvocationContext.McpCapability>(
            liveSession?.capabilities === undefined ? DEFAULT_REPLAY_CAPABILITIES : [],
          );
          if (liveSession?.capabilities !== undefined) {
            for (const raw of liveSession.capabilities) {
              const parsed = parseKnownCapability(raw);
              if (parsed !== null) {
                capabilities.add(parsed);
              }
            }
          } else if (liveSession?.browserToolsAvailable === true) {
            capabilities.add("preview");
          }
          const baseScope: McpInvocationContext.McpThreadInvocationScope = {
            environmentId,
            requestNamespace: `approval-replay:${executedApproval.approvalId}`,
            thread: {
              threadId: executedApproval.threadId,
              providerSessionId:
                liveSession?.providerSessionId ?? `approval-replay:${executedApproval.approvalId}`,
              providerInstanceId:
                liveSession?.providerInstanceId ?? ProviderInstanceId.make("replay"),
              subagent: executedApproval.initiator === "delegated",
              initiator: executedApproval.initiator,
              ...(executedApproval.agentProfileId === null
                ? {}
                : { agentProfileId: executedApproval.agentProfileId }),
            },
            client: undefined,
            capabilities,
            issuedAt: yield* Clock.currentTimeMillis,
            linkedEnvironments: liveSettings.linkedEnvironmentsEnabled,
            agentFeedback: liveSettings.agentFeedback.mode,
            workflows: liveSettings.workflowsEnabled,
          };
          const replayScope = McpInvocationContext.withRuntimeModeCeiling(
            baseScope,
            settingsService.managedPolicy?.limits?.maxRuntimeMode,
          );
          const toolResult = yield* handler(params, replayScope).pipe(
            Effect.tapError((error) =>
              auditStore
                .recordAttempt({
                  attemptId: `${executedApproval.approvalId}:failed`,
                  threadId: executedApproval.threadId,
                  agentProfileId: executedApproval.agentProfileId,
                  initiator: executedApproval.initiator,
                  toolName: executedApproval.toolName,
                  externalServer: false,
                  decision: "ask",
                  matchedRuleId: executedApproval.matchedRuleId,
                  outcome: "failed",
                  redactedArgsPreview: executedApproval.redactedArgsPreview,
                  reason: error.reason,
                })
                .pipe(Effect.ignore),
            ),
          );
          const toolErrorReason = extractToolErrorReason(toolResult);
          if (toolErrorReason !== null) {
            yield* auditStore
              .recordAttempt({
                attemptId: `${executedApproval.approvalId}:failed`,
                threadId: executedApproval.threadId,
                agentProfileId: executedApproval.agentProfileId,
                initiator: executedApproval.initiator,
                toolName: executedApproval.toolName,
                externalServer: false,
                decision: "ask",
                matchedRuleId: executedApproval.matchedRuleId,
                outcome: "failed",
                redactedArgsPreview: executedApproval.redactedArgsPreview,
                reason: toolErrorReason,
              })
              .pipe(Effect.ignore);
            return yield* new McpApprovalReplayError({
              approvalId: executedApproval.approvalId,
              toolName: executedApproval.toolName,
              reason: toolErrorReason,
            });
          }
          if (Option.isSome(mcpSessionsOption)) {
            const compacted = compactT3McpToolOutput(executedApproval.toolName, toolResult);
            if (compacted !== undefined) {
              yield* mcpSessionsOption.value
                .recordToolResult(
                  executedApproval.threadId,
                  executedApproval.toolName,
                  params,
                  compacted,
                  { providerSessionId: baseScope.thread.providerSessionId },
                )
                .pipe(Effect.ignore);
            }
          }
          return {
            approval: executedApproval,
            toolResult,
          };
        },
      ),
    });
  });

  return McpApprovalExecutor.of({
    registerTool,
    hasTool,
    executeApproved,
  });
});

export const layer = Layer.effect(McpApprovalExecutor, make);
