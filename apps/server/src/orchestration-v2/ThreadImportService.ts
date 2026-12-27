import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  threadMoveMessageId,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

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
  | ThreadImportProjectMismatchError
  | OrchestratorMcpFailure;

/** A checkout an import prepared for its thread. */
export interface ImportedWorkspace {
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly undo: Effect.Effect<void>;
  /** Spends resources (such as a pending upload) only after the thread is durably written. */
  readonly commit?: Effect.Effect<void>;
}

/**
 * Creates a thread here from another environment's conversation, run-less and marked imported.
 * Ids derive from the source thread and the handoff, so a retry returns the first one's thread.
 * An import outlives its request, which a tunnel cuts while a large checkout is prepared: a
 * retry waits for the running import, or hears why preparing its upload failed.
 */
export class ThreadImportService extends Context.Service<
  ThreadImportService,
  {
    readonly importThread: (
      input: OrchestratorMcpThreadImportInput & {
        readonly projectId: ProjectId;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
        readonly linkOrigin: OrchestrationV2LinkOrigin | undefined;
        /** Prepares the thread's checkout, only when this import creates the thread. */
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<ImportedWorkspace, OrchestratorMcpFailure>;
      },
    ) => Effect.Effect<OrchestratorMcpThreadImportResult, ThreadImportError>;
    /**
     * Takes back a running import and refuses later ones, so the source can keep its thread.
     * `stopped` is false when the thread already landed here.
     */
    readonly stopImport: (
      source: OrchestratorMcpThreadImportInput["source"],
    ) => Effect.Effect<{ readonly stopped: boolean }, ThreadImportWriteError>;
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

/** Outlasts the source's retries. A later retry uploads again, which is slower but as safe. */
const REMEMBER_FOR = "10 minutes";

interface ImportRun {
  readonly threadId: ThreadId;
  fiber?: Fiber.Fiber<unknown, unknown>;
  readonly upload: string | undefined;
  readonly outcome: Deferred.Deferred<OrchestratorMcpThreadImportResult, ThreadImportError>;
  workspaceFailed: boolean;
  /** A request waiting for it was cut, so its source may not have heard the outcome. */
  cut: boolean;
}

const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const sink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const crypto = yield* Digest.Digest;
  const imports = yield* KeyedLock.make<ThreadId>();
  const runs = new Map<string, ImportRun>();
  // Losing these in a restart is safe: it also forgets who owns the uploads an import needs.
  const stopped = new Set<ThreadId>();

  const later = (forget: () => void) =>
    Effect.sync(forget).pipe(Effect.delay(REMEMBER_FOR), Effect.forkIn(scope), Effect.asVoid);
  // Built outside the import, whose closures would keep the whole conversation alive.
  const forgetRunLater = (key: string, run: ImportRun) =>
    later(() => {
      if (runs.get(key) === run) runs.delete(key);
    });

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

  const runImport = Effect.fn("ThreadImportService.runImport")(function* (
    threadId: ThreadId,
    input: Parameters<ThreadImportService["Service"]["importThread"]>[0],
  ) {
    const created = yield* imports.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause })));
        let landed = existing;
        let workspace: ImportedWorkspace | undefined;
        if (existing === null) {
          if (stopped.has(threadId)) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "This move was stopped.",
            });
          }
          workspace = input.workspace === undefined ? undefined : yield* input.workspace(threadId);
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
        return landed === null;
      }),
    );
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created, runId };
  });

  const importThread: ThreadImportService["Service"]["importThread"] = Effect.fn(
    "ThreadImportService.importThread",
  )(function* (input) {
    const threadId = yield* importedThreadId(crypto, input.source);
    // Another project or link must reach the checks that refuse it, not share this outcome.
    const key = `${threadId}\n${input.projectId}\n${input.linkOrigin?.sessionId ?? ""}`;
    const upload = input.bundle?.attachmentId ?? input.scratch;
    const run = yield* Effect.suspend(() => {
      const current = runs.get(key);
      // A failed workspace spent its upload, so only another upload is worth a new run.
      if (current && (!current.workspaceFailed || current.upload === upload)) {
        return Effect.succeed(current);
      }
      const run: ImportRun = {
        threadId,
        upload,
        outcome: Deferred.makeUnsafe(),
        workspaceFailed: false,
        cut: false,
      };
      runs.set(key, run);
      const { workspace } = input;
      const importing = runImport(threadId, {
        ...input,
        ...(workspace && {
          workspace: (id: ThreadId) =>
            workspace(id).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  run.workspaceFailed = true;
                }),
              ),
            ),
        }),
      });
      return Effect.withFiber((fiber) => {
        run.fiber = fiber;
        return importing;
      }).pipe(
        Effect.onExit((exit) => {
          const unheard = run.workspaceFailed && run.cut;
          if (!unheard && runs.get(key) === run) runs.delete(key);
          return Deferred.done(run.outcome, exit).pipe(
            Effect.andThen(unheard ? forgetRunLater(key, run) : Effect.void),
          );
        }),
        Effect.forkIn(scope),
        Effect.as(run),
      );
    }).pipe(Effect.uninterruptible);
    return yield* Deferred.await(run.outcome).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          run.cut = true;
        }),
      ),
    );
  });

  const stopImport: ThreadImportService["Service"]["stopImport"] = Effect.fn(
    "ThreadImportService.stopImport",
  )(function* (source) {
    const threadId = yield* importedThreadId(crypto, source);
    if (!stopped.has(threadId)) {
      stopped.add(threadId);
      yield* later(() => stopped.delete(threadId));
    }
    // A run with no fiber yet has not read `stopped`, so it refuses itself.
    for (const run of runs.values()) {
      if (run.threadId === threadId && run.fiber) yield* Fiber.interrupt(run.fiber);
    }
    const landed = yield* imports.withLock(
      threadId,
      threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new ThreadImportWriteError({ threadId, cause }))),
    );
    return { stopped: landed === null };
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

  return ThreadImportService.of({ importThread, stopImport });
});

export const layer = Layer.effect(ThreadImportService, make);
