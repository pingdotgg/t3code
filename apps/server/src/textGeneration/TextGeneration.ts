import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import type {
  SettingsModelSelection as ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import { resolveVirtualModel, resolveVirtualModelTarget } from "@t3tools/shared/virtualModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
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
  PredictedMessageGenerationInput,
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
  | "generateWorkItemDraft"
  | "generatePredictedMessage"
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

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

// A user or caller cancellation is not a primary model failure; it must not cool down or fall back.
const CANCELLATION_DETAIL_PATTERN =
  /\b(?:was cancelled|was canceled|was aborted|request aborted)\b/iu;
const MAX_CANCELLATION_CAUSE_DEPTH = 5;

const isCancellationCause = (value: unknown, depth = 0): boolean => {
  if (value === null || value === undefined || depth > MAX_CANCELLATION_CAUSE_DEPTH) return false;
  if (typeof value !== "object") return false;
  const candidate = value as {
    readonly name?: unknown;
    readonly code?: unknown;
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly providerErrorName?: unknown;
    readonly cause?: unknown;
  };
  if (candidate.name === "AbortError") return true;
  if (candidate.code === "ABORT_ERR") return true;
  if (candidate._tag === "RequestError" && candidate.reason === "Aborted") return true;
  if (candidate.providerErrorName === "MessageAbortedError") return true;
  if (candidate._tag === "Interrupt") return true;
  if (Cause.isCause(value)) {
    if (value.reasons.some(Cause.isInterruptReason)) return true;
    if (isCancellationCause(Cause.squash(value), depth + 1)) return true;
  }
  return isCancellationCause(candidate.cause, depth + 1);
};

const isCancellationError = (error: TextGenerationError): boolean =>
  CANCELLATION_DETAIL_PATTERN.test(error.detail) || isCancellationCause(error.cause);

type PrimaryCooldown = {
  failedAt: number | null;
  succeededAt: number;
};

const canonicalOptions = (selection: ModelSelection): ReadonlyArray<unknown> => {
  const options: unknown = selection.options;
  if (options === undefined) return [];
  const entries: Array<readonly [string, unknown]> = Array.isArray(options)
    ? options.map(
        (option: { readonly id: string; readonly value: unknown }) =>
          [option.id, option.value] as const,
      )
    : Object.entries(options as Record<string, unknown>);
  return entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
};

const cooldownKey = (virtualModelId: string, selection: ModelSelection): string =>
  JSON.stringify([
    virtualModelId,
    selection.instanceId,
    selection.model,
    canonicalOptions(selection),
  ]);

const isSameModel = (left: ModelSelection, right: ModelSelection): boolean =>
  left.instanceId === right.instanceId && left.model === right.model;

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const primaryCooldowns = new Map<string, PrimaryCooldown>();

  const isPrimaryCoolingDown = (
    virtualModelId: string,
    primary: ModelSelection,
    cooldownSeconds: number,
    now: number,
  ): boolean => {
    if (cooldownSeconds <= 0) return false;
    const key = cooldownKey(virtualModelId, primary);
    const cooldown = primaryCooldowns.get(key);
    if (cooldown === undefined || cooldown.failedAt === null) return false;
    if (now - cooldown.failedAt < cooldownSeconds * 1_000) return true;
    primaryCooldowns.set(key, { ...cooldown, failedAt: null });
    return false;
  };

  const markPrimaryFailed = (
    virtualModelId: string,
    primary: ModelSelection,
    cooldownSeconds: number,
    failedAt: number,
    attemptStartedAt: number,
  ) => {
    if (cooldownSeconds <= 0) return;
    const key = cooldownKey(virtualModelId, primary);
    const previous = primaryCooldowns.get(key);
    // A request that began before the primary last succeeded must not cool it down again.
    if (previous !== undefined && attemptStartedAt < previous.succeededAt) return;
    primaryCooldowns.set(key, {
      failedAt: Math.max(previous?.failedAt ?? 0, failedAt),
      succeededAt: previous?.succeededAt ?? Number.NEGATIVE_INFINITY,
    });
  };

  const markPrimarySucceeded = (
    virtualModelId: string,
    primary: ModelSelection,
    succeededAt: number,
  ) => {
    const key = cooldownKey(virtualModelId, primary);
    const previous = primaryCooldowns.get(key);
    primaryCooldowns.set(key, {
      failedAt: null,
      succeededAt: Math.max(previous?.succeededAt ?? Number.NEGATIVE_INFINITY, succeededAt),
    });
  };

  // Shares the enclosing TextGeneration.generate span across primary and fallback attempts.
  const runCandidate = Effect.fnUntraced(function* <A>(
    operation: TextGenerationOp,
    candidate: ModelSelection,
    projectId: ProjectId | null | undefined,
    scopedSettings: ServerSettingsType | null,
    allowAutoFallback: boolean,
    isPrimary: boolean,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    let selection = candidate;
    if (
      scopedSettings !== null &&
      !resolveProjectProviderInstanceEnabled(
        scopedSettings,
        projectId ?? null,
        selection.instanceId,
      ) &&
      !scopedSettings.textGenerators[selection.instanceId]?.enabled
    ) {
      return yield* new TextGenerationError({
        operation,
        detail: isPrimary
          ? "The provider bound to the virtual model is disabled."
          : `Provider '${selection.instanceId}' is disabled.`,
      });
    }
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
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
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
    const exhausted = exhaustedUsageWindow(selected, now, selection.model);
    if (unusable || exhausted) {
      if (allowAutoFallback) {
        const settings =
          scopedSettings ??
          (yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Could not read fallback model settings.",
                  cause,
                }),
            ),
          ));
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
                provider.models.find((candidate) => candidate.slug === model)
                  ?.supportsTextGeneration !== false &&
                (operation !== "generateReviewGuide" || investigates(instanceId)) &&
                !exhaustedUsageWindow(provider, now, model)
              );
            },
            {
              defaultModelSelection: resolveVirtualModel(settings, settings.defaultModelSelection),
            },
          );
        // Another instance first; the rejected instance's other models only when none qualifies.
        selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
      } else if (cannotInvestigate) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex or Claude as the review guide model in Settings → Source control & issues.",
        });
      } else if (selectedDisabled) {
        return yield* new TextGenerationError({
          operation,
          detail:
            "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
        });
      } else {
        return yield* new TextGenerationError({
          operation,
          detail: exhausted
            ? `Model '${selection.model}' on provider '${selection.instanceId}' has exhausted its usage window.`
            : `Model '${selection.model}' on provider '${selection.instanceId}' is unavailable for text generation.`,
        });
      }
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

  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    sessionModelSelection: ModelSelection | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    let scopedSettings: ServerSettingsType | null = null;
    let primary = selection;
    let virtualModelId: string | null = null;
    let fallbackBinding: ModelSelection | null = null;
    let cooldownSeconds = 0;

    if (selection.virtualModelId || sessionModelSelection?.virtualModelId) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read virtual model settings.",
              cause,
            }),
        ),
      );
      scopedSettings = resolveProjectSettings(settings, projectId ?? null).settings;
      if (selection.virtualModelId) {
        const target = resolveVirtualModelTarget(scopedSettings, selection);
        if (target.selection.virtualModelId) {
          return yield* new TextGenerationError({
            operation,
            detail: `Virtual model '${settings.virtualModels?.[target.selection.virtualModelId]?.name ?? target.selection.virtualModelId}' is not bound. Configure it in Settings → Providers.`,
          });
        }
        primary = target.selection;
        virtualModelId = target.virtualModelId;
        fallbackBinding = target.fallbackBinding;
        cooldownSeconds = target.errorCooldownSeconds;
      }
    }

    const resolvedSession =
      sessionModelSelection === undefined
        ? null
        : sessionModelSelection.virtualModelId && scopedSettings !== null
          ? resolveVirtualModel(scopedSettings, sessionModelSelection)
          : sessionModelSelection;
    const sessionTarget: ModelSelection | null =
      resolvedSession && !resolvedSession.virtualModelId
        ? { instanceId: resolvedSession.instanceId, model: resolvedSession.model }
        : null;

    const fallbacks: ModelSelection[] = [];
    if (fallbackBinding && !isSameModel(fallbackBinding, primary)) {
      fallbacks.push(fallbackBinding);
    }
    if (
      sessionTarget &&
      !isSameModel(sessionTarget, primary) &&
      !fallbacks.some((candidate) => isSameModel(candidate, sessionTarget))
    ) {
      fallbacks.push(sessionTarget);
    }

    const runFallbacks = Effect.fnUntraced(function* (initialError: TextGenerationError | null) {
      let lastError = initialError;
      for (let index = 0; index < fallbacks.length; index++) {
        const candidate = fallbacks[index]!;
        const result = yield* runCandidate(
          operation,
          candidate,
          projectId,
          scopedSettings,
          false,
          false,
          invoke,
        ).pipe(Effect.result);
        if (Result.isSuccess(result)) {
          return result.success;
        }
        // A cancellation stops the chain instead of trying another provider.
        if (isCancellationError(result.failure)) {
          return yield* result.failure;
        }
        lastError = result.failure;
        const nextFallback = fallbacks[index + 1];
        yield* Effect.logWarning("Text generation fallback model failed", {
          operation,
          virtualModelId,
          instanceId: candidate.instanceId,
          model: candidate.model,
          nextFallback: nextFallback ? `${nextFallback.instanceId}/${nextFallback.model}` : null,
          detail: result.failure.detail,
        });
      }
      return yield* (
        lastError ??
        new TextGenerationError({
          operation,
          detail: "Text generation failed.",
        })
      );
    });

    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      virtualModelId !== null &&
      fallbacks.length > 0 &&
      isPrimaryCoolingDown(virtualModelId, primary, cooldownSeconds, now)
    ) {
      yield* Effect.logDebug("Primary text generation model in error cooldown; using fallback", {
        operation,
        virtualModelId,
        instanceId: primary.instanceId,
        model: primary.model,
        cooldownSeconds,
      });
      return yield* runFallbacks(null);
    }

    const attemptStartedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const primaryResult = yield* runCandidate(
      operation,
      primary,
      projectId,
      scopedSettings,
      fallbacks.length === 0,
      true,
      invoke,
    ).pipe(Effect.result);
    if (Result.isSuccess(primaryResult)) {
      if (virtualModelId !== null) {
        const succeededAt = DateTime.toEpochMillis(yield* DateTime.now);
        markPrimarySucceeded(virtualModelId, primary, succeededAt);
      }
      return primaryResult.success;
    }

    // Caller interruption is not an upstream failure: keep the primary warm and stop here.
    if (isCancellationError(primaryResult.failure)) {
      return yield* primaryResult.failure;
    }

    if (virtualModelId !== null) {
      const failedAt = DateTime.toEpochMillis(yield* DateTime.now);
      markPrimaryFailed(virtualModelId, primary, cooldownSeconds, failedAt, attemptStartedAt);
    }
    if (fallbacks.length === 0) {
      return yield* primaryResult.failure;
    }
    yield* Effect.logWarning("Primary text generation model failed; switching to fallback", {
      operation,
      virtualModelId,
      instanceId: primary.instanceId,
      model: primary.model,
      cooldownSeconds,
      nextFallback: `${fallbacks[0]!.instanceId}/${fallbacks[0]!.model}`,
      detail: primaryResult.failure.detail,
    });
    return yield* runFallbacks(primaryResult.failure);
  });

  return TextGeneration.of({
    generateWorkItemDraft: Effect.fn("TextGeneration.generateWorkItemDraft")(function (input) {
      return generate(
        "generateWorkItemDraft",
        input.modelSelection,
        input.projectId,
        input.sessionModelSelection,
        (service, modelSelection) => service.generateWorkItemDraft({ ...input, modelSelection }),
      );
    }),
    generatePredictedMessage: Effect.fn("TextGeneration.generatePredictedMessage")(
      function (input) {
        return generate(
          "generatePredictedMessage",
          input.modelSelection,
          input.projectId,
          input.sessionModelSelection,
          (service, modelSelection) =>
            service.generatePredictedMessage({ ...input, modelSelection }),
        );
      },
    ),
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        input.sessionModelSelection,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        input.sessionModelSelection,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function (input) {
      return generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        input.sessionModelSelection,
        (service, modelSelection) => service.generateBranchName({ ...input, modelSelection }),
      );
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        undefined,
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
        input.sessionModelSelection,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        input.sessionModelSelection,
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
