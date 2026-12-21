import { TextGenerationError } from "@t3tools/contracts";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { acpUnfinishedStopMessage } from "@t3tools/provider-acp/server/adapter";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";

import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  makeAcpRegistryManagementRuntime,
  type AcpRegistryConfigurationProbeInput,
} from "./probe.ts";

const TIMEOUT = "3 minutes";
const isTextGenerationError = Schema.is(TextGenerationError);

export const makeAcpRegistryTextGeneration = Effect.fn("AcpRegistryTextGeneration.make")(function* (
  input: Omit<AcpRegistryConfigurationProbeInput, "cwd">,
) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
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
            yield* runtime.setConfigOption(modelOption.id, model, {
              allowUnlistedValue: isCustomModel,
            });
          }
        } else if (
          modelState != null &&
          modelState.currentModelId !== model &&
          (isCustomModel || modelState.availableModels.some((choice) => choice.modelId === model))
        ) {
          yield* runtime.setSessionModel(model);
        }
      }
      // Agent startup can take as long as the answer on a loaded machine; only the answer is timed.
      const promptResult = yield* runtime
        .prompt({ prompt: [{ type: "text", text: request.prompt }] })
        .pipe(TextGenerationOperations.timeoutResponse(request));
      if (promptResult.stopReason !== "end_turn") {
        const detail =
          acpUnfinishedStopMessage(promptResult.stopReason) ??
          (promptResult.stopReason === "error"
            ? promptResult.error?.message?.trim() || "The ACP agent stopped with an error."
            : promptResult.stopReason === "cancelled"
              ? "The ACP agent cancelled the request."
              : `The ACP agent stopped unexpectedly (${promptResult.stopReason}).`);
        return yield* new TextGenerationError({
          operation: request.operation,
          detail,
        });
      }
      const text = [...(yield* Ref.get(messages)).values()].join("").trim();
      if (text.length === 0) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "The ACP agent returned no text.",
        });
      }
      if (request.plainText === true) {
        return text as typeof request.outputSchema.Type;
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
                detail: "The ACP text generation request failed.",
                cause,
              }),
        ),
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  );
  return TextGenerationOperations.fromRunner(
    "AcpRegistryTextGeneration",
    TextGenerationOperations.withoutInvestigation("ACP Registry", run),
    { timesResponse: true },
  ) satisfies ProviderTextGeneration;
});
