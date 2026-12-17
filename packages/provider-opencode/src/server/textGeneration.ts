import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProviderDriverKind,
  settingsSecretLiteral,
  TextGenerationError,
} from "@t3tools/contracts";
import { brokenVersionDetail } from "@t3tools/provider-core/server/compatibility";
import type { OpenCodeSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import * as BlindEvaluation from "./blindEvaluation.ts";

const GENERATION_TIMEOUT = "3 minutes";

const OpenCodeTextGenerationOperation = Schema.Literals([
  "generateCommitMessage",
  "generatePrContent",
  "generateBranchName",
  "generateThreadTitle",
  "generateReviewGuide",
  "generateKnowledgeCandidates",
  "generateConversationSummary",
  "generateModelEvaluation",
  "generateTranscriptionPostProcessing",
  "checkFactStanding",
  "curateProjectMemory",
]);

const openCodeTextGenerationErrorContext = {
  operation: OpenCodeTextGenerationOperation,
  cwd: Schema.String,
};

export class OpenCodeTextGenerationSessionRequestError extends Schema.TaggedError<OpenCodeTextGenerationSessionRequestError>()(
  "OpenCodeTextGenerationSessionRequestError",
  {
    ...openCodeTextGenerationErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode session creation request failed for ${this.operation} in ${this.cwd}.`;
  }
}

export class OpenCodeTextGenerationSessionPayloadError extends Schema.TaggedError<OpenCodeTextGenerationSessionPayloadError>()(
  "OpenCodeTextGenerationSessionPayloadError",
  openCodeTextGenerationErrorContext,
) {
  override get message(): string {
    return `OpenCode session.create returned no session payload for ${this.operation} in ${this.cwd}.`;
  }
}

const openCodePromptErrorContext = {
  ...openCodeTextGenerationErrorContext,
  sessionId: Schema.String,
  providerId: Schema.String,
  modelId: Schema.String,
};

export class OpenCodeTextGenerationPromptRequestError extends Schema.TaggedError<OpenCodeTextGenerationPromptRequestError>()(
  "OpenCodeTextGenerationPromptRequestError",
  {
    ...openCodePromptErrorContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `OpenCode prompt request failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}).`;
  }
}

export class OpenCodeTextGenerationPromptResponseError extends Schema.TaggedError<OpenCodeTextGenerationPromptResponseError>()(
  "OpenCodeTextGenerationPromptResponseError",
  {
    ...openCodePromptErrorContext,
    providerErrorName: Schema.optional(Schema.String),
    statusCode: Schema.optional(Schema.Int),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const providerError = this.providerErrorName ? ` ${this.providerErrorName}` : "";
    const status = this.statusCode === undefined ? "" : `, HTTP ${this.statusCode}`;
    return `OpenCode prompt${providerError} failed for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}${status}).`;
  }
}

function openCodePromptResponseErrorDetail(error: OpenCodeTextGenerationPromptResponseError) {
  if (
    error.providerErrorName === "ProviderAuthError" ||
    error.statusCode === 401 ||
    error.statusCode === 403
  ) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (error.statusCode === 429) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (error.providerErrorName === "ContextOverflowError") {
    return "The prompt is too long for the selected model's context window.";
  }
  if (error.providerErrorName === "MessageAbortedError") {
    return "OpenCode stopped the generation.";
  }
  if (error.statusCode !== undefined) {
    return `The model provider failed the request (HTTP ${error.statusCode}).`;
  }
  return "OpenCode could not generate the text.";
}

export class OpenCodeTextGenerationEmptyOutputError extends Schema.TaggedError<OpenCodeTextGenerationEmptyOutputError>()(
  "OpenCodeTextGenerationEmptyOutputError",
  {
    ...openCodePromptErrorContext,
    responsePartCount: NonNegativeInt,
    textPartCount: NonNegativeInt,
  },
) {
  override get message(): string {
    return `OpenCode returned empty output for ${this.operation} in ${this.cwd} using ${this.providerId}/${this.modelId} (session ${this.sessionId}, ${this.responsePartCount} response parts, ${this.textPartCount} text parts).`;
  }
}

interface OpenCodePromptFailure {
  readonly name?: string;
  readonly statusCode?: number;
}

interface OpenCodeTextPart {
  readonly type: "text";
  readonly text: string;
}

function getOpenCodePromptFailure(error: unknown): OpenCodePromptFailure | null {
  if (!error || typeof error !== "object") {
    return null;
  }

  const name =
    "name" in error && typeof error.name === "string" && error.name.trim().length > 0
      ? error.name.trim()
      : undefined;
  const data = "data" in error && error.data && typeof error.data === "object" ? error.data : {};
  const statusCode =
    "statusCode" in data && typeof data.statusCode === "number" && Number.isInteger(data.statusCode)
      ? data.statusCode
      : undefined;
  const hasMessage =
    "message" in data && typeof data.message === "string" && data.message.trim().length > 0;
  if (!name && statusCode === undefined && !hasMessage) {
    return null;
  }

  return {
    ...(name ? { name } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

function isOpenCodeTextPart(part: unknown): part is OpenCodeTextPart {
  return (
    part !== null &&
    typeof part === "object" &&
    "type" in part &&
    part.type === "text" &&
    "text" in part &&
    typeof part.text === "string"
  );
}

function getOpenCodeTextResponse(parts: ReadonlyArray<unknown> | undefined): string {
  return (parts ?? [])
    .filter(isOpenCodeTextPart)
    .map((part) => part.text)
    .join("")
    .trim();
}

export const makeOpenCodeTextGeneration = Effect.fn("makeOpenCodeTextGeneration")(function* (
  openCodeSettings: OpenCodeSettings,
  options: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly directory?: string;
  } = {},
) {
  const processEnvironment = options.environment ?? process.env;
  const processDirectory = options.directory ?? process.cwd();
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const serverOwner = yield* OpenCodeServerOwner.OpenCodeServerOwner;

  const runOpenCodeJson = Effect.fn("runOpenCodeJson")(function* <S extends Schema.Top>(
    input: TextGenerationOperations.Request<S>,
  ) {
    const blindEvaluation = input.operation === "generateModelEvaluation";
    // The standing check gets the evaluator's isolation, without its exact-model checks.
    const blind =
      blindEvaluation ||
      input.operation === "checkFactStanding" ||
      input.operation === "curateProjectMemory";
    const isolated = BlindEvaluation.runsIsolated(input.operation);
    if (isolated && input.operation !== "checkFactStanding") {
      yield* BlindEvaluation.validateBlindEvaluationSelection(
        input.modelSelection,
        input.operation,
      );
    }
    const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(input.modelSelection.model);
    if (!parsedModel) {
      return yield* new TextGenerationError({
        operation: input.operation,
        detail: "OpenCode model selection must use the 'provider/model' format.",
      });
    }

    const fileParts = yield* OpenCodeRuntime.toOpenCodeFileParts({
      attachments: input.attachments?.filter((attachment) => attachment.type === "image"),
      resolveAttachmentPath: host.resolveAttachmentPath,
      fileSystem,
    });

    const runAgainstServer = Effect.fn("runOpenCodeJson.runAgainstServer")(
      function* (
        server: Pick<
          OpenCodeRuntime.OpenCodeServerConnection,
          "url" | "serverPassword" | "version"
        >,
        directory: string = input.cwd,
      ) {
        // Text generation does not open a session, so the shared session check never sees it.
        const broken = brokenVersionDetail({
          name: "OpenCode",
          version: server.version,
          advisory: yield* host.compatibility(ProviderDriverKind.make("opencode"), server.version),
        });
        if (broken !== undefined) {
          return yield* new TextGenerationError({ operation: input.operation, detail: broken });
        }
        const client = yield* openCodeRuntime.createOpenCodeSdkClient({
          baseUrl: server.url,
          directory,
          ...(server.serverPassword !== undefined ? { serverPassword: server.serverPassword } : {}),
        });
        const session = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.create(
              {
                title: `T3 Code ${input.operation}`,
                permission: [
                  { permission: "*", pattern: "*", action: "deny" },
                  ...(!isolated
                    ? [{ permission: "read", pattern: "*", action: "allow" as const }]
                    : []),
                ],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationSessionRequestError({
              operation: input.operation,
              cwd: directory,
              cause,
            }),
        });
        if (!session.data) {
          return yield* new OpenCodeTextGenerationSessionPayloadError({
            operation: input.operation,
            cwd: directory,
          });
        }
        yield* Effect.addFinalizer(() =>
          OpenCodeRuntime.runOpenCodeSdk("session.delete", (signal) =>
            client.session.delete({ sessionID: session.data.id }, { signal }),
          ).pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: "Warn" })),
        );
        const selectedAgent = getModelSelectionStringOptionValue(input.modelSelection, "agent");
        const requestedVariant = OpenCodeRuntime.openCodeVariant(input.modelSelection);
        const selectedVariant = yield* OpenCodeRuntime.resolveOpenCodeVariant(
          client,
          parsedModel,
          requestedVariant,
        );
        if (blindEvaluation && selectedVariant !== requestedVariant) {
          return yield* new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode does not support the requested model variant for blind evaluation.",
          });
        }
        const promptContext = {
          operation: input.operation,
          cwd: directory,
          sessionId: session.data.id,
          providerId: parsedModel.providerID,
          modelId: parsedModel.modelID,
        };

        const result = yield* Effect.tryPromise({
          try: (signal) =>
            client.session.prompt(
              {
                sessionID: session.data.id,
                model: parsedModel,
                // A custom agent brings its own prompt.
                ...(selectedAgent && !blind ? { agent: selectedAgent } : {}),
                ...(selectedVariant ? { variant: selectedVariant } : {}),
                parts: [{ type: "text", text: input.prompt }, ...fileParts],
              },
              { signal },
            ),
          catch: (cause) =>
            new OpenCodeTextGenerationPromptRequestError({
              ...promptContext,
              cause,
            }),
        }).pipe(
          // Disconnecting the HTTP request does not stop work in a shared or external server.
          Effect.onInterrupt(() =>
            OpenCodeRuntime.runOpenCodeSdk("session.abort", (signal) =>
              client.session.abort({ sessionID: session.data.id }, { signal }),
            ).pipe(
              Effect.interruptible,
              Effect.timeout("10 seconds"),
              Effect.catch(() =>
                Effect.logWarning(
                  "Failed to stop cancelled OpenCode text generation.",
                  promptContext,
                ),
              ),
              Effect.asVoid,
            ),
          ),
        );
        const promptError = result.data?.info?.error;
        const promptFailure = getOpenCodePromptFailure(promptError);
        if (promptFailure) {
          return yield* new OpenCodeTextGenerationPromptResponseError({
            ...promptContext,
            ...(promptFailure.name ? { providerErrorName: promptFailure.name } : {}),
            ...(promptFailure.statusCode !== undefined
              ? { statusCode: promptFailure.statusCode }
              : {}),
            cause: promptError,
          });
        }
        const responseInfo = result.data?.info;
        if (
          blindEvaluation &&
          (responseInfo?.providerID !== parsedModel.providerID ||
            responseInfo.modelID !== parsedModel.modelID ||
            (requestedVariant !== undefined && responseInfo.variant !== requestedVariant))
        ) {
          return yield* new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode executed blind evaluation with a different model or variant.",
          });
        }
        const responseParts = result.data?.parts ?? [];
        if (blind && BlindEvaluation.hasBlindEvaluationPartActivity(responseParts)) {
          return yield* new TextGenerationError({
            operation: input.operation,
            detail: "OpenCode reported tool activity during blind evaluation.",
          });
        }
        const rawText = getOpenCodeTextResponse(responseParts);
        if (rawText.length === 0) {
          return yield* new OpenCodeTextGenerationEmptyOutputError({
            ...promptContext,
            responsePartCount: responseParts.length,
            textPartCount: responseParts.filter(isOpenCodeTextPart).length,
          });
        }
        return rawText;
      },
      Effect.scoped,
      Effect.catchTags({
        OpenCodeTextGenerationSessionRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationSessionPayloadError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.create returned no session payload.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptRequestError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode session.prompt request failed.",
              cause,
            }),
          ),
        OpenCodeTextGenerationPromptResponseError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: openCodePromptResponseErrorDetail(cause),
              cause,
            }),
          ),
        OpenCodeTextGenerationEmptyOutputError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: cause.operation,
              detail: "OpenCode returned empty output.",
              kind: "empty",
              cause,
            }),
          ),
      }),
    );

    const isolatedOutput = Effect.gen(function* () {
      const { environment, directory } = yield* BlindEvaluation.makeIsolatedGenerationEnvironment({
        generation: "v1",
        operation: input.operation,
        directory: processDirectory,
        environment: processEnvironment,
      });
      const server = yield* openCodeRuntime.startOpenCodeServerProcess({
        binaryPath: openCodeSettings.binaryPath,
        directory,
        environment,
      });
      return yield* runAgainstServer(server, directory);
    }).pipe(Effect.scoped);
    const serverOutput = isolated
      ? isolatedOutput
      : openCodeSettings.serverUrl.length > 0
        ? openCodeRuntime
            .connectToOpenCodeServer({
              binaryPath: openCodeSettings.binaryPath,
              directory: input.cwd,
              serverUrl: openCodeSettings.serverUrl,
              ...(settingsSecretLiteral(openCodeSettings.serverPassword)
                ? { serverPassword: settingsSecretLiteral(openCodeSettings.serverPassword) }
                : {}),
            })
            .pipe(Effect.flatMap(runAgainstServer), Effect.scoped)
        : serverOwner.withServer(runAgainstServer);
    const rawOutput = yield* serverOutput.pipe(
      Effect.timeoutOrElse({
        duration: GENERATION_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "OpenCode did not finish generating in time.",
            }),
          ),
      }),
      Effect.catchTags({
        OpenCodeRuntimeError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
              cause,
            }),
          ),
      }),
    );

    return yield* TextGenerationOperations.decodeJsonReply(input, "OpenCode", rawOutput);
  });

  const ownsServer = openCodeSettings.serverUrl.trim().length === 0;
  return TextGenerationOperations.fromRunner("OpenCodeTextGeneration", runOpenCodeJson, {
    supportsInvestigation: false,
    supportsBlindEvaluation: ownsServer,
    supportsConversationSummary: ownsServer,
  });
});
