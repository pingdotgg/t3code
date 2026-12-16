import { it, expect } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  decodeCloudEnv,
  type CloudEnvApply,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";
import * as CloudProjectEnvService from "../../../project/CloudProjectEnvService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CloudEnvHandlers from "./handlers.ts";
import { CloudEnvToolkit } from "./tools.ts";

it.effect(
  "previews without elicitation, honors declines, and reconciles only the approved manifest",
  () =>
    Effect.gen(function* () {
      const writes: CloudEnvApply[] = [];
      const spec = decodeCloudEnv({
        projectSlug: "demo",
        displayName: "Demo",
        repositories: [{ url: "https://github.com/o/demo" }],
        runtime: {
          baseImage: "node:24",
          aptPackages: [],
          npmPackages: [],
          pythonPackages: [],
          setupCommands: [],
          envVarNames: [],
        },
        persistence: { workspace: "named-volume" },
      });
      const snapshot = { state: "missing" as const, spec, repositories: [] };
      const env = Layer.succeed(CloudProjectEnvService.CloudProjectEnvService, {
        status: () => Effect.succeed(snapshot),
        apply: (input) =>
          Effect.sync(() => {
            writes.push(input);
            return { ...snapshot, spec: input.spec };
          }),
      });
      const dependencies = Layer.merge(env, McpToolAccessTestkit.liveThreadsLayer);
      const toolkit = yield* CloudEnvToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(CloudEnvHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const call = toolkit
        .handle("t3_cloud_env_add_repo", { repository: { url: "https://github.com/o/second" } })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)?.result),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env"),
            thread: {
              threadId: ThreadId.make("thread"),
              providerSessionId: "session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            requestNamespace: "session",
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
          }),
          Effect.provide(dependencies),
        );
      expect(yield* call).toMatchObject({ outcome: "preview", changed: ["repositories"] });
      const answered = (action: "accept" | "decline") =>
        call.pipe(
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
            }),
          ),
          Effect.provideService(McpSchema.McpServerClient, {
            getClient: Effect.succeed({
              elicit: ({ message }: { message: string }) =>
                Effect.sync(() => {
                  expect(message).toContain("https://github.com/o/second");
                  return { action, content: {} };
                }),
            }),
          } as never),
        );
      expect(yield* answered("decline")).toMatchObject({ outcome: "declined" });
      expect(writes).toHaveLength(0);
      expect(yield* answered("accept")).toMatchObject({ outcome: "applied" });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ action: "reconcile", expected: spec });
      expect(writes[0]?.spec.repositories).toHaveLength(2);
    }).pipe(Effect.scoped),
);
