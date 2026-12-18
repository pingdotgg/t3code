import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isListedThreadLineage,
  matchesFromThreadDeliveryStatusRuleIds,
  type MessageId,
  type ServerSettingsError,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class ThreadDeliveryStatusService extends Context.Service<
  ThreadDeliveryStatusService,
  {
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
    }) => Effect.Effect<
      void,
      | OrchestratorV2Error
      | ProjectStore.ProjectStoreV2Error
      | ServerSettingsError
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
  }
>()("t3/orchestration-v2/ThreadDeliveryStatusService") {}

const CLASSIFICATION_TIMEOUT = "30 seconds";

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const execute: ThreadDeliveryStatusService["Service"]["execute"] = Effect.fn(
    "ThreadDeliveryStatusService.execute",
  )(function* (input) {
    const projection = yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageRoles: ["user", "assistant"],
    });
    if (projection.thread.deletedAt !== null || !isListedThreadLineage(projection.thread.lineage)) {
      return;
    }

    let latestAssistantIndex = -1;
    for (let index = projection.messages.length - 1; index >= 0; index -= 1) {
      const candidate = projection.messages[index];
      if (
        candidate !== undefined &&
        candidate.role === "assistant" &&
        !candidate.streaming &&
        candidate.text.trim().length > 0
      ) {
        latestAssistantIndex = index;
        break;
      }
    }
    if (latestAssistantIndex === -1) return;
    const latestAssistant = projection.messages[latestAssistantIndex]!;
    // A newer completed reply has already superseded this effect, or this message was classified.
    if (
      latestAssistant.id !== input.messageId ||
      projection.thread.deliveryStatus?.messageId === input.messageId
    ) {
      return;
    }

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
          commandId: CommandId.make(`command:thread-delivery-status:${input.messageId}`),
          threadId: input.threadId,
          messageId: input.messageId,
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
                messageId: input.messageId,
                cause,
              }).pipe(Effect.as(undefined)),
        ),
      );

    if (result === undefined) return;

    const matches = matchesFromThreadDeliveryStatusRuleIds(result.matchedRuleIds, enabledRules);

    yield* threads.dispatch({
      type: "thread.delivery-status.set",
      commandId: CommandId.make(`command:thread-delivery-status:${input.messageId}`),
      threadId: input.threadId,
      messageId: input.messageId,
      matches,
    });
  });

  return ThreadDeliveryStatusService.of({ execute });
});

export const layer = Layer.effect(ThreadDeliveryStatusService, make);
