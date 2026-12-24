import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WebsiteCompanyId, WebsiteGrantId } from "@t3tools/contracts/websiteAccess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WebsiteAccessService from "../../../t4/websiteAccess/WebsiteAccessService.ts";
import * as WebsiteActionExecutor from "../../../t4/websiteAccess/WebsiteActionExecutor.ts";
import * as WebsiteGrantStore from "../../../t4/websiteAccess/WebsiteGrantStore.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as WebsiteAccessHandlers from "./handlers.ts";
import { WebsiteAccessToolkit } from "./tools.ts";

const companyAProjectId = ProjectId.make("company-alpha");
const companyBProjectId = ProjectId.make("company-beta");
const companyAId = WebsiteCompanyId.make("company-alpha");
const threadAId = ThreadId.make("thread-alpha-1");
const threadBId = ThreadId.make("thread-beta-1");
const claudeInstanceId = ProviderInstanceId.make("claude-code");

const makeShell = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly bot?: string;
}): OrchestrationV2ThreadShell => {
  const now = DateTime.makeUnsafe(0);
  return {
    id: input.id,
    projectId: input.projectId,
    title: "Test thread",
    status: "running",
    runtimeMode: "full-access",
    interactionMode: "default",
    providerInstanceId: claudeInstanceId,
    modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet" },
    activeRunId: RunId.make("run-1"),
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    branch: null,
    worktreePath: null,
    lineage: { kind: "root" },
    ...(input.bot === undefined ? {} : { bot: input.bot }),
  } as unknown as OrchestrationV2ThreadShell;
};

const threadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "preview"]),
  issuedAt: 0,
  requestNamespace: "test",
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: claudeInstanceId,
  },
  client: undefined,
});

const outsideClientScope = (label: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  capabilities: new Set(["orchestration", "preview"]),
  issuedAt: 0,
  requestNamespace: "test",
  thread: undefined,
  client: {
    sessionId: `client-${label}`,
    label,
    access: "full-access",
  },
});

const makeTestLayer = () => {
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [threadAId, makeShell({ id: threadAId, projectId: companyAProjectId, bot: "research-bot" })],
    [threadBId, makeShell({ id: threadBId, projectId: companyBProjectId, bot: "other-bot" })],
  ]);

  const fakeExecutor = Layer.succeed(
    WebsiteActionExecutor.WebsiteActionExecutor,
    WebsiteActionExecutor.WebsiteActionExecutor.of({
      currentUrl: () => Effect.succeedNone,
      execute: (request) =>
        Effect.succeed({
          finalUrl: request.targetUrl,
          title: request.grant.label,
          text: `Executed ${request.action.action} at ${request.targetUrl}`,
          accessibilityTree: `page "${request.grant.label}"`,
        }),
    }),
  );

  const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
  });

  const base = ServerConfig.layerTest(process.cwd(), { prefix: "t4-website-mcp-" }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const websiteLayer = WebsiteAccessService.layer.pipe(
    Layer.provideMerge(WebsiteGrantStore.layer),
    Layer.provideMerge(fakeExecutor),
    Layer.provideMerge(base),
  );

  return McpHttpServer.toolkitRegistration(WebsiteAccessToolkit, WebsiteAccessHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(websiteLayer),
    Layer.provideMerge(mockThreads),
    Layer.provideMerge(ToolFailures.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "website-access-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "website-access-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const callTool = <A>(
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const response = yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    return response as {
      readonly isError?: boolean;
      readonly structuredContent?: A;
      readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    };
  });

it.effect("exposes website access grants, scoped actions, approvals, and recipes over MCP", () =>
  Effect.gen(function* () {
    const service = yield* WebsiteAccessService.WebsiteAccessService;
    const grant = yield* service.addGrant({
      id: WebsiteGrantId.make("acme-hub"),
      url: "https://hub.acme.com/home",
      label: "Acme Hub",
      ownerScope: { _tag: "company", companyId: companyAId },
      permission: "ask-before-changes",
      authorizedAgents: { _tag: "all-in-company" },
    });

    // Thread in Company A sees the grant; thread in Company B sees none.
    const listA = yield* callTool<{ readonly grants: ReadonlyArray<{ readonly id: string }> }>(
      threadScope(threadAId),
      "t4_website_list_grants",
      {},
    );
    expect(listA.isError).not.toBe(true);
    expect(listA.structuredContent?.grants.map((entry) => entry.id)).toEqual([grant.id]);

    const listB = yield* callTool<{ readonly grants: ReadonlyArray<{ readonly id: string }> }>(
      threadScope(threadBId),
      "t4_website_list_grants",
      {},
    );
    expect(listB.isError).not.toBe(true);
    expect(listB.structuredContent?.grants).toHaveLength(0);

    // Thread B cannot spoof Company A via companyId parameter.
    const spoofAttempt = yield* callTool(threadScope(threadBId), "t4_website_list_grants", {
      companyId: companyAId,
    });
    expect(spoofAttempt.isError).toBe(true);

    // Hosted outside MCP client (e.g. Muse/Grok) with matching companyId can snapshot & act.
    const museScope = outsideClientScope("Muse");
    const snap = yield* callTool<{ readonly outcome: string; readonly text?: string }>(
      museScope,
      "t4_website_act",
      {
        grantId: grant.id,
        companyId: companyAId,
        action: { action: "snapshot" },
      },
    );
    expect(snap.isError).not.toBe(true);
    expect(snap.structuredContent?.outcome).toBe("executed");

    // Mutating action returns needs-approval with payloadHash.
    const needsApproval = yield* callTool<{
      readonly outcome: string;
      readonly payloadHash?: string;
    }>(museScope, "t4_website_act", {
      grantId: grant.id,
      companyId: companyAId,
      action: { action: "click", target: "#publish" },
    });
    expect(needsApproval.isError).not.toBe(true);
    expect(needsApproval.structuredContent?.outcome).toBe("needs-approval");
    const payloadHash = needsApproval.structuredContent?.payloadHash;
    expect(payloadHash).toBeDefined();
    if (payloadHash === undefined) return;

    // Owner approves and Muse executes with approval token + payloadHash.
    const approved = yield* service.approveAction({ grantId: grant.id, payloadHash });
    const executed = yield* callTool<{ readonly outcome: string }>(museScope, "t4_website_act", {
      grantId: grant.id,
      companyId: companyAId,
      action: { action: "click", target: "#publish" },
      approval: {
        payloadHash: approved.payloadHash,
        approvalToken: approved.approvalToken,
      },
    });
    expect(executed.isError).not.toBe(true);
    expect(executed.structuredContent?.outcome).toBe("executed");

    // Thread A saves a recipe; outside client Muse lists and replays it.
    const saved = yield* callTool<{ readonly id: string; readonly createdByAgent: string }>(
      threadScope(threadAId),
      "t4_website_recipe_save",
      {
        grantId: grant.id,
        name: "Check dashboard",
        description: "Snapshot home page",
        steps: [{ name: "Read home", action: { action: "read" } }],
      },
    );
    expect(saved.isError).not.toBe(true);
    expect(saved.structuredContent?.createdByAgent).toBe("research-bot");
    const recipeId = saved.structuredContent?.id;
    expect(recipeId).toBeDefined();
    if (recipeId === undefined) return;

    const listedRecipes = yield* callTool<{
      readonly recipes: ReadonlyArray<{ readonly id: string }>;
    }>(museScope, "t4_website_recipe_list", { companyId: companyAId, grantId: grant.id });
    expect(listedRecipes.structuredContent?.recipes.map((entry) => entry.id)).toEqual([recipeId]);

    const ran = yield* callTool<{
      readonly completed: boolean;
      readonly stoppedAtStep: number | null;
    }>(museScope, "t4_website_recipe_run", { companyId: companyAId, recipeId });
    expect(ran.isError).not.toBe(true);
    expect(ran.structuredContent?.completed).toBe(true);
    expect(ran.structuredContent?.stoppedAtStep).toBeNull();
  }).pipe(Effect.provide(makeTestLayer())),
);
