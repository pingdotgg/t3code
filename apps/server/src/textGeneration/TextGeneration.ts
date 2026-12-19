import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ModelSelection,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

const supportsTextGeneration = (provider: ServerProvider, model: string) =>
  isProviderTextGenerationCapable(provider) &&
  provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !== false;

const canUseFallback = (provider: ServerProvider | undefined, model: string, now: number) =>
  provider?.enabled === true &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  provider.status !== "error" &&
  isProviderAvailable(provider) &&
  supportsTextGeneration(provider, model) &&
  !exhaustedUsageWindow(provider, now, model);

type Invoke<A> = (
  service: ProviderTextGeneration,
  modelSelection: ModelSelection,
) => Effect.Effect<A, TextGenerationError>;

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const runProvider = <A>(
    operation: TextGenerationOperations.Operation,
    selection: ModelSelection,
    invoke: Invoke<A>,
  ) =>
    installationGate.execute(
      selection.instanceId,
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(selection.instanceId);
        if (!instance) {
          return yield* new TextGenerationError({
            operation,
            detail: `No provider instance registered for id '${selection.instanceId}'.`,
          });
        }
        return yield* invoke(instance.textGeneration, selection);
      }),
    );

  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOperations.Operation,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: Invoke<A>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instance = yield* registry.getInstance(selection.instanceId);
    const selected = instance && (yield* instance.snapshot.getSnapshot);
    const now = yield* Clock.currentTimeMillis;
    const exhausted = exhaustedUsageWindow(selected, now, selection.model);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined || (instance !== undefined && !instance.investigatesCheckout));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!supportsTextGeneration(selected, selection.model) ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhausted) {
      // Only generateThreadTitle may select another account for a title.
      if (operation === "generateThreadTitle") {
        return yield* new TextGenerationError({
          operation,
          detail: exhausted
            ? "The text generation model has reached its usage limit."
            : "The text generation model is unavailable.",
        });
      }
      const instances = yield* registry.listInstances;
      const snapshots = yield* Effect.forEach(
        instances,
        (instance) => instance.snapshot.getSnapshot,
      );
      const investigates = (instanceId: string) =>
        instances.some(
          (instance) =>
            instance.instanceId === instanceId && instance.investigatesCheckout === true,
        );
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              canUseFallback(provider, model, now)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* runProvider(operation, selection, invoke);
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function* ({
      fallbackModelSelection: fallback,
      ...input
    }) {
      const links = yield* Effect.cached(
        ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
          Effect.provideService(
            SourceControlProviderRegistry.SourceControlProviderRegistry,
            sourceControl,
          ),
        ),
      );
      const invoke = Effect.fn("TextGeneration.invokeThreadTitle")(function* (
        service: ProviderTextGeneration,
        modelSelection: ModelSelection,
      ) {
        const linkedContext = input.linkedContext ?? (yield* links);
        return yield* service.generateThreadTitle({ ...input, linkedContext, modelSelection });
      });
      const { modelSelection, projectId = null } = input;
      const operation = "generateThreadTitle";
      const primary = generate(operation, modelSelection, projectId, invoke);
      if (
        !fallback ||
        (fallback.instanceId === modelSelection.instanceId &&
          fallback.model === modelSelection.model)
      ) {
        return yield* primary;
      }
      const result = yield* Effect.result(primary);
      if (Result.isSuccess(result)) return result.success;

      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(() => result.failure),
      );
      if (
        resolveProjectSettings(settings, projectId).settings.threadTitleFallbackMode !==
          "inheritByProvider" ||
        !resolveProjectProviderInstanceEnabled(settings, projectId, fallback.instanceId)
      ) {
        return yield* result.failure;
      }
      const instance = yield* registry.getInstance(fallback.instanceId);
      const snapshot = instance && (yield* instance.snapshot.getSnapshot);
      if (!canUseFallback(snapshot, fallback.model, yield* Clock.currentTimeMillis)) {
        return yield* result.failure;
      }
      // The title retry policy must see a quota or auth refusal from either account.
      return yield* runProvider(operation, fallback, invoke).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `${result.failure.detail}\n${cause.detail}`,
              cause,
            }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
