import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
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
import { expect } from "vite-plus/test";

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
  replyJson:
    | string
    | ((
        operation: TextGenerationOperations.Operation,
      ) => Effect.Effect<string, TextGenerationError>),
  options: { readonly investigatesCheckout?: boolean } = {},
) => {
  const runner: TextGenerationOperations.Runner = (request) =>
    Effect.gen(function* () {
      calls.push(request.modelSelection);
      const json = typeof replyJson === "string" ? replyJson : yield* replyJson(request.operation);
      return yield* TextGenerationOperations.decodeJsonReply(request, "Test", json);
    });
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

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "usage limit response",
  "project disables fallback during the request",
  "timeout, fallback rate limited",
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
    const refused = primaryState === "usage limit response";
    const disableFallback = primaryState === "project disables fallback during the request";
    const threadModelSelection = {
      instanceId: fallback,
      model: selection.model,
      options: [{ id: "effort", value: "low" }],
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
        textGeneration: makeRecordingTextGeneration(calls, (operation) =>
          Effect.gen(function* () {
            if (operation === "generateBranchName") return JSON.stringify({ branch: "generated" });
            if ((refused || disableFallback) && instanceId === primary) {
              if (disableFallback) {
                yield* settings
                  .updateSettings({
                    projectSettingsOverrides: {
                      [projectId]: { threadTitleFallbackMode: "sticky" },
                    },
                  })
                  .pipe(Effect.orDie);
              }
              return yield* new TextGenerationError({ operation, detail: "Usage limit reached." });
            }
            if (primaryState === "timeout, fallback rate limited") {
              return yield* new TextGenerationError({
                operation,
                detail: instanceId === primary ? "Request timed out." : "HTTP 429",
              });
            }
            return JSON.stringify({ title: "Generated title" });
          }),
        ),
      };
    });
    const settingsLayer = ServerSettings.layerTest({
      threadTitleFallbackMode: "inheritByProvider",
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
    const [service, settings] = yield* Effect.all([
      TextGeneration.make,
      ServerSettings.ServerSettingsService,
    ]).pipe(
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
    const input = {
      cwd: "/tmp",
      message: "hello",
      modelSelection:
        primaryState === "disabled, thread default model cannot generate text"
          ? threadDefault
          : selection,
      projectId,
    };
    const title = (fallbackModelSelection?: ModelSelection) =>
      service.generateThreadTitle({ ...input, linkedContext: "", fallbackModelSelection });
    if (disableFallback) {
      const error = yield* Effect.flip(title(threadModelSelection));
      expect(error.detail).toBe("Usage limit reached.");
      expect(calls).toEqual([selection]);
      return;
    }
    if (primaryState === "timeout, fallback rate limited") {
      const error = yield* Effect.flip(title(threadModelSelection));
      expect(error.detail).toContain("HTTP 429");
      expect(calls).toEqual([selection, threadModelSelection]);
      return;
    }
    if (refused || primaryState === "exhausted") {
      for (const fallback of [undefined, { ...selection, options: [] }, threadModelSelection]) {
        const result = yield* Effect.exit(title(fallback));
        expect(Exit.isSuccess(result)).toBe(fallback === threadModelSelection);
        expect(calls.splice(0)).toEqual([
          ...(refused ? [selection] : []),
          ...(fallback === threadModelSelection ? [threadModelSelection] : []),
        ]);
      }
      if (refused) return;
    }
    if (primaryState === "ready" || primaryState === "disabled, fallback disabled for project") {
      const result = yield* Effect.exit(title(threadModelSelection));
      expect(Exit.isSuccess(result)).toBe(primaryState === "ready");
      expect(calls.splice(0)).toEqual(primaryState === "ready" ? [selection] : []);
    }
    const generated = yield* Effect.exit(service.generateBranchName(input));
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ branch: "generated" }));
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

      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);
