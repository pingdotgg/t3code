import { TextGenerationError } from "@t3tools/contracts/git";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { type AcpError, AcpRequestError } from "effect-acp/errors";

import {
  applyAntigravityAcpModelSelection,
  applyAntigravityThinkingLevel,
} from "../provider/acp/AntigravityAcpSupport.ts";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";
import {
  antigravityFailureContext,
  antigravityStreamedFailure,
  watchAntigravityPromptOutcome,
} from "../provider/acp/AntigravityTurnOutcome.ts";
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  isAntigravitySignInRequiredError,
} from "../provider/antigravityAuthSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

import { isAntigravityTextGenerationAvailable } from "../provider/acp/AntigravityConfig.ts";
export { isAntigravityTextGenerationAvailable };

const ANTIGRAVITY_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_CHARS = 128_000;
const isTextGenerationError = Schema.is(TextGenerationError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isNativeSessionId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const DISABLED_ACCOUNT_MESSAGE = /\bdisabled in this account\b/iu;
const HTTP_STATUS_PREFIX = /^(\d{3})(?: |$)/;
const KNOWN_FAILURE_CODES = new Set([
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
  "QUOTA_EXHAUSTED",
  "RATE_LIMIT_EXCEEDED",
  "VALIDATION_REQUIRED",
  "INVALID_MEDIA",
  "INVALID_THINKING_SIGNATURE",
  "INLINE_MEDIA_BUDGET_EXCEEDED",
  "STREAM_IDLE_TIMEOUT",
  "NETWORK_ERROR",
  "EMPTY_RESPONSE",
]);

function antigravityFailureDetail(failure: OrchestrationV2ProviderFailure): string {
  const context = antigravityFailureContext(failure);
  const code =
    failure.code !== null && KNOWN_FAILURE_CODES.has(failure.code) ? failure.code : undefined;
  const httpStatus =
    context?.httpStatus ??
    (failure.code !== null ? Number(failure.code.match(HTTP_STATUS_PREFIX)?.[1]) : NaN);
  const numericStatus =
    Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : undefined;
  if (context?.reason === "RATE_LIMIT_EXCEEDED") {
    return "Antigravity rate limit reached (HTTP 429). Try again shortly.";
  }
  if (context?.reason === "QUOTA_EXHAUSTED" || code === "QUOTA_EXHAUSTED") {
    return "You have reached your Antigravity quota for this period.";
  }
  if (failure.class === "usage_limit") {
    return "Antigravity rate limit reached (HTTP 429). Try again shortly.";
  }
  if (code === "UNAUTHENTICATED" || numericStatus === 401) {
    return "Antigravity rejected your credentials (HTTP 401 UNAUTHENTICATED). Sign in again or check your credentials in Settings.";
  }
  if (code === "VALIDATION_REQUIRED") {
    return "Google account verification is required for Antigravity (HTTP 403 VALIDATION_REQUIRED). Verify your Google account and try again.";
  }
  if (code === "PERMISSION_DENIED" || numericStatus === 403) {
    return DISABLED_ACCOUNT_MESSAGE.test(failure.message)
      ? "Antigravity is disabled for this account (HTTP 403 PERMISSION_DENIED)."
      : "Antigravity denied this request (HTTP 403 PERMISSION_DENIED).";
  }
  if (numericStatus === 402) {
    return "Your Antigravity account is out of credits (HTTP 402).";
  }
  if (code === "STREAM_IDLE_TIMEOUT") {
    return "Antigravity timed out waiting for a response from the server.";
  }
  if (code === "NETWORK_ERROR") {
    return "There was a network issue connecting to Antigravity.";
  }
  if (code !== undefined) {
    return `Antigravity failed the text generation request (${code}).`;
  }
  return numericStatus === undefined
    ? "Antigravity stopped text generation because of an error."
    : `Antigravity failed the text generation request (HTTP ${numericStatus}).`;
}

type AntigravityTextRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityTextGenerationOptions {
  readonly profileDirectory: string;
  readonly defaultModel?: Effect.Effect<string | undefined>;
  readonly models?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly makeRuntime: (
    cwd: string,
  ) => Effect.Effect<AntigravityTextRuntime, AcpError | ProviderSetupError, Scope.Scope>;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

export const makeAntigravityTextGeneration = Effect.fn("makeAntigravityTextGeneration")(function* (
  options: AntigravityTextGenerationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hasOnlyRuntimeDirectories = Effect.fn(
    "AntigravityTextGeneration.hasOnlyRuntimeDirectories",
  )(function* (cwd: string) {
    const root = yield* fs.realPath(cwd);
    // ACP creates these empty skill directories before the first prompt.
    const allowed = new Set([
      path.join(root, ".agents"),
      path.join(root, ".agents", "skills"),
      path.join(root, ".gemini"),
      path.join(root, ".gemini", "skills"),
    ]);
    const directories = [root];
    for (const directory of directories) {
      for (const name of yield* fs.readDirectory(directory)) {
        const entry = path.join(directory, name);
        if (
          !allowed.has(entry) ||
          (yield* fs.realPath(entry)) !== entry ||
          (yield* fs.stat(entry)).type !== "Directory"
        ) {
          return false;
        }
        directories.push(entry);
      }
    }
    return true;
  });

  const available = isAntigravityTextGenerationAvailable(options.profileDirectory).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const runAntigravityJson = Effect.fn("AntigravityTextGeneration.runJson")(
    function* <S extends Schema.Top>(input: TextGenerationOperations.Request<S>) {
      const { operation } = input;
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
      const helper = Effect.gen(function* () {
        if (!(yield* available)) {
          return yield* new TextGenerationError({
            operation,
            detail:
              "Antigravity text generation is unavailable for profiles with global hooks or MCP configuration. Select another system model.",
          });
        }

        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-" });
        let sessionId: string | undefined;
        yield* Effect.addFinalizer(() =>
          removeAntigravitySessionFiles({
            profileDirectory: options.profileDirectory,
            sessionId,
            cwd,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
        );

        const attempt = yield* Effect.gen(function* () {
          const runtime = yield* options.makeRuntime(cwd);
          yield* runtime.getEvents().pipe(
            Stream.runForEach((event) =>
              event._tag === "EventStreamBarrier"
                ? Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          const output = yield* Ref.make("");
          const rejected = yield* Deferred.make<never, TextGenerationError>();
          const reject = (detail: string) =>
            Deferred.fail(rejected, new TextGenerationError({ operation, detail })).pipe(
              Effect.asVoid,
            );
          const rejectToolRequest = () =>
            reject("Antigravity text generation requested a tool or user input.").pipe(
              Effect.andThen(
                Effect.fail(
                  new AcpRequestError({
                    code: -32601,
                    errorMessage: "Tools and user input are disabled for text generation.",
                  }),
                ),
              ),
            );

          yield* runtime.handleRequestPermission(() =>
            reject("Antigravity text generation requested a tool permission or user input.").pipe(
              Effect.as({ outcome: { outcome: "cancelled" as const } }),
            ),
          );
          yield* runtime.handleElicitation(() =>
            reject("Antigravity text generation requested user input.").pipe(
              Effect.as({ action: "decline" as const }),
            ),
          );
          yield* runtime.handleReadTextFile(rejectToolRequest);
          yield* runtime.handleWriteTextFile(rejectToolRequest);
          yield* runtime.handleCreateTerminal(rejectToolRequest);
          yield* runtime.handleTerminalOutput(rejectToolRequest);
          yield* runtime.handleTerminalWaitForExit(rejectToolRequest);
          yield* runtime.handleTerminalKill(rejectToolRequest);
          yield* runtime.handleTerminalRelease(rejectToolRequest);
          yield* runtime.handleUnknownExtRequest(rejectToolRequest);
          yield* runtime.handleSessionUpdate((notification) =>
            Effect.gen(function* () {
              const update = notification.update;
              if (
                update.sessionUpdate === "tool_call" ||
                update.sessionUpdate === "tool_call_update"
              ) {
                return yield* reject("Antigravity attempted tool work during text generation.");
              }
              if (
                notification.sessionId !== sessionId ||
                update.sessionUpdate !== "agent_message_chunk" ||
                update.content.type !== "text"
              ) {
                return;
              }
              const text = update.content.text;
              const exceeded = yield* Ref.modify(output, (current) =>
                current.length + text.length > MAX_OUTPUT_CHARS
                  ? [true, current]
                  : [false, current + text],
              );
              if (exceeded) {
                return yield* reject("Antigravity text generation exceeded the output limit.");
              }
            }),
          );

          return yield* Effect.gen(function* () {
            const started = yield* runtime.start();
            sessionId = started.sessionId;
            if (!isNativeSessionId(sessionId)) {
              return yield* new TextGenerationError({
                operation,
                detail: "Antigravity returned an invalid text helper session ID.",
              });
            }
            yield* runtime.setMode("default");
            const appliedModel = yield* applyAntigravityAcpModelSelection({
              runtime,
              model: input.modelSelection.model,
              defaultModel: yield* options.defaultModel ?? Effect.undefined,
              mapError: (cause) =>
                new TextGenerationError({
                  operation,
                  detail: "Could not select the Antigravity model for text generation.",
                  cause,
                }),
            });
            yield* applyAntigravityThinkingLevel({
              runtime,
              modelSelection: input.modelSelection,
              appliedModel,
              models: yield* options.models ?? Effect.succeed([]),
            });

            const checkOutcome = yield* watchAntigravityPromptOutcome(
              options.profileDirectory,
              sessionId,
            );
            const prompt = runtime.prompt({
              prompt: [
                {
                  type: "text",
                  text: [
                    "Use only the input below. Do not use tools, read or write files, run commands, or ask questions.",
                    "Return only the requested JSON object.",
                    "",
                    input.prompt,
                  ].join("\n"),
                },
              ],
            });
            const result = yield* prompt.pipe(
              Effect.onInterrupt(() =>
                runtime.cancel.pipe(Effect.timeoutOption(2_000), Effect.ignore),
              ),
              // Cold runtime startup and session-file cleanup can outlast the answer; only it is timed.
              TextGenerationOperations.timeoutResponse(input),
            );
            if (yield* Deferred.isDone(rejected)) {
              return yield* Deferred.await(rejected);
            }
            if (result.stopReason === "cancelled") {
              return yield* new TextGenerationError({
                operation,
                detail: "Antigravity text generation was cancelled.",
              });
            }
            const outcome = yield* checkOutcome(result);
            return {
              rawResult: (yield* Ref.get(output)).trim(),
              failure:
                outcome !== undefined && outcome !== "completed" && !("blankReply" in outcome)
                  ? outcome.failure
                  : undefined,
            };
          }).pipe(Effect.raceFirst(Deferred.await(rejected)));
        }).pipe(Effect.scoped);

        if (!(yield* hasOnlyRuntimeDirectories(cwd))) {
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity wrote files during text generation.",
          });
        }
        if (attempt.failure !== undefined) {
          let failure = attempt.failure;
          if (
            failure.code === null &&
            antigravityFailureContext(failure)?.httpStatus === undefined &&
            attempt.rawResult.length > 0
          ) {
            const streamed = antigravityStreamedFailure(attempt.rawResult, yield* DateTime.now);
            if (
              streamed !== undefined &&
              (streamed.code !== null ||
                streamed.class !== "provider_error" ||
                antigravityFailureContext(streamed)?.httpStatus !== undefined)
            ) {
              failure = streamed;
            }
          }
          return yield* new TextGenerationError({
            operation,
            detail: antigravityFailureDetail(failure),
            cause: failure,
          });
        }
        if (!attempt.rawResult) {
          return yield* new TextGenerationError({
            operation,
            detail: "Antigravity returned empty text generation output.",
          });
        }
        return yield* TextGenerationOperations.decodeJsonReply(
          input,
          "Antigravity",
          attempt.rawResult,
        ).pipe(
          Effect.catchTags({
            TextGenerationError: (error) =>
              DateTime.now.pipe(
                Effect.flatMap((now) => {
                  const streamedFailure = antigravityStreamedFailure(attempt.rawResult, now);
                  return Effect.fail(
                    streamedFailure === undefined
                      ? error
                      : new TextGenerationError({
                          operation,
                          detail: antigravityFailureDetail(streamedFailure),
                          cause: streamedFailure,
                        }),
                  );
                }),
              ),
          }),
        );
      }).pipe(
        Effect.scoped,
        Effect.timeoutOption(ANTIGRAVITY_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: "Antigravity text generation timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );

      return yield* options
        .withProcess(Scope.close(scope, Exit.void), helper)
        .pipe(Effect.provideService(Scope.Scope, scope));
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: input.operation,
                detail: isProviderSetupError(cause)
                  ? cause.detail
                  : isAntigravitySignInRequiredError(cause)
                    ? ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE
                    : "Antigravity text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      ),
  );

  return TextGenerationOperations.fromRunner(
    "AntigravityTextGeneration",
    TextGenerationOperations.withoutInvestigation("Antigravity", runAntigravityJson),
    { timesResponse: true },
  );
});
