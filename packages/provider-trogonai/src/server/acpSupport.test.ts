import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import {
  applyTrogonAiModelSelection,
  trogonAiAcpArgs,
  trogonAiPermissionDisposition,
  trogonAiSessionModeForPolicy,
} from "./acpSupport.ts";

const editRequest = {
  sessionId: "trogonai-session-01",
  toolCall: { toolCallId: "tool-1", kind: "edit", title: "Write notes.md" },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

describe("TrogonAI session modes", () => {
  it("runs each T3 runtime mode as the harness mode of the same meaning", () => {
    const policy = (runtimeMode: "approval-required" | "auto" | "full-access") =>
      ProviderAdapterRuntimePolicy.make({ runtimeMode, interactionMode: "default", cwd: "/w" });
    assert.equal(trogonAiSessionModeForPolicy(policy("approval-required")), "ask");
    assert.equal(trogonAiSessionModeForPolicy(policy("auto")), "auto");
    assert.equal(trogonAiSessionModeForPolicy(policy("full-access")), "full-access");
  });

  it("runs ask when an explicit approval or sandbox policy confines Full access", () => {
    const fullAccess = {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/w",
    } as const;
    for (const confined of [
      { approvalPolicy: "on-request" },
      { sandboxPolicy: { type: "readOnly" } },
    ] as const) {
      assert.equal(
        trogonAiSessionModeForPolicy(
          ProviderAdapterRuntimePolicy.make({ ...fullAccess, ...confined }),
        ),
        "ask",
      );
    }
  });

  // In auto the harness asks only about what its own review refused; T3
  // approving those by its Auto policy would approve exactly what was escalated.
  it("sends every Auto prompt to the user", () => {
    assert.equal(
      trogonAiPermissionDisposition(
        ProviderAdapterRuntimePolicy.make({
          runtimeMode: "auto",
          interactionMode: "default",
          cwd: "/w",
        }),
        editRequest,
      ),
      "ask",
    );
  });
});

describe("TrogonAI model selection", () => {
  // The option order and categories `session/new` returned from trogonai-agent 0.0.1.
  const sessionOptions = (model: string): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
    {
      id: "provider",
      name: "Provider",
      category: "model",
      type: "select",
      currentValue: "gateway",
      options: [
        { value: "gateway", name: "Vercel AI Gateway" },
        { value: "codex", name: "Codex subscription" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "zai/glm-5.2", name: "GLM 5.2" },
        { value: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
      ],
    },
  ];

  const recordWrites = () => {
    let model = "zai/glm-5.2";
    const writes: Array<[string, string | boolean]> = [];
    const runtime = {
      getConfigOptions: Effect.sync(() => sessionOptions(model)),
      setConfigOption: (id: string, value: string | boolean) =>
        Effect.sync(() => {
          writes.push([id, value]);
          if (id === "model") model = String(value);
          return { configOptions: sessionOptions(model) };
        }),
    };
    return { runtime, writes };
  };

  it.effect("writes the model to the model option, never to the provider option", () =>
    Effect.gen(function* () {
      const { runtime, writes } = recordWrites();
      const applied = yield* applyTrogonAiModelSelection(runtime, {
        instanceId: ProviderInstanceId.make("trogonai"),
        model: "anthropic/claude-sonnet-5.5",
      });
      assert.equal(applied, "anthropic/claude-sonnet-5.5");
      assert.deepEqual(writes, [["model", "anthropic/claude-sonnet-5.5"]]);
    }),
  );

  it.effect("keeps the session's model for Default", () =>
    Effect.gen(function* () {
      const { runtime, writes } = recordWrites();
      const applied = yield* applyTrogonAiModelSelection(runtime, {
        instanceId: ProviderInstanceId.make("trogonai"),
        model: "default",
      });
      assert.equal(applied, "zai/glm-5.2");
      assert.deepEqual(writes, []);
    }),
  );
});

describe("TrogonAI launch", () => {
  it("passes the instance's model setting to acp", () => {
    assert.deepEqual(trogonAiAcpArgs({ model: "" }), ["acp"]);
    assert.deepEqual(trogonAiAcpArgs({ model: "zai/glm-5.2" }), ["acp", "--model", "zai/glm-5.2"]);
  });
});
