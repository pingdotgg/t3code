import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../mcp/McpToolExposure.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as T4ExtensionRegistry from "./T4ExtensionRegistry.ts";

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "t4-extension-registry-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t4-extension-registry-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const makeTestToolkit = (toolName: string, description: string) => {
  const probe = Tool.make(toolName, {
    description,
    parameters: Schema.Struct({ input: Schema.optional(Schema.String) }),
    success: Schema.Struct({ ok: Schema.Boolean, echoed: Schema.NullOr(Schema.String) }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
    ],
  });
  return Toolkit.make(probe);
};

describe("T4ExtensionRegistry", () => {
  it("exposes all built-in T4 extensions, toolkits, and domain bindings", () => {
    const { t4ExtensionRegistry } = T4ExtensionRegistry;

    expect(t4ExtensionRegistry.extensions.map((ext) => ext.id)).toEqual([
      "t4.agent-bridge",
      "t4.company-channels",
      "t4.connectors",
      "t4.company-brain",
      "t4.website-access",
      "t4.decision-queue",
      "t4.artifacts",
    ]);

    const allToolNames = t4ExtensionRegistry
      .listMcpToolkits()
      .flatMap((toolkit) => toolkit.toolNames)
      .sort();
    expect(allToolNames).toEqual([
      "t3_bot_message",
      "t3_brain_find",
      "t3_brain_save",
      "t3_bridge_inbox",
      "t3_bridge_reply",
      "t3_bridge_request_approval",
      "t3_bridge_share",
      "t3_company_draft",
      "t3_company_inbox",
      "t3_company_message",
      "t3_connector_call",
      "t3_connector_tool",
      "t3_connectors_search",
      "t3_team_activity",
      "t4_artifact_publish",
      "t4_artifact_read",
      "t4_connector_offer",
      "t4_decision_request",
      "t4_decision_status",
      "t4_policy_check",
      "t4_website_act",
      "t4_website_list_grants",
      "t4_website_recipe_list",
      "t4_website_recipe_run",
      "t4_website_recipe_save",
    ]);

    expect(t4ExtensionRegistry.listByDomain("brain").map((ext) => ext.id)).toEqual([
      "t4.company-brain",
    ]);
    expect(t4ExtensionRegistry.listByDomain("machines").map((ext) => ext.id)).toEqual([
      "t4.company-brain",
    ]);
    expect(t4ExtensionRegistry.listByDomain("browser").map((ext) => ext.id)).toEqual([
      "t4.website-access",
    ]);
    expect(t4ExtensionRegistry.listByDomain("policy").map((ext) => ext.id)).toEqual([
      "t4.agent-bridge",
      "t4.website-access",
      "t4.decision-queue",
    ]);

    const teamBinding = t4ExtensionRegistry
      .getToolDomainBindings()
      .find((binding) => binding.toolName === "t3_team_activity");
    expect(teamBinding?.domains).toEqual(["brain", "machines"]);
  });

  it("rejects duplicate extension ids, toolkit ids, and tool names", () => {
    const AlphaToolkit = makeTestToolkit("t4_alpha_run", "Alpha tool.");
    const alphaHandlers = McpToolAccess.toLayer(AlphaToolkit, {
      t4_alpha_run: McpToolAccess.reads(({ input }) =>
        Effect.succeed({ ok: true, echoed: input ?? null }),
      ),
    });
    const alphaToolkitDef = T4ExtensionRegistry.defineT4McpToolkit({
      id: "t4.alpha.mcp",
      name: "Alpha MCP",
      domain: "policy",
      summary: "Alpha toolkit",
      toolkit: AlphaToolkit,
      handlers: alphaHandlers,
    });
    const alphaExt = T4ExtensionRegistry.defineT4Extension({
      id: "t4.alpha",
      name: "Alpha",
      summary: "Alpha extension",
      domain: "policy",
      mcpToolkits: [alphaToolkitDef],
    });

    expect(() => T4ExtensionRegistry.createT4ExtensionRegistry([alphaExt, alphaExt])).toThrow(
      /Duplicate T4 extension id 't4\.alpha'/u,
    );

    const sameToolkitIdExt = T4ExtensionRegistry.defineT4Extension({
      id: "t4.beta",
      name: "Beta",
      summary: "Beta extension",
      domain: "policy",
      mcpToolkits: [alphaToolkitDef],
    });
    expect(() =>
      T4ExtensionRegistry.createT4ExtensionRegistry([alphaExt, sameToolkitIdExt]),
    ).toThrow(/Duplicate T4 MCP toolkit id 't4\.alpha\.mcp'/u);

    const collidingToolDef = T4ExtensionRegistry.defineT4McpToolkit({
      id: "t4.beta.mcp",
      name: "Beta MCP",
      domain: "policy",
      summary: "Beta colliding tool",
      toolkit: AlphaToolkit,
      handlers: alphaHandlers,
    });
    const collidingToolExt = T4ExtensionRegistry.defineT4Extension({
      id: "t4.beta",
      name: "Beta",
      summary: "Beta extension",
      domain: "policy",
      mcpToolkits: [collidingToolDef],
    });
    expect(() =>
      T4ExtensionRegistry.createT4ExtensionRegistry([alphaExt, collidingToolExt]),
    ).toThrow(/Duplicate T4 MCP tool 't4_alpha_run'/u);
  });

  it.effect(
    "registers custom T4 toolkits through McpHttpServer.toolkitRegistration with McpToolAccess enforcement and domain discovery",
    () =>
      Effect.gen(function* () {
        const WebsiteToolkit = makeTestToolkit("t4_website_recipe", "Run a saved website recipe.");
        const PolicyToolkit = makeTestToolkit("t4_policy_decide", "Submit a policy decision.");

        const websiteHandlers = McpToolAccess.toLayer(WebsiteToolkit, {
          t4_website_recipe: McpToolAccess.reads(({ input }) =>
            Effect.succeed({ ok: true, echoed: input ?? null }),
          ),
        });
        const policyHandlers = McpToolAccess.toLayer(PolicyToolkit, {
          t4_policy_decide: McpToolAccess.writes(({ input }) =>
            Effect.succeed({ ok: true, echoed: input ?? null }),
          ),
        });

        const registry = T4ExtensionRegistry.createT4ExtensionRegistry([
          T4ExtensionRegistry.defineT4Extension({
            id: "t4.website-access",
            name: "Website Access",
            summary: "Saved website recipes.",
            domain: "browser",
            aliases: ["site_recipe"],
            mcpToolkits: [
              T4ExtensionRegistry.defineT4McpToolkit({
                id: "t4.website-access.mcp",
                name: "Website Access MCP",
                domain: "browser",
                summary: "Website recipes",
                toolkit: WebsiteToolkit,
                handlers: websiteHandlers,
              }),
            ],
          }),
          T4ExtensionRegistry.defineT4Extension({
            id: "t4.policy-queue",
            name: "Policy & Decision Queue",
            summary: "Durable approval policies.",
            domain: "policy",
            aliases: ["approval_queue"],
            mcpToolkits: [
              T4ExtensionRegistry.defineT4McpToolkit({
                id: "t4.policy-queue.mcp",
                name: "Policy MCP",
                domain: "policy",
                summary: "Policy decisions",
                toolkit: PolicyToolkit,
                handlers: policyHandlers,
              }),
            ],
          }),
        ]);

        const layer = registry
          .layerMcpToolkits(McpHttpServer.toolkitRegistration)
          .pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(ToolFailures.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          );

        yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          expect(server.tools.map(({ tool }) => tool.name).sort()).toEqual([
            "t4_policy_decide",
            "t4_website_recipe",
          ]);

          const exposure = McpToolExposure.make(
            () =>
              server.tools.map(({ tool }) => ({
                name: tool.name,
                description: tool.description ?? "",
                inputSchema: tool.inputSchema,
              })),
            () => Effect.void,
            { domainBindings: registry.getToolDomainBindings() },
          );
          const { tools: foundRecipes } = yield* exposure.search("sess-1", "site_recipe");
          expect(foundRecipes.map((tool) => tool.name)).toEqual(["t4_website_recipe"]);
          const { tools: foundPolicy } = yield* exposure.search("sess-1", "approval_queue");
          expect(foundPolicy.map((tool) => tool.name)).toEqual(["t4_policy_decide"]);

          const threadScope: McpInvocationContext.McpThreadInvocationScope = {
            environmentId: EnvironmentId.make("env-test"),
            requestNamespace: "ns-test",
            thread: {
              threadId: ThreadId.make("thread-test"),
              providerSessionId: "sess-test",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            },
            client: undefined,
            capabilities: new Set(),
            issuedAt: 1,
          };
          const readResult = yield* server
            .callTool({ name: "t4_website_recipe", arguments: { input: "acme" } })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
              Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope),
            );
          expect(readResult.isError).toBe(false);
          expect(readResult.structuredContent).toEqual({ ok: true, echoed: "acme" });

          // McpToolAccess.writes refuses read-only external clients.
          const readOnlyScope: McpInvocationContext.McpInvocationScope = {
            environmentId: EnvironmentId.make("env-test"),
            requestNamespace: "ns-ro",
            thread: undefined,
            client: {
              sessionId: "client-ro",
              label: "Read-only client",
              access: "read-only",
              linked: false,
            },
            capabilities: new Set(),
            issuedAt: 1,
          };
          const denied = yield* server
            .callTool({ name: "t4_policy_decide", arguments: { input: "approve" } })
            .pipe(
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
              Effect.provideService(McpInvocationContext.McpInvocationContext, readOnlyScope),
            );
          const deniedText = denied.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("");
          expect(denied.isError).toBe(true);
          expect(JSON.parse(deniedText)).toMatchObject({ code: "capability_denied" });
        }).pipe(Effect.provide(layer));
      }),
  );
});
