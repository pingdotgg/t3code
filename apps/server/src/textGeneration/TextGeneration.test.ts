import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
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

const codex = ProviderInstanceId.make("codex");
const piLocal = ProviderInstanceId.make("pi_local");
const claudeLocal = ProviderInstanceId.make("claude_local");

const snapshot = (
  instanceId: ProviderInstanceId,
  driver: string,
  models: ReadonlyArray<string>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-07T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  ...overrides,
});

function setup(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const calls: Array<ModelSelection> = [];
  const instance = (provider: ServerProvider): ProviderInstance => {
    const investigatesCheckout = provider.driver === "codex" || provider.driver === "claudeAgent";
    return {
      instanceId: provider.instanceId,
      driverKind: provider.driver,
      continuationIdentity: { driverKind: provider.driver, continuationKey: provider.instanceId },
      displayName: undefined,
      enabled: provider.enabled,
      investigatesCheckout,
      snapshot: makeStaticSnapshot(provider),
      orchestrationAdapter: makeTestOrchestrationAdapter(provider.instanceId, provider.driver),
      textGeneration: makeRecordingTextGeneration(
        calls,
        JSON.stringify({ subject: "s", body: "", stops: [] }),
        { investigatesCheckout },
      ),
    };
  };
  const instances = input.providers.map(instance);
  const layer = Layer.effect(TextGeneration.TextGeneration, TextGeneration.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProviderInstanceRegistry(instances),
        layerEmptySourceControlRegistry,
        ProviderInstallationGate.layer,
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
      ).pipe(Layer.provideMerge(ServerSettings.layerTest(input.settings ?? {}))),
    ),
  );
  const commit = (modelSelection: ModelSelection) =>
    Effect.gen(function* () {
      const service = yield* TextGeneration.TextGeneration;
      return yield* service.generateCommitMessage({
        cwd: "/repo",
        branch: null,
        stagedSummary: "",
        stagedPatch: "",
        modelSelection,
      });
    }).pipe(Effect.provide(layer));
  const reviewGuide = (modelSelection: ModelSelection) =>
    Effect.gen(function* () {
      const service = yield* TextGeneration.TextGeneration;
      return yield* service.generateReviewGuide({
        cwd: "/repo",
        projectCwd: "/repo",
        number: 1,
        title: "Change",
        description: "",
        baseBranch: "main",
        baseCommit: "abc",
        settledReview: "",
        modelSelection,
      });
    }).pipe(Effect.provide(layer));
  return { calls, commit, reviewGuide };
}

const markedLocal = {
  providerInstances: {
    [piLocal]: {
      driver: ProviderDriverKind.make("pi"),
      inference: "local" as const,
      enabled: true,
    },
  },
};
const builtIn = DEFAULT_SERVER_SETTINGS.textGenerationModelSelection;

describe("TextGeneration local-first routing", () => {
  it.effect("sends the untouched default to a ready local model", () => {
    const fixture = setup({
      providers: [
        snapshot(codex, "codex", ["gpt-6-luna"]),
        snapshot(piLocal, "pi", ["default", "tensorfold/GLM-5.3-Flash"], { inference: "local" }),
      ],
      settings: markedLocal,
    });
    return Effect.gen(function* () {
      yield* fixture.commit(builtIn);
      expect(fixture.calls).toEqual([{ instanceId: piLocal, model: "tensorfold/GLM-5.3-Flash" }]);
    });
  });

  it.effect("asks a substituted local model for low reasoning when it offers it", () => {
    const thinking = {
      optionDescriptors: [
        {
          id: "thinking",
          label: "Thinking",
          type: "select" as const,
          options: ["off", "low", "high"].map((id) => ({
            id,
            label: id,
            ...(id === "high" ? { isDefault: true } : {}),
          })),
        },
      ],
    };
    const local = snapshot(piLocal, "pi", ["rtx/GLM-5.3-Flash"], { inference: "local" });
    const fixture = setup({
      providers: [
        snapshot(codex, "codex", ["gpt-6-luna"]),
        { ...local, models: local.models.map((model) => ({ ...model, capabilities: thinking })) },
      ],
      settings: markedLocal,
    });
    return Effect.gen(function* () {
      yield* fixture.commit(builtIn);
      expect(fixture.calls).toEqual([
        {
          instanceId: piLocal,
          model: "rtx/GLM-5.3-Flash",
          options: [{ id: "thinking", value: "low" }],
        },
      ]);
    });
  });

  it.effect("keeps a model the user picked, even the built-in one", () => {
    const fixture = setup({
      providers: [
        snapshot(codex, "codex", ["gpt-6-luna"]),
        snapshot(piLocal, "pi", ["tensorfold/GLM-5.3-Flash"], { inference: "local" }),
      ],
      settings: { ...markedLocal, textGenerationModelSelectionExplicit: true },
    });
    return Effect.gen(function* () {
      yield* fixture.commit(builtIn);
      expect(fixture.calls).toEqual([builtIn]);
    });
  });

  it.effect("refuses to send background writing to the cloud when no local model is ready", () => {
    const unavailableLocal = setup({
      providers: [
        snapshot(codex, "codex", ["gpt-6-luna"]),
        snapshot(piLocal, "pi", ["tensorfold/GLM-5.3-Flash"], {
          inference: "local",
          status: "error",
          installed: false,
        }),
      ],
      settings: markedLocal,
    });
    // "Local models only" also holds before any instance is marked local.
    const nothingLocal = setup({ providers: [snapshot(codex, "codex", ["gpt-6-luna"])] });
    return Effect.gen(function* () {
      for (const fixture of [unavailableLocal, nothingLocal]) {
        const error = yield* Effect.flip(fixture.commit(builtIn));
        expect(error.message).toContain("No local model is ready");
        expect(fixture.calls).toEqual([]);
      }
    });
  });

  it.effect("sends background writing to the cloud only when the user chose it", () => {
    const luna = { instanceId: codex, model: "gpt-6-luna" };
    const chosen = setup({
      providers: [snapshot(codex, "codex", ["gpt-6-luna"])],
      settings: { textGenerationModelSelection: luna, textGenerationModelSelectionExplicit: true },
    });
    const anyProvider = setup({
      providers: [snapshot(codex, "codex", ["gpt-6-luna"])],
      settings: { textGenerationFallback: "any" },
    });
    return Effect.gen(function* () {
      yield* chosen.commit(luna);
      expect(chosen.calls).toEqual([luna]);
      yield* anyProvider.commit(builtIn);
      expect(anyProvider.calls).toHaveLength(1);
    });
  });

  it.effect("routes review guides only to an investigating local instance", () => {
    const fixture = setup({
      providers: [
        snapshot(piLocal, "pi", ["tensorfold/GLM-5.3-Flash"], { inference: "local" }),
        snapshot(claudeLocal, "claudeAgent", ["glm"], { inference: "local" }),
      ],
      settings: {
        providerInstances: {
          ...markedLocal.providerInstances,
          [claudeLocal]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            inference: "local" as const,
            enabled: true,
          },
        },
      },
    });
    return Effect.gen(function* () {
      yield* fixture.reviewGuide({ instanceId: piLocal, model: "tensorfold/GLM-5.3-Flash" });
      expect(fixture.calls).toEqual([{ instanceId: claudeLocal, model: "glm" }]);
    });
  });
});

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
      textGenerationFallback: "any",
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
        textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ stops: [] })),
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
                  textGenerationFallback: "any",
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
