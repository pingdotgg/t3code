import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BrokerSandboxError } from "@t3tools/contracts/brokerSandbox";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as BrokerSandboxes from "../../../workspace/BrokerSandboxes.ts";
import * as SandboxService from "../../../workspace/SandboxService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as SandboxHandlers from "./handlers.ts";
import { SandboxToolkit } from "./tools.ts";

const decodeMcpTool = Schema.decodeUnknownEffect(McpSchema.Tool);

it.effect.each([
  "outside",
  "supervised",
  "plan",
  "inactive",
  "wrong-provider",
  "ceiling",
  "unavailable",
  "allowed",
] as const)("sandbox execution enforces %s caller authority", (scenario) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("bound-thread");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const calls: unknown[] = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(SandboxService.SandboxService, {
        status: Effect.succeed({ broker: null, inventory: null, profiles: [], issues: [] }),
      }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("test"),
        requestNamespace: "test",
        issuedAt: 0,
        thread:
          scenario === "outside"
            ? undefined
            : {
                threadId,
                providerInstanceId:
                  scenario === "wrong-provider"
                    ? ProviderInstanceId.make("other")
                    : providerInstanceId,
                providerSessionId: "session",
              },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        ...(scenario === "ceiling" ? { runtimeModeCeiling: "approval-required" as const } : {}),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed(
            liveThreadShell(threadId, {
              runtimeMode: scenario === "supervised" ? "approval-required" : "full-access",
              interactionMode: scenario === "plan" ? "plan" : "default",
              ...(scenario === "inactive" ? { activeRunId: null } : {}),
            }),
          ),
      }),
      Layer.mock(BrokerSandboxes.BrokerSandboxes)({
        conversationConfiguration: undefined,
        execForThread: (input) =>
          Effect.gen(function* () {
            calls.push(input);
            if (scenario === "unavailable")
              return yield* new BrokerSandboxError({ category: "unavailable" });
            return { stdout: "sandbox output", stderr: "", exitCode: 0, truncated: false };
          }),
      }),
    );
    const result = yield* Effect.gen(function* () {
      const toolkit = yield* SandboxToolkit;
      if (scenario === "allowed") {
        const statusTool = SandboxToolkit.tools.sandbox_service_status;
        const advertised = yield* decodeMcpTool({
          name: statusTool.name,
          inputSchema: Tool.getJsonSchema(statusTool),
        });
        expect(advertised.inputSchema.type).toBe("object");
        const status = yield* toolkit
          .handle("sandbox_service_status", {})
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(status.at(-1)?.result).toMatchObject({ profiles: [], issues: [] });
      }
      return yield* toolkit.handle("sandbox_exec", { command: "pwd" }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result),
      );
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(SandboxHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
    if (scenario === "allowed") {
      expect(result).toEqual({
        stdout: "sandbox output",
        stderr: "",
        exitCode: 0,
        truncated: false,
      });
      expect(calls).toEqual([{ threadId, providerInstanceId, command: "pwd" }]);
    } else if (scenario === "unavailable") {
      expect(result).toMatchObject({ code: "capability_denied" });
      expect(calls).toHaveLength(1);
    } else {
      expect(result).toHaveProperty("code");
      expect(calls).toEqual([]);
    }
  }),
);
