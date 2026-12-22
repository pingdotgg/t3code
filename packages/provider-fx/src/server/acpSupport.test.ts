import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import {
  applyFxEffortDefault,
  applyFxModelSelection,
  fxPermissionDisposition,
  fxSessionModeForPolicy,
  fxToolCallWasCancelled,
  makeFxSupervisedFallback,
  withFxSessionMode,
} from "./acpSupport.ts";

const editRequest = {
  sessionId: "fx-session-01",
  toolCall: { toolCallId: "tool-1", kind: "edit", title: "Write notes.md" },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

describe("fx permission prompts", () => {
  // In Auto, fx's own review asks only about what it refused itself; T3
  // answering those by its Auto policy would approve exactly what fx escalated.
  it("sends every Auto prompt to the user", () => {
    assert.equal(
      fxPermissionDisposition(
        ProviderAdapterRuntimePolicy.make({
          runtimeMode: "auto",
          interactionMode: "default",
          cwd: "/work",
        }),
        editRequest,
      ),
      "ask",
    );
  });

  it("answers Full access prompts itself unless an explicit policy confines them", () => {
    const fullAccess = {
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/work",
    } as const;
    assert.equal(
      fxPermissionDisposition(ProviderAdapterRuntimePolicy.make(fullAccess), editRequest),
      "allow",
    );
    // Runs fx's `ask`, so the policy decides what fx asks about.
    assert.equal(
      fxPermissionDisposition(
        ProviderAdapterRuntimePolicy.make({ ...fullAccess, approvalPolicy: "on-request" }),
        editRequest,
      ),
      "ask",
    );
    for (const confined of [
      { approvalPolicy: "on-request" },
      { sandboxPolicy: { type: "readOnly" } },
    ] as const) {
      assert.equal(
        fxSessionModeForPolicy(ProviderAdapterRuntimePolicy.make({ ...fullAccess, ...confined })),
        "ask",
      );
    }
  });
});

describe("fx Full access on an fx without it", () => {
  // The thread can be on Full access before `fx status` has said the installed fx lacks it.
  it.effect.each([
    { modes: ["code", "ask"], written: "ask", disposition: "ask" },
    { modes: ["auto", "ask", "full-access"], written: "full-access", disposition: "allow" },
  ] as const)("writes `$written` and answers prompts as `$disposition`", (row) =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const fallback = makeFxSupervisedFallback();
      const policy = ProviderAdapterRuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: "/work",
      });
      yield* Effect.gen(function* () {
        const runtime = yield* withFxSessionMode(
          {
            start: () => Effect.succeed({ sessionId: editRequest.sessionId }),
            getModeState: Effect.succeed({
              currentModeId: "code",
              availableModes: row.modes.map((id) => ({ id, name: id })),
            }),
            setMode: (mode: string) =>
              Effect.sync(() => void written.push(mode)).pipe(Effect.as({})),
          } as unknown as Parameters<typeof withFxSessionMode>[0],
          fallback,
        );
        yield* runtime.start();
        yield* runtime.setMode(fxSessionModeForPolicy(policy));
        assert.deepEqual(written, [row.written]);
        assert.equal(fxPermissionDisposition(policy, editRequest, fallback), row.disposition);
        // A subagent's prompt names its own session.
        assert.equal(
          fxPermissionDisposition(policy, { ...editRequest, sessionId: "fx-child" }, fallback),
          row.disposition,
        );
      }).pipe(Effect.scoped);
      // The fx process is gone, so nothing is left to hold other sessions back.
      assert.equal(fallback.runtimes, 0);
    }),
  );
});

describe("fx model selection", () => {
  it.effect.each(["unavailable", "rejected"] as const)(
    "restores the original backend and model when Default is %s",
    (failure) =>
      Effect.gen(function* () {
        let backend = "codex";
        let model = "codex-custom";
        const configOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
          {
            id: "provider",
            name: "provider",
            type: "select",
            currentValue: backend,
            options: ["codex", "gateway"].map((value) => ({ value, name: value })),
          },
          {
            id: "model",
            name: "model",
            type: "select",
            currentValue: model,
            options: (backend === "codex"
              ? ["codex-default", "codex-custom"]
              : ["gateway-fallback", ...(failure === "rejected" ? ["gateway-default"] : [])]
            ).map((value) => ({ value, name: value })),
          },
        ];
        const runtime = {
          getConfigOptions: Effect.sync(configOptions),
          setConfigOption: (id: string, value: string | boolean) =>
            Effect.gen(function* () {
              if (id === "provider") {
                backend = String(value);
                model = backend === "codex" ? "codex-default" : "gateway-fallback";
              } else if (id === "model") {
                if (value === "gateway-default") {
                  return yield* new EffectAcpErrors.AcpRequestError({
                    code: -32602,
                    errorMessage: "Model rejected",
                  });
                }
                model = String(value);
              }
              return { configOptions: configOptions() };
            }),
        };
        const result = yield* applyFxModelSelection(
          runtime,
          { instanceId: ProviderInstanceId.make("fx"), model: "default" },
          Effect.succeed({ backend: "gateway", model: "gateway-default" }),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          assert.include(
            Cause.pretty(result.cause),
            failure === "unavailable"
              ? "The default fx model is unavailable on its configured backend."
              : "Model rejected",
          );
        }
        assert.equal(backend, "codex");
        assert.equal(model, "codex-custom");
      }),
  );
});

describe("fx cancellation failures", () => {
  const diff = { type: "diff", path: "notes.txt", oldText: "old", newText: "new" };
  const terminal = { type: "terminal", terminalId: "fx-terminal" };

  it.each([
    { content: ["Cancelled"], cancelled: true },
    { content: ["Cancelled."], cancelled: true },
    { content: ['{"error":{"details":{"error":"Cancelled"}}}'], cancelled: true },
    {
      content: ['{"error":{"tool":"shell","code":"Cancelled","retryable":false}}'],
      cancelled: true,
    },
    {
      content: ['{"error":{"tool":"shell","code":"PermissionDenied","retryable":false}}'],
      cancelled: false,
    },
    { content: ['{"error":{"details":{"error":"Permission denied"}}}'], cancelled: false },
    { content: ["Command failed"], cancelled: false },
    { content: [""], cancelled: false },
    { content: ["Cancelled"], followingItems: [diff], cancelled: true },
    { content: ["Cancelled"], precedingItems: [diff], cancelled: false },
    {
      content: ['{"error":{"details":{"error":"Permission denied"}}}', "Cancelled"],
      cancelled: false,
    },
    {
      content: ["Command failed", '{"error":{"details":{"error":"Cancelled"}}}'],
      cancelled: false,
    },
    {
      content: ["Cancelled", '{"error":{"details":{"error":"Permission denied"}}}'],
      cancelled: true,
    },
  ])(
    "recognizes $content as cancellation: $cancelled",
    ({ content, cancelled, precedingItems = [], followingItems = [] }) => {
      assert.equal(
        fxToolCallWasCancelled({
          update: {
            content: [
              ...precedingItems,
              ...content.map((text) => ({ content: { text } })),
              ...followingItems,
            ],
          },
        }),
        cancelled,
      );
    },
  );

  it.each([
    {
      exit_code: null,
      signal: null,
      timed_out: false,
      termination_indeterminate: true,
      content: "",
      cancelled: true,
    },
    {
      exit_code: null,
      signal: null,
      timed_out: false,
      termination_indeterminate: true,
      content:
        '{"error":{"type":"tool_execution_failed","message":"Command started, but its final process status could not be confirmed",',
      followingContent: ["Cancelled"],
      cancelled: false,
    },
    {
      exit_code: null,
      signal: null,
      timed_out: false,
      termination_indeterminate: true,
      content: '{"error":{"message":"Permission denied","details":{"error":"Permission denied"}}}',
      followingItems: [terminal],
      cancelled: false,
    },
    {
      exit_code: null,
      signal: null,
      timed_out: false,
      termination_indeterminate: true,
      content: '{"error":{"type":"tool_execution_failed","message":"clipped",',
      followingItems: [diff],
      cancelled: false,
    },
    {
      exit_code: null,
      signal: null,
      timed_out: false,
      termination_indeterminate: true,
      content: "Still processing",
      followingContent: ['{"error":{"message":"Permission denied"}}'],
      followingItems: [diff],
      cancelled: false,
    },
    {
      exit_code: 1,
      signal: null,
      timed_out: false,
      termination_indeterminate: false,
      content: "",
      cancelled: false,
    },
    {
      exit_code: null,
      signal: null,
      timed_out: true,
      termination_indeterminate: true,
      content: "",
      cancelled: false,
    },
  ])(
    "recognizes a command result with exit $exit_code, timeout $timed_out",
    ({ cancelled, content, followingContent = [], followingItems = [], ...commandResult }) => {
      assert.equal(
        fxToolCallWasCancelled({
          update: {
            command_result: commandResult,
            content: [
              ...[content, ...followingContent].map((text) => ({ content: { text } })),
              ...followingItems,
            ],
          },
        }),
        cancelled,
      );
    },
  );
});

describe("applyFxEffortDefault", () => {
  it.effect.each([
    {
      label: "writes medium when advertised",
      advertised: ["auto", "low", "medium", "high"],
      expected: ["medium"],
    },
    {
      label: "falls back to auto when medium is not advertised",
      advertised: ["auto", "low", "high", "max"],
      expected: ["auto"],
    },
    {
      label: "skips writing when effort is already stored",
      advertised: ["auto", "low", "medium", "high"],
      storedEffort: "high",
      expected: [],
    },
  ] as const)("$label", ({ advertised, storedEffort, expected }) =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const runtime = {
        getConfigOptions: Effect.succeed<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>([
          {
            id: "effort",
            name: "Reasoning Effort",
            type: "select",
            currentValue: "low",
            options: advertised.map((value) => ({ value, name: value })),
          },
        ]),
        setConfigOption: (_id: string, value: string | boolean) =>
          Effect.sync(() => {
            written.push(String(value));
            return { configOptions: [] };
          }),
      };
      yield* applyFxEffortDefault(runtime, {
        instanceId: ProviderInstanceId.make("fx"),
        model: "gateway:openai/gpt-5.5",
        ...(storedEffort === undefined ? {} : { options: [{ id: "effort", value: storedEffort }] }),
      });
      assert.deepEqual(written, [...expected]);
    }),
  );
});
