import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { fixture, rule } from "../../../issueAutoFix/IssueAutoFixService.testkit.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "automation-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "automation-test", version: "1" },
  },
  getClient: Effect.die("No remote client"),
});
it.effect(
  "separates preview and history from privileged writes, including mixed run actions",
  () => {
    const f = fixture();
    const layer = McpHttpServer.layerIssueAutoFixToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(f.layer),
    );
    return Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const call = (
        name: string,
        args: Record<string, unknown>,
        access: McpInvocationContext.McpClientCaller["access"] = "full-access",
        linked = false,
      ) =>
        server.callTool({ name: "t3_issue_autofix_" + name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-local"),
            requestNamespace: "client:automation",
            thread: undefined,
            client: {
              sessionId: "test",
              label: "Test",
              access,
              ...(linked ? { linked: true } : {}),
            },
            capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
            issuedAt: 0,
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      for (const access of ["read-only", "auto"] as const)
        expect((yield* call("upsert", rule, access)).isError).toBe(true);
      expect((yield* call("upsert", rule, "full-access", true)).isError).toBe(true);
      expect((yield* call("upsert", { ...rule, id: "bugs" })).structuredContent).toMatchObject({
        id: "bugs",
        enabled: true,
      });
      expect((yield* call("list", {}, "read-only")).structuredContent).toMatchObject({
        rules: [{ id: "bugs" }],
      });
      expect(
        (yield* call("test_match", { ruleId: "bugs" }, "read-only")).structuredContent,
      ).toMatchObject({ matches: [{ matched: true }] });
      expect(
        (yield* call("enqueue", { ruleId: "bugs", issueKeys: [7] })).structuredContent,
      ).toMatchObject({ runs: [{ status: "queued" }] });
      expect(
        (yield* call("status", { name: rule.name }, "read-only", true)).structuredContent,
      ).toMatchObject({ busy: false, claimed: false });
      const runs = yield* call("runs", {}, "read-only");
      expect(runs.structuredContent).toMatchObject({ runs: [{ status: "queued" }] });
      const runId = (runs.structuredContent as { runs: [{ id: string }] }).runs[0].id;
      expect((yield* call("runs", { runId, action: "cancel" }, "read-only")).isError).toBe(true);
      expect((yield* call("runs", { runId, action: "cancel" })).structuredContent).toMatchObject({
        runs: [{ status: "cancelled" }],
      });
      expect((yield* call("delete", { ruleId: "bugs" })).structuredContent).toEqual({
        deleted: true,
      });
    }).pipe(Effect.provide(layer));
  },
);
