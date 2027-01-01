import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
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

const PREFLIGHT_PRIMARY_STATES = [
  "ready",
  "pending",
  "exhausted",
  "exhausted hub",
  "not installed",
  "disabled",
  "disabled, thread default model cannot generate text",
  "disabled, fallback disabled for project",
] as const;

it.effect.each(PREFLIGHT_PRIMARY_STATES)("text generation preflight: %s", (primaryState) =>
  Effect.gen(function* () {
    const endpoint = "http://hub.test";
    const checkedAt = "1970-01-01T00:00:00Z";
    let hubUsedPercent = 100;
    const primary = ProviderInstanceId.make("codex");
    let workspaceLogin = false;
    const fallback = ProviderInstanceId.make("claude_work");
    const projectId = ProjectId.make("project-a");
    const selection = {
      instanceId: primary,
      model: "chat-model",
      options: [{ id: "effort", value: "high" }],
    };
    const threadModelSelection = {
      instanceId: fallback,
      model: "work/naming-model",
      options: [{ id: "contextWindow", value: "standard" }],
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
                checkedAt,
                windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
              },
            }
          : {}),
        // Codex cannot report its own usage behind a hub.
        ...(primaryState === "exhausted hub" && instanceId === primary
          ? {
              auth: { status: "authenticated", endpoint },
              models: [
                {
                  slug: "actual-model",
                  name: "Actual",
                  isCustom: false,
                  isDefault: true,
                  capabilities: null,
                },
              ],
              usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
            }
          : {}),
      };
      return {
        instanceId,
        driverKind: driver,
        continuationIdentity: { driverKind: driver, continuationKey: instanceId },
        displayName: undefined,
        enabled: true,
        usageLimitKeyForCwd: (cwd) =>
          Effect.succeed(
            workspaceLogin && cwd === "/tmp" ? { key: "work", usageLimits: undefined } : undefined,
          ),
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
          Layer.succeed(
            UsageLimitSources.Current,
            Effect.sync(() => [
              {
                id: UsageLimitSourceId.make("hub"),
                kind: "cliproxy" as const,
                label: "Hub",
                origin: endpoint,
                endpoint,
                checkedAt,
                accounts: [
                  {
                    id: "other",
                    driver: ProviderDriverKind.make("codex"),
                    models: ["other-model"],
                    usageLimits: { checkedAt, windows: [] },
                  },
                  {
                    id: "account",
                    models: ["actual-model"],
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: {
                      checkedAt,
                      windows: [
                        {
                          id: "primary",
                          kind: "session" as const,
                          label: "Session",
                          usedPercent: hubUsedPercent,
                          resetsAt: "1970-01-01T05:00:00Z",
                        },
                      ],
                    },
                  },
                ],
              },
            ]),
          ),
          ProviderInstallationGate.layer,
        ).pipe(Layer.provideMerge(settingsLayer)),
      ),
    );
    const generate = service.generateThreadTitle({
      resolveNamingBackup: () =>
        Effect.succeed({
          ...threadModelSelection,
          options: [...threadModelSelection.options, { id: "effort", value: "high" }],
        }),
      cwd: "/tmp",
      message: "hello ![private](t3-context://v1/image/private)",
      attachments: [
        { type: "image", id: "private", name: "private.png", mimeType: "image/png", sizeBytes: 42 },
      ],
      linkedContext: "Private issue",
      forkSource: { title: "Private title", history: "Private history" },
      modelSelection:
        primaryState === "disabled, thread default model cannot generate text"
          ? threadDefault
          : selection,
      projectId,
    });
    const generated = yield* Effect.exit(generate);
    if (primaryState === "disabled, fallback disabled for project") {
      expect(Exit.isFailure(generated)).toBe(true);
      expect(calls).toEqual([]);
      return;
    }
    expect(generated).toEqual(Exit.succeed({ title: "Generated title" }));
    if (primaryState === "exhausted hub") {
      const noCaption =
        "Ultrathink:\n![img](t3-context://v1/image/img) [file](t3-context://v1/file/file)";
      const chips = yield* service
        .generateThreadTitle({
          cwd: "/tmp",
          message: noCaption,
          modelSelection: selection,
          resolveNamingBackup: () => Effect.succeed(threadModelSelection),
          projectId,
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(chips)).toBe(true);
      expect(calls).toEqual([threadModelSelection]);
      workspaceLogin = true;
      expect((yield* Effect.flip(generate)).detail).toContain("usage limit");
      expect(calls).toEqual([threadModelSelection]);
      workspaceLogin = false;
      // A manual retry may know about a refill before the usage poll does.
      yield* service.generateThreadTitle({
        cwd: "/tmp",
        message: "try again",
        linkedContext: "",
        modelSelection: selection,
        projectId,
      });
      expect(calls).toEqual([threadModelSelection, selection]);
      hubUsedPercent = 35;
      yield* generate;
      expect(calls).toEqual([threadModelSelection, selection, selection]);
      return;
    }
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

      // With no agent ready, it says what is missing instead of calling the selected writer.
      const failure = yield* Effect.flip((yield* serviceWith(writers)).generateReviewGuide(input));
      expect(failure.detail).toMatch(
        /^Review guides need a coding agent that can read the checkout/,
      );
    }),
);

it.effect("a provider update does not hold a branch name past its timeout", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const calls: ModelSelection[] = [];
    const instance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: instanceId },
      displayName: undefined,
      enabled: true,
      snapshot: makeStaticSnapshot({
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
      }),
      orchestrationAdapter: makeTestOrchestrationAdapter(instanceId, driver),
      textGeneration: makeRecordingTextGeneration(calls, JSON.stringify({ branch: "named" })),
    } satisfies ProviderInstance;
    const gate = ProviderInstallationGate.make({
      isInstalling: () => Effect.succeed(false),
      hold: () => Effect.void,
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          layerProviderInstanceRegistry([instance]),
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
          Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, gate),
        ).pipe(Layer.provideMerge(ServerSettings.layerTest({}))),
      ),
    );
    const installing = yield* Deferred.make<void>();
    const update = yield* gate
      .update(
        [instanceId],
        Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(installing);
    const generate = service.generateBranchName({
      cwd: "/tmp",
      message: "hello",
      modelSelection: { instanceId, model: "chat-model" },
      responseTimeout: "20 seconds",
    });

    const blocked = yield* generate.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(blocked)).detail).toBe("Timed out after 20 seconds.");
    expect(calls).toEqual([]);

    yield* Fiber.interrupt(update);
    expect((yield* generate).branch).toContain("named");
  }),
);
