import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isListedThreadLineage,
  matchesFromThreadDeliveryStatusRuleIds,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type ServerSettingsError,
  type ThreadId,
  threadDeliveryStatusMatchesEqual,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

type ThreadDeliveryStatusClassificationError =
  | OrchestratorV2Error
  | ProjectStore.ProjectStoreV2Error
  | ServerSettingsError
  | ThreadManagementService.ThreadManagementProviderInstanceDisabledError;

export class ThreadDeliveryStatusService extends Context.Service<
  ThreadDeliveryStatusService,
  {
    /** Classifies the reply an outbox effect was queued for, unless a newer reply replaced it. */
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
    }) => Effect.Effect<void, ThreadDeliveryStatusClassificationError>;
    /**
     * Classifies the latest reply of an idle thread again, also when it already has a status.
     * Waits for a classification that is already running for the thread instead of starting one.
     */
    readonly refresh: (
      threadId: ThreadId,
    ) => Effect.Effect<void, ThreadDeliveryStatusClassificationError>;
  }
>()("t3/orchestration-v2/ThreadDeliveryStatusService") {}

const CLASSIFICATION_TIMEOUT = "30 seconds";
// Each refresh starts a model call, and moving through a thread list opens many threads at once.
const REFRESH_CONCURRENCY = 2;

function latestCompletedAssistantIndex(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (
      candidate !== undefined &&
      candidate.role === "assistant" &&
      !candidate.streaming &&
      candidate.text.trim().length > 0
    ) {
      return index;
    }
  }
  return -1;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const refreshSlots = yield* Semaphore.make(REFRESH_CONCURRENCY);
  const running = new Map<ThreadId, Deferred.Deferred<void>>();
  let refreshSequence = 0;

  const classify = Effect.fn("ThreadDeliveryStatusService.classify")(function* (input: {
    readonly threadId: ThreadId;
    /** The reply an effect was queued for. A refresh has none and takes the latest reply. */
    readonly messageId?: MessageId;
  }) {
    const projection = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageRoles: ["user", "assistant"],
    });
    if (projection.thread.deletedAt !== null || !isListedThreadLineage(projection.thread.lineage)) {
      return;
    }

    const latestAssistantIndex = latestCompletedAssistantIndex(projection.messages);
    if (latestAssistantIndex === -1) return;
    const latestAssistant = projection.messages[latestAssistantIndex]!;
    if (input.messageId === undefined) {
      // A run classifies its own reply when it completes.
      const shell = yield* threads.getThreadShell(input.threadId);
      if (shell === null || shell.activeRunId !== null) return;
    } else if (
      // A newer completed reply has already superseded this effect, or this message was classified.
      latestAssistant.id !== input.messageId ||
      projection.thread.deliveryStatus?.messageId === input.messageId
    ) {
      return;
    }
    // A command id runs once, and a refresh sets the status of a reply that may already have one.
    const commandId = CommandId.make(
      input.messageId === undefined
        ? `command:thread-delivery-status-refresh:${latestAssistant.id}:${yield* Clock.currentTimeMillis}:${++refreshSequence}`
        : `command:thread-delivery-status:${input.messageId}`,
    );

    let precedingUserText: string | undefined;
    if (latestAssistant.runId !== null) {
      for (let index = projection.messages.length - 1; index >= 0; index -= 1) {
        const candidate = projection.messages[index];
        if (
          candidate !== undefined &&
          candidate.role === "user" &&
          candidate.runId === latestAssistant.runId &&
          !candidate.streaming &&
          candidate.text.trim().length > 0
        ) {
          precedingUserText = candidate.text;
          break;
        }
      }
    }
    if (precedingUserText === undefined) {
      for (let index = latestAssistantIndex - 1; index >= 0; index -= 1) {
        const candidate = projection.messages[index];
        if (
          candidate !== undefined &&
          candidate.role === "user" &&
          !candidate.streaming &&
          candidate.text.trim().length > 0
        ) {
          precedingUserText = candidate.text;
          break;
        }
      }
    }

    const project = yield* projects.get(projection.thread.projectId);
    if (Option.isNone(project)) return;

    const settings = resolveProjectSettings(
      yield* serverSettings.getSettings,
      projection.thread.projectId,
    ).settings;
    const enabledRules = settings.threadDeliveryStatusRules.filter((rule) => rule.enabled);
    if (enabledRules.length === 0) {
      if ((projection.thread.deliveryStatus?.matches.length ?? 0) > 0) {
        yield* threads.dispatch({
          type: "thread.delivery-status.set",
          commandId,
          threadId: input.threadId,
          messageId: latestAssistant.id,
          matches: [],
        });
      }
      return;
    }

    const worktreePath = projection.thread.worktreePath;
    const worktreeExists =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
    const persistentRuleIds = new Set(
      enabledRules.filter((rule) => rule.persistAcrossTurns).map((rule) => rule.id),
    );
    const previousMatchedRuleIds = (projection.thread.deliveryStatus?.matches ?? [])
      .map((match) => match.id)
      .filter((id) => persistentRuleIds.has(id));

    const result = yield* textGeneration
      .classifyThreadDeliveryStatus({
        cwd: worktreeExists ? worktreePath : project.value.workspaceRoot,
        assistantMessage: latestAssistant.text,
        ...(precedingUserText === undefined ? {} : { userMessage: precedingUserText }),
        rules: enabledRules.map((rule) => ({
          id: rule.id,
          label: rule.label,
          condition: rule.condition,
          persistAcrossTurns: rule.persistAcrossTurns,
        })),
        ...(previousMatchedRuleIds.length === 0 ? {} : { previousMatchedRuleIds }),
        modelSelection: settings.textGenerationModelSelection,
        projectId: projection.thread.projectId,
        responseTimeout: CLASSIFICATION_TIMEOUT,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Thread delivery status classification failed", {
                threadId: input.threadId,
                messageId: latestAssistant.id,
                cause,
              }).pipe(Effect.as(undefined)),
        ),
      );

    if (result === undefined) return;

    const matches = matchesFromThreadDeliveryStatusRuleIds(result.matchedRuleIds, enabledRules);

    if (input.messageId === undefined) {
      const current = yield* threads.getThreadRecords(input.threadId, ["messages"], {
        messageRoles: ["assistant"],
      });
      // A reply that completed during the model call has its own classification.
      if (
        current.messages[latestCompletedAssistantIndex(current.messages)]?.id !== latestAssistant.id
      ) {
        return;
      }
      // The usual answer is the labels the reply already has, which leaves nothing to store.
      const stored = current.thread.deliveryStatus;
      if (
        stored?.messageId === latestAssistant.id &&
        threadDeliveryStatusMatchesEqual(stored.matches, matches)
      ) {
        return;
      }
    }

    yield* threads.dispatch({
      type: "thread.delivery-status.set",
      commandId,
      threadId: input.threadId,
      messageId: latestAssistant.id,
      matches,
    });
  });

  /** Lets a refresh find the classification that is running for the thread. */
  const track = <E>(threadId: ThreadId, classification: Effect.Effect<void, E>) =>
    Effect.suspend(() => {
      const done = Deferred.makeUnsafe<void>();
      running.set(threadId, done);
      return classification.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            if (running.get(threadId) === done) running.delete(threadId);
            return Deferred.succeed(done, undefined);
          }),
        ),
      );
    });

  const execute: ThreadDeliveryStatusService["Service"]["execute"] = (input) =>
    track(input.threadId, classify(input));

  const refresh: ThreadDeliveryStatusService["Service"]["refresh"] = (threadId) =>
    Effect.suspend(() => {
      const ahead = running.get(threadId);
      return ahead === undefined
        ? track(threadId, refreshSlots.withPermits(1)(classify({ threadId })))
        : Deferred.await(ahead);
    });

  return ThreadDeliveryStatusService.of({ execute, refresh });
});

export const layer = Layer.effect(ThreadDeliveryStatusService, make);
