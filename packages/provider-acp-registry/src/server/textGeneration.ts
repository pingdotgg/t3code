import { TextGenerationError } from "@t3tools/contracts/git";
import { getModelSelectionStringOptionValue, readCustomModelEntries } from "@t3tools/shared/model";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { acpChoiceId, flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";
import { sanitizeAcpStderrExcerpt } from "@t3tools/provider-acp/server/stderr";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  makeAcpRegistryManagementRuntime,
  type AcpRegistryConfigurationProbeInput,
} from "./probe.ts";

const TIMEOUT = "3 minutes";
const DEFAULT_ERROR_DETAIL = "The ACP text generation request failed.";
const AUTH_REQUIRED_CODE = -32000;
const AUTH_REQUIRED_DETAIL = "The ACP agent requires authentication.";
const isTextGenerationError = Schema.is(TextGenerationError);

function isAcpRequestError(cause: unknown): cause is EffectAcpErrors.AcpRequestError {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    cause._tag === "AcpRequestError" &&
    "code" in cause &&
    typeof cause.code === "number" &&
    "errorMessage" in cause &&
    typeof cause.errorMessage === "string"
  );
}

function acpRequestDataMessage(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  if (!("message" in data) || typeof data.message !== "string") return undefined;
  const trimmed = data.message.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function acpRequestErrorDetail(cause: unknown, environment: NodeJS.ProcessEnv): string {
  if (!isAcpRequestError(cause)) return DEFAULT_ERROR_DETAIL;
  // ACP reserves -32000 for auth_required; keep the agent's own auth text out of the error.
  if (cause.code === AUTH_REQUIRED_CODE) return AUTH_REQUIRED_DETAIL;
  const raw =
    acpRequestDataMessage(cause.data) ??
    (cause.errorMessage.trim().toLowerCase() !== "internal error"
      ? cause.errorMessage.trim()
      : undefined);
  if (raw === undefined || raw.length === 0) return DEFAULT_ERROR_DETAIL;
  const homeDirectory = environment.HOME ?? environment.USERPROFILE ?? "";
  const sanitized = sanitizeAcpStderrExcerpt(raw, homeDirectory, environment)
    .replace(/[\r\n]+/g, " ")
    .trim();
  return sanitized.length > 0 ? sanitized : DEFAULT_ERROR_DETAIL;
}

export const makeAcpRegistryTextGeneration = Effect.fn("AcpRegistryTextGeneration.make")(function* (
  input: Omit<AcpRegistryConfigurationProbeInput, "cwd">,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const run: TextGenerationOperations.Runner = Effect.fn("AcpRegistryTextGeneration.run")(
    function* (request) {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-text-" });
      const runtime = yield* makeAcpRegistryManagementRuntime({ ...input, cwd });
      // ACP replaces and clears messages by ID, so each message keeps its own text.
      const messages = yield* Ref.make(new Map<string, string>());
      const setMessage = (messageId: string, next: (text: string) => string) =>
        Ref.update(messages, (current) =>
          new Map(current).set(messageId, next(current.get(messageId) ?? "")),
        );
      yield* runtime.handleSessionUpdate(({ update }) => {
        if (update.sessionUpdate === "agent_message" && update.content !== undefined) {
          const text = (update.content ?? [])
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
          return setMessage(update.messageId, () => text);
        }
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
          return Effect.void;
        }
        const chunk = update.content.text;
        return setMessage(update.messageId ?? "", (text) => text + chunk);
      });
      // A hidden session must never act on the checkout.
      yield* runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
      );
      const started = yield* runtime.start();
      yield* Effect.addFinalizer(() =>
        runtime
          .deleteSession(started.sessionId)
          .pipe(Effect.interruptible, Effect.timeout("5 seconds"), Effect.ignore),
      );
      const model = request.modelSelection.model;
      // A picked provider decides who reads the prompt, so the prompt goes there or nowhere.
      const provider = getModelSelectionStringOptionValue(request.modelSelection, "provider");
      const providerOption = (yield* runtime.getConfigOptions).find(({ id }) => id === "provider");
      const providerChoice =
        provider !== undefined && providerOption?.type === "select"
          ? flattenSelectChoices(providerOption.options).find(
              (choice) => acpChoiceId(choice.value) === provider,
            )
          : undefined;
      const { operation } = request;
      const detail = `The agent cannot use the provider "${providerChoice?.name ?? provider}" with the model "${model}". Choose another provider or model for this text in Settings.`;
      const nameProvider = Effect.mapError((cause: EffectAcpErrors.AcpError) =>
        provider !== undefined && cause._tag === "AcpRequestError"
          ? new TextGenerationError({ operation, detail, cause })
          : cause,
      );
      if (provider !== undefined) {
        if (providerChoice === undefined) {
          return yield* new TextGenerationError({ operation, detail });
        }
        yield* runtime.setConfigOption("provider", providerChoice.value).pipe(nameProvider);
      }
      const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
      if (model.length > 0 && model !== "default" && modelOption?.currentValue !== model) {
        const modelState = started.sessionSetupResult.models;
        const isCustomModel = readCustomModelEntries(input.settings.customModels).some(
          (entry) => entry.slug === model,
        );
        if (modelOption !== undefined) {
          if (
            isCustomModel ||
            flattenSelectChoices(modelOption.options).some((choice) => choice.value === model)
          ) {
            yield* runtime
              .setConfigOption(modelOption.id, model, { allowUnlistedValue: isCustomModel })
              .pipe(nameProvider);
          }
        } else if (
          modelState != null &&
          modelState.currentModelId !== model &&
          (isCustomModel || modelState.availableModels.some((choice) => choice.modelId === model))
        ) {
          yield* runtime.setSessionModel(model).pipe(nameProvider);
        }
      }
      if (providerChoice !== undefined) {
        const live = yield* runtime.getConfigOptions;
        // An agent that stops reporting either one does not contradict the choice.
        const liveModel = findModelConfigOption(live)?.currentValue ?? model;
        const liveProvider =
          live.find(({ id }) => id === "provider")?.currentValue ?? providerChoice.value;
        if (
          liveProvider !== providerChoice.value ||
          (model.length > 0 && model !== "default" && model !== "auto" && liveModel !== model)
        ) {
          return yield* new TextGenerationError({ operation, detail });
        }
      }
      // Agent startup can take as long as the answer on a loaded machine; only the answer is timed.
      yield* runtime
        .prompt({ prompt: [{ type: "text", text: request.prompt }] })
        .pipe(TextGenerationOperations.timeoutResponse(request));
      const text = [...(yield* Ref.get(messages)).values()].join("").trim();
      if (text.length === 0) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "The ACP agent returned no text.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "ACP agent", text);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "The ACP agent did not answer in time.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: acpRequestErrorDetail(cause, input.environment),
                cause,
              }),
        ),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  );
  return TextGenerationOperations.fromRunner(
    "AcpRegistryTextGeneration",
    TextGenerationOperations.withoutInvestigation("ACP Registry", run),
    { timesResponse: true },
  ) satisfies ProviderTextGeneration;
});
