import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as Layer from "effect/Layer";

const makeStubTextGeneration = (
  overrides: Partial<TextGeneration.TextGeneration["Service"]>,
): TextGeneration.TextGeneration["Service"] =>
  TextGeneration.TextGeneration.of({
    generateCommitMessage: () =>
      Effect.die("generateCommitMessage stub not configured for this test"),
    generatePrContent: () => Effect.die("generatePrContent stub not configured for this test"),
    generateBranchName: () => Effect.die("generateBranchName stub not configured for this test"),
    generateThreadTitle: () => Effect.die("generateThreadTitle stub not configured for this test"),
    generateReviewGuide: () => Effect.die("generateReviewGuide stub not configured for this test"),
    generateTranscriptionPostProcessing: () =>
      Effect.die("generateTranscriptionPostProcessing stub not configured for this test"),
    ...overrides,
  });

const makeStubInstance = (
  instanceId: ProviderInstanceId,
  textGeneration: TextGeneration.TextGeneration["Service"],
): ProviderInstance =>
  ({
    instanceId,
    driverKind: instanceId as unknown as ProviderInstance["driverKind"],
    continuationIdentity: {
      driverKind: instanceId as unknown as ProviderInstance["driverKind"],
      continuationKey: `${instanceId}:test`,
    },
    displayName: undefined,
    enabled: true,
    snapshot: {} as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration,
  }) satisfies ProviderInstance;

const makeStubRegistry = (
  instances: ReadonlyArray<ProviderInstance>,
): ProviderInstanceRegistry.ProviderInstanceRegistry["Service"] => {
  const byId = new Map(instances.map((instance) => [instance.instanceId, instance] as const));
  return {
    getInstance: (id) => Effect.succeed(byId.get(id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
      PubSub.subscribe(pubsub),
    ),
  };
};

describe("TextGeneration.make in Cue", () => {
  it.effect("titles a thread with a ready provider when the unchosen Codex is not installed", () =>
    Effect.gen(function* () {
      const withSnapshot = (
        instance: ProviderInstance,
        snapshot: Partial<ServerProvider>,
      ): ProviderInstance => ({
        ...instance,
        snapshot: {
          getSnapshot: Effect.succeed({
            instanceId: instance.instanceId,
            driver: ProviderDriverKind.make(instance.instanceId),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "unknown" },
            checkedAt: "2026-10-22T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
            ...snapshot,
          }),
        } as unknown as ProviderInstance["snapshot"],
      });
      const codex = withSnapshot(
        makeStubInstance(
          ProviderInstanceId.make("codex"),
          makeStubTextGeneration({
            generateThreadTitle: () => Effect.die("Codex is not installed"),
          }),
        ),
        { installed: false, status: "error" },
      );
      const titledWith: string[] = [];
      const openCode = withSnapshot(
        makeStubInstance(
          ProviderInstanceId.make("opencode"),
          makeStubTextGeneration({
            generateThreadTitle: (input) => {
              titledWith.push(input.modelSelection.model);
              return Effect.succeed({ title: "Greeting" });
            },
          }),
        ),
        {
          models: [
            {
              slug: "opencode/big-pickle",
              name: "Big Pickle",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "opencode/glm-5.3-flash-free",
              name: "GLM",
              isCustom: false,
              isDefault: true,
              capabilities: null,
            },
          ],
        },
      );
      const generation = yield* TextGeneration.make.pipe(
        Effect.provideService(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          makeStubRegistry([codex, openCode]),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
              resolveLink: () => Effect.die("No link lookup expected"),
            }),
            ServerSettings.layerTest(),
            ProviderInstallationGate.layer,
            Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          ),
        ),
      );

      const result = yield* generation.generateThreadTitle({
        cwd: process.cwd(),
        message: "hi",
        linkedContext: "",
        modelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      });

      expect(result.title).toBe("Greeting");
      // Cue never picks Big Pickle automatically, only OpenCode's default free model.
      expect(titledWith).toEqual(["opencode/glm-5.3-flash-free"]);
    }),
  );
});
