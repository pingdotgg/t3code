import { readProviderPreparationSelection } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  TextGenerationOperation,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { TextGenerationError } from "@t3tools/contracts";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  ProjectMemoryCurationFact,
  ProjectMemoryCurationDecision,
  ProjectMemoryCurationInput,
  ProjectMemoryCurationResult,
  ConversationSummaryGenerationInput,
  ConversationSummaryGenerationResult,
  KnowledgeCandidatesGenerationInput,
  KnowledgeCandidatesGenerationResult,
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

export class TextGeneration extends Context.Service<
  TextGeneration,
  ProviderTextGeneration & {
    /** Whether the instance runs the operation; unsupported is permanent, unlike a failed call. */
    readonly supportsOperation: (
      operation: TextGenerationOperation,
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<boolean>;
  }
>()("t3/textGeneration/TextGeneration") {}

const supports = (instance: ProviderInstance, operation: TextGenerationOperation) =>
  instance.textGeneration.supportedOperations.includes(operation);

const resolveInstance = Effect.fn("TextGeneration.resolveInstance")(function* (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOperation,
  instanceId: ProviderInstanceId,
  model?: string,
): Effect.fn.Return<ProviderInstance["textGeneration"], TextGenerationError> {
  const instance = yield* registry.getInstance(instanceId);
  if (!instance) {
    return yield* new TextGenerationError({
      operation,
      detail: `No provider instance registered for id '${instanceId}'.`,
    });
  }
  if (!supports(instance, operation)) {
    return yield* new TextGenerationError({
      operation,
      detail:
        operation === "generateConversationSummary"
          ? `Provider '${instanceId}' does not support isolated conversation summaries. Choose another model in Settings → Threads → Text generation.`
          : `Provider '${instanceId}' does not support this text generation operation. Choose a model from a provider that supports it.`,
    });
  }
  if (
    operation === "generateKnowledgeCandidates" ||
    operation === "checkFactStanding" ||
    operation === "curateProjectMemory"
  ) {
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (exhaustedUsageWindow(snapshot, DateTime.toEpochMillis(yield* DateTime.now), model)) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Automatic memory skipped because the selected provider's usage allowance is exhausted.",
      });
    }
  }
  if (operation === "generateModelEvaluation" || operation === "curateProjectMemory") {
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (
      !instance.enabled ||
      !snapshot.enabled ||
      !snapshot.installed ||
      snapshot.auth.status === "unauthenticated" ||
      !isProviderAvailable(snapshot) ||
      !isProviderTextGenerationCapable(snapshot, operation)
    ) {
      return yield* new TextGenerationError({
        operation,
        detail:
          operation === "curateProjectMemory"
            ? "The selected memory model is unavailable. Choose an enabled, installed, authenticated provider that supports isolated memory curation."
            : "The selected evaluator is unavailable. Choose an enabled, installed, authenticated provider that supports blind evaluation.",
      });
    }
  }
  return instance.textGeneration;
});

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOperation,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const rejectedId = selection.instanceId;
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* invoke(
        TextGenerationOperations.fromRunner("TextGenerator", textGenerator),
        selection,
      );
    }
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) =>
          instance.instanceId === instanceId && supports(instance, "generateReviewGuide"),
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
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
      if (
        readProviderPreparationSelection(
          settings.providerInstances[selection.instanceId]?.environment,
        ) !== undefined
      ) {
        return yield* new TextGenerationError({
          operation,
          detail: "The selected prepared provider is unavailable for this model.",
        });
      }
      const rejected = selection;
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => {
            const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
            return (
              (sameInstance ? model !== rejected.model : instanceId !== rejected.instanceId) &&
              provider?.enabled === true &&
              resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
              provider.installed &&
              provider.auth.status !== "unauthenticated" &&
              provider.status !== "error" &&
              isProviderAvailable(provider) &&
              isProviderTextGenerationCapable(provider) &&
              (provider.preparationCatalog === undefined ||
                provider.models.some((candidate) => candidate.slug === model)) &&
              provider.models.find((candidate) => candidate.slug === model)
                ?.supportsTextGeneration !== false &&
              (operation !== "generateReviewGuide" || investigates(instanceId)) &&
              !exhaustedUsageWindow(provider, now, model)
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
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
    );
  });
  return TextGeneration.of({
    supportsOperation: Effect.fn("TextGeneration.supportsOperation")(
      function* (operation, instanceId) {
        if (
          operation === "curateProjectMemory" &&
          (yield* textGenerators.runner(instanceId)) !== undefined
        )
          return true;
        const instance = yield* registry.getInstance(instanceId);
        return instance !== undefined && supports(instance, operation);
      },
    ),
    generateModelEvaluation: Effect.fn("TextGeneration.generateModelEvaluation")(function* (input) {
      const textGenerator = yield* textGenerators.runner(input.modelSelection.instanceId);
      const judge =
        textGenerator === undefined
          ? yield* resolveInstance(
              registry,
              "generateModelEvaluation",
              input.modelSelection.instanceId,
            )
          : TextGenerationOperations.fromRunner("TextGenerator", textGenerator, {
              supportsInvestigation: false,
              supportsBlindEvaluation: true,
            });
      return yield* judge.generateModelEvaluation(input);
    }),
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
    generateKnowledgeCandidates: Effect.fn("TextGeneration.generateKnowledgeCandidates")(
      function (input) {
        return resolveInstance(
          registry,
          "generateKnowledgeCandidates",
          input.modelSelection.instanceId,
          input.modelSelection.model,
        ).pipe(
          Effect.flatMap((textGeneration) => textGeneration.generateKnowledgeCandidates(input)),
        );
      },
    ),
    checkFactStanding: Effect.fn("TextGeneration.checkFactStanding")(function (input) {
      return resolveInstance(
        registry,
        "checkFactStanding",
        input.modelSelection.instanceId,
        input.modelSelection.model,
      ).pipe(Effect.flatMap((textGeneration) => textGeneration.checkFactStanding(input)));
    }),
    curateProjectMemory: Effect.fn("TextGeneration.curateProjectMemory")(function* (input) {
      const textGenerator = yield* textGenerators.runner(input.modelSelection.instanceId);
      const curator =
        textGenerator === undefined
          ? yield* resolveInstance(
              registry,
              "curateProjectMemory",
              input.modelSelection.instanceId,
              input.modelSelection.model,
            )
          : TextGenerationOperations.fromRunner("TextGenerator", textGenerator, {
              supportsInvestigation: false,
              supportsBlindEvaluation: true,
            });
      return yield* curator.curateProjectMemory(input);
    }),
    generateConversationSummary: Effect.fn("TextGeneration.generateConversationSummary")(
      function (input) {
        return resolveInstance(
          registry,
          "generateConversationSummary",
          input.modelSelection.instanceId,
        ).pipe(
          Effect.flatMap((textGeneration) => textGeneration.generateConversationSummary(input)),
        );
      },
    ),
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
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
