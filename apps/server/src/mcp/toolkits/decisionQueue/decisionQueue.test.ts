import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { DecisionItemId } from "@t3tools/contracts/decisionQueue";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as DecisionQueueStore from "../../../t4/policy/DecisionQueueStore.ts";
import * as PolicyKernelService from "../../../t4/policy/PolicyKernelService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as DecisionQueueHandlers from "./handlers.ts";
import { DecisionQueueToolkit } from "./tools.ts";

const envId = EnvironmentId.make("env-test");
const projectAcme = ProjectId.make("proj-acme");
const projectOther = ProjectId.make("proj-other");
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");

const makeThreadShell = (id: ThreadId, projectId: ProjectId): OrchestrationV2ThreadShell =>
  ({
    id,
    projectId,
    title: "Test Thread",
    deletedAt: null,
    archivedAt: null,
    activeRunId: RunId.make(`run-${id}`),
    providerInstanceId,
    pendingBackgroundTasks: [],
    runtimeMode: "full-access",
    interactionMode: "default",
    linkOrigin: null,
  }) as unknown as OrchestrationV2ThreadShell;

const threadShells = new Map<ThreadId, OrchestrationV2ThreadShell>([
  [threadA, makeThreadShell(threadA, projectAcme)],
  [threadB, makeThreadShell(threadB, projectOther)],
]);

const makeScope = (threadId?: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: envId,
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  thread:
    threadId === undefined
      ? undefined
      : {
          threadId,
          providerSessionId: `session-${threadId}`,
          providerInstanceId,
        },
  client:
    threadId === undefined
      ? {
          sessionId: "client-session-1",
          label: "external-muse",
          access: "full-access",
        }
      : undefined,
});

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "decision-queue-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "decision-queue-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const parseToolJson = (result: McpSchema.CallToolResult): unknown => {
  const first = result.content[0];
  if (first?.type !== "text") {
    throw new Error(`Expected text MCP tool response, got ${first?.type ?? "empty"}`);
  }
  return JSON.parse(first.text) as unknown;
};

const makeTestLayer = () => {
  const kernelLayer = PolicyKernelService.layer.pipe(
    Layer.provide(DecisionQueueStore.layer),
    Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const supportLayer = Layer.mergeAll(
    kernelLayer,
    ToolFailures.layer,
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        getThreadShell: (id: ThreadId) => Effect.succeed(threadShells.get(id) ?? null),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    ),
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        listInstances: Effect.succeed([
          {
            instanceId: providerInstanceId,
            displayName: "Claude Agent",
          },
        ] as unknown as Effect.Success<
          ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]["listInstances"]
        >),
      } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]),
    ),
  );

  return McpHttpServer.toolkitRegistration(DecisionQueueToolkit, DecisionQueueHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(supportLayer),
  );
};

it.effect(
  "exposes t4_policy_check, t4_decision_request, and t4_decision_status with privacy redaction and caller isolation",
  () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const kernel = yield* PolicyKernelService.PolicyKernelService;

      yield* kernel.setPolicy({
        scope: "company",
        companyId: projectAcme,
        targetKind: "agent-reply",
        targetId: "customer-inbox",
        mode: "owner-review",
      });

      const callAs = (
        scope: McpInvocationContext.McpInvocationScope,
        name: string,
        args: Record<string, unknown>,
      ) =>
        mcp
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );

      // 1. t4_policy_check returns require-decision + requiresOwnerReview for threadA's company.
      const checkRes = yield* callAs(makeScope(threadA), "t4_policy_check", {
        targetKind: "agent-reply",
        targetId: "customer-inbox",
        operation: "write",
      });
      expect(checkRes.isError).toBe(false);
      expect(parseToolJson(checkRes)).toMatchObject({
        decision: "require-decision",
        effectiveMode: "owner-review",
        requiresOwnerReview: true,
      });

      // Cross-company policy check from threadA is denied.
      const crossCompanyCheck = yield* callAs(makeScope(threadA), "t4_policy_check", {
        companyId: projectOther,
        targetKind: "agent-reply",
        targetId: "customer-inbox",
      });
      expect(crossCompanyCheck.isError).toBe(true);

      // 2. t4_decision_request enqueues durable held reply and does NOT echo privateContent.
      const secretReply = "Private founder note: offer 3 months free.";
      const reqRes = yield* callAs(makeScope(threadA), "t4_decision_request", {
        kind: "agent-reply-review",
        targetKind: "agent-reply",
        targetId: "customer-inbox",
        targetLabel: "Customer Inbox",
        summary: "Send founder concession reply",
        proposedAction: "Reply to enterprise customer",
        payloadPreview: "Concession reply draft",
        privateContent: secretReply,
        idempotencyKey: "mcp-reply-1",
      });
      expect(reqRes.isError).toBe(false);
      const requested = parseToolJson(reqRes) as {
        id: string;
        status: string;
        payloadHash: string;
        privateContent?: string;
      };
      expect(requested.status).toBe("pending");
      expect(requested.payloadHash).toMatch(/^[0-9a-f]{64}$/);
      expect(requested.privateContent).toBeUndefined();

      // 3. t4_decision_status from threadA returns pending status with privateContent STRICTLY redacted.
      const statusPendingRes = yield* callAs(makeScope(threadA), "t4_decision_status", {
        decisionId: requested.id,
      });
      expect(statusPendingRes.isError).toBe(false);
      const statusPending = parseToolJson(statusPendingRes) as Record<string, unknown>;
      expect(statusPending.status).toBe("pending");
      expect(statusPending.privateContent).toBeUndefined();
      expect("privateContent" in statusPending).toBe(false);

      // 4. Another thread (threadB) cannot inspect threadA's decision.
      const statusOtherThread = yield* callAs(makeScope(threadB), "t4_decision_status", {
        decisionId: requested.id,
      });
      expect(statusOtherThread.isError).toBe(true);

      // 5. After owner approval, threadA sees approved status and released privateContent.
      yield* kernel.resolveDecision({
        decisionId: DecisionItemId.make(requested.id),
        resolution: "approved",
        decidedBy: "owner",
        expectedPayloadHash: requested.payloadHash,
      });

      const statusApprovedRes = yield* callAs(makeScope(threadA), "t4_decision_status", {
        decisionId: requested.id,
      });
      expect(statusApprovedRes.isError).toBe(false);
      const statusApproved = parseToolJson(statusApprovedRes) as Record<string, unknown>;
      expect(statusApproved.status).toBe("approved");
      expect(statusApproved.privateContent).toBe(secretReply);

      // 6. Outside client submits a held reply; revoking policy quarantines it and t4_decision_status redacts privateContent.
      const extReqRes = yield* callAs(makeScope(undefined), "t4_decision_request", {
        kind: "agent-reply-review",
        companyId: projectAcme,
        targetKind: "agent-reply",
        targetId: "customer-inbox",
        targetLabel: "Customer Inbox",
        summary: "External bot reply",
        proposedAction: "Reply to ticket",
        payloadPreview: "Ticket reply preview",
        privateContent: "Never expose while quarantined",
      });
      expect(extReqRes.isError).toBe(false);
      const extRequested = parseToolJson(extReqRes) as { id: string };

      yield* kernel.revokePolicy({
        scope: "company",
        companyId: projectAcme,
        targetKind: "agent-reply",
        targetId: "customer-inbox",
        reason: "Revoked during review",
      });

      const extStatusRes = yield* callAs(makeScope(undefined), "t4_decision_status", {
        decisionId: extRequested.id,
      });
      expect(extStatusRes.isError).toBe(false);
      const extStatus = parseToolJson(extStatusRes) as Record<string, unknown>;
      expect(extStatus.status).toBe("quarantined");
      expect(extStatus.privateContent).toBeUndefined();
      expect("privateContent" in extStatus).toBe(false);
    }).pipe(Effect.provide(makeTestLayer())),
);
