import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { sleepAwake } from "@t3tools/shared/AwakeTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { pinnedSystemInstructionsKey } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySessionMeta,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityAcpRuntimeInput,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityPendingReply,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import {
  type AntigravitySessionLogWatcher,
  makeAntigravitySessionLogWatcher,
} from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  ANTIGRAVITY_SILENT_COMMAND_HOLD_MS,
  antigravityApprovalOptions,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityDaemonCommandUpdate,
  isAntigravityScheduleToolUpdate,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import {
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  isAntigravitySignInRequiredError,
} from "../../provider/antigravityAuthSupport.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

/**
 * Maximum awake time an Antigravity prompt may wait with no stream progress before
 * aborting the stalled model request and retrying once within the same turn (well under
 * the ~55-minute backend 502 cutoff; AB#7688).
 */
export const ANTIGRAVITY_PROMPT_STALL_TIMEOUT = Duration.minutes(10);
const ANTIGRAVITY_PROMPT_STALL_MAX_RETRIES = 1;
// Session log readers kept per adapter: each keeps its session's last seen step and drift reports.
const MAX_SESSION_LOG_WATCHERS = 64;
export const ANTIGRAVITY_PROMPT_STALL_FAILURE_CODE = "model_request_stalled";

const ANTIGRAVITY_STALL_RETRY_PROMPT_TEXT =
  "Continue from where you left off. The previous model request stalled and was aborted.";

/**
 * Marks a prompt whose session log shows a finished answer but which never returned.
 * Antigravity can hold `session/prompt` open after its final reply and ignore
 * `session/cancel`, so the answered turn completes, its process is stopped and the next
 * turn starts a new one.
 */
const ANTIGRAVITY_STALLED_AFTER_ANSWER_META_KEY = "t3/antigravityStalledAfterAnswer";

function isAntigravityStalledAfterAnswer(result: EffectAcpSchema.PromptResponse): boolean {
  return result._meta?.[ANTIGRAVITY_STALLED_AFTER_ANSWER_META_KEY] === true;
}

interface AntigravityPromptStallCause {
  readonly _tag: "AntigravityPromptStallCause";
  readonly idleTimeoutMs: number;
  readonly attempts: number;
  readonly partialUsage?: EffectAcpSchema.Usage | undefined;
}

function isAntigravityPromptStallCause(value: unknown): value is AntigravityPromptStallCause {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly _tag?: unknown })._tag === "AntigravityPromptStallCause"
  );
}

function extractAntigravityPromptStallCause(
  cause: unknown,
): AntigravityPromptStallCause | undefined {
  if (isAntigravityPromptStallCause(cause)) return cause;
  if (typeof cause === "object" && cause !== null && "cause" in cause) {
    const inner = (cause as { readonly cause?: unknown }).cause;
    if (isAntigravityPromptStallCause(inner)) return inner;
  }
  return undefined;
}

function formatAntigravityStallDuration(idleTimeoutMs: number): string {
  if (idleTimeoutMs >= 60_000 && idleTimeoutMs % 60_000 === 0) {
    const minutes = idleTimeoutMs / 60_000;
    return minutes === 1 ? "1 minute" : minutes + " minutes";
  }
  if (idleTimeoutMs >= 1_000 && idleTimeoutMs % 1_000 === 0) {
    const seconds = idleTimeoutMs / 1_000;
    return seconds === 1 ? "1 second" : seconds + " seconds";
  }
  return idleTimeoutMs + " ms";
}

function antigravityPromptStallMessage(stall: AntigravityPromptStallCause): string {
  const duration = formatAntigravityStallDuration(stall.idleTimeoutMs);
  return stall.attempts > 1
    ? "Antigravity model request stalled with no stream progress for " +
        duration +
        " (aborted and retried once)."
    : "Antigravity model request stalled with no stream progress for " + duration + ".";
}

function makeAntigravityPromptStallError(
  stall: AntigravityPromptStallCause,
): EffectAcpErrors.AcpTransportError {
  return new EffectAcpErrors.AcpTransportError({
    operation: "call-rpc",
    method: "session/prompt",
    detail: antigravityPromptStallMessage(stall),
    cause: stall,
  });
}

function sumOptionalTokens(
  first: number | null | undefined,
  second: number | null | undefined,
): number | undefined {
  if (first == null && second == null) return undefined;
  return (first ?? 0) + (second ?? 0);
}

function mergeAcpUsage(
  first: EffectAcpSchema.Usage | null | undefined,
  second: EffectAcpSchema.Usage | null | undefined,
): EffectAcpSchema.Usage | undefined {
  if (first == null) return second ?? undefined;
  if (second == null) return first;
  const cachedReadTokens = sumOptionalTokens(first.cachedReadTokens, second.cachedReadTokens);
  const cachedWriteTokens = sumOptionalTokens(first.cachedWriteTokens, second.cachedWriteTokens);
  const thoughtTokens = sumOptionalTokens(first.thoughtTokens, second.thoughtTokens);
  return {
    inputTokens: first.inputTokens + second.inputTokens,
    outputTokens: first.outputTokens + second.outputTokens,
    totalTokens: first.totalTokens + second.totalTokens,
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
  };
}

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & { readonly processEnvironment?: NodeJS.ProcessEnv };

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  /** Override the idle-progress stall limit (defaults to `ANTIGRAVITY_PROMPT_STALL_TIMEOUT`). */
  readonly promptIdleTimeout?: Duration.Input;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

export const ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS = {
  key: pinnedSystemInstructionsKey({ harness: "Antigravity" }),
  text: PULL_REQUEST_LINKING_INSTRUCTIONS,
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly analytics?: AnalyticsService.AnalyticsService["Service"] | undefined;
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { profileDirectory } = options;
  const idleTimeout = options.promptIdleTimeout ?? ANTIGRAVITY_PROMPT_STALL_TIMEOUT;
  const idleTimeoutMs = Math.max(1, Duration.toMillis(Duration.fromInputUnsafe(idleTimeout)));
  const sessionLogs = new Map<string, AntigravitySessionLogWatcher>();
  const sessionLog = (directory: string, sessionId: string) => {
    let watcher = sessionLogs.get(sessionId);
    if (watcher === undefined) {
      watcher = makeAntigravitySessionLogWatcher(directory, sessionId, {
        onProtocolDrift: (reason) =>
          options.analytics === undefined
            ? Effect.void
            : options.analytics
                .record("provider.protocol_drift", {
                  provider: "antigravity",
                  surface: "schedule_step",
                  reason,
                })
                .pipe(Effect.ignoreCause),
      });
    }
    sessionLogs.delete(sessionId);
    sessionLogs.set(sessionId, watcher);
    for (const oldest of sessionLogs.keys()) {
      if (sessionLogs.size <= MAX_SESSION_LOG_WATCHERS) break;
      sessionLogs.delete(oldest);
    }
    return watcher;
  };
  const antigravityClientFileRoots = (cwd: string | null) =>
    cwd === null ? [options.host.paths.attachmentsDir] : [cwd, options.host.paths.attachmentsDir];
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      let stallAborting: AntigravityPromptStallCause | undefined;
      // Set when this process is stopped after its answer; its exit and late calls belong to no turn.
      let retiredAfterAnswer = false;
      // The runtime fills in the prompt's session itself, so the log to check follows activation.
      let activeSessionId: string | undefined;
      const rememberSession = <E>(
        activation: Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E>,
      ) =>
        activation.pipe(
          Effect.tap((started) =>
            Effect.sync(() => {
              activeSessionId = started.sessionId;
            }),
          ),
        );
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            ...(input.onTermination === undefined
              ? {}
              : {
                  onTermination: (error) =>
                    retiredAfterAnswer
                      ? Effect.void
                      : input.onTermination!(
                          stallAborting === undefined
                            ? error
                            : makeAntigravityPromptStallError(stallAborting),
                        ),
                }),
            clientFileReads: true,
            sessionSystemPromptAppend:
              input.pinnedSystemInstructions ?? PULL_REQUEST_LINKING_INSTRUCTIONS,
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      let progressEpoch = 0;
      let attemptMadeProgress = false;
      let lastProgressAtMs: number | undefined;
      let pendingUserInputCount = 0;
      let userCancelled = false;
      const activeForegroundTools = new Set<string>();
      // Kept across prompts on this runtime: daemons and schedules outlive a single prompt, so a
      // later untitled `in_progress` update on another turn must still recognize them.
      const nonBlockingToolCallIds = new Set<string>();
      const trackForegroundToolUpdate = (
        notification: EffectAcpSchema.SessionNotification | undefined,
      ) => {
        if (notification === undefined) return;
        const update = notification.update;
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
          return;
        }
        const { toolCallId, status } = update;
        if (isAntigravityScheduleToolUpdate(update) || isAntigravityDaemonCommandUpdate(update)) {
          nonBlockingToolCallIds.add(toolCallId);
          activeForegroundTools.delete(toolCallId);
        }
        if (status === "completed" || status === "failed") {
          activeForegroundTools.delete(toolCallId);
          nonBlockingToolCallIds.delete(toolCallId);
          return;
        }
        if (nonBlockingToolCallIds.has(toolCallId) || reads.isSettled(toolCallId)) {
          activeForegroundTools.delete(toolCallId);
          return;
        }
        if (
          status === "pending" ||
          status === "in_progress" ||
          (update.sessionUpdate === "tool_call" && status == null)
        ) {
          activeForegroundTools.add(toolCallId);
        }
      };
      let progressChanged = yield* Deferred.make<void>();
      const signalProgress = Effect.fn("AntigravityAdapterV2.signalProgress")(function* (
        countsAsAttemptProgress: boolean,
      ) {
        progressEpoch += 1;
        if (countsAsAttemptProgress) {
          attemptMadeProgress = true;
          lastProgressAtMs = yield* Clock.currentTimeMillis;
        }
        const previous = progressChanged;
        progressChanged = yield* Deferred.make<void>();
        yield* Deferred.succeed(previous, undefined).pipe(Effect.ignore);
      });
      const withUserInputPaused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            pendingUserInputCount += 1;
          }).pipe(Effect.andThen(signalProgress(false))),
          () => effect,
          () =>
            Effect.sync(() => {
              pendingUserInputCount = Math.max(0, pendingUserInputCount - 1);
            }).pipe(Effect.andThen(signalProgress(false))),
        );
      const silentFor = (gate: Deferred.Deferred<void>, duration: Duration.Input) =>
        Effect.raceFirst(
          Deferred.await(gate).pipe(Effect.as(false)),
          sleepAwake(duration).pipe(Effect.as(true)),
        );
      // Antigravity may report no tool call for a T3 MCP call. One holds the turn while it runs,
      // and its end starts the idle timeout again.
      const mcpCallHoldMs = input.mcpCallActivity.pipe(
        Effect.map(({ open, quietForMs }) =>
          open ? idleTimeoutMs : idleTimeoutMs - (quietForMs ?? idleTimeoutMs),
        ),
      );
      // Active foreground tools, T3 MCP calls and approvals pause the stall watchdog; a native
      // `schedule` timer or cron is governed strictly by its bounded deadline plus one idle timeout.
      const waitForIdleStall = Effect.fn("AntigravityAdapterV2.waitForIdleStall")(function* (
        pendingTimer: Effect.Effect<number | undefined> | undefined,
      ) {
        while (true) {
          const gate = progressChanged;
          if (pendingUserInputCount > 0 || activeForegroundTools.size > 0) {
            yield* Deferred.await(gate);
            continue;
          }
          const epoch = progressEpoch;
          let silent = yield* silentFor(gate, idleTimeout);
          while (silent) {
            const callHoldMs = yield* mcpCallHoldMs;
            if (callHoldMs > 0) {
              yield* Effect.logInfo("orchestration-v2.antigravity-prompt-waiting-on-mcp-call", {
                remainingMs: callHoldMs,
              });
              silent = yield* silentFor(gate, Duration.millis(callHoldMs));
              continue;
            }
            const deadline = pendingTimer === undefined ? undefined : yield* pendingTimer;
            if (deadline === undefined) break;
            const remainingMs = deadline + idleTimeoutMs - (yield* Clock.currentTimeMillis);
            if (remainingMs <= 0) break;
            yield* Effect.logInfo("orchestration-v2.antigravity-prompt-waiting-on-timer", {
              remainingMs,
            });
            silent = yield* silentFor(gate, Duration.millis(remainingMs));
          }
          if (
            silent &&
            progressEpoch === epoch &&
            pendingUserInputCount === 0 &&
            activeForegroundTools.size === 0
          ) {
            return;
          }
        }
      });
      return {
        ...runtime,
        handleRequestPermission: (handler) =>
          runtime.handleRequestPermission((request, context) =>
            withUserInputPaused(handler(request, context)),
          ),
        handleElicitation: (handler) =>
          runtime.handleElicitation((request, context) =>
            withUserInputPaused(handler(request, context)),
          ),
        handleMcpConnect: (handler) =>
          runtime.handleMcpConnect((request, context) =>
            signalProgress(true).pipe(
              Effect.andThen(handler(request, context)),
              Effect.ensuring(signalProgress(true)),
            ),
          ),
        handleMcpMessage: (handler) =>
          runtime.handleMcpMessage((request, context) =>
            signalProgress(true).pipe(
              Effect.andThen(handler(request, context)),
              Effect.ensuring(signalProgress(true)),
            ),
          ),
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            signalProgress(true).pipe(
              Effect.andThen(handler(request, context)),
              Effect.onExit((exit) => {
                const attempted = reads.attempted(request.path, Exit.isSuccess(exit));
                if (attempted !== undefined) {
                  activeForegroundTools.delete(attempted.toolCallId);
                }
                const served = attempted?.served === true ? attempted : undefined;
                const repair =
                  retiredAfterAnswer || served === undefined || projectUpdate === undefined
                    ? Effect.void
                    : updates
                        .withPermit(
                          projectUpdate({
                            sessionId: served.sessionId,
                            update: {
                              sessionUpdate: "tool_call_update",
                              toolCallId: served.toolCallId,
                              status: "completed",
                            },
                          }),
                        )
                        .pipe(Effect.ignore);
                return repair.pipe(Effect.andThen(signalProgress(true)));
              }),
            ),
          ),
        cancel: Effect.suspend(() => {
          // The stopped process cannot answer a cancel; the turn already completed.
          if (retiredAfterAnswer) return Effect.void;
          userCancelled = true;
          return runtime.cancel;
        }),
        prompt: Effect.fn("AntigravityAdapterV2.prompt")(function* (payload, promptOptions) {
          if (retiredAfterAnswer) {
            return yield* new EffectAcpErrors.AcpTransportError({
              operation: "call-rpc",
              method: "session/prompt",
              detail:
                "Antigravity runtime was retired after completing its previous answer and must be restarted.",
              cause: undefined,
            });
          }
          userCancelled = false;
          stallAborting = undefined;
          let accumulatedUsage: EffectAcpSchema.Usage | undefined;
          let priorAttemptMadeProgress = false;
          for (let attempt = 0; attempt <= ANTIGRAVITY_PROMPT_STALL_MAX_RETRIES; attempt += 1) {
            reads.reset();
            activeForegroundTools.clear();
            attemptMadeProgress = false;
            lastProgressAtMs = undefined;
            progressChanged = yield* Deferred.make<void>();
            const attemptPayload =
              attempt === 0 || !priorAttemptMadeProgress
                ? payload
                : {
                    ...payload,
                    prompt: [{ type: "text" as const, text: ANTIGRAVITY_STALL_RETRY_PROMPT_TEXT }],
                  };
            const promptLog =
              profileDirectory === undefined || activeSessionId === undefined
                ? undefined
                : yield* sessionLog(profileDirectory, activeSessionId).markPrompt();
            const promptFiber = yield* runtime
              .prompt(attemptPayload, attempt === 0 ? promptOptions : undefined)
              .pipe(Effect.forkIn(scope));
            let answeredAtStall = false;
            // The log read below is async; anything that arrives during it resumes the wait.
            while (true) {
              const watchdogFiber = yield* waitForIdleStall(
                promptLog === undefined
                  ? undefined
                  : Effect.suspend(() => promptLog.pendingTimer(lastProgressAtMs)),
              ).pipe(Effect.forkIn(scope));
              const outcome = yield* Effect.raceFirst(
                Fiber.await(promptFiber).pipe(
                  Effect.map((exit) => ({ _tag: "prompt" as const, exit })),
                ),
                Fiber.await(watchdogFiber).pipe(Effect.as({ _tag: "stalled" as const })),
              ).pipe(
                Effect.onInterrupt(() =>
                  Fiber.interrupt(watchdogFiber).pipe(
                    Effect.ignore,
                    Effect.andThen(Fiber.interrupt(promptFiber).pipe(Effect.ignore)),
                  ),
                ),
              );
              if (outcome._tag === "prompt") {
                yield* Fiber.interrupt(watchdogFiber).pipe(Effect.ignore);
                if (Exit.isFailure(outcome.exit)) {
                  return yield* Effect.failCause(outcome.exit.cause);
                }
                accumulatedUsage = mergeAcpUsage(accumulatedUsage, outcome.exit.value.usage);
                return {
                  ...outcome.exit.value,
                  ...(accumulatedUsage === undefined ? {} : { usage: accumulatedUsage }),
                };
              }
              const stallEpoch = progressEpoch;
              answeredAtStall = promptLog !== undefined && (yield* promptLog.answered);
              if (userCancelled) {
                const promptExit = yield* Fiber.await(promptFiber);
                if (Exit.isFailure(promptExit)) {
                  return yield* Effect.failCause(promptExit.cause);
                }
                accumulatedUsage = mergeAcpUsage(accumulatedUsage, promptExit.value.usage);
                return {
                  ...promptExit.value,
                  ...(accumulatedUsage === undefined ? {} : { usage: accumulatedUsage }),
                };
              }
              const callHoldMs = yield* mcpCallHoldMs;
              const stillSilent =
                progressEpoch === stallEpoch &&
                pendingUserInputCount === 0 &&
                activeForegroundTools.size === 0 &&
                callHoldMs <= 0 &&
                promptFiber.pollUnsafe() === undefined;
              if (stillSilent) break;
            }
            if (answeredAtStall) {
              // Cancelling would wait on an agent that ignores it and fail the answered turn.
              retiredAfterAnswer = true;
              yield* Effect.logWarning("orchestration-v2.antigravity-prompt-stalled-after-answer", {
                idleTimeoutMs,
                attempt: attempt + 1,
              });
              // Stopping the process ends the open prompt and the agent's leftover work.
              yield* Scope.close(scope, Exit.void);
              // The answered attempt's usage never arrived, so none is reported as complete.
              return {
                stopReason: "end_turn" as const,
                _meta: { [ANTIGRAVITY_STALLED_AFTER_ANSWER_META_KEY]: true },
              };
            }
            priorAttemptMadeProgress = priorAttemptMadeProgress || attemptMadeProgress;
            const stallAttempt: AntigravityPromptStallCause = {
              _tag: "AntigravityPromptStallCause",
              idleTimeoutMs,
              attempts: attempt + 1,
              ...(accumulatedUsage === undefined ? {} : { partialUsage: accumulatedUsage }),
            };
            stallAborting = stallAttempt;
            const cancelExit = yield* Effect.exit(runtime.cancel);
            const promptExit = yield* Fiber.await(promptFiber);
            stallAborting = undefined;
            if (Exit.isSuccess(promptExit)) {
              accumulatedUsage = mergeAcpUsage(accumulatedUsage, promptExit.value.usage);
              if (promptExit.value.stopReason !== "cancelled") {
                return {
                  ...promptExit.value,
                  ...(accumulatedUsage === undefined ? {} : { usage: accumulatedUsage }),
                };
              }
            }
            if (userCancelled) {
              return {
                stopReason: "cancelled" as const,
                ...(accumulatedUsage === undefined ? {} : { usage: accumulatedUsage }),
              };
            }
            if (attempt < ANTIGRAVITY_PROMPT_STALL_MAX_RETRIES && Exit.isSuccess(cancelExit)) {
              yield* Effect.logWarning("orchestration-v2.antigravity-prompt-stalled-retrying", {
                idleTimeoutMs,
                attempt: attempt + 1,
                priorAttemptMadeProgress,
              });
              continue;
            }
            return yield* makeAntigravityPromptStallError({
              _tag: "AntigravityPromptStallCause",
              idleTimeoutMs,
              attempts: attempt + 1,
              ...(accumulatedUsage === undefined ? {} : { partialUsage: accumulatedUsage }),
            });
          }
          return yield* makeAntigravityPromptStallError({
            _tag: "AntigravityPromptStallCause",
            idleTimeoutMs,
            attempts: ANTIGRAVITY_PROMPT_STALL_MAX_RETRIES + 1,
            ...(accumulatedUsage === undefined ? {} : { partialUsage: accumulatedUsage }),
          });
        }),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            if (retiredAfterAnswer) return Effect.void;
            const update = plans(reads.repair(notification));
            trackForegroundToolUpdate(update);
            return signalProgress(true).pipe(
              Effect.andThen(
                update === undefined ? Effect.void : updates.withPermit(handler(update)),
              ),
            );
          });
        },
        start: () =>
          rememberSession(runtime.start()).pipe(
            Effect.tap(
              (started) =>
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void,
            ),
          ),
        loadSession: (sessionId, activation) =>
          rememberSession(runtime.loadSession(sessionId, activation)),
        resumeSession: (sessionId, activation) =>
          rememberSession(runtime.resumeSession(sessionId, activation)),
        forkSession: (sessionId, activation) =>
          rememberSession(runtime.forkSession(sessionId, activation)),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    sessionSystemPrompt: {
      current: ANTIGRAVITY_PINNED_SYSTEM_INSTRUCTIONS,
      appliesTo: antigravityAppendsSystemPrompt,
      activationSessionMeta: (text) => (initializeResult) =>
        antigravitySessionMeta(initializeResult, text),
    },
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    postSettleCommandHold: {
      timeout: Duration.millis(ANTIGRAVITY_SILENT_COMMAND_HOLD_MS),
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          allowedRoots: antigravityClientFileRoots(cwd),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    signInRequiredMessage: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    // 1.4.5 returns the root trajectory's Gemini usageMetadata delta; 1.4.1 returns none.
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    promptFailure: (cause) => {
      const stall = extractAntigravityPromptStallCause(cause);
      if (stall === undefined) return undefined;
      return makeProviderFailure({
        class: "transport_error",
        code: ANTIGRAVITY_PROMPT_STALL_FAILURE_CODE,
        message: antigravityPromptStallMessage(stall),
        retryable: true,
      });
    },
    extractPromptFailureUsage: (cause) => extractAntigravityPromptStallCause(cause)?.partialUsage,
    restartRuntimeAfterPromptError: (cause) =>
      extractAntigravityPromptStallCause(cause) !== undefined,
    restartRuntimeAfterPromptResult: isAntigravityStalledAfterAnswer,
    ...(profileDirectory === undefined
      ? {}
      : {
          watchPromptOutcome: Effect.fn("AntigravityAdapterV2.watchPromptOutcome")(function* (
            sessionId: string,
            model: string,
          ) {
            // The refused quota follows the model the default resolves to.
            const resolved =
              model === ANTIGRAVITY_DEFAULT_MODEL ? yield* options.defaultModel : undefined;
            const log = yield* sessionLog(profileDirectory, sessionId).markPrompt();
            return (
              result: EffectAcpSchema.PromptResponse,
              outcomeOptions?: { readonly retired?: boolean },
            ) => log.outcome(result, resolved ?? model, outcomeOptions);
          }),
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
            }),
          readSubagentTranscript: ({
            sessionId,
            nativeTaskId,
            childSessionId,
            launch,
            siblings,
            finalize,
          }) =>
            readAntigravitySubagentTranscript({
              profileDirectory,
              rootSessionId: sessionId,
              nativeTaskId,
              childSessionId,
              launch,
              siblings,
              finalize,
            }),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    analytics: Option.getOrUndefined(
      yield* Effect.serviceOption(AnalyticsService.AnalyticsService),
    ),
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
