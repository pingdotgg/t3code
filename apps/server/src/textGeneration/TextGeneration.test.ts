import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  ServerProvider,
  TextGenerationError,
  type ModelEvaluationVerdict,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";

import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

import {
  decodeJsonReply,
  fromRunner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
const selected = ProviderInstanceId.make("selected");
const decodeProvider = Schema.decodeSync(ServerProvider);
const providerSnapshot = decodeProvider({
  instanceId: selected,
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-03T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  textGenerationOperations: ["generateModelEvaluation", "curateProjectMemory"],
});
const input = {
  cwd: "/project",
  messages: [{ ref: "M1", role: "user" as const, text: "Keep the existing API." }],
  modelSelection: { instanceId: selected, model: "chosen-model" },
};

const make = (
  textGeneration: ProviderInstance["textGeneration"],
  snapshot: ServerProvider = providerSnapshot,
  enabled = true,
  runner: TextGenerators.TextGenerators["Service"]["runner"] = () => Effect.undefined,
) => {
  const getInstance = vi.fn((instanceId: typeof selected) =>
    Effect.succeed(
      instanceId === selected
        ? ({
            instanceId,
            displayName: "Selected provider",
            enabled,
            snapshot: { getSnapshot: Effect.succeed(snapshot) },
            textGeneration,
          } as ProviderInstance)
        : undefined,
    ),
  );
  return {
    getInstance,
    service: TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({ getInstance }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
            resolveLink: () => Effect.undefined,
          }),
          ServerSettings.layerTest({}),
          Layer.mock(TextGenerators.TextGenerators)({ runner }),
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  };
};

it.effect("rejects an unsupported selected operation before invoking a provider", () =>
  Effect.gen(function* () {
    const generateConversationSummary = vi.fn(() => Effect.succeed({ statements: [] }));
    const test = make({
      ...fromRunner("Fixture", () => Effect.die("Unexpected generation operation")),
      supportedOperations: ["generateThreadTitle"],
      generateConversationSummary,
    });
    const service = yield* test.service;
    const failure = yield* service.generateConversationSummary(input).pipe(Effect.flip);
    expect(failure).toBeInstanceOf(TextGenerationError);
    expect(failure.operation).toBe("generateConversationSummary");
    expect(failure.detail).toContain("does not support");
    expect(generateConversationSummary).not.toHaveBeenCalled();
    expect(test.getInstance.mock.calls).toEqual([[selected]]);
    expect(yield* service.supportsOperation("generateConversationSummary", selected)).toBe(false);
  }),
);

it.effect("uses the exact selected instance and model for a supported operation", () =>
  Effect.gen(function* () {
    const result = { statements: [{ text: "Keep the existing API.", citations: ["M1"] }] };
    const generateConversationSummary = vi.fn(() => Effect.succeed(result));
    const test = make({
      ...fromRunner("Fixture", () => Effect.die("Unexpected generation operation")),
      supportedOperations: ["generateConversationSummary"],
      generateConversationSummary,
    });
    const service = yield* test.service;
    expect(yield* service.generateConversationSummary(input)).toEqual(result);
    expect(generateConversationSummary).toHaveBeenCalledExactlyOnceWith(input);
    expect(test.getInstance.mock.calls).toEqual([[selected]]);
    expect(yield* service.supportsOperation("generateConversationSummary", selected)).toBe(true);
  }),
);

const evaluationInput = {
  cwd: "/empty-evaluator-directory",
  modelSelection: { instanceId: selected, model: "chosen-model" },
  packet: {
    scope: "turn" as const,
    runOutcome: "completed" as const,
    request: { ref: "U1" as const, text: "Preserve the API." },
    context: [],
    evidence: [{ ref: "E1", kind: "assistant" as const, text: "The API was preserved." }],
    truncated: false,
    omittedItems: 0,
    missingArtifacts: true,
  },
};

const evaluationVerdict: ModelEvaluationVerdict = {
  outcome: "scored",
  taskCategory: "coding",
  scores: { taskCompletion: 3, correctness: null, instructionFollowing: 3, verification: null },
  confidence: "low",
  rationale: { text: "The reply addresses the request.", citations: ["U1", "E1"] },
  strengths: [],
  weaknesses: [],
  promptAdvice: [],
};

it.effect.each(["valid verdict", "extra verdict field", "turned off"] as const)(
  "judges only with the selected model API (%s)",
  (state) =>
    Effect.gen(function* () {
      const modelSelection = {
        instanceId: ProviderInstanceId.make("textgen-local"),
        model: "chosen-api-model",
      };
      const generateModelEvaluation = vi.fn(() => Effect.succeed(evaluationVerdict));
      const test = make(
        {
          ...fromRunner("Fixture", () => Effect.die("Unexpected agent generation")),
          supportedOperations: ["generateModelEvaluation"],
          generateModelEvaluation,
        },
        providerSnapshot,
        true,
        (instanceId) =>
          Effect.succeed(
            instanceId === modelSelection.instanceId
              ? (request) => {
                  expect(request.modelSelection).toEqual(modelSelection);
                  expect(request.prompt).toContain(evaluationInput.packet.request.text);
                  return state === "turned off"
                    ? Effect.fail(
                        new TextGenerationError({
                          operation: request.operation,
                          detail: "Model API is off.",
                        }),
                      )
                    : decodeJsonReply(
                        request,
                        "Model API",
                        JSON.stringify(
                          state === "valid verdict"
                            ? evaluationVerdict
                            : { ...evaluationVerdict, extra: true },
                        ),
                      );
                }
              : undefined,
          ),
      );
      const service = yield* test.service;
      const result = yield* service
        .generateModelEvaluation({ ...evaluationInput, modelSelection })
        .pipe(Effect.result);
      if (state === "valid verdict") {
        expect(result).toEqual(Result.succeed(evaluationVerdict));
      } else {
        expect(result._tag).toBe("Failure");
      }
      expect(generateModelEvaluation).not.toHaveBeenCalled();
      expect(test.getInstance).not.toHaveBeenCalled();
    }),
);

it.effect.each([
  "disabled-instance",
  "disabled-snapshot",
  "not-installed",
  "unauthenticated",
  "unavailable",
  "no-text-generation",
  "operation-not-advertised",
] as const)("does not invoke a selected evaluator that is %s", (state) =>
  Effect.gen(function* () {
    const generateModelEvaluation = vi.fn(() => Effect.succeed(evaluationVerdict));
    const curateProjectMemory = vi.fn(() => Effect.succeed({ decisions: [] }));
    const snapshot: ServerProvider = {
      ...providerSnapshot,
      ...(state === "disabled-snapshot" ? { enabled: false } : {}),
      ...(state === "not-installed" ? { installed: false } : {}),
      ...(state === "unauthenticated" ? { auth: { status: "unauthenticated" as const } } : {}),
      ...(state === "unavailable" ? { availability: "unavailable" as const } : {}),
      ...(state === "no-text-generation" ? { supportsTextGeneration: false } : {}),
      ...(state === "operation-not-advertised" ? { textGenerationOperations: [] } : {}),
    };
    const test = make(
      {
        ...fromRunner("Fixture", () => Effect.die("Unexpected generation operation")),
        supportedOperations: ["generateModelEvaluation", "curateProjectMemory"],
        generateModelEvaluation,
        curateProjectMemory,
      },
      snapshot,
      state !== "disabled-instance",
    );
    const service = yield* test.service;
    const failure = yield* service.generateModelEvaluation(evaluationInput).pipe(Effect.flip);
    expect(failure.operation).toBe("generateModelEvaluation");
    expect(failure.detail).toContain("selected evaluator is unavailable");
    expect(generateModelEvaluation).not.toHaveBeenCalled();
    const curationFailure = yield* service
      .curateProjectMemory({
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        facts: [],
      })
      .pipe(Effect.flip);
    expect(curationFailure.operation).toBe("curateProjectMemory");
    expect(curationFailure.detail).toContain("selected memory model is unavailable");
    expect(curateProjectMemory).not.toHaveBeenCalled();
    expect(test.getInstance.mock.calls).toEqual([[selected], [selected]]);
  }),
);

it.effect.each(["valid decision", "extra decision field", "turned off"] as const)(
  "curates through the selected stateless model API without fallback (%s)",
  (state) =>
    Effect.gen(function* () {
      const modelSelection = {
        instanceId: ProviderInstanceId.make("textgen-curator"),
        model: "chosen-api-model",
      };
      const fact = {
        id: "fact",
        revision: 1,
        kind: "convention" as const,
        content: "Acme uses pnpm.",
        sources: [],
        protected: false,
      };
      const result = {
        decisions: [
          {
            action: "keep" as const,
            factId: fact.id,
            expectedRevision: 1,
            reason: "A durable project rule.",
            confidence: 0.9,
          },
        ],
      };
      let enabled = true;
      const test = make(
        fromRunner("Fixture", () => Effect.die("An API selection must not start an agent.")),
        providerSnapshot,
        true,
        (instanceId) =>
          Effect.succeed(
            instanceId !== modelSelection.instanceId
              ? undefined
              : (request) => {
                  expect(request.modelSelection).toEqual(modelSelection);
                  expect(request.prompt).toContain(fact.content);
                  expect(request.investigate).toBeUndefined();
                  if (!enabled)
                    return Effect.fail(
                      new TextGenerationError({
                        operation: request.operation,
                        detail: "Model API is off.",
                      }),
                    );
                  return decodeJsonReply(
                    request,
                    "Model API",
                    JSON.stringify(
                      state === "extra decision field"
                        ? { decisions: [{ ...result.decisions[0], rewriteContent: "Invented" }] }
                        : result,
                    ),
                  );
                },
          ),
      );
      const service = yield* test.service;
      expect(
        yield* service.supportsOperation("curateProjectMemory", modelSelection.instanceId),
      ).toBe(true);
      enabled = state !== "turned off";
      const response = yield* service
        .curateProjectMemory({ cwd: "/isolated", modelSelection, facts: [fact] })
        .pipe(Effect.result);
      if (state === "valid decision") expect(response).toEqual(Result.succeed(result));
      else expect(response._tag).toBe("Failure");
      expect(test.getInstance).not.toHaveBeenCalled();
    }),
);

it.effect(
  "invokes the available evaluator with the exact selected instance, model, and packet",
  () =>
    Effect.gen(function* () {
      const generateModelEvaluation = vi.fn(() => Effect.succeed(evaluationVerdict));
      const test = make({
        ...fromRunner("Fixture", () => Effect.die("Unexpected generation operation")),
        supportedOperations: ["generateModelEvaluation"],
        generateModelEvaluation,
      });
      const service = yield* test.service;
      expect(yield* service.generateModelEvaluation(evaluationInput)).toEqual(evaluationVerdict);
      expect(generateModelEvaluation).toHaveBeenCalledExactlyOnceWith(evaluationInput);
      expect(test.getInstance.mock.calls).toEqual([[selected]]);
    }),
);

it.effect.each([undefined, "2999-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"])(
  "avoids automatic memory calls until an exhausted allowance resets (%s)",
  (reset) =>
    Effect.gen(function* () {
      const generateKnowledgeCandidates = vi.fn(() => Effect.succeed({ candidates: [] }));
      const curateProjectMemory = vi.fn(() => Effect.succeed({ decisions: [] }));
      const test = make(
        {
          ...fromRunner("Fixture", () => Effect.die("Unexpected generation operation")),
          supportedOperations: ["generateKnowledgeCandidates", "curateProjectMemory"],
          generateKnowledgeCandidates,
          curateProjectMemory,
        },
        {
          ...providerSnapshot,
          usageLimits: {
            checkedAt: "1970-01-01T00:00:00.000Z",
            windows: [
              {
                id: "session",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                resetsAt: reset,
              },
            ],
          },
        },
      );
      const service = yield* test.service;
      const extraction = yield* service
        .generateKnowledgeCandidates({ ...input, runOutcome: "completed" })
        .pipe(Effect.result);
      const curation = yield* service
        .curateProjectMemory({
          cwd: input.cwd,
          modelSelection: input.modelSelection,
          facts: [],
        })
        .pipe(Effect.result);
      if (reset === "1970-01-01T00:00:00.000Z") {
        expect(generateKnowledgeCandidates).toHaveBeenCalledOnce();
        expect(curateProjectMemory).toHaveBeenCalledOnce();
      } else {
        expect(extraction._tag).toBe("Failure");
        expect(curation._tag).toBe("Failure");
        expect(generateKnowledgeCandidates).not.toHaveBeenCalled();
        expect(curateProjectMemory).not.toHaveBeenCalled();
      }
    }),
);

const makeStaticSnapshot = (snapshot: ServerProvider): ManagedServerProvider => ({
  resolveMaintenance: () =>
    Effect.succeed({ provider: snapshot.driver, packageName: null, update: null }),
  getSnapshot: Effect.succeed(snapshot),
  refresh: Effect.succeed(snapshot),
  streamChanges: Stream.empty,
  applyUsageLimits: () => Effect.void,
});

const makeTestOrchestrationAdapter = (instanceId: ProviderInstanceId, driver: ProviderDriverKind) =>
  StubAdapter.make({
    key: instanceId,
    config: { driver },
    calls: Calls.make(Quiescence.makeController().tracker),
    turns: new Map(),
  });

const makeRecordingTextGeneration = (
  calls: ModelSelection[],
  replyJson: string,
  options: { readonly investigatesCheckout?: boolean } = {},
) => {
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.sync(() => {
      calls.push(request.modelSelection);
    }).pipe(Effect.andThen(TextGenerationOperations.decodeJsonReply(request, "Test", replyJson)));
  return TextGenerationOperations.fromRunner(
    "Test",
    options.investigatesCheckout === false
      ? TextGenerationOperations.withoutInvestigation("Test", runner)
      : runner,
    { supportsInvestigation: options.investigatesCheckout === true },
  );
};

const layerProviderInstanceRegistry = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id) =>
          Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));

const layerEmptySourceControlRegistry = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  SourceControlProviderRegistry.makeWithProviders([]),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
      TestSourceControlHost.layer(),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-text-generation-test-" }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "not installed",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const primary = ProviderInstanceId.make("codex");
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadDefault = {
      instanceId: fallback,
      model: "z-ai/glm-5.3-flash",
      options: [{ id: "thinking", value: false }],
    };
    const calls: ModelSelection[] = [];
    const instances: ProviderInstance[] = [primary, fallback].map((instanceId) => {
      const driver = ProviderDriverKind.make(instanceId === primary ? "codex" : "claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
        ...(primaryState === "pending" && instanceId === primary
          ? { installed: false, status: "warning", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "not installed" && instanceId === primary
          ? { installed: false, status: "error", auth: { status: "unknown" } }
          : {}),
        ...(primaryState === "disabled, thread default model cannot generate text" &&
        instanceId === fallback
          ? {
              models: [
                {
                  slug: threadDefault.model,
                  name: threadDefault.model,
                  isCustom: true,
                  supportsTextGeneration: false,
                  capabilities: null,
                },
              ],
            }
          : {}),
        ...(primaryState.startsWith("disabled") && instanceId === primary
          ? { enabled: false, status: "disabled" }
          : {}),
        ...(primaryState === "exhausted" && instanceId === primary
          ? {
              usageLimits: {
                checkedAt: "1970-01-01T00:00:00Z",
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(snapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
        textGeneration: makeRecordingTextGeneration(
          calls,
          JSON.stringify({ title: "Generated title" }),
        ),
      };
    });
    const settingsLayer = ServerSettings.layerTest({
      providerInstances: {
        [fallback]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { customModels: [threadDefault.model] },
        },
      },
      defaultModelSelection: threadDefault,
      ...(primaryState === "disabled, fallback disabled for project"
        ? {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [fallback]: { enabled: false } } },
            },
          }
        : {}),
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry(instances),
          TextGenerators.layer.pipe(
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected http request")),
              ),
            ),
            Layer.provide(NodeServices.layer),
            Layer.provide(NodeCrypto.layer),
          ),
          layerEmptySourceControlRegistry,
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(settingsLayer)),
      ),
    );
    const generated = yield* service
      .generateThreadTitle({
        cwd: "/tmp",
        message: "hello",
        linkedContext: "",
        modelSelection:
          primaryState === "disabled, thread default model cannot generate text"
            ? threadDefault
            : selection,
        projectId,
      })
      .pipe(Effect.exit);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    expect(calls).toEqual([
      primaryState === "ready" || primaryState === "pending"
        ? selection
        : primaryState === "disabled, thread default model cannot generate text"
          ? {
              instanceId: fallback,
              model:
                DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")],
            }
          : threadDefault,
    ]);
  }),
);

it.effect.each(["openrouter", "opencode"] as const)(
  "a review guide aimed at %s falls back to an agent that can read the checkout",
  (writer) =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claudeAgent");
      const driver = ProviderDriverKind.make("claudeAgent");
      const calls: ModelSelection[] = [];
      const claudeSnapshot: ServerProvider = {
        instanceId: claude,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: "1970-01-01T00:00:00Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      const instance = {
        instanceId: claude,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: claude },
        displayName: undefined,
        enabled: true,
        snapshot: makeStaticSnapshot(claudeSnapshot),
        orchestrationAdapter: makeTestOrchestrationAdapter(claude, driver),
        investigatesCheckout: true,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] }), {
          investigatesCheckout: true,
        }),
      } satisfies ProviderInstance;
      const writerId = ProviderInstanceId.make(writer);
      const openCodeDriver = ProviderDriverKind.make("opencode");
      const openCode = {
        ...instance,
        instanceId: writerId,
        driverKind: openCodeDriver,
        continuationIdentity: { driverKind: openCodeDriver, continuationKey: writerId },
        snapshot: makeStaticSnapshot({
          ...claudeSnapshot,
          instanceId: writerId,
          driver: openCodeDriver,
          supportsTextGeneration: true,
        }),
        orchestrationAdapter: makeTestOrchestrationAdapter(writerId, openCodeDriver),
        investigatesCheckout: false,
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] }), {
          investigatesCheckout: false,
        }),
      } satisfies ProviderInstance;
      const serviceWith = (instances: ReadonlyArray<ProviderInstance>) =>
        TextGeneration.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerProviderInstanceRegistry(instances),
              TextGenerators.layer.pipe(
                Layer.provide(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("a text generator cannot investigate")),
                  ),
                ),
                Layer.provide(NodeServices.layer),
                Layer.provide(NodeCrypto.layer),
              ),
              layerEmptySourceControlRegistry,
              ProviderInstallationGate.layer,
            ).pipe(
              Layer.provideMerge(
                ServerSettings.layerTest({
                  textGenerators: {
                    [ProviderInstanceId.make("openrouter")]: {
                      kind: "openaiCompatible",
                      baseUrl: "https://openrouter.test/v1",
                      apiKey: "test-key",
                      enabled: true,
                    },
                  },
                }),
              ),
            ),
          ),
        );
      const input = {
        cwd: "/tmp",
        projectCwd: "/tmp",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection: { instanceId: writerId, model: "some/model" },
      };
      const writers = writer === "opencode" ? [openCode] : [];
      yield* (yield* serviceWith([...writers, instance])).generateReviewGuide(input);
      expect(calls.map((selection) => selection.instanceId)).toEqual([claude]);

      // With no agent ready, it says what is missing instead of calling the selected writer.
      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);
