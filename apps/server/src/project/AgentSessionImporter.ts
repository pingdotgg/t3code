import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type AgentSessionImportInput,
  type AgentSessionImportSource,
  type AgentSessionImportResult,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as PaseoAgentTitles from "./PaseoAgentTitles.ts";
import * as ProjectService from "./ProjectService.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

type ScannedOutcome = {
  readonly outcome: AgentSessionScanner.AgentSessionRecentThread;
  /** The folder the scan read, where the session keeps working unless it ran in a worktree. */
  readonly folder: string;
};
type ScannedImportable = ScannedOutcome & {
  readonly outcome: Extract<AgentSessionScanner.AgentSessionRecentThread, { _tag: "Importable" }>;
};

const isImportable = (scanned: ScannedOutcome): scanned is ScannedImportable =>
  scanned.outcome._tag === "Importable";

/** Negative when `left` matters more: more messages the person typed, then the more recent. */
const byImportance = (left: ScannedImportable, right: ScannedImportable) =>
  right.outcome.thread.typedMessageCount - left.outcome.thread.typedMessageCount ||
  right.outcome.thread.updatedAt.localeCompare(left.outcome.thread.updatedAt);

/**
 * Reads every session once and keeps only the `top` most important conversations, less those
 * the project already holds, so a repeated call imports nothing new.
 */
const collectTop = Effect.fnUntraced(function* <E>(
  scanned: Stream.Stream<ScannedOutcome, E>,
  top: number,
) {
  const best: Array<ScannedImportable> = [];
  const rest: Array<ScannedOutcome> = [];
  yield* Stream.runForEach(scanned, (entry) =>
    Effect.sync(() => {
      if (!isImportable(entry)) {
        rest.push(entry);
        return;
      }
      const index = best.findIndex((held) => byImportance(entry, held) < 0);
      if (index === -1) {
        if (best.length < top) best.push(entry);
        return;
      }
      best.splice(index, 0, entry);
      if (best.length > top) best.pop();
    }),
  );
  const held = rest.filter((entry) => entry.outcome._tag === "AlreadyImported").length;
  return { chosen: best.slice(0, Math.max(0, top - held)), rest };
});

const rankedConversation = ({ outcome, folder }: ScannedImportable) => ({
  folder,
  typedMessageCount: outcome.thread.typedMessageCount,
  lastActiveAt: outcome.thread.updatedAt,
  firstTypedMessage: outcome.thread.firstTypedMessage ?? "",
});

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

const messageEvents = (input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistory.ImportedHistoryMessage;
}) => ImportedHistory.importedMessageEvents({ prefix: IMPORT_EVENT_PREFIX, ...input });

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readPaseoAgentTitles = PaseoAgentTitles.readPaseoAgentTitles().pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  // Copies through a staged name, so a resume never reads a half copy; an existing target is
  // never replaced.
  const placeCopy = Effect.fnUntraced(function* (from: string, to: string) {
    if (yield* fileSystem.exists(to)) return;
    const staged = `${to}.import-${process.pid}`;
    yield* fileSystem.copy(from, staged).pipe(
      Effect.andThen(fileSystem.rename(staged, to)),
      Effect.onError(() =>
        fileSystem.remove(staged, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });
  // Claude Code finds a session in the projects folder named after the cwd it resumes in. A
  // transcript a Windows agent wrote in WSL sits under its UNC or drive path's folder, so the
  // thread gets a copy where a resume in its project looks, with the session's folder of tool
  // results and subagent transcripts beside it.
  const placeClaudeTranscript = Effect.fn("AgentSessionImporter.placeClaudeTranscript")(
    function* (filePath: string, cwd: string) {
      if (!filePath.endsWith(".jsonl")) return;
      const targetDir = path.join(
        path.dirname(path.dirname(filePath)),
        cwd.replace(/[^a-zA-Z0-9]/g, "-"),
      );
      if (targetDir === path.dirname(filePath)) return;
      yield* fileSystem.makeDirectory(targetDir, { recursive: true });
      const sessionDir = filePath.slice(0, -".jsonl".length);
      if (yield* fileSystem.exists(sessionDir)) {
        yield* placeCopy(sessionDir, path.join(targetDir, path.basename(sessionDir)));
      }
      yield* placeCopy(filePath, path.join(targetDir, path.basename(filePath)));
    },
    (effect, filePath) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("an imported Claude session cannot be resumed from its project", {
            filePath,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
  );
  // A session T3 already continued changes its transcript, so the transcript no longer matches
  // the imported one; its thread has runs and holds that session already.
  const heldByThread = (
    outcome: AgentSessionScanner.AgentSessionRecentThread,
  ): Effect.Effect<AgentSessionScanner.AgentSessionRecentThread, AgentSessionScanError> =>
    outcome._tag !== "Importable"
      ? Effect.succeed(outcome)
      : orchestrator
          .getThreadRecords(
            ThreadId.make(
              `import:${outcome.source.providerInstanceId}:${outcome.source.providerSessionId}`,
            ),
            ["runs"],
          )
          .pipe(
            Effect.map((existing): AgentSessionScanner.AgentSessionRecentThread =>
              existing.thread.deletedAt === null && existing.runs.length > 0
                ? { _tag: "AlreadyImported", source: outcome.source }
                : outcome,
            ),
            Effect.catch((cause) =>
              isProjectionStoreThreadNotFoundError(cause.cause)
                ? Effect.succeed(outcome)
                : Effect.fail(new AgentSessionScanError({ operation: "read-projects", cause })),
            ),
          );
  const scanFolders = (
    folders: ReadonlyArray<string>,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
    options: { readonly includeOlder: boolean; readonly unbounded?: boolean },
  ): Stream.Stream<ScannedOutcome, AgentSessionScanError> =>
    Stream.fromIterable(folders).pipe(
      Stream.flatMap((folder) =>
        scanner
          .recentThreads(folder, completedSources, options)
          .pipe(
            Stream.mapEffect((outcome) =>
              heldByThread(outcome).pipe(Effect.map((held) => ({ outcome: held, folder }))),
            ),
          ),
      ),
    );

  // What an import would bring in, importing nothing; `importedCount` is that count.
  const countImportable = Effect.fnUntraced(function* (
    folders: ReadonlyArray<string>,
    completedSources: ReadonlyArray<AgentSessionImportSource>,
    includeOlder: boolean | undefined,
    top: number | undefined,
  ) {
    if (top !== undefined) {
      const { chosen, rest } = yield* collectTop(
        scanFolders(folders, completedSources, { includeOlder: true, unbounded: true }),
        top,
      );
      return {
        importedCount: chosen.length,
        skippedCount: rest.filter((entry) => entry.outcome._tag === "Skipped").length,
        ranked: chosen.map(rankedConversation),
      } satisfies AgentSessionImportResult;
    }
    let wouldImport = 0;
    let unreadable = 0;
    yield* Stream.runForEach(
      scanFolders(folders, completedSources, {
        includeOlder: includeOlder === true,
        // A bulk import repeats until none is left, so its count covers every batch.
        unbounded: includeOlder === true,
      }),
      ({ outcome }) =>
        Effect.sync(() => {
          if (outcome._tag === "Importable") wouldImport += 1;
          if (outcome._tag === "Skipped") unreadable += 1;
        }),
    );
    return {
      importedCount: wouldImport,
      skippedCount: unreadable,
    } satisfies AgentSessionImportResult;
  });

  /** Counts a folder's sessions that would import into a project made for it. */
  const countFolderSessions = Effect.fn("AgentSessionImporter.countFolderSessions")(
    function* (input: {
      readonly workspaceRoot: string;
      readonly includeOlder?: boolean;
      readonly top?: number;
    }) {
      return yield* countImportable([input.workspaceRoot], [], input.includeOlder, input.top);
    },
  );

  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    const completedSources = (yield* Effect.forEach(runtimeRows, (runtime) => {
      const imported = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(Option.flatMapNullishOr((payload) => payload.importedTranscripts));
      if (Option.isNone(imported) || imported.value.length === 0) return Effect.succeed([]);
      return orchestrator.getThreadRecords(runtime.threadId, []).pipe(
        Effect.map(({ thread }) =>
          thread.projectId === input.projectId && thread.deletedAt === null ? imported.value : [],
        ),
        Effect.catch((cause) =>
          isProjectionStoreThreadNotFoundError(cause.cause)
            ? Effect.succeed([])
            : Effect.fail(new AgentSessionScanError({ operation: "read-projects", cause })),
        ),
      );
    })).flat();
    const folders = input.folders ?? [project.workspaceRoot];
    if (input.dryRun === true) {
      return yield* countImportable(folders, completedSources, input.includeOlder, input.top);
    }
    const projectRoot = normalizeProjectPathForComparison(project.workspaceRoot);
    // Read once, and only when a thread is created.
    const paseoTitles = yield* Effect.cached(readPaseoAgentTitles);
    // A session picked by `top` is one the user means to work in, so it arrives active; any
    // other import brings back history the user did not pick, so it arrives settled.
    const arrivesSettled = input.top === undefined;
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let skippedCount = 0;

    const importOutcome = Effect.fnUntraced(function* ({ outcome, folder }: ScannedOutcome) {
      if (outcome._tag === "Skipped") {
        skippedCount += 1;
        return;
      }
      const source = outcome.source;
      const threadId = ThreadId.make(
        `import:${source.providerInstanceId}:${source.providerSessionId}`,
      );
      if (outcome._tag === "AlreadyImported") {
        importedThreadIds.add(threadId);
        return;
      }
      if (outcome._tag === "Duplicate") {
        if (importedThreadIds.has(threadId)) {
          yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
        }
        return;
      }

      const imported = yield* Effect.gen(function* () {
        const thread = outcome.thread;
        if (
          thread.source === "claudeAgent" &&
          !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
        ) {
          return yield* new AgentSessionUnresumableSessionError({
            source: thread.source,
            providerSessionId: thread.providerSessionId,
          });
        }
        const driver = ProviderDriverKind.make(thread.source);
        // Pi resumes by session file path; its session UUID only names the thread.
        const nativeThreadId = thread.source === "pi" ? source.filePath : thread.providerSessionId;
        // A session from another checkout of the repository keeps working in that checkout.
        const checkout =
          outcome.worktree?.path ??
          (normalizeProjectPathForComparison(folder) === projectRoot ? null : folder);
        const cwd = checkout ?? project.workspaceRoot;
        const persistRuntime = (
          thread.source === "claudeAgent" && outcome.windowsCwd
            ? placeClaudeTranscript(source.filePath, cwd)
            : Effect.void
        ).pipe(
          Effect.andThen(
            runtimes.upsert(
              {
                threadId,
                providerName: driver,
                providerInstanceId: thread.providerInstanceId,
                adapterKey: driver,
                runtimeMode,
                status: "stopped",
                lastSeenAt: thread.updatedAt,
                resumeCursor:
                  thread.source === "claudeAgent"
                    ? { threadId, resume: thread.providerSessionId }
                    : { threadId: nativeThreadId },
                runtimePayload: { cwd },
              },
              { onConflict: "ignore" },
            ),
          ),
        );
        const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
        if (Option.isSome(existing)) {
          if (existing.value.thread.projectId !== input.projectId) {
            return yield* new AgentSessionThreadProjectConflictError({
              threadId,
              expectedProjectId: input.projectId,
              actualProjectId: existing.value.thread.projectId,
            });
          }
          if (existing.value.thread.historyOrigin !== "v1_import") {
            return yield* new AgentSessionThreadModifiedError({ threadId });
          }
        }
        if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
          // A transcript can change after the import. A thread without runs holds only
          // imported history, so it takes the changed messages; record the transcript
          // only once the thread holds exactly its messages.
          const current = yield* threadCommands.withLock(
            threadId,
            Effect.gen(function* () {
              const { messages: stored, runs } = yield* orchestrator.getThreadRecords(threadId, [
                "messages",
                "runs",
              ]);
              const changed = thread.messages.flatMap((message, index) =>
                stored[index]?.role === message.role && stored[index]?.text === message.text
                  ? []
                  : messageEvents({ threadId, index, message }),
              );
              if (changed.length === 0 && stored.length === thread.messages.length) return true;
              if (runs.length > 0 || stored.length > thread.messages.length) return false;
              const events = [
                ...(thread.omittedMessageCount > 0
                  ? [
                      historyTruncatedEvent({
                        threadId,
                        at: existing.value.thread.createdAt,
                        omittedMessageCount: thread.omittedMessageCount,
                      }),
                    ]
                  : []),
                ...changed,
              ];
              // Import event ids name a message slot, and a slot's later revisions need their own.
              yield* eventSink.write({
                events: yield* Effect.forEach(events, (event) =>
                  Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                    ...event,
                    id,
                  })),
                ),
              });
              return true;
            }),
          );
          if (!current) return false;
          yield* persistRuntime;
          yield* runtimes.recordImportedTranscript({ threadId, source });
          importedThreadIds.add(threadId);
          return null;
        }

        const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
        const providerThreadId = idAllocator.derive.providerThread({
          driver,
          providerInstanceId: thread.providerInstanceId,
          nativeThreadId,
        });
        const createdAt = dateTime(thread.createdAt);
        const updatedAt = dateTime(thread.updatedAt);
        const title =
          (yield* paseoTitles).get(thread.providerSessionId) ??
          PaseoAgentTitles.withoutForkSuffix(thread.title);
        const appThread: OrchestrationV2AppThread = {
          createdBy: "system",
          creationSource: "server",
          id: threadId,
          projectId: input.projectId,
          title: title === "" ? "Untitled thread" : title,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: { instanceId: thread.providerInstanceId, model },
          runtimeMode,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: outcome.worktree?.branch ?? null,
          worktreePath: checkout,
          linkedPullRequest: null,
          branchPullRequest: null,
          activeProviderThreadId: providerThreadId,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt,
          updatedAt,
          archivedAt: null,
          settledOverride: arrivesSettled ? "settled" : null,
          settledAt: arrivesSettled ? updatedAt : null,
          unsettledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pinnedAt: null,
          pinOrderKey: null,
          activeOrderKey: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const providerThread: OrchestrationV2ProviderThread = {
          id: providerThreadId,
          driver,
          providerInstanceId: thread.providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver,
            nativeId: nativeThreadId,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt,
          updatedAt,
        };

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
            type: "thread.created",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: createdAt,
            payload: appThread,
          },
          ...(thread.omittedMessageCount > 0
            ? [
                historyTruncatedEvent({
                  threadId,
                  at: createdAt,
                  omittedMessageCount: thread.omittedMessageCount,
                }),
              ]
            : []),
          ...thread.messages.flatMap((message, index) =>
            messageEvents({ threadId, index, message }),
          ),
          {
            id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThreadId}`),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: updatedAt,
            payload: providerThread,
          },
        ];
        // A deleted thread comes back as its transcript alone. Finish its purge, then create
        // it again in the tombstone: clients reload a thread whose replay holds a creation.
        const committed = Option.isNone(existing)
          ? yield* eventSink.write({ unlessNativeThreadOwned: providerThread, events })
          : yield* threadCommands.withLock(
              threadId,
              Effect.gen(function* () {
                yield* maintenance.purgeDeletedThread(threadId);
                // The purge leaves a thread that a live fork still shows or that queued teardown
                // still reads; its title marks one that ran. That teardown works by thread id,
                // so it must not find the thread restored.
                const kept = yield* orchestrator.getThreadRecords(threadId, []);
                if (
                  kept.thread.deletedAt === null ||
                  kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
                ) {
                  return null;
                }
                // The tombstone keeps the first import's creation event, and its id with it.
                return yield* eventSink.write({
                  unlessNativeThreadOwned: providerThread,
                  events: yield* Effect.forEach(events, (event) =>
                    Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                      ...event,
                      id,
                    })),
                  ),
                });
              }),
            );
        if (committed === null) return false;
        if (committed.length === 0) return null;
        yield* persistRuntime;
        yield* runtimes.recordImportedTranscript({ threadId, source });
        return true;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not import an agent session", {
            provider: outcome.thread.source,
            sessionId: outcome.thread.providerSessionId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (imported === true) {
        importedThreadIds.add(threadId);
        importedCount += 1;
      } else if (imported === false) {
        skippedCount += 1;
      }
    });

    if (input.top === undefined) {
      yield* Stream.runForEach(
        scanFolders(folders, completedSources, { includeOlder: input.includeOlder === true }),
        importOutcome,
      );
      return { importedCount, skippedCount } satisfies AgentSessionImportResult;
    }
    const { chosen, rest } = yield* collectTop(
      scanFolders(folders, completedSources, { includeOlder: true, unbounded: true }),
      input.top,
    );
    // Imports before duplicates, so a copy of an imported session records its transcript.
    yield* Effect.forEach(
      [
        ...rest.filter((entry) => entry.outcome._tag !== "Duplicate"),
        ...chosen,
        ...rest.filter((entry) => entry.outcome._tag === "Duplicate"),
      ],
      importOutcome,
      { discard: true },
    );
    return {
      importedCount,
      skippedCount,
      ranked: chosen.map(rankedConversation),
    } satisfies AgentSessionImportResult;
  });

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap((session) => session.readThreadSnapshot({ providerThread })),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return {
    importRecentAgentThreads,
    importNativeHistory,
    countFolderSessions,
    scan: scanner.scan,
  };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
