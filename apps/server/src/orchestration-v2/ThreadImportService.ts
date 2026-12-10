import {
  CommandId,
  EventId,
  threadMoveMessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ProviderThread,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
  type ProviderInteractionMode,
  ProjectId,
  type RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { deriveProviderThread } from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as ImportedHistory from "./importedHistory.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const IMPORT_EVENT_PREFIX = "thread-import:v1";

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

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation. Its history is run-less and
 * marked imported, so the first run gets it as context whatever the provider. Ids derive from
 * the source thread and the handoff, so a retried import returns the first one's thread.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: <E = never>(
      input: OrchestratorMcpThreadImportInput & {
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: Effect.Effect<ImportedWorkspace, E>;
        /** Reads the thread's own history, only when this import creates the thread. */
        readonly historyItems?: Effect.Effect<ReadonlyArray<ImportedHistory.PortableTurnItem>, E>;
        /**
         * Puts the providers' own sessions in place for the thread in its checkout, only when
         * this import creates the thread, and names them. Its runs then resume them.
         */
        readonly installNativeSessions?: (target: {
          readonly threadId: ThreadId;
          readonly worktreePath: string | null;
        }) => Effect.Effect<
          ReadonlyArray<{
            readonly providerInstanceId: ProviderInstanceId;
            readonly driver: ProviderDriverKind;
            readonly nativeId: string;
            readonly movedHistorySeen: number;
            readonly active: boolean;
          }>,
          E
        >;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError | E>;
  }
>()("t3/orchestration-v2/ThreadImportService") {}

const make = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const imports = yield* KeyedLock.make<ThreadId>();

  /** The thread an import of `source` creates here, the same on every retry. */
  const importedThreadId = (source: OrchestratorMcpThreadImportInput["source"]) =>
    crypto
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${source.environmentId}\n${source.threadId}\n${source.handoffId}`,
        ),
      )
      .pipe(
        Effect.map((digest) => ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`)),
        Effect.orDie,
      );

  const historyEvents = (
    threadId: ThreadId,
    items: ReadonlyArray<ImportedHistory.PortableTurnItem>,
    messages: OrchestratorMcpThreadImportInput["messages"],
  ): ReadonlyArray<OrchestrationV2DomainEvent> => [
    ...ImportedHistory.importedItemEvents({
      prefix: IMPORT_EVENT_PREFIX,
      threadId,
      firstIndex: 0,
      items,
    }),
    ...messages.flatMap((message, index) =>
      ImportedHistory.importedMessageEvents({
        prefix: IMPORT_EVENT_PREFIX,
        threadId,
        index: items.length + index,
        message,
      }),
    ),
  ];

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(input.source);
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        let landed = existing;
        if (existing === null) {
          // Read before the checkout, so a history that cannot be read leaves nothing to undo.
          const items = input.historyItems === undefined ? [] : yield* input.historyItems;
          const workspace = input.workspace === undefined ? undefined : yield* input.workspace;
          const worktreePath =
            workspace === undefined ? (input.worktreePath ?? null) : workspace.worktreePath;
          const native =
            input.installNativeSessions === undefined
              ? []
              : yield* input
                  .installNativeSessions({ threadId, worktreePath })
                  .pipe(Effect.tapError(() => workspace?.undo ?? Effect.void));
          const now = yield* DateTime.now;
          const providerThreads = native.map((session) => ({
            active: session.active,
            providerThread: {
              id: deriveProviderThread({
                driver: session.driver,
                providerInstanceId: session.providerInstanceId,
                nativeThreadId: session.nativeId,
              }),
              driver: session.driver,
              providerInstanceId: session.providerInstanceId,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: session.driver,
                nativeId: session.nativeId,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              movedHistorySeen: session.movedHistorySeen,
              forkedFrom: null,
              pendingBackgroundTasks: [],
              createdAt: now,
              updatedAt: now,
            } satisfies OrchestrationV2ProviderThread,
          }));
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
            worktreePath,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId:
              providerThreads.find(({ active }) => active)?.providerThread.id ?? null,
            historyOrigin: "v1_import",
            ...(workspace && input.subagentBranches?.length
              ? { movedSubagentBranches: input.subagentBranches.map(({ branch }) => branch) }
              : {}),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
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
            pinnedAt: null,
            pinOrderKey: null,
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
                ...historyEvents(threadId, items, input.messages),
                ...providerThreads.map(({ providerThread }): OrchestrationV2DomainEvent => ({
                  id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThread.id}`),
                  type: "provider-thread.updated",
                  threadId,
                  driver: providerThread.driver,
                  providerInstanceId: providerThread.providerInstanceId,
                  occurredAt: now,
                  payload: providerThread,
                })),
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
                    written === null ? (workspace?.undo ?? Effect.void) : Effect.void,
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
        return landed === null;
      }),
    );
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created, runId };
  });

  /** Sends the continuation prompt once; a retry replays the same command. */
  const startContinuation = (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ): Effect.Effect<RunId | null> =>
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
