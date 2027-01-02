import { TextGenerationError } from "@t3tools/contracts/git";
import { getModelSelectionStringOptionValue, readCustomModelEntries } from "@t3tools/shared/model";
import * as EffectAcpErrors from "effect-acp/errors";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { acpChoiceId, flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  makeAcpRegistryManagementRuntime,
  type AcpRegistryConfigurationProbeInput,
} from "./probe.ts";
import { ACP_QUOTA_EXCEEDED, requestErrorReason } from "./requestErrorReason.ts";

const TIMEOUT = "3 minutes";
const isTextGenerationError = Schema.is(TextGenerationError);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const AUTH_REQUIRED_CODE = -32000;
// A number counts only where it reads as a status, so "retry after 402 ms" does not match.
const PAYMENT_REQUIRED =
  /(?:^|\b(?:http(?:\/[\d.]+)?|status|code|error)\W{0,3})402\b|\b(?:payment required|balance exhausted|insufficient (?:balance|credits?|funds))\b/imu;
const USAGE_LIMIT = /\b(?:quota|usage limit)\b/iu;
const AUTH_REQUIRED =
  /(?:^|\b(?:http(?:\/[\d.]+)?|status|code|error)\W{0,3})401\b|\b(?:unauthori[sz]ed|authentication required|requires authentication)\b/imu;

// Agent text can hold credentials, so it only picks a fixed sentence and stays in the cause.
// ThreadTitleRegenerationService reads these sentences to skip retries a refusal cannot survive.
function failureDetail(error: { readonly _tag: string }): string {
  if (!isAcpRequestError(error)) return "The ACP text generation request failed.";
  const text = `${error.errorMessage.trim()}\n${requestErrorReason(error.data)}`;
  if (PAYMENT_REQUIRED.test(text)) {
    return "Payment required. Check the balance or billing of the ACP agent's account.";
  }
  if (error.code === ACP_QUOTA_EXCEEDED || USAGE_LIMIT.test(text)) {
    return "The ACP agent's account reached its usage limit.";
  }
  if (error.code === AUTH_REQUIRED_CODE || AUTH_REQUIRED.test(text)) {
    return "The ACP agent requires authentication.";
  }
  return "The ACP text generation request failed.";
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
                detail: failureDetail(cause),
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
