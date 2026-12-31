import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadMoveMessageId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { placementTag } from "@t3tools/shared/placement";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as AttachmentClaims from "./AttachmentClaims.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";
const MAX_KEPT_FAILURES = 100;

/** The imported thread's events could not be written. */
export class ThreadImportWriteError extends Schema.TaggedError<ThreadImportWriteError>()(
  "ThreadImportWriteError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The thread could not be imported.";
  }
}

/** A retried import named another project than the one the thread landed in. */
export class ThreadImportProjectMismatchError extends Schema.TaggedError<ThreadImportProjectMismatchError>()(
  "ThreadImportProjectMismatchError",
  { threadId: ThreadId, existingProjectId: ProjectId },
) {
  override get message(): string {
    return `This handoff was already imported into another project (${this.existingProjectId}).`;
  }
}

/** A retried import came over another link than the one that moved the thread here. */
export class ThreadImportOtherLinkError extends Schema.TaggedError<ThreadImportOtherLinkError>()(
  "ThreadImportOtherLinkError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This handoff was already imported over another link.";
  }
}

export type ThreadImportError =
  | ThreadImportWriteError
  | ThreadImportOtherLinkError
  | ThreadImportProjectMismatchError;

export interface QueuedAttachmentClaims {
  readonly claim: (
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<AttachmentClaims.ClaimedAttachments, AttachmentClaims.AttachmentClaimError>;
  readonly release: (claimedPaths: ReadonlyArray<string>) => Effect.Effect<void>;
}

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
  /** Spends resources (such as a pending upload) only after the thread is durably written. */
  readonly commit?: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation, as run-less imported history.
 * Ids derive from the source thread and the handoff, so a retry returns the first one's thread.
 * An import outlives its request, which a tunnel can cut; a retry waits for the same import.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: (
      input: Omit<OrchestratorMcpThreadImportInput, "placementProfile"> & {
        /** The profile here it joins, resolved by the caller. */
        readonly placementProfileId?: string;
        /** Resolved by the caller, a No project thread's included. */
        readonly projectId: ProjectId;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ImportedWorkspace, OrchestratorMcpFailure>;
        /** Claims a queued message's uploads for the thread, and releases them if it is refused. */
        readonly attachments?: QueuedAttachmentClaims;
      },
    ) => Effect.Effect<
      OrchestratorMcpThreadImportResult,
      ThreadImportError | OrchestratorMcpFailure
    >;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

/** The thread an import of `source` creates here, the same on every retry. */
export const importedThreadId = (
  crypto: Digest.Digest["Service"],
  source: OrchestratorMcpThreadImportInput["source"],
) =>
  crypto
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${source.environmentId}\n${source.threadId}\n${source.handoffId}`),
    )
    .pipe(
      Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
      Effect.orDie,
    );

type ImportInput = Parameters<ThreadImportService["Service"]["importThread"]>[0];

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const running = yield* FiberMap.make<
    ThreadId,
    OrchestratorMcpThreadImportResult,
    ThreadImportError | OrchestratorMcpFailure
  >();
  // A failed checkout spends its upload, so a retry that missed the answer gets it again.
  const failedUploads = new Map<
    ThreadId,
    { readonly upload: string | undefined; readonly failure: OrchestratorMcpFailure }
  >();

  const historyEvents = (
    threadId: ThreadId,
    messages: OrchestratorMcpThreadImportInput["messages"],
  ): ReadonlyArray<OrchestrationV2DomainEvent> =>
    messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index,
        message,
      }),
    );

  /**
   * A move that lands idle starts no continuation, whose message clients draw as the move. This
   * run-less entry takes its place, so the move still shows where the history from there ends.
   */
  const moveEntryEvents = (threadId: ThreadId, input: ImportInput, createdAt: string) =>
    ImportedHistory.importedMessageEvents({
      prefix: IMPORT_EVENT_PREFIX,
      threadId,
      index: input.messages.length,
      messageId: threadMoveMessageId(threadId),
      message: {
        role: "user",
        text: "This thread was moved here from another machine.",
        createdAt,
        linkedSender: {
          environmentId: input.source.environmentId,
          threadId: input.source.threadId,
          title: input.title,
        },
      },
    });

  const uploadOf = (input: ImportInput) =>
    input.bundle?.attachmentId ??
    // Holds the ids of all its uploads; a folder sent again has new ones.
    (input.scratch?.folder && JSON.stringify(input.scratch.folder));

  const keepFailure = (threadId: ThreadId, input: ImportInput, failure: OrchestratorMcpFailure) =>
    Effect.sync(() => {
      failedUploads.set(threadId, { upload: uploadOf(input), failure });
      const [oldest] = failedUploads.keys();
      if (failedUploads.size > MAX_KEPT_FAILURES && oldest !== undefined) {
        failedUploads.delete(oldest);
      }
    });

  const runImport = Effect.fn("ThreadImportService.runImport")(function* (
    threadId: ThreadId,
    input: ImportInput,
  ) {
    const existing = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
    let landed = existing;
    let workspace: ImportedWorkspace | undefined;
    if (existing === null) {
      workspace =
        input.workspace === undefined
          ? undefined
          : yield* input
              .workspace(threadId)
              .pipe(Effect.tapError((failure) => keepFailure(threadId, input, failure)));
      const now = yield* DateTime.now;
      const thread: OrchestrationV2AppThread = {
        createdBy: "agent",
        creationSource: "mcp",
        id: threadId,
        projectId: input.projectId,
        title: input.title,
        ...(input.group ? { group: input.group } : {}),
        providerInstanceId: input.modelSelection.instanceId,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        branch: workspace === undefined ? (input.branch ?? null) : workspace.branch,
        worktreePath:
          workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath,
        linkedPullRequest: null,
        branchPullRequest: null,
        activeProviderThreadId: null,
        historyOrigin: "v1_import",
        movedFrom: {
          environmentId: input.source.environmentId,
          threadId: input.source.threadId,
        },
        ...(workspace && input.subagentBranches?.length
          ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
          : {}),
        ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
        ...(input.autoPlaced === true ? { autoPlaced: true } : {}),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        unsettledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        pinnedAt: input.pin?.pinnedAt ?? null,
        pinOrderKey: input.pin?.orderKey ?? null,
        activeOrderKey: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      landed = yield* sink
        .write({
          events: [
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
              type: "thread.created",
              threadId,
              providerInstanceId: input.modelSelection.instanceId,
              occurredAt: now,
              payload: thread,
            },
            ...historyEvents(threadId, input.messages),
            ...(input.continuationPrompt === undefined
              ? moveEntryEvents(threadId, input, DateTime.formatIso(now))
              : []),
          ],
        })
        .pipe(
          Effect.as(null),
          // A concurrent retry may have written the same events first.
          Effect.catchCause((cause) =>
            threads.getThreadShell(threadId).pipe(
              Effect.orElseSucceed(() => null),
              Effect.filterOrElse(
                (raced): raced is NonNullable<typeof raced> => raced !== null,
                () => Effect.failCause(cause),
              ),
            ),
          ),
          // The checkout was made for a thread that now does not exist.
          Effect.tapError(() => workspace?.undo ?? Effect.void),
          // An interrupt can land after the write committed; the thread then owns the checkout.
          Effect.onInterrupt(() =>
            threads.getThreadShell(threadId).pipe(
              Effect.flatMap((written) =>
                written === null
                  ? (workspace?.undo ?? Effect.void)
                  : (workspace?.commit ?? Effect.void),
              ),
              // A lookup that fails says nothing about the write: keep the checkout.
              Effect.ignore,
            ),
          ),
          Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })),
        );
    }
    // A retry, or the loser of a race, continues the thread only as the import that made it.
    if (landed !== null) {
      if (landed.projectId !== input.projectId) {
        return yield* new ThreadImportProjectMismatchError({
          threadId,
          existingProjectId: landed.projectId,
        });
      }
      if (landed.linkOrigin?.sessionId !== input.linkOrigin?.sessionId) {
        return yield* new ThreadImportOtherLinkError({ threadId });
      }
    }
    if (workspace?.commit !== undefined) {
      yield* workspace.commit;
    }
    const created = landed === null;
    yield* joinPlacementProfile(threadId, input);
    yield* linkPullRequests(threadId, input);
    yield* resumeWatches(threadId, input);
    const runId = yield* startContinuation(threadId, input);
    yield* queueMessages(threadId, input, runId !== null);
    // Only once: a retry must not repeat what the first import did since. One cut off before this
    // step loses the request, as a server restart does.
    if (created) yield* closeAfterTurn(threadId, input, runId);
    return { threadId, projectId: input.projectId, created, runId };
  });

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(crypto, input.source);
    const start = yield* FiberMap.runtime(running)<never>();
    // Nothing yields from this lookup to `start`, so only one import runs per thread.
    const current = FiberMap.getUnsafe(running, threadId);
    if (Option.isSome(current)) {
      yield* Fiber.await(current.value);
      return yield* importThread(input);
    }
    const failed = failedUploads.get(threadId);
    if (failed?.upload !== undefined && failed.upload === uploadOf(input)) {
      return yield* failed.failure;
    }
    failedUploads.delete(threadId);
    return yield* Fiber.join(start(threadId, runImport(threadId, input)));
  });

  /**
   * Queues the messages still waiting there, in order: the first starts unless a continuation
   * already runs or Stop held them there. Ids derive from their place, so a retry queues none twice.
   */
  const queueMessages = (
    threadId: ThreadId,
    input: ImportInput,
    continuing: boolean,
  ): Effect.Effect<void> =>
    Effect.forEach(
      input.queuedMessages ?? [],
      (message, index) =>
        Effect.gen(function* () {
          const commandId = CommandId.make(`command:thread-import:${threadId}:queued:${index}`);
          // A retry finds its uploads claimed already; the dispatch they went with stands.
          if (message.attachments.length > 0 && (yield* threads.hasReceipt(commandId))) return;
          const claimed =
            message.attachments.length === 0 || input.attachments === undefined
              ? { attachments: [], claimedPaths: [] }
              : yield* input.attachments.claim(threadId, message.attachments);
          yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId,
              messageId: MessageId.make(`${threadId}:queued:${index}`),
              text: message.text,
              attachments: claimed.attachments,
              ...(index === 0 ? { modelSelection: input.modelSelection } : {}),
              ...(input.queuedMessagesHeld === true ? { queueHeld: true as const } : {}),
              dispatchMode:
                index === 0 && !continuing && input.queuedMessagesHeld !== true
                  ? { type: "start_immediately" }
                  : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "mcp",
            })
            .pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
              Effect.tapError(
                () => input.attachments?.release(claimed.claimedPaths) ?? Effect.void,
              ),
            );
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("thread-import.queued-message-failed", { threadId, index, cause }),
          ),
        ),
      { discard: true },
    );

  /** Closes it as its agent asked there: once the turn that goes on ends, or now when none does. */
  const closeAfterTurn = (
    threadId: ThreadId,
    input: ImportInput,
    runId: RunId | null,
  ): Effect.Effect<void> =>
    // A turn that could not start leaves its work undone, so the thread stays open.
    input.closeAfterTurn === undefined || (runId === null && input.continuationPrompt !== undefined)
      ? Effect.void
      : threads
          .closeThread({
            action: input.closeAfterTurn,
            threadId,
            commandId: CommandId.make(`command:thread-import:${threadId}:close`),
            byOwnAgent: runId !== null,
            ...(runId === null ? {} : { runId }),
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.close-failed", { threadId, cause }),
            ),
          );

  /** Tags it with its profile before its first send, so placement keeps choosing its account. */
  const joinPlacementProfile = (threadId: ThreadId, input: ImportInput): Effect.Effect<void> =>
    input.placementProfileId === undefined
      ? Effect.void
      : threads
          .dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`command:thread-import:${threadId}:placement`),
            threadId,
            tag: placementTag(input.placementProfileId),
            tagged: true,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.placement-tag-failed", { threadId, cause }),
            ),
          );

  /** Links the pull requests it had there. Ids derive from their place, so a retry links none twice. */
  const linkPullRequests = (threadId: ThreadId, input: ImportInput): Effect.Effect<void> =>
    Effect.forEach(
      input.pullRequests ?? [],
      (link, index) =>
        threads
          .dispatch({
            type: "thread.pull-request.link",
            commandId: CommandId.make(`command:thread-import:${threadId}:pull-request:${index}`),
            threadId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            url: link.url,
            source: link.source,
            ...(link.repositoryWebUrl === undefined
              ? {}
              : { repositoryWebUrl: link.repositoryWebUrl }),
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.pull-request-link-failed", {
                threadId,
                index,
                cause,
              }),
            ),
          ),
      { discard: true },
    );

  /**
   * Watches its pull requests from where they were there, so news that came during the move still
   * wakes it and news it already had does not. A retry finds them watched and changes nothing.
   */
  const resumeWatches = (threadId: ThreadId, input: ImportInput): Effect.Effect<void> =>
    Effect.forEach(
      input.pullRequestWatches ?? [],
      ({ watch, ...key }, index) =>
        threads
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`command:thread-import:${threadId}:watch:${index}`),
            threadId,
            ...key,
            watching: true,
            resume: watch,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.pull-request-watch-failed", {
                threadId,
                index,
                cause,
              }),
            ),
          ),
      { discard: true },
    );

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (threadId: ThreadId, input: ImportInput): Effect.Effect<RunId | null> =>
    input.continuationPrompt === undefined
      ? Effect.succeed(null)
      : threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:thread-import:${threadId}:continue`),
            threadId,
            messageId: threadMoveMessageId(threadId),
            // Names where the thread came from; clients draw this message as the move's divider.
            linkedSender: {
              environmentId: input.source.environmentId,
              threadId: input.source.threadId,
              title: input.title,
            },
            text: input.continuationPrompt,
            attachments: [],
            modelSelection: input.modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            // The user there may have raised the thread's modes since it was imported.
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            Effect.flatMap(() => threads.getThreadRecords(threadId, ["runs"])),
            Effect.map(
              (records) =>
                records.runs.find((run) => run.userMessageId === threadMoveMessageId(threadId))
                  ?.id ?? null,
            ),
            // The thread already exists. Confirm the import even if its first run could not start.
            Effect.catch((cause) =>
              Effect.logWarning("thread-import.continuation-failed", { threadId, cause }).pipe(
                Effect.as(null),
              ),
            ),
          );

  return ThreadImportService.of({ importThread });
});

export const layer = Layer.effect(ThreadImportService, make);
