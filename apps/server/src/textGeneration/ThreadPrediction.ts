import {
  isDelegatedAppThread,
  MAX_THREAD_PREDICTION_LENGTH,
  ModelSelection,
  nativePromptSuggestionsEnabled,
  resolvePromptSuggestionPreference,
  ThreadPredictionError,
  type ThreadPredictionInput,
  type ThreadPredictionResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveVirtualModelTarget } from "@t3tools/shared/virtualModels";
import { threadPredictionSourceRun } from "@t3tools/shared/threadPrediction";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessions from "../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

export class ThreadPrediction extends Context.Service<
  ThreadPrediction,
  {
    readonly predict: (
      input: ThreadPredictionInput,
    ) => Effect.Effect<ThreadPredictionResult, ThreadPredictionError>;
  }
>()("t3/textGeneration/ThreadPrediction") {}

// Predictions are a best-effort hint: a slow model answer loses its value once the user types.
const PREDICTION_GENERATION_TIMEOUT = Duration.seconds(4);
// Native prompt suggestions arrive soon after turn end when emitted; waiting longer starves
// the fallback text-generation budget within the 5s hard timeout.
const NATIVE_SUGGESTION_HEAD_START = Duration.millis(1_500);
const NATIVE_SUGGESTION_TIMEOUT = Duration.seconds(4);
const PREDICTION_HARD_TIMEOUT = Duration.seconds(5);
// Short-lived so an edited message or changed run re-predicts soon while repeated polls reuse work.
const PREDICTION_CACHE_TTL = Duration.seconds(30);
const PREDICTION_CACHE_CAPACITY = 128;

// The source run id identifies the latest message being predicted from; the fallback flag changes
// which sources are tried. Keep only primitive fields on the cache key so distinct object
// references for `suggestionFallback` still share single-flight and cached entries.
type PredictionFallbackMode = "default" | "legacy" | "no-legacy";

const predictionFallbackMode = (input: ThreadPredictionInput): PredictionFallbackMode =>
  input.suggestionFallback === undefined
    ? "default"
    : input.suggestionFallback.legacyModelEnabled
      ? "legacy"
      : "no-legacy";

class PredictionCacheKey extends Data.Class<{
  readonly threadId: ThreadPredictionInput["threadId"];
  readonly sourceRunId: ThreadPredictionInput["sourceRunId"];
  readonly fallbackMode: PredictionFallbackMode;
  readonly preferenceSource: string;
  readonly modelKey: string;
}> {}

const encodeModel = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generation = yield* TextGeneration.TextGeneration;
  const providerSessions = yield* ProviderSessions.ProviderSessionManagerV2;

  const computePrediction = Effect.fn("ThreadPrediction.generate")(function* (
    input: ThreadPredictionInput,
  ) {
    const empty: ThreadPredictionResult = { sourceRunId: input.sourceRunId, text: null };
    const shell = yield* projections.getThreadShell(input.threadId);
    if (threadPredictionSourceRun(shell) !== input.sourceRunId || !shell) return empty;
    const server = yield* settings.getSettings;
    const configured = server.promptSuggestionPreference;
    const fallback = input.suggestionFallback;
    const preference = fallback
      ? resolvePromptSuggestionPreference(server, fallback.legacyModelEnabled)
      : configured;
    if (
      preference &&
      (!preference.enabled || (!fallback && preference.source !== "text-generation"))
    ) {
      return empty;
    }

    const model = Effect.gen(function* () {
      const project = yield* projects.get(shell.projectId);
      if (Option.isNone(project)) return null;
      const snapshot = yield* projections.getThreadSnapshotWindow(input.threadId, {
        rowLimit: 32,
        userTurnLimit: 4,
      });
      const messages = snapshot.projection.messages
        .filter(
          (message) =>
            (message.role === "user" || message.role === "assistant") &&
            !message.streaming &&
            !message.notification &&
            !message.idleCompaction &&
            !message.workflowScript &&
            !message.senderThreadId &&
            message.text.trim().length > 0,
        )
        .slice(-8);
      const latestMessage = messages.at(-1);
      if (
        latestMessage?.role !== "assistant" ||
        latestMessage.runId !== input.sourceRunId ||
        !messages.some((message) => message.role === "user")
      )
        return null;
      const scoped = resolveProjectSettings(server, shell.projectId).settings;
      const target = resolveVirtualModelTarget(scoped, scoped.textGenerationModelSelection);
      if (target.selection.virtualModelId) return null;
      const sessionModelSelection = shell.modelSelection
        ? {
            instanceId: shell.modelSelection.instanceId,
            model: shell.modelSelection.model,
          }
        : undefined;
      const result = yield* generation
        .generatePredictedMessage({
          cwd: shell.worktreePath ?? project.value.workspaceRoot,
          projectId: shell.projectId,
          messages: messages.map((message) => ({
            role: message.role as "user" | "assistant",
            text: message.text.slice(-3_000),
          })),
          modelSelection: scoped.textGenerationModelSelection,
          ...(sessionModelSelection ? { sessionModelSelection } : {}),
        })
        .pipe(Effect.timeoutOption(PREDICTION_GENERATION_TIMEOUT));
      if (Option.isNone(result)) {
        yield* Effect.logWarning("Thread prediction generation timed out; skipping.", {
          threadId: input.threadId,
          sourceRunId: input.sourceRunId,
          timeout: Duration.format(PREDICTION_GENERATION_TIMEOUT),
        });
        return null;
      }
      return result.value.text?.trim() || null;
    });

    let text: string | null;
    if (fallback) {
      const native = Effect.gen(function* () {
        if (
          isDelegatedAppThread(shell) ||
          !nativePromptSuggestionsEnabled(server, {
            fallback: true,
            policy: settings.managedPolicy,
          })
        )
          return null;
        const run = yield* projections.getRun(input.threadId, input.sourceRunId);
        const instanceId = run?.providerInstanceId ?? shell.providerInstanceId;
        const driver = server.providerInstances[instanceId]?.driver ?? instanceId;
        if (driver !== "codex" && driver !== "claudeAgent") return null;
        // Providers can skip native suggestions without emitting a terminal frame.
        const suggestion = yield* providerSessions.subscribePromptSuggestion(input.threadId).pipe(
          Stream.filter((value) => value !== null && value.runId === input.sourceRunId),
          Stream.runHead,
          Effect.timeoutOption(NATIVE_SUGGESTION_TIMEOUT),
        );
        return (
          Option.getOrNull(Option.flatten(suggestion))?.text.slice(
            0,
            MAX_THREAD_PREDICTION_LENGTH,
          ) ?? null
        );
      }).pipe(Effect.orElseSucceed(() => null));
      const modelBestEffort = model.pipe(Effect.orElseSucceed(() => null));
      if (preference?.source === "native") {
        // Give native a short head start so healthy native suggestions never invoke the model,
        // then start the model in parallel while keeping native subscribed so a slow silent
        // provider does not consume the whole hard-timeout budget.
        text = yield* Effect.scoped(
          Effect.gen(function* () {
            const nativeFiber = yield* Effect.forkScoped(native, { startImmediately: true });
            const early = yield* Fiber.join(nativeFiber).pipe(
              Effect.timeoutOption(NATIVE_SUGGESTION_HEAD_START),
            );
            if (Option.isSome(early)) {
              return early.value ?? (yield* modelBestEffort);
            }
            const modelFiber = yield* Effect.forkScoped(modelBestEffort, {
              startImmediately: true,
            });
            const first = yield* Effect.raceFirst(
              Fiber.join(nativeFiber).pipe(
                Effect.map((value) => ({ source: "native" as const, value })),
              ),
              Fiber.join(modelFiber).pipe(
                Effect.map((value) => ({ source: "model" as const, value })),
              ),
            );
            if (first.value !== null) return first.value;
            return yield* Fiber.join(first.source === "native" ? modelFiber : nativeFiber);
          }),
        );
      } else {
        text =
          (yield* modelBestEffort) ??
          (yield* native.pipe(
            Effect.timeoutOption(NATIVE_SUGGESTION_HEAD_START),
            Effect.map(Option.getOrNull),
          ));
      }
    } else {
      text = yield* model;
    }
    return { sourceRunId: input.sourceRunId, text };
  });

  const cache = yield* Cache.makeWith(
    (key: PredictionCacheKey) =>
      computePrediction({
        threadId: key.threadId,
        sourceRunId: key.sourceRunId,
        ...(key.fallbackMode === "default"
          ? {}
          : { suggestionFallback: { legacyModelEnabled: key.fallbackMode === "legacy" } }),
      }),
    {
      capacity: PREDICTION_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.match(exit, {
          onSuccess: (result) => (result.text === null ? Duration.zero : PREDICTION_CACHE_TTL),
          onFailure: () => Duration.zero,
        }),
    },
  );

  const predict = Effect.fn("ThreadPrediction.predict")(
    function* (input: ThreadPredictionInput) {
      const empty: ThreadPredictionResult = { sourceRunId: input.sourceRunId, text: null };
      const computed = yield* Effect.gen(function* () {
        const shell = yield* projections.getThreadShell(input.threadId);
        if (threadPredictionSourceRun(shell) !== input.sourceRunId || !shell) return empty;
        const server = yield* settings.getSettings;
        const fallback = input.suggestionFallback;
        const preference = fallback
          ? resolvePromptSuggestionPreference(server, fallback.legacyModelEnabled)
          : server.promptSuggestionPreference;
        if (
          preference &&
          (!preference.enabled || (!fallback && preference.source !== "text-generation"))
        ) {
          return empty;
        }
        const scoped = resolveProjectSettings(server, shell.projectId).settings;
        const target = resolveVirtualModelTarget(scoped, scoped.textGenerationModelSelection);
        const modelKey = target.fallbackBinding
          ? `${yield* encodeModel(target.selection)}|${yield* encodeModel(target.fallbackBinding)}`
          : yield* encodeModel(target.selection);
        const key = new PredictionCacheKey({
          threadId: input.threadId,
          sourceRunId: input.sourceRunId,
          fallbackMode: predictionFallbackMode(input),
          preferenceSource: preference?.source ?? "default",
          modelKey,
        });
        const result = yield* Cache.get(cache, key);
        // A newer run may have started while the cached or generated prediction was in flight.
        const current = yield* projections.getThreadShell(input.threadId);
        return {
          sourceRunId: input.sourceRunId,
          text: threadPredictionSourceRun(current) === input.sourceRunId ? result.text : null,
        } satisfies ThreadPredictionResult;
      }).pipe(Effect.timeoutOption(PREDICTION_HARD_TIMEOUT));
      if (Option.isNone(computed)) {
        yield* Effect.logWarning("Thread prediction timed out; returning no suggestion.", {
          threadId: input.threadId,
          sourceRunId: input.sourceRunId,
          timeout: Duration.format(PREDICTION_HARD_TIMEOUT),
        });
        return empty;
      }
      return computed.value;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) => new ThreadPredictionError({ threadId: input.threadId, cause })),
      ),
  );

  return ThreadPrediction.of({ predict });
});

export const layer = Layer.effect(ThreadPrediction, make);
