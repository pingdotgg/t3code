import { graphemePrefix } from "@t3tools/shared/graphemes";
import { resolveProjectScripts, setupProjectScript } from "@t3tools/shared/projectScripts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { CommandId, type MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { forkInheritedRunOrdinals, ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

import { formatThreadTitleContext } from "@t3tools/provider-core/server/threadTitleContext";
import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";

export class ThreadTitleRegenerationService extends Context.Service<
  ThreadTitleRegenerationService,
  {
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly requestId: CommandId;
      readonly kind:
        | { readonly type: "initial"; readonly messageId: MessageId }
        | { readonly type: "regenerate" };
    }) => Effect.Effect<
      void,
      | OrchestratorV2Error
      | ProjectStore.ProjectStoreV2Error
      | ServerSettingsError
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
  }
>()("t3/orchestration-v2/ThreadTitleRegenerationService") {}

type Outcome =
  | { readonly status: "renamed"; readonly title: string }
  | { readonly status: "unchanged" }
  | { readonly status: "failed"; readonly message: string };

const MAX_FAILURE_MESSAGE_LENGTH = 300;
// Bounds all initial-title attempts; runners otherwise wait minutes each, keeping the shimmer on.
const INITIAL_TITLE_TIMEOUT = "45 seconds";
const isTextGenerationError = Schema.is(TextGenerationError);
const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
// An auth, permission or quota refusal fails the same way on every attempt.
const PROVIDER_REFUSAL = /\b(?:40[13]|forbidden|unauthori[sz]ed|quota|usage limit)\b/iu;

const isRetryableFailure = (error: unknown) =>
  !(isTextGenerationError(error) && (error.usageLimit || PROVIDER_REFUSAL.test(error.detail)));

function failureMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  const output = isTextGenerationError(error) ? error.detail.trimEnd() : "";
  if (output.length === 0) return "Title generation failed.";
  const detail = output.slice(output.lastIndexOf("\n") + 1).trimStart();
  if (detail.length <= MAX_FAILURE_MESSAGE_LENGTH) return detail;
  return `${graphemePrefix(detail, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

const MAX_REFERENCE_SCAN_LENGTH = 8_000;
const MAX_REFERENCED_THREADS = 5;
const MIN_THREAD_ID_LENGTH = 32;

/** Ids the message may name threads by: its thread chips, then id-like words, which links end in. */
function referencedThreadIdCandidates(
  message: OrchestrationV2ConversationMessage,
): ReadonlyArray<ThreadId> {
  const ids = new Set<ThreadId>();
  for (const record of message.context?.records ?? []) {
    if (record.kind === "thread" && "threadId" in record) ids.add(record.threadId);
  }
  for (const [word] of message.text
    .slice(0, MAX_REFERENCE_SCAN_LENGTH)
    .matchAll(/\w+(?:[:%-]+\w+)*/g)) {
    if (word.length < MIN_THREAD_ID_LENGTH) continue;
    ids.add(ThreadId.make(word));
    // Hosted links escape the colons some ids hold.
    ids.add(ThreadId.make(word.replace(/%3A/gi, ":")));
  }
  ids.delete(message.threadId);
  return [...ids];
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const complete = (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
    readonly kind: { readonly type: "initial" | "regenerate" };
    readonly outcome: Outcome;
  }) =>
    threads
      .dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make(`${input.requestId}:title-complete`),
        threadId: input.threadId,
        requestId: input.requestId,
        ...(input.outcome.status === "renamed" ? { title: input.outcome.title } : {}),
        ...(input.kind.type === "regenerate"
          ? {
              outcome: {
                status: input.outcome.status,
                ...(input.outcome.status === "failed" ? { message: input.outcome.message } : {}),
              },
            }
          : {}),
      })
      .pipe(Effect.asVoid);

  const messagesThroughRun = Effect.fn("ThreadTitleRegenerationService.messagesThroughRun")(
    function* (threadId: ThreadId, runId: RunId, forkCreatedAt: DateTime.Utc) {
      const source = yield* threads.getThreadRecords(threadId, ["messages", "runs"], {
        messageRoles: ["user", "assistant"],
      });
      const ordinals = forkInheritedRunOrdinals(source.runs, forkCreatedAt);
      const forkOrdinal = ordinals.get(runId);
      if (forkOrdinal === undefined) return undefined;
      const messages = source.messages.filter((message) => {
        if (message.streaming) return false;
        if (message.runId === null) return source.thread.historyOrigin === "v1_import";
        return (ordinals.get(message.runId) ?? Infinity) <= forkOrdinal;
      });
      return { thread: source.thread, messages };
    },
  );

  // A fork starts with no messages of its own, so its subject lives in the history it inherited.
  const forkSource = Effect.fn("ThreadTitleRegenerationService.forkSource")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    let title: string | undefined;
    const history: Array<ReadonlyArray<OrchestrationV2ConversationMessage>> = [];
    const seen = new Set([thread.id]);
    let current = thread;
    while (
      current.forkedFrom?.type === "run" &&
      current.lineage.sideChat !== true &&
      !seen.has(current.forkedFrom.threadId)
    ) {
      const { threadId, runId } = current.forkedFrom;
      seen.add(threadId);
      const source = yield* messagesThroughRun(threadId, runId, current.createdAt);
      if (source === undefined) break;
      history.push(source.messages);
      title ??= source.thread.title;
      current = source.thread;
    }
    const context = formatThreadTitleContext(history.reverse().flat());
    return title === undefined || context.message.length === 0
      ? undefined
      : { title, history: context.message };
  });

  const referencedThreadTitles = Effect.fn("ThreadTitleRegenerationService.referencedThreadTitles")(
    function* (message: OrchestrationV2ConversationMessage) {
      const ids = referencedThreadIdCandidates(message);
      if (ids.length === 0) return [];
      const titles = yield* threads.getThreadTitles(ids);
      return ids.flatMap((id) => titles[id] ?? []).slice(0, MAX_REFERENCED_THREADS);
    },
  );

  // The thread may have switched providers since its first message, so the run decides.
  const initialRunModel = Effect.fn("ThreadTitleRegenerationService.initialRunModel")(
    function* (
      threadId: ThreadId,
      messageId: MessageId,
      requestId: CommandId,
      projectId: OrchestrationV2AppThread["projectId"],
      worktree: string | null,
      blockingSetup: boolean,
    ) {
      const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runForMessageId: messageId,
      });
      const run = runs.find((candidate) => candidate.userMessageId === messageId);
      // A move, manual rename or unfinished setup can invalidate the original destination.
      const workspace = run?.workspacePreparation;
      if (
        thread.titleRegeneration?.requestId !== requestId ||
        thread.projectId !== projectId ||
        thread.worktreePath !== worktree ||
        // Existing worktrees release the run without observing script completion.
        (workspace?.type === "existing_worktree" &&
          (blockingSetup || workspace.worktreePath !== worktree)) ||
        (workspace?.type === "worktree" && worktree === null) ||
        (worktree !== null &&
          (run?.status === "preparing" || (run?.startedAt === null && run.completedAt !== null)))
      )
        return undefined;
      return run?.modelSelection;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const execute: ThreadTitleRegenerationService["Service"]["execute"] = Effect.fn(
    "ThreadTitleRegenerationService.execute",
  )(function* (input) {
    // The same deadline covers loading the thread, retries and any backup. If it expires
    // during fallback, keep the original refusal and its reset guidance.
    let refusal: TextGenerationError | undefined;
    const { kind } = input;
    const outcome: Outcome | { readonly status: "stale" } = yield* Effect.gen(function* () {
      const projection = yield* threads.getThreadRecords(
        input.threadId,
        ["messages"],
        input.kind.type === "initial"
          ? { messageIds: [input.kind.messageId] }
          : { messageRoles: ["user", "assistant"] },
      );
      if (projection.thread.titleRegeneration?.requestId !== input.requestId) {
        return { status: "stale" as const };
      }

      const project = yield* projects.get(projection.thread.projectId);
      if (Option.isNone(project)) {
        return { status: "failed" as const, message: "This thread's project no longer exists." };
      }

      let context: {
        readonly message: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
      };
      let referencedTitles: ReadonlyArray<string> = [];
      if (input.kind.type === "initial") {
        const messageId = input.kind.messageId;
        const message = projection.messages.find(
          (candidate) => candidate.id === messageId && !candidate.streaming,
        );
        context =
          message === undefined
            ? { message: "", attachments: [] }
            : {
                message: isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text,
                attachments: message.attachments,
              };
        if (message !== undefined) referencedTitles = yield* referencedThreadTitles(message);
      } else {
        context = formatThreadTitleContext(
          projection.messages.filter((message) => !message.streaming),
        );
      }
      // A deleted source should not cost the fork its title.
      const inherited = yield* forkSource(projection.thread).pipe(
        Effect.catchTags({
          OrchestratorProjectionError: (error) =>
            isProjectionStoreThreadNotFoundError(error.cause)
              ? Effect.undefined
              : Effect.fail(error),
        }),
      );
      if (
        context.message.length === 0 &&
        context.attachments.length === 0 &&
        inherited === undefined
      ) {
        return {
          status: "failed" as const,
          message: "This thread has no messages to title yet.",
        };
      }
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        projection.thread.projectId,
      ).settings;
      // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
      const worktreePath = projection.thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const result = yield* textGeneration.generateThreadTitle({
        cwd: worktreeExists ? worktreePath : project.value.workspaceRoot,
        message: context.message,
        projectTitle: project.value.title,
        attachments: context.attachments,
        ...(input.kind.type === "regenerate" ? { previousTitle: projection.thread.title } : {}),
        ...(inherited === undefined ? {} : { forkSource: inherited }),
        ...(referencedTitles.length === 0 ? {} : { referencedThreadTitles: referencedTitles }),
        instructions: settings.threadTitleInstructions,
        modelSelection: settings.textGenerationModelSelection,
        ...(kind.type === "initial"
          ? {
              resolveNamingBackup: (failure: TextGenerationError) => {
                refusal = failure;
                const scripts = resolveProjectScripts(settings, {
                  id: projection.thread.projectId,
                  scripts: project.value.scripts,
                });
                return initialRunModel(
                  input.threadId,
                  kind.messageId,
                  input.requestId,
                  projection.thread.projectId,
                  worktreeExists ? worktreePath : null,
                  setupProjectScript(scripts)?.async === false,
                );
              },
            }
          : {}),
        projectId: projection.thread.projectId,
      });
      if (result.declined) {
        return {
          status: "failed" as const,
          message: "The model declined to write a title for this thread.",
        };
      }
      const generatedTitle = result.title.trim();
      return generatedTitle === "New thread" ||
        (input.kind.type === "regenerate" && generatedTitle === projection.thread.title.trim())
        ? { status: "unchanged" as const }
        : { status: "renamed" as const, title: result.title };
    }).pipe(
      Effect.retry({
        times: input.kind.type === "initial" ? 2 : 0,
        schedule: Schedule.exponential("2 seconds"),
        while: isRetryableFailure,
      }),
      timeoutResponse({
        operation: "generateThreadTitle",
        responseTimeout: input.kind.type === "initial" ? INITIAL_TITLE_TIMEOUT : undefined,
      }),
      Effect.mapError((error) => refusal ?? error),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread title generation failed", {
              threadId: input.threadId,
              requestId: input.requestId,
              cause,
            }).pipe(Effect.as({ status: "failed" as const, message: failureMessage(cause) })),
      ),
    );

    if (outcome.status === "stale") {
      return;
    }
    yield* complete({ ...input, outcome });
  });

  return ThreadTitleRegenerationService.of({ execute });
});

export const layer = Layer.effect(ThreadTitleRegenerationService, make);
