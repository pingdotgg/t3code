import {
  CommandId,
  EventId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadMoveMessageId,
  type OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type OrchestratorMcpThreadImportResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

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

  const uploadOf = (input: ImportInput) => input.bundle?.attachmentId ?? input.scratch;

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
      const { issues, toolOverrides, ...state } = input.state ?? {};
      const fenced = input.linkOrigin !== undefined && linkOriginIsFenced(input.linkOrigin);
      const thread: OrchestrationV2AppThread = {
        ...state,
        ...(issues && {
          issues: issues.map((issue) => ({ ...issue, projectId: input.projectId })),
        }),
        ...(toolOverrides && {
          toolOverrides: fenced
            ? {
                mcpServers: Record.filter(toolOverrides.mcpServers ?? {}, (on) => !on),
                skills: Record.filter(toolOverrides.skills ?? {}, (on) => !on),
              }
            : toolOverrides,
        }),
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
    const runId = yield* startContinuation(threadId, input);
    return { threadId, projectId: input.projectId, created: landed === null, runId };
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
