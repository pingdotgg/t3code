import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import * as CodexAdapter from "./CodexAdapter.ts";

const linked = ["/work/docs", "/work/infra"];

describe("linked project folders in provider sessions", () => {
  it("Claude grants them next to the cwd and the attachments folder", () => {
    const options = ClaudeAdapter.makeClaudeQueryOptions({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      nativeThreadId: "linked-thread",
      resume: false,
      cwd: "/work/home",
      attachmentsDir: "/data/attachments",
      additionalDirectories: linked,
    });
    assert.deepEqual(options.additionalDirectories, ["/work/home", "/data/attachments", ...linked]);
  });

  it.effect("Codex adds them as writable roots of a workspace-write sandbox only", () =>
    Effect.gen(function* () {
      const build = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
        CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: `native-${runtimeMode}`,
          codexInput: [{ type: "text", text: "test" }],
          runtimePolicy: {
            runtimeMode,
            interactionMode: "default",
            cwd: "/work/home",
            additionalDirectories: linked,
          },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        });
      const edits = yield* build("auto-accept-edits");
      assert.deepEqual(edits.sandboxPolicy, { type: "workspaceWrite", writableRoots: linked });
      assert.deepEqual((yield* build("approval-required")).sandboxPolicy, { type: "readOnly" });
      assert.deepEqual((yield* build("full-access")).sandboxPolicy, { type: "dangerFullAccess" });
    }),
  );

  it.effect("ACP agents receive them with the session setup input", () =>
    Effect.gen(function* () {
      let runtimeInput: AcpAdapterRuntimeInput | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-linked-folders");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        flavor: {
          driver: ProviderDriverKind.make("acp-test"),
          capabilities: AcpProviderCapabilities,
          // Capture the input and stop before spawning an agent.
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(
              Effect.andThen(
                Effect.fail(new EffectAcpErrors.AcpTransportError({ detail: "stop", cause: null })),
              ),
            ),
        },
        selfInvocation: yield* resolveSelfInvocation().pipe(
          Effect.provideService(HostProcess.IsExecutable, true),
        ),
      });
      yield* Effect.exit(
        adapter.openSession({
          threadId: ThreadId.make("thread-acp-linked-folders"),
          providerSessionId: ProviderSessionId.make("session-acp-linked-folders"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/work/home",
            additionalDirectories: linked,
          }),
        }),
      );
      assert.deepEqual(runtimeInput?.additionalDirectories, linked);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
      Effect.scoped,
    ),
  );
});
