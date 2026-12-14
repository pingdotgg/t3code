import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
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

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const MAX_RUNTIME_FALLBACK_ATTEMPTS = 3;

const selectionKey = (selection: ModelSelection) => `${selection.instanceId}\0${selection.model}`;

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    primarySelection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
    options?: {
      readonly fallbackModelSelections?: ReadonlyArray<ModelSelection> | undefined;
    },
  ) {
    // Inline helpers share TextGeneration.generate's span.
    const runSelection = Effect.fnUntraced(function* (selection: ModelSelection) {
      const runner = yield* textGenerators.runner(selection.instanceId);
      if (runner !== undefined && operation !== "generateReviewGuide") {
        return yield* invoke(
          TextGenerationOperations.fromRunner("TextGenerator", runner),
          selection,
        );
      }
      return yield* installationGate.execute(
        selection.instanceId,
        resolveInstance(registry, operation, selection.instanceId).pipe(
          Effect.flatMap((service) => invoke(service, selection)),
        ),
      );
    });

    const attemptedKeys = new Set<string>();
    const excludedInstances = new Set<ProviderInstanceId>();
    let firstError: TextGenerationError | null = null;
    let remainingRuntimeFallbacks = MAX_RUNTIME_FALLBACK_ATTEMPTS;

    const primaryTextGenerator = yield* textGenerators.runner(primarySelection.instanceId);
    if (primaryTextGenerator !== undefined && operation !== "generateReviewGuide") {
      const attempt = yield* Effect.result(
        invoke(
          TextGenerationOperations.fromRunner("TextGenerator", primaryTextGenerator),
          primarySelection,
        ),
      );
      if (attempt._tag === "Success") return attempt.success;
      firstError = attempt.failure;
      attemptedKeys.add(selectionKey(primarySelection));
      excludedInstances.add(primarySelection.instanceId);
    }

    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const investigates = (instanceId: string) =>
      instances.some(
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);

    let cachedSettings: ServerSettingsValue | undefined;
    const loadSettings = () =>
      cachedSettings !== undefined
        ? Effect.succeed(cachedSettings)
        : serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Could not read fallback model settings.",
                  cause,
                }),
            ),
            Effect.tap((loaded) =>
              Effect.sync(() => {
                cachedSettings = loaded;
              }),
            ),
          );

    const pickNextFallback = Effect.fnUntraced(function* () {
      const settings = yield* loadSettings();
      const isEligibleProvider = (
        instanceId: ProviderInstanceId,
        model: string,
        sameInstance: boolean,
      ) => {
        if (attemptedKeys.has(`${instanceId}\0${model}`)) return false;
        if (sameInstance) {
          if (instanceId !== primarySelection.instanceId || model === primarySelection.model) {
            return false;
          }
        } else if (
          instanceId === primarySelection.instanceId ||
          excludedInstances.has(instanceId)
        ) {
          return false;
        }
        const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
        return (
          provider?.enabled === true &&
          resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
          provider.installed &&
          provider.auth.status !== "unauthenticated" &&
          provider.status !== "error" &&
          isProviderAvailable(provider) &&
          isProviderTextGenerationCapable(provider) &&
          provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
            false &&
          (operation !== "generateReviewGuide" || investigates(instanceId)) &&
          !exhaustedUsageWindow(provider, now, model)
        );
      };

      const isEligibleCandidate = Effect.fnUntraced(function* (
        candidate: ModelSelection,
        sameInstance: boolean,
      ) {
        if (attemptedKeys.has(selectionKey(candidate))) return false;
        if (sameInstance) {
          if (
            candidate.instanceId !== primarySelection.instanceId ||
            candidate.model === primarySelection.model
          ) {
            return false;
          }
        } else if (
          candidate.instanceId === primarySelection.instanceId ||
          excludedInstances.has(candidate.instanceId)
        ) {
          return false;
        }
        const runner = yield* textGenerators.runner(candidate.instanceId);
        if (runner !== undefined) {
          return (
            operation !== "generateReviewGuide" &&
            resolveTextGenerationSelectionEnabled(settings, projectId ?? null, candidate.instanceId)
          );
        }
        return isEligibleProvider(candidate.instanceId, candidate.model, sameInstance);
      });

      const explicitCandidates: ReadonlyArray<ModelSelection> = [
        ...(options?.fallbackModelSelections ?? []),
        ...(settings.fallbackModelSelection ? [settings.fallbackModelSelection] : []),
        settings.textGenerationModelSelection,
      ];

      const fallbackWhere = Effect.fnUntraced(function* (sameInstance: boolean) {
        for (const candidate of explicitCandidates) {
          if (yield* isEligibleCandidate(candidate, sameInstance)) {
            return candidate;
          }
        }
        return fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) => isEligibleProvider(instanceId, model, sameInstance),
          { defaultModelSelection: settings.defaultModelSelection },
        );
      });

      // Another instance first; the rejected instance's other models only when none qualifies.
      return (yield* fallbackWhere(false)) ?? (yield* fallbackWhere(true));
    });

    let selection: ModelSelection | null = null;
    if (firstError !== null) {
      selection = yield* pickNextFallback().pipe(Effect.orElseSucceed(() => null));
      if (selection === null) return yield* firstError;
      remainingRuntimeFallbacks -= 1;
      yield* Effect.logWarning("Text generation failed; trying fallback model", {
        operation,
        failed: primarySelection,
        fallback: selection,
        detail: firstError.detail,
      });
    } else {
      selection = primarySelection;
      const selected = snapshots.find(
        (provider) => provider.instanceId === primarySelection.instanceId,
      );
      const selectedDisabled = selected?.enabled === false;
      // A review guide reaches a text generator or non-investigating agent only through a fallback.
      const cannotInvestigate =
        operation === "generateReviewGuide" &&
        (primaryTextGenerator !== undefined ||
          (selected !== undefined && !investigates(selected.instanceId)));
      // Only a failed probe counts: a pending one is also not installed yet.
      const unusable =
        cannotInvestigate ||
        selectedDisabled ||
        (selected?.enabled === true &&
          (!isProviderTextGenerationCapable(selected) ||
            selected.models.find((model) => model.slug === primarySelection.model)
              ?.supportsTextGeneration === false ||
            (selected.status === "error" &&
              (!selected.installed || selected.auth.status === "unauthenticated"))));
      if (unusable || exhaustedUsageWindow(selected, now, primarySelection.model)) {
        attemptedKeys.add(selectionKey(primarySelection));
        excludedInstances.add(primarySelection.instanceId);
        const fallback = yield* pickNextFallback();
        if (fallback !== null) {
          selection = fallback;
        }
      }
      if (cannotInvestigate && selection.instanceId === primarySelection.instanceId) {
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
    }

    while (selection !== null) {
      const current = selection;
      attemptedKeys.add(selectionKey(current));
      excludedInstances.add(current.instanceId);
      const attempt = yield* Effect.result(runSelection(current));
      if (attempt._tag === "Success") return attempt.success;
      firstError ??= attempt.failure;
      if (remainingRuntimeFallbacks <= 0) return yield* firstError;
      const next = yield* pickNextFallback().pipe(Effect.orElseSucceed(() => null));
      if (next === null) return yield* firstError;
      remainingRuntimeFallbacks -= 1;
      yield* Effect.logWarning("Text generation failed; trying fallback model", {
        operation,
        failed: current,
        fallback: next,
        detail: attempt.failure.detail,
      });
      selection = next;
    }

    return yield* (
      firstError ??
      new TextGenerationError({
        operation,
        detail: "No text generation provider is available.",
      })
    );
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
        { fallbackModelSelections: input.fallbackModelSelections },
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
        { fallbackModelSelections: input.fallbackModelSelections },
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
        { fallbackModelSelections: input.fallbackModelSelections },
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
        { fallbackModelSelections: input.fallbackModelSelections },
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
        { fallbackModelSelections: input.fallbackModelSelections },
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
