import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  type MessageId,
  type MessageReadCheckInput,
  type MessageReadCheckResult,
  type MessageReadStatus,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { resolveManagedCodexHomeLayout } from "../../provider/CodexManagedHome.ts";
import { resolveAntigravityUserHome } from "../../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  antigravityRuntimeState,
  profileAntigravityRuntimeState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  readAndEvaluateTranscriptFile,
  resolveAntigravityTranscriptPath,
  resolveClaudeTranscriptPath,
  resolveCodexTranscriptPath,
  type TranscriptFileEvaluationResult,
  type TranscriptPathResult,
} from "./messageReadCheck.fs.ts";
import {
  classifyMessagesForReadCheck,
  countExpectedOccurrence,
  isExcludedFromDuplicateHistory,
  messageCreatedAtMs,
  targetWindowFloorMs,
  type MessageReadTarget,
  type SupportedReadCheckDriver,
} from "./messageReadCheck.logic.ts";

const CLAUDE_FLUSH_RETRY_COUNT = 3;
const CLAUDE_FLUSH_RETRY_DELAY_MS = 75;
const RECENT_USER_MESSAGE_WINDOW = 128;

const ACTIVE_OR_QUEUED_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "queued",
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

function allUnknownResult(messageIds: ReadonlyArray<MessageId>): MessageReadCheckResult {
  const statuses: Record<MessageId, MessageReadStatus> = {};
  for (const messageId of messageIds) {
    statuses[messageId] = "unknown";
  }
  return { statuses };
}

function mergePlainInstanceEnvironment(
  instance: ProviderInstanceConfig | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...hostEnvironment };
  for (const variable of instance?.environment ?? []) {
    if (typeof variable.value === "string") {
      merged[variable.name] = variable.value;
    }
  }
  return merged;
}

export interface MessageReadCheckShape {
  readonly check: (input: MessageReadCheckInput) => Effect.Effect<MessageReadCheckResult>;
}

const unavailable: MessageReadCheckShape = {
  check: (input) => Effect.succeed(allUnknownResult(input.messageIds)),
};

/** A runtime without the layer, such as an unrelated server test, answers unknown for all ids. */
export class MessageReadCheck extends Context.Reference<MessageReadCheckShape>(
  "t3/fork/messageReadCheck/MessageReadCheck",
  { defaultValue: () => unavailable },
) {}

export interface MessageReadCheckLayerOptions {
  readonly readTranscriptFile?: (
    driver: SupportedReadCheckDriver,
    filePath: string,
    targets: ReadonlyArray<MessageReadTarget>,
  ) => Effect.Effect<TranscriptFileEvaluationResult>;
}

const make = Effect.fn("MessageReadCheck.make")(function* (options?: MessageReadCheckLayerOptions) {
  const readTranscriptFile =
    options?.readTranscriptFile ??
    ((
      driver: SupportedReadCheckDriver,
      filePath: string,
      targets: ReadonlyArray<MessageReadTarget>,
    ) => Effect.promise(() => readAndEvaluateTranscriptFile(driver, filePath, targets)));
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const resolveTranscriptPath = Effect.fn("MessageReadCheck.resolveTranscriptPath")(function* (
    driver: SupportedReadCheckDriver,
    providerInstanceId: ProviderInstanceId,
    nativeThreadId: string,
    instance: ProviderInstanceConfig | undefined,
    cwd: string | undefined,
  ): Effect.fn.Return<TranscriptPathResult> {
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = mergePlainInstanceEnvironment(instance, hostEnvironment);
    const homeDir = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;

    switch (driver) {
      case "antigravity": {
        const config = Option.getOrUndefined(decodeAntigravitySettings(instance?.config ?? {}));
        const binaryPath = config?.binaryPath ?? "";
        const userHome = resolveAntigravityUserHome(platform, processEnv, homeDir);
        const directories = yield* resolveAntigravityInstanceDirectories(
          stateDir,
          providerInstanceId,
        ).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
          Effect.option,
        );
        if (Option.isNone(directories)) return { kind: "unreadable" };
        const profileDirectory = directories.value.profile;
        const runtimeState = yield* antigravityInstallation.resolve(binaryPath, processEnv).pipe(
          Effect.map((executable) =>
            antigravityRuntimeState(executable, { profileDirectory, userHome, path }),
          ),
          Effect.orElseSucceed(() => profileAntigravityRuntimeState(profileDirectory)),
        );
        return yield* Effect.promise(() =>
          resolveAntigravityTranscriptPath(runtimeState, nativeThreadId),
        );
      }
      case "claudeAgent": {
        const config = Option.getOrUndefined(decodeClaudeSettings(instance?.config ?? {}));
        const claudeHomePath = yield* resolveClaudeHomePath(
          { homePath: config?.homePath ?? "" },
          processEnv,
        ).pipe(Effect.provideService(Path.Path, path));
        return yield* Effect.promise(() =>
          resolveClaudeTranscriptPath(claudeHomePath, nativeThreadId, cwd),
        );
      }
      case "codex": {
        const config = Option.getOrUndefined(decodeCodexSettings(instance?.config ?? {}));
        if (config === undefined) return { kind: "unreadable" };
        const layout =
          config.setupMode === "managed"
            ? yield* resolveManagedCodexHomeLayout(stateDir, providerInstanceId, config).pipe(
                Effect.provideService(Path.Path, path),
              )
            : yield* resolveCodexHomeLayout(
                !config.homePath.trim() && processEnv.CODEX_HOME?.trim()
                  ? { ...config, homePath: processEnv.CODEX_HOME }
                  : config,
              ).pipe(Effect.provideService(Path.Path, path));
        return yield* Effect.promise(() =>
          resolveCodexTranscriptPath(layout.sharedHomePath, nativeThreadId),
        );
      }
    }
  });

  const loadDuplicateHistoryMessages = Effect.fn("MessageReadCheck.loadDuplicateHistoryMessages")(
    function* (threadId: ThreadId, earliestFloorMs: number) {
      const recent = yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user"],
          recentMessageLimit: RECENT_USER_MESSAGE_WINDOW,
        })
        .pipe(Effect.option);
      if (Option.isNone(recent)) return undefined;
      const messages = recent.value.messages;
      const oldest = messages[0];
      if (
        messages.length === RECENT_USER_MESSAGE_WINDOW &&
        oldest !== undefined &&
        messageCreatedAtMs(oldest) >= earliestFloorMs
      ) {
        const full = yield* threads
          .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
          .pipe(Effect.option);
        return Option.isSome(full) ? full.value.messages : messages;
      }
      return messages;
    },
  );

  const check: MessageReadCheckShape["check"] = Effect.fn("MessageReadCheck.check")(function* (
    input: MessageReadCheckInput,
  ) {
    const uniqueMessageIds = Array.from(new Set(input.messageIds));
    const initial = yield* threads
      .getThreadRecords(input.threadId, ["runs", "providerThreads", "messages"], {
        messageIds: uniqueMessageIds,
      })
      .pipe(Effect.option);
    if (Option.isNone(initial)) {
      return allUnknownResult(input.messageIds);
    }

    const { thread, runs, providerThreads, messages } = initial.value;
    const requestedSet = new Set(uniqueMessageIds);
    const relevantRunIds = new Set<OrchestrationV2Run["id"]>();
    const activeAttemptIds = new Set<NonNullable<OrchestrationV2Run["activeAttemptId"]>>();

    for (const run of runs) {
      if (requestedSet.has(run.userMessageId) || ACTIVE_OR_QUEUED_RUN_STATUSES.has(run.status)) {
        relevantRunIds.add(run.id);
      }
      if (ACTIVE_OR_QUEUED_RUN_STATUSES.has(run.status) && run.activeAttemptId !== null) {
        activeAttemptIds.add(run.activeAttemptId);
      }
    }
    for (const message of messages) {
      if (message.runId !== null) relevantRunIds.add(message.runId);
    }

    const secondary =
      relevantRunIds.size === 0
        ? { turnItems: [], attempts: [] }
        : yield* threads
            .getThreadRecords(input.threadId, ["turnItems", "attempts"], {
              turnItemTypes: ["user_message"],
              turnItemRunIds: Array.from(relevantRunIds),
              attemptIds: Array.from(activeAttemptIds),
            })
            .pipe(Effect.orElseSucceed(() => ({ turnItems: [], attempts: [] })));

    const settingsOption = yield* serverSettings.getSettings.pipe(Effect.option);
    const providerInstances = Option.isSome(settingsOption)
      ? settingsOption.value.providerInstances
      : {};

    const classified = classifyMessagesForReadCheck({
      messageIds: uniqueMessageIds,
      messages,
      runs,
      attempts: secondary.attempts,
      providerThreads,
      turnItems: secondary.turnItems,
      resolveInstanceDriver: (instanceId) => providerInstances[instanceId]?.driver,
    });

    const statuses: Record<MessageId, MessageReadStatus> = {};
    const toInspect: Array<Extract<(typeof classified)[number], { readonly kind: "inspect" }>> = [];
    for (const entry of classified) {
      if (entry.kind === "resolved") {
        statuses[entry.messageId] = entry.status;
      } else {
        toInspect.push(entry);
      }
    }

    if (toInspect.length === 0) {
      return { statuses };
    }

    const earliestFloorMs = Math.min(
      ...toInspect.map((entry) => targetWindowFloorMs(messageCreatedAtMs(entry.message))),
    );
    const historyMessages: ReadonlyArray<OrchestrationV2ConversationMessage> =
      (yield* loadDuplicateHistoryMessages(input.threadId, earliestFloorMs)) ?? messages;
    const duplicateCandidates = historyMessages.map((candidate) => ({
      id: candidate.id,
      text: candidate.text,
      createdAtMs: messageCreatedAtMs(candidate),
      excluded: isExcludedFromDuplicateHistory(candidate, runs),
    }));

    const needsClaudeCwd = toInspect.some((entry) => entry.driver === "claudeAgent");
    const claudeCwd = needsClaudeCwd
      ? (thread.worktreePath ??
        Option.getOrUndefined(
          yield* projects.getById(thread.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
        )?.workspaceRoot)
      : undefined;

    const groups = new Map<
      string,
      {
        readonly driver: SupportedReadCheckDriver;
        readonly providerInstanceId: ProviderInstanceId;
        readonly nativeThreadId: string;
        readonly targets: Array<MessageReadTarget>;
      }
    >();

    for (const entry of toInspect) {
      const key = `${entry.driver}\0${entry.providerInstanceId}\0${entry.nativeThreadId}`;
      const createdAtMs = messageCreatedAtMs(entry.message);
      const target: MessageReadTarget = {
        messageId: entry.messageId,
        text: entry.message.text,
        createdAtMs,
        expectedOccurrence: countExpectedOccurrence(
          { id: entry.messageId, text: entry.message.text, createdAtMs },
          duplicateCandidates,
        ),
      };
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, {
          driver: entry.driver,
          providerInstanceId: entry.providerInstanceId,
          nativeThreadId: entry.nativeThreadId,
          targets: [target],
        });
      } else {
        group.targets.push(target);
      }
    }

    for (const group of groups.values()) {
      const pathResult = yield* resolveTranscriptPath(
        group.driver,
        group.providerInstanceId,
        group.nativeThreadId,
        providerInstances[group.providerInstanceId],
        group.driver === "claudeAgent" ? claudeCwd : undefined,
      );

      if (pathResult.kind === "unreadable") {
        for (const target of group.targets) statuses[target.messageId] = "unknown";
        continue;
      }
      if (pathResult.kind === "notYetCreated") {
        for (const target of group.targets) statuses[target.messageId] = "unread";
        continue;
      }

      let fileResult = yield* readTranscriptFile(group.driver, pathResult.filePath, group.targets);

      // Claude flushes trailing assistant(tool_use) records on a 100ms timer when hooks are absent.
      if (
        group.driver === "claudeAgent" &&
        fileResult.kind === "evaluated" &&
        fileResult.evaluation.hasMatchedUserWithoutToolCall
      ) {
        for (let retry = 0; retry < CLAUDE_FLUSH_RETRY_COUNT; retry += 1) {
          yield* Effect.sleep(`${CLAUDE_FLUSH_RETRY_DELAY_MS} millis`);
          const retried = yield* readTranscriptFile(
            group.driver,
            pathResult.filePath,
            group.targets,
          );
          fileResult = retried;
          if (retried.kind !== "evaluated" || !retried.evaluation.hasMatchedUserWithoutToolCall) {
            break;
          }
        }
      }

      if (fileResult.kind === "unreadable") {
        for (const target of group.targets) statuses[target.messageId] = "unknown";
      } else if (fileResult.kind === "notYetCreated") {
        for (const target of group.targets) statuses[target.messageId] = "unread";
      } else {
        for (const target of group.targets) {
          statuses[target.messageId] =
            fileResult.evaluation.results.get(target.messageId) ?? "unread";
        }
      }
    }

    return { statuses };
  });

  return { check } satisfies MessageReadCheckShape;
});

export const makeLayer = (options?: MessageReadCheckLayerOptions) =>
  Layer.effect(MessageReadCheck, make(options));

export const layer = makeLayer();
