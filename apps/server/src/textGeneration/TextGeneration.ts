import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import {
  type ServerSettings as Settings,
  providerInstanceConfigEnabledFlag,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type {
  BranchNameGenerationInput,
  ProviderTextGeneration,
} from "@t3tools/provider-core/server/textGeneration";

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

export class NamingRequestIsCurrent extends Context.Reference<Effect.Effect<boolean>>(
  "t3/textGeneration/NamingRequestIsCurrent",
  { defaultValue: () => Effect.succeed(true) },
) {}

type TextGenerationOp =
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

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
      backupText?: string,
    ) => Effect.Effect<A, TextGenerationError>,
    naming?: Pick<BranchNameGenerationInput, "message" | "responseTimeout">,
  ) {
    const textGenerator = yield* textGenerators
      .runner(selection.instanceId)
      .pipe(
        Effect.mapError(
          (cause) => new TextGenerationError({ operation, detail: cause.detail, cause }),
        ),
      );
    const rejected = selection;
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
    // A retry can see the same account as both a default and a configured instance.
    const tried = new Set<ProviderInstanceId>();
    const fallbackSettings = serverSettings.getSettings.pipe(
      Effect.map((settings) =>
        naming ? resolveProjectSettings(settings, projectId ?? null).settings : settings,
      ),
    );
    const canUse = (settings: Settings, id: ProviderInstanceId) => {
      if (!resolveProjectProviderInstanceEnabled(settings, projectId ?? null, id)) return false;
      // Keep the existing preflight. After an error, a discovered login alone is not a backup.
      if (tried.size === 0) return true;
      const instance = settings.providerInstances[id];
      const project = projectId ? settings.projectSettingsOverrides[projectId] : undefined;
      return (
        settings.defaultModelSelection?.instanceId === id ||
        project?.providerInstances?.[id]?.enabled === true ||
        instance?.enabled === true ||
        providerInstanceConfigEnabledFlag(instance?.config) === true ||
        (instance !== undefined && id !== defaultInstanceIdForDriver(instance.driver))
      );
    };
    const next = Effect.gen(function* () {
      const settings = yield* fallbackSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const eligible = (id: ProviderInstanceId, model: string, requireAdvertised = false) => {
        const provider = snapshots.find((p) => p.instanceId === id);
        const advertised = provider?.models.find((m) => m.slug === model);
        return (
          !tried.has(id) &&
          provider?.enabled === true &&
          provider.installed &&
          canUse(settings, id) &&
          provider.auth.status !== "unauthenticated" &&
          provider.status !== "error" &&
          isProviderAvailable(provider) &&
          isProviderTextGenerationCapable(provider) &&
          (!requireAdvertised || advertised !== undefined) &&
          advertised?.supportsTextGeneration !== false &&
          (operation !== "generateReviewGuide" || investigates(id)) &&
          !exhaustedUsageWindow(provider, now, model)
        );
      };
      // The Antigravity default may point at a different model.
      if (naming) {
        const model = "gemini-4-neon";
        const neon = fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (id, driver) => driver === "antigravity" && eligible(id, model, true),
        );
        if (neon) return { instanceId: neon.instanceId, model };
      }
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (id, _driver, model) =>
            (sameInstance
              ? id === rejected.instanceId && model !== rejected.model
              : id !== rejected.instanceId) && eligible(id, model),
          { defaultModelSelection: settings.defaultModelSelection },
        );
      return fallbackWhere(false) ?? fallbackWhere(true);
    });
    const skipPrimary = unusable || exhaustedUsageWindow(selected, now, selection.model);
    if (skipPrimary) {
      const fallback = yield* next;
      if (naming && !fallback)
        return yield* new TextGenerationError({
          operation,
          detail: "No naming provider is available.",
        });
      selection = fallback ?? selection;
    }
    if (cannotInvestigate && selection.instanceId === rejected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex, Claude or Grok Build as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && selection.instanceId === selected.instanceId) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    const attempt = (choice: ModelSelection, text?: string) =>
      resolveInstance(registry, operation, choice.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, choice, text)),
      );
    const runPrimary = installationGate.execute(selection.instanceId, attempt(selection));
    // An unknown id can belong to a local generator removed since the caller read settings.
    if (!naming || !selected) return yield* runPrimary;

    const primary = skipPrimary ? undefined : yield* Effect.result(runPrimary);
    if (primary?._tag === "Success") return primary.success;
    let firstFailure = primary?.failure;
    const failure = () =>
      firstFailure ??
      new TextGenerationError({
        operation,
        detail: "The selected naming provider is unavailable.",
      });
    const text = replaceComposerContextReferences(naming.message, () => " ")
      .trim()
      .replace(/^Ultrathink:\s*/i, "");
    if (!text || isAttachmentOnlyBootstrapPrompt(text)) return yield* failure();
    const isCurrent = yield* NamingRequestIsCurrent;
    const attemptBackup = (choice: ModelSelection) =>
      installationGate.execute(
        choice.instanceId,
        Effect.gen(function* () {
          // Both the request and access can change while waiting for a provider update.
          const settings = yield* fallbackSettings.pipe(Effect.mapError(failure));
          const current = yield* isCurrent;
          if (!current) return yield* failure();
          if (!canUse(settings, choice.instanceId)) return;
          return yield* Effect.result(attempt(choice, text));
        }),
      );
    const backups = Effect.gen(function* () {
      if (primary) tried.add(rejected.instanceId);
      for (let choice = primary ? yield* next : selection; choice; choice = yield* next) {
        const result = yield* attemptBackup(choice);
        tried.add(choice.instanceId);
        if (result?._tag === "Success") return result.success;
        firstFailure ??= result?.failure;
      }
      return yield* failure();
    });
    // The title worker owns its deadline. All branch retries share the remaining time.
    if (!naming.responseTimeout) return yield* backups;
    const remaining =
      Duration.toMillis(Duration.fromInputUnsafe(naming.responseTimeout)) -
      (DateTime.toEpochMillis(yield* DateTime.now) - now);
    if (remaining <= 0) return yield* failure();
    return yield* backups.pipe(
      Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(failure()) }),
    );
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
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection, backupText) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(
              service.generateBranchName(
                backupText
                  ? {
                      cwd: input.cwd,
                      message: backupText,
                      modelSelection,
                      naming: input.naming,
                      responseTimeout: input.responseTimeout,
                    }
                  : { ...input, modelSelection },
              ),
            ),
          ),
        input.naming?.mode === "custom" && input.naming.instructions.trim() ? undefined : input,
      ).pipe(Effect.raceFirst(admissionTimeout));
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
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection, backupText) =>
          Effect.gen(function* () {
            if (backupText)
              return yield* textGeneration.generateThreadTitle({
                cwd: input.cwd,
                message: backupText,
                modelSelection,
              });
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
        input.previousTitle === undefined && !input.instructions?.trim() ? input : undefined,
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
