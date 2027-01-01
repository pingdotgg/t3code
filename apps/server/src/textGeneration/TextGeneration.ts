import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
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
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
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
  const currentUsageSources = yield* UsageLimitSources.Current;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
      backupInput?: { readonly message: string; readonly cwd: string },
    ) => Effect.Effect<A, TextGenerationError>,
    naming?: Pick<
      BranchNameGenerationInput,
      "resolveNamingBackup" | "cwd" | "message" | "responseTimeout" | "backupCwd"
    > & { readonly instructions?: string | undefined },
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
        (instance) => instance.instanceId === instanceId && instance.investigatesCheckout === true,
      );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const spentHub = Effect.fnUntraced(function* (
      provider: ServerProvider | undefined,
      model: string,
    ) {
      return UsageLimitSources.hubPoolExhausted(
        provider,
        yield* currentUsageSources,
        model,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
    });
    const lookup = naming?.resolveNamingBackup;
    if (naming && lookup) {
      naming = {
        ...naming,
        resolveNamingBackup: Effect.fnUntraced(function* (failure: TextGenerationError) {
          const target = yield* lookup(failure);
          if (!target) return undefined;
          const instance = yield* registry.getInstance(target.instanceId);
          if (!instance || (yield* spentHub(yield* instance.snapshot.getSnapshot, target.model)))
            return undefined;
          return target;
        }),
      };
    }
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
    const settingsForFallback = serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Could not read fallback model settings.",
            cause,
          }),
      ),
    );
    const eligible = (provider: ServerProvider | undefined, model: string, at: number) =>
      provider?.enabled === true &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      provider.status !== "error" &&
      isProviderAvailable(provider) &&
      isProviderTextGenerationCapable(provider) &&
      provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
        false &&
      !exhaustedUsageWindow(provider, at, model);

    const tryThreadModel = Effect.fnUntraced(function* (failure: TextGenerationError) {
      const text = replaceComposerContextReferences(naming?.message ?? "", () => " ")
        .trim()
        .replace(/^Ultrathink:\s*/i, "");
      if (
        !naming?.resolveNamingBackup ||
        !text ||
        isAttachmentOnlyBootstrapPrompt(text) ||
        naming.instructions?.trim()
      )
        return yield* failure;
      const resolveBackup = naming.resolveNamingBackup;
      const attempt = Effect.gen(function* () {
        // Wait outside the installation gate. Setup may change the provider or disable it.
        const cwd = naming.backupCwd ? yield* naming.backupCwd : naming.cwd;
        if (cwd === null) return yield* failure;
        const target = yield* resolveBackup(failure);
        // An explicit provider option can route a shared ACP model to another account.
        if (
          !target ||
          target.instanceId === selection.instanceId ||
          target.options?.some((option) => option.id === "provider")
        )
          return yield* failure;
        return yield* installationGate.execute(
          target.instanceId,
          Effect.gen(function* () {
            const settings = yield* settingsForFallback;
            if (
              !resolveProjectProviderInstanceEnabled(settings, projectId ?? null, target.instanceId)
            )
              return yield* failure;
            const instance = yield* registry.getInstance(target.instanceId);
            if (!instance) return yield* failure;
            const workspace = yield* instance.usageLimitKeyForCwd?.(cwd) ?? Effect.undefined;
            if (workspace && operation === "generateThreadTitle") return yield* failure;
            const provider = yield* instance.snapshot.getSnapshot;
            // The saved login's windows cannot speak for a checkout credential.
            const account = workspace
              ? { ...provider, usageLimits: workspace.usageLimits }
              : provider;
            if (!eligible(account, target.model, DateTime.toEpochMillis(yield* DateTime.now)))
              return yield* failure;
            // A provider update can outlast a title request or a usage window.
            const current = yield* resolveBackup(failure);
            if (
              current?.instanceId !== target.instanceId ||
              current.model !== target.model ||
              current.options?.some((option) => option.id === "provider")
            )
              return yield* failure;
            // The context window can change the wire model and its cost. Drop chat effort.
            const options = current.options?.filter((option) => option.id === "contextWindow");
            return yield* invoke(
              instance.textGeneration,
              {
                instanceId: current.instanceId,
                model: current.model,
                ...(options?.length ? { options } : {}),
              },
              { message: text, cwd },
            ).pipe(Effect.provideService(TextGenerationOperations.RequireExactModel, true));
          }),
        );
      }).pipe(Effect.mapError(() => failure));
      // The initial title worker already bounds the entire job. A branch has its own budget.
      if (!naming.responseTimeout) return yield* attempt;
      const remaining =
        Duration.toMillis(Duration.fromInputUnsafe(naming.responseTimeout)) -
        (DateTime.toEpochMillis(yield* DateTime.now) - now);
      if (remaining <= 0) return yield* failure;
      return yield* attempt.pipe(
        Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(failure) }),
      );
    });

    if (unusable || exhaustedUsageWindow(selected, now, selection.model)) {
      const settings = yield* settingsForFallback;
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
              eligible(provider, model, now)
            );
          },
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      selection = fallbackWhere(false) ?? fallbackWhere(true) ?? selection;
    }
    if (
      naming?.resolveNamingBackup &&
      (yield* spentHub(
        snapshots.find((provider) => provider.instanceId === selection.instanceId),
        selection.model,
      ))
    ) {
      return yield* tryThreadModel(
        new TextGenerationError({
          operation,
          detail: "The naming provider has reached its usage limit.",
        }),
      );
    }
    if (cannotInvestigate && selection.instanceId === rejectedId) {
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
    return yield* installationGate.execute(
      selection.instanceId,
      resolveInstance(registry, operation, selection.instanceId).pipe(
        Effect.flatMap((service) => invoke(service, selection)),
      ),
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
        (service, modelSelection, backupInput) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(
              service.generateBranchName(
                backupInput
                  ? {
                      ...backupInput,
                      modelSelection,
                      naming: input.naming,
                      responseTimeout: input.responseTimeout,
                    }
                  : { ...input, modelSelection },
              ),
            ),
          ),
        input.naming?.mode === "custom"
          ? { ...input, instructions: input.naming.instructions }
          : input,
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
        (textGeneration, modelSelection, backupInput) =>
          Effect.gen(function* () {
            // Fetched issue bodies and other threads’ history can be private to the primary.
            if (backupInput)
              return yield* textGeneration.generateThreadTitle({ ...backupInput, modelSelection });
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
        input,
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
