import {
  COORDINATOR_ROLLOVER_SEED_MAX_CHARS,
  CoordinatorRollingSummary,
  CoordinatorRollingSummarySource,
  CoordinatorRolloverError,
  CoordinatorRolloverReason,
  IsoDateTime,
  MessageId,
  ModelSelection,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  resolveCoordinatorRolloverSettings,
  type CoordinatorContextStatus,
  type CoordinatorRolloverNotice,
  type CoordinatorRolloverTriggerInput,
  type CoordinatorRolloverTriggerResult,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import * as ProjectContextService from "../project/ProjectContextService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import {
  buildCoordinatorRolloverSeed,
  buildCoordinatorSummaryPrompt,
  deduplicateMemoryCandidates,
  deterministicCoordinatorSummary,
  estimateTokenCount,
  evaluateCoordinatorContextStatus,
  extractCompletedTurnPairs,
  formatRolloverNoticeSummary,
  isCoordinatorThread,
  isRollingSummaryInvalidatedByRollback,
  normalizeGeneratedSummary,
  selectCheapestSummaryModel,
  shouldAutoRefreshRollingSummary,
  type CoordinatorRolloverRecords,
} from "./CoordinatorRollover.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const StringArrayFromJson = Schema.fromJsonString(Schema.Array(Schema.String));
const NullableModelSelectionFromJson = Schema.NullOr(Schema.fromJsonString(ModelSelection));
const encodeStringArrayJson = Schema.encodeSync(StringArrayFromJson);
const encodeModelSelectionJson = Schema.encodeSync(Schema.fromJsonString(ModelSelection));

const SummaryRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  summaryText: Schema.String,
  openItems: StringArrayFromJson,
  keyDecisions: StringArrayFromJson,
  userPreferences: StringArrayFromJson,
  lastSummarizedRunOrdinal: NonNegativeInt,
  pendingManualRollover: Schema.Number,
  source: CoordinatorRollingSummarySource,
  summaryModelSelection: NullableModelSelectionFromJson,
  updatedAt: IsoDateTime,
});

const SeedRow = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  seedText: Schema.String,
  reason: CoordinatorRolloverReason,
  beforeTokenCount: Schema.NullOr(NonNegativeInt),
  afterTokenCount: Schema.NullOr(NonNegativeInt),
  createdAt: IsoDateTime,
});

const ROLLOVER_STATUS_EVENT_TYPES: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "provider-thread.updated",
  "provider-turn.updated",
  "runtime-request.updated",
  "context-transfer.created",
  "context-transfer.updated",
  "thread.metadata-updated",
  "thread.model-selection-updated",
  "thread.provider-switched",
  "subagent.updated",
]);

export interface PreparedCoordinatorRolloverDispatch {
  readonly freshContext: true;
  readonly coordinatorRollover: CoordinatorRolloverNotice;
}

export class CoordinatorRolloverService extends Context.Service<
  CoordinatorRolloverService,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeChanges: (threadId: ThreadId) => Stream.Stream<number>;
    readonly getRollingSummary: (
      threadId: ThreadId,
    ) => Effect.Effect<CoordinatorRollingSummary | null, CoordinatorRolloverError>;
    readonly getStatus: (
      threadId: ThreadId,
    ) => Effect.Effect<CoordinatorContextStatus, CoordinatorRolloverError>;
    readonly refreshSummary: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly summary: CoordinatorRollingSummary | null; readonly refreshed: boolean },
      CoordinatorRolloverError
    >;
    readonly triggerRollover: (
      input: CoordinatorRolloverTriggerInput,
    ) => Effect.Effect<CoordinatorRolloverTriggerResult, CoordinatorRolloverError>;
    readonly prepareDispatchRollover: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly freshContext?: boolean | undefined;
      readonly idleCompaction?: unknown;
      readonly scheduledTaskId?: unknown;
      readonly notification?: unknown;
      readonly delegatedCompletion?: unknown;
      readonly createdBy?: string | undefined;
    }) => Effect.Effect<PreparedCoordinatorRolloverDispatch | null>;
    readonly getSeedForMessage: (messageId: MessageId) => Effect.Effect<string | null>;
    readonly resolveSeedForMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly beforeRunOrdinal?: number | undefined;
    }) => Effect.Effect<string | null>;
  }
>()("t3/orchestration-v2/CoordinatorRolloverService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const projectContextOpt = yield* Effect.serviceOption(
    ProjectContextService.ProjectContextService,
  );
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const textGenerationOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const summaryLocks = new Map<ThreadId, Semaphore.Semaphore>();
  const changeStreams = new Map<
    ThreadId,
    { readonly pubsub: PubSub.PubSub<number>; subscribers: number }
  >();
  let changeRevision = 0;

  const notifyChanged = (threadId: ThreadId) =>
    Effect.suspend(() => {
      changeRevision += 1;
      const entry = changeStreams.get(threadId);
      return entry === undefined
        ? Effect.void
        : PubSub.publish(entry.pubsub, changeRevision).pipe(Effect.asVoid);
    });

  const notifyAllChanged = () =>
    Effect.suspend(() => {
      if (changeStreams.size === 0) return Effect.void;
      changeRevision += 1;
      const revision = changeRevision;
      return Effect.forEach(
        changeStreams.values(),
        (entry) => PubSub.publish(entry.pubsub, revision).pipe(Effect.asVoid),
        { discard: true },
      );
    });

  const subscribeChanges: CoordinatorRolloverService["Service"]["subscribeChanges"] = (threadId) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const existing = changeStreams.get(threadId);
          const entry = existing ?? { pubsub: yield* PubSub.sliding<number>(1), subscribers: 0 };
          const subscription = yield* PubSub.subscribe(entry.pubsub);
          if (existing === undefined) {
            changeStreams.set(threadId, entry);
          }
          entry.subscribers += 1;
          return { entry, subscription };
        }),
        ({ entry }) =>
          Effect.sync(() => {
            entry.subscribers -= 1;
            if (entry.subscribers === 0 && changeStreams.get(threadId) === entry) {
              changeStreams.delete(threadId);
            }
          }),
      ).pipe(Effect.map(({ subscription }) => Stream.fromSubscription(subscription))),
    );

  const withSummaryLock = Effect.fn("CoordinatorRolloverService.withSummaryLock")(function* <
    A,
    E,
    R,
  >(threadId: ThreadId, effect: Effect.Effect<A, E, R>) {
    let lock = summaryLocks.get(threadId);
    if (lock === undefined) {
      lock = yield* Semaphore.make(1);
      summaryLocks.set(threadId, lock);
    }
    return yield* lock.withPermits(1)(effect);
  });

  const findSummaryRow = SqlSchema.findOneOption({
    Request: ThreadId,
    Result: SummaryRow,
    execute: (threadId) => sql`
      SELECT
        thread_id AS "threadId",
        project_id AS "projectId",
        summary_text AS "summaryText",
        open_items_json AS "openItems",
        key_decisions_json AS "keyDecisions",
        user_preferences_json AS "userPreferences",
        last_summarized_run_ordinal AS "lastSummarizedRunOrdinal",
        pending_manual_rollover AS "pendingManualRollover",
        source AS "source",
        summary_model_json AS "summaryModelSelection",
        updated_at AS "updatedAt"
      FROM coordinator_rolling_summaries
      WHERE thread_id = ${threadId}
    `,
  });

  const findSeedRow = SqlSchema.findOneOption({
    Request: MessageId,
    Result: SeedRow,
    execute: (messageId) => sql`
      SELECT
        message_id AS "messageId",
        thread_id AS "threadId",
        seed_text AS "seedText",
        reason AS "reason",
        before_token_count AS "beforeTokenCount",
        after_token_count AS "afterTokenCount",
        created_at AS "createdAt"
      FROM coordinator_rollover_seeds
      WHERE message_id = ${messageId}
    `,
  });

  const toSummary = (row: typeof SummaryRow.Type): CoordinatorRollingSummary => ({
    threadId: row.threadId,
    projectId: row.projectId,
    summaryText: row.summaryText,
    openItems: row.openItems,
    keyDecisions: row.keyDecisions,
    userPreferences: row.userPreferences,
    lastSummarizedRunOrdinal: row.lastSummarizedRunOrdinal,
    pendingManualRollover: row.pendingManualRollover !== 0,
    source: row.source,
    summaryModelSelection: row.summaryModelSelection,
    updatedAt: row.updatedAt,
  });

  const loadThread = Effect.fn("CoordinatorRolloverService.loadThread")(function* (
    threadId: ThreadId,
  ) {
    return yield* projections.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorRolloverError({
            operation: "load-thread",
            threadId,
            message: `Failed to load thread ${threadId} for coordinator rollover.`,
            cause,
          }),
      ),
    );
  });

  const readSettings = Effect.fn("CoordinatorRolloverService.readSettings")(function* (
    threadId: ThreadId,
  ) {
    return yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorRolloverError({
            operation: "read-settings",
            threadId,
            message: "Failed to read server settings.",
            cause,
          }),
      ),
    );
  });

  const loadRecords = Effect.fn("CoordinatorRolloverService.loadRecords")(function* (
    threadId: ThreadId,
  ) {
    return yield* projections
      .getThreadRecords(threadId, [
        "runs",
        "messages",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
        "contextTransfers",
        "subagents",
      ])
      .pipe(
        Effect.mapError(
          (cause) =>
            new CoordinatorRolloverError({
              operation: "load-thread",
              threadId,
              message: `Failed to load thread ${threadId} for coordinator rollover.`,
              cause,
            }),
        ),
      );
  });

  const loadRuns = Effect.fn("CoordinatorRolloverService.loadRuns")(function* (threadId: ThreadId) {
    return yield* projections.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorRolloverError({
            operation: "load-thread",
            threadId,
            message: `Failed to load runs for thread ${threadId} for coordinator rollover.`,
            cause,
          }),
      ),
    );
  });

  const readRawRollingSummary = Effect.fn("CoordinatorRolloverService.readRawRollingSummary")(
    function* (threadId: ThreadId) {
      const row = yield* findSummaryRow(threadId).pipe(
        Effect.mapError(
          (cause) =>
            new CoordinatorRolloverError({
              operation: "read-summary",
              threadId,
              message: `Failed to read rolling summary for thread ${threadId}.`,
              cause,
            }),
        ),
      );
      return Option.isSome(row) ? toSummary(row.value) : null;
    },
  );

  const deleteSummaryRow = Effect.fn("CoordinatorRolloverService.deleteSummaryRow")(function* (
    threadId: ThreadId,
  ) {
    yield* sql`
      DELETE FROM coordinator_rolling_summaries
      WHERE thread_id = ${threadId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorRolloverError({
            operation: "save-summary",
            threadId,
            message: `Failed to invalidate rolling summary for thread ${threadId}.`,
            cause,
          }),
      ),
    );
    yield* notifyChanged(threadId);
  });

  const saveSummary = Effect.fn("CoordinatorRolloverService.saveSummary")(function* (
    summary: CoordinatorRollingSummary,
  ) {
    const modelJson =
      summary.summaryModelSelection === null
        ? null
        : encodeModelSelectionJson(summary.summaryModelSelection);
    yield* sql`
      INSERT INTO coordinator_rolling_summaries (
        thread_id, project_id, summary_text, open_items_json, key_decisions_json,
        user_preferences_json, last_summarized_run_ordinal, pending_manual_rollover,
        source, summary_model_json, updated_at
      )
      VALUES (
        ${summary.threadId},
        ${summary.projectId},
        ${summary.summaryText},
        ${encodeStringArrayJson(summary.openItems)},
        ${encodeStringArrayJson(summary.keyDecisions)},
        ${encodeStringArrayJson(summary.userPreferences)},
        ${summary.lastSummarizedRunOrdinal},
        ${summary.pendingManualRollover ? 1 : 0},
        ${summary.source},
        ${modelJson},
        ${summary.updatedAt}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        project_id = excluded.project_id,
        summary_text = excluded.summary_text,
        open_items_json = excluded.open_items_json,
        key_decisions_json = excluded.key_decisions_json,
        user_preferences_json = excluded.user_preferences_json,
        last_summarized_run_ordinal = excluded.last_summarized_run_ordinal,
        pending_manual_rollover = excluded.pending_manual_rollover,
        source = excluded.source,
        summary_model_json = excluded.summary_model_json,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.mapError(
        (cause) =>
          new CoordinatorRolloverError({
            operation: "save-summary",
            threadId: summary.threadId,
            message: `Failed to save rolling summary for thread ${summary.threadId}.`,
            cause,
          }),
      ),
    );
    yield* notifyChanged(summary.threadId);
  });

  const clearStaleSummaryLocked = Effect.fn("CoordinatorRolloverService.clearStaleSummaryLocked")(
    function* (existing: CoordinatorRollingSummary) {
      if (!existing.pendingManualRollover) {
        yield* deleteSummaryRow(existing.threadId);
        return null;
      }
      const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const cleared: CoordinatorRollingSummary = {
        threadId: existing.threadId,
        projectId: existing.projectId,
        summaryText: "",
        openItems: [],
        keyDecisions: [],
        userPreferences: [],
        lastSummarizedRunOrdinal: NonNegativeInt.make(0),
        pendingManualRollover: true,
        source: "deterministic",
        summaryModelSelection: null,
        updatedAt: now,
      };
      yield* saveSummary(cleared);
      return cleared;
    },
  );

  const reconcileSummaryForRuns = Effect.fn("CoordinatorRolloverService.reconcileSummaryForRuns")(
    function* (
      threadId: ThreadId,
      runs: ReadonlyArray<OrchestrationV2Run>,
      preloadedSummary?: CoordinatorRollingSummary | null,
    ) {
      const candidate =
        preloadedSummary !== undefined ? preloadedSummary : yield* readRawRollingSummary(threadId);
      if (!isRollingSummaryInvalidatedByRollback(candidate, runs)) {
        return { summary: candidate, invalidated: false };
      }
      return yield* withSummaryLock(
        threadId,
        Effect.gen(function* () {
          const current = yield* readRawRollingSummary(threadId);
          if (!isRollingSummaryInvalidatedByRollback(current, runs) || current === null) {
            return { summary: current, invalidated: false };
          }
          const cleared = yield* clearStaleSummaryLocked(current);
          return { summary: cleared, invalidated: true };
        }),
      );
    },
  );

  const getRollingSummary: CoordinatorRolloverService["Service"]["getRollingSummary"] = Effect.fn(
    "CoordinatorRolloverService.getRollingSummary",
  )(function* (threadId) {
    const raw = yield* readRawRollingSummary(threadId);
    if (raw === null || raw.lastSummarizedRunOrdinal <= 0) {
      return raw;
    }
    const { runs } = yield* loadRuns(threadId);
    const reconciled = yield* reconcileSummaryForRuns(threadId, runs, raw);
    return reconciled.summary;
  });

  const setPendingManualRollover = Effect.fn("CoordinatorRolloverService.setPendingManualRollover")(
    function* (
      threadId: ThreadId,
      projectId: ProjectId,
      armed: boolean,
      runs?: ReadonlyArray<OrchestrationV2Run>,
    ) {
      return yield* withSummaryLock(
        threadId,
        Effect.gen(function* () {
          const rawExisting = yield* readRawRollingSummary(threadId);
          const existing =
            runs !== undefined && isRollingSummaryInvalidatedByRollback(rawExisting, runs)
              ? null
              : rawExisting;
          const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const next: CoordinatorRollingSummary = existing
            ? { ...existing, pendingManualRollover: armed, updatedAt: now }
            : {
                threadId,
                projectId,
                summaryText: "",
                openItems: [],
                keyDecisions: [],
                userPreferences: [],
                lastSummarizedRunOrdinal: NonNegativeInt.make(0),
                pendingManualRollover: armed,
                source: "deterministic",
                summaryModelSelection: null,
                updatedAt: now,
              };
          yield* saveSummary(next);
          return next;
        }),
      );
    },
  );

  const resolveProjectCwd = Effect.fn("CoordinatorRolloverService.resolveProjectCwd")(function* (
    projectId: ProjectId,
  ) {
    if (Option.isNone(projectServiceOpt)) return process.cwd();
    const project = yield* projectServiceOpt.value
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : process.cwd();
  });

  const refreshSummaryForRecords = Effect.fn("CoordinatorRolloverService.refreshSummaryForRecords")(
    function* (
      records: CoordinatorRolloverRecords,
      options?: { readonly beforeRunOrdinal?: number | undefined },
    ) {
      const threadId = records.thread.id;
      const projectId = records.thread.projectId;
      return yield* withSummaryLock(
        threadId,
        Effect.gen(function* () {
          const currentSettings = yield* settings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new CoordinatorRolloverError({
                  operation: "read-settings",
                  threadId,
                  message: "Failed to read server settings.",
                  cause,
                }),
            ),
          );
          const providerDisplayName =
            currentSettings.providerInstances[records.thread.modelSelection.instanceId]
              ?.displayName;
          if (!isCoordinatorThread(records.thread, providerDisplayName)) {
            return { summary: null, refreshed: false };
          }

          const rawExisting = yield* readRawRollingSummary(threadId);
          const invalidated = isRollingSummaryInvalidatedByRollback(rawExisting, records.runs);
          const existing = invalidated ? null : rawExisting;
          const previousSummary =
            existing !== null &&
            (existing.lastSummarizedRunOrdinal > 0 || existing.summaryText.trim().length > 0)
              ? existing
              : null;
          const pendingManualRollover = rawExisting?.pendingManualRollover ?? false;
          const newTurns = extractCompletedTurnPairs(records.runs, records.turnItems, {
            afterRunOrdinal: previousSummary?.lastSummarizedRunOrdinal ?? 0,
            beforeRunOrdinal: options?.beforeRunOrdinal,
          });
          if (newTurns.length === 0) {
            if (invalidated && rawExisting !== null) {
              const cleared = yield* clearStaleSummaryLocked(rawExisting);
              return { summary: cleared, refreshed: false };
            }
            return { summary: existing, refreshed: false };
          }
          const latestOrdinal = newTurns.at(-1)!.runOrdinal;
          const effectiveSettings = resolveCoordinatorRolloverSettings(currentSettings, projectId);

          const existingMemories = Option.isSome(projectContextOpt)
            ? yield* projectContextOpt.value
                .listMemories({ projectId })
                .pipe(Effect.orElseSucceed(() => []))
            : [];
          const providers = Option.isSome(providerRegistryOpt)
            ? yield* providerRegistryOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []))
            : [];
          const summaryModel = selectCheapestSummaryModel({
            settings: currentSettings,
            providers,
            projectId,
            effectiveSettings,
          });

          let source: "llm" | "deterministic" = "deterministic";
          let usedModel: ModelSelection | null = null;
          let generated = deterministicCoordinatorSummary({
            previousSummary,
            newTurns,
          });

          if (Option.isSome(textGenerationOpt) && summaryModel !== null) {
            const cwd = yield* resolveProjectCwd(projectId);
            const prompt = buildCoordinatorSummaryPrompt({
              previousSummary,
              newTurns,
              existingMemoryTitles: existingMemories.map((entry) => entry.title),
            });
            const llmResult = yield* textGenerationOpt.value
              .generateCoordinatorSummary({
                cwd,
                prompt,
                modelSelection: summaryModel,
                projectId,
              })
              .pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Coordinator rolling summary LLM fallback to deterministic", {
                    threadId,
                    modelSelection: summaryModel,
                    cause,
                  }),
                ),
                Effect.orElseSucceed(() => null),
              );
            if (llmResult !== null) {
              source = "llm";
              usedModel = summaryModel;
              generated = llmResult;
            }
          }

          const normalized = normalizeGeneratedSummary(generated);
          const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const updated: CoordinatorRollingSummary = {
            threadId,
            projectId,
            summaryText: normalized.summaryText,
            openItems: normalized.openItems,
            keyDecisions: normalized.keyDecisions,
            userPreferences: normalized.userPreferences,
            lastSummarizedRunOrdinal: NonNegativeInt.make(latestOrdinal),
            pendingManualRollover,
            source,
            summaryModelSelection: usedModel ?? previousSummary?.summaryModelSelection ?? null,
            updatedAt: now,
          };
          yield* saveSummary(updated);

          if (Option.isSome(projectContextOpt) && generated.memoryCandidates.length > 0) {
            const toWrite = deduplicateMemoryCandidates(
              generated.memoryCandidates,
              existingMemories,
            );
            for (const candidate of toWrite) {
              yield* projectContextOpt.value
                .upsertMemory({
                  projectId,
                  category: candidate.category,
                  title: candidate.title,
                  content: candidate.content,
                  actor: {
                    kind: "coordinator",
                    label: "Rolling summary",
                    threadId,
                  },
                })
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("Failed to write coordinator rolling memory candidate", {
                      threadId,
                      projectId,
                      title: candidate.title,
                      cause,
                    }),
                  ),
                  Effect.ignore,
                );
            }
          }

          return { summary: updated, refreshed: true };
        }),
      );
    },
  );

  const computeStatusForRecords = Effect.fn("CoordinatorRolloverService.computeStatusForRecords")(
    function* (
      records: CoordinatorRolloverRecords,
      rollingSummary: CoordinatorRollingSummary | null,
      preloadedSettings?: ServerSettingsValue,
    ) {
      const currentSettings = preloadedSettings ?? (yield* readSettings(records.thread.id));
      const effectiveSettings = resolveCoordinatorRolloverSettings(
        currentSettings,
        records.thread.projectId,
      );
      const recentTurns = extractCompletedTurnPairs(records.runs, records.turnItems);
      const seedPreview =
        recentTurns.length > 0 || rollingSummary !== null
          ? buildCoordinatorRolloverSeed({
              threadId: records.thread.id,
              rollingSummary,
              subagents: records.subagents,
              recentTurns,
              recentTurnsToKeep: effectiveSettings.recentTurnsToKeep,
            })
          : "";
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      return evaluateCoordinatorContextStatus({
        records,
        settings: currentSettings,
        rollingSummary,
        nowMs,
        estimatedSeedTokens: seedPreview.length > 0 ? estimateTokenCount(seedPreview) : null,
      });
    },
  );

  const getStatus: CoordinatorRolloverService["Service"]["getStatus"] = Effect.fn(
    "CoordinatorRolloverService.getStatus",
  )(function* (threadId) {
    const records = yield* loadRecords(threadId);
    const { summary } = yield* reconcileSummaryForRuns(threadId, records.runs);
    return yield* computeStatusForRecords(records, summary);
  });

  const refreshSummary: CoordinatorRolloverService["Service"]["refreshSummary"] = Effect.fn(
    "CoordinatorRolloverService.refreshSummary",
  )(function* (threadId) {
    const { thread } = yield* loadThread(threadId);
    const currentSettings = yield* readSettings(threadId);
    const providerDisplayName =
      currentSettings.providerInstances[thread.modelSelection.instanceId]?.displayName;
    if (!isCoordinatorThread(thread, providerDisplayName)) {
      return { summary: null, refreshed: false };
    }
    const records = yield* loadRecords(threadId);
    return yield* refreshSummaryForRecords(records);
  });

  const triggerRollover: CoordinatorRolloverService["Service"]["triggerRollover"] = Effect.fn(
    "CoordinatorRolloverService.triggerRollover",
  )(function* (input) {
    const records = yield* loadRecords(input.threadId);
    const armed = input.armed ?? true;
    const currentSettings = yield* readSettings(input.threadId);
    const providerDisplayName =
      currentSettings.providerInstances[records.thread.modelSelection.instanceId]?.displayName;
    if (armed && !isCoordinatorThread(records.thread, providerDisplayName)) {
      const { summary } = yield* reconcileSummaryForRuns(input.threadId, records.runs);
      const status = yield* computeStatusForRecords(records, summary, currentSettings);
      return { status, summaryRefreshed: false };
    }
    const shouldRefresh = armed && (input.refreshSummary ?? true);
    let summaryRefreshed = false;
    if (shouldRefresh) {
      const refreshed = yield* refreshSummaryForRecords(records);
      summaryRefreshed = refreshed.refreshed;
    }
    const updatedSummary = yield* setPendingManualRollover(
      input.threadId,
      records.thread.projectId,
      armed,
      records.runs,
    );
    const status = yield* computeStatusForRecords(records, updatedSummary, currentSettings);
    return { status, summaryRefreshed };
  });

  const persistSeedRow = Effect.fn("CoordinatorRolloverService.persistSeedRow")(function* (input: {
    readonly messageId: MessageId;
    readonly threadId: ThreadId;
    readonly seedText: string;
    readonly reason: CoordinatorRolloverReason;
    readonly beforeTokenCount: typeof NonNegativeInt.Type | null;
    readonly afterTokenCount: typeof NonNegativeInt.Type | null;
  }) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      INSERT INTO coordinator_rollover_seeds (
        message_id, thread_id, seed_text, reason, before_token_count, after_token_count, created_at
      )
      VALUES (
        ${input.messageId},
        ${input.threadId},
        ${input.seedText},
        ${input.reason},
        ${input.beforeTokenCount},
        ${input.afterTokenCount},
        ${now}
      )
      ON CONFLICT (message_id) DO UPDATE SET
        seed_text = excluded.seed_text,
        reason = excluded.reason,
        before_token_count = excluded.before_token_count,
        after_token_count = excluded.after_token_count,
        created_at = excluded.created_at
    `.pipe(Effect.ignore);
  });

  const materializeSeedForRecords = Effect.fn(
    "CoordinatorRolloverService.materializeSeedForRecords",
  )(function* (input: {
    readonly records: CoordinatorRolloverRecords;
    readonly messageId: MessageId;
    readonly reason: CoordinatorRolloverReason;
    readonly beforeTokenCount: typeof NonNegativeInt.Type | null;
    readonly recentTurnsToKeep: number;
    readonly initialSummary?: CoordinatorRollingSummary | null | undefined;
    readonly beforeRunOrdinal?: number | undefined;
  }) {
    const { records } = input;
    const rawSummary =
      input.initialSummary !== undefined
        ? input.initialSummary
        : yield* readRawRollingSummary(records.thread.id).pipe(Effect.orElseSucceed(() => null));
    const { summary } = yield* reconcileSummaryForRuns(
      records.thread.id,
      records.runs,
      rawSummary,
    ).pipe(
      Effect.orElseSucceed(() => ({
        summary: isRollingSummaryInvalidatedByRollback(rawSummary, records.runs)
          ? null
          : rawSummary,
        invalidated: false,
      })),
    );
    const recentTurns = extractCompletedTurnPairs(records.runs, records.turnItems, {
      beforeRunOrdinal: input.beforeRunOrdinal,
    });
    const latestTurnOrdinal = recentTurns.at(-1)?.runOrdinal ?? 0;
    const summarizedThrough = summary?.lastSummarizedRunOrdinal ?? 0;
    let latestSummary = summary;
    if (latestTurnOrdinal > summarizedThrough) {
      const refreshed = yield* refreshSummaryForRecords(records, {
        beforeRunOrdinal: input.beforeRunOrdinal,
      }).pipe(Effect.orElseSucceed(() => null));
      if (
        refreshed?.summary !== null &&
        refreshed?.summary !== undefined &&
        refreshed.summary.lastSummarizedRunOrdinal >= latestTurnOrdinal
      ) {
        latestSummary = refreshed.summary;
      } else {
        const baseSummary =
          refreshed?.summary !== null &&
          refreshed?.summary !== undefined &&
          !isRollingSummaryInvalidatedByRollback(refreshed.summary, records.runs)
            ? refreshed.summary
            : summary;
        const effectiveBaseSummary =
          baseSummary !== null &&
          (baseSummary.lastSummarizedRunOrdinal > 0 || baseSummary.summaryText.trim().length > 0)
            ? baseSummary
            : null;
        const missingTurns = recentTurns.filter(
          (turn) => turn.runOrdinal > (effectiveBaseSummary?.lastSummarizedRunOrdinal ?? 0),
        );
        if (missingTurns.length > 0) {
          latestSummary = {
            threadId: records.thread.id,
            projectId: records.thread.projectId,
            ...normalizeGeneratedSummary(
              deterministicCoordinatorSummary({
                previousSummary: effectiveBaseSummary,
                newTurns: missingTurns,
              }),
            ),
            lastSummarizedRunOrdinal: NonNegativeInt.make(latestTurnOrdinal),
            pendingManualRollover: false,
            source: "deterministic" as const,
            summaryModelSelection: effectiveBaseSummary?.summaryModelSelection ?? null,
            updatedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
          };
        }
      }
    }

    const seedText = buildCoordinatorRolloverSeed({
      threadId: records.thread.id,
      rollingSummary: latestSummary,
      subagents: records.subagents,
      recentTurns,
      recentTurnsToKeep: input.recentTurnsToKeep,
    }).slice(0, COORDINATOR_ROLLOVER_SEED_MAX_CHARS);

    const projectContextChars = Option.isSome(projectContextOpt)
      ? (yield* projectContextOpt.value
          .formatPromptContext({ projectId: records.thread.projectId })
          .pipe(Effect.orElseSucceed(() => ""))).length
      : 0;
    const afterTokenCount = NonNegativeInt.make(
      estimateTokenCount(seedText) + Math.ceil(projectContextChars / 4),
    );
    const beforeTokenCount = input.beforeTokenCount ?? undefined;
    const noticeSummary = formatRolloverNoticeSummary({
      reason: input.reason,
      beforeTokenCount,
      afterTokenCount,
    });

    yield* persistSeedRow({
      messageId: input.messageId,
      threadId: records.thread.id,
      seedText,
      reason: input.reason,
      beforeTokenCount: input.beforeTokenCount,
      afterTokenCount,
    });

    return {
      seedText,
      beforeTokenCount,
      afterTokenCount,
      noticeSummary,
    };
  });

  const prepareDispatchRollover: CoordinatorRolloverService["Service"]["prepareDispatchRollover"] =
    Effect.fn("CoordinatorRolloverService.prepareDispatchRollover")(function* (input) {
      if (
        input.freshContext === true ||
        input.idleCompaction !== undefined ||
        input.scheduledTaskId !== undefined ||
        input.notification !== undefined ||
        input.delegatedCompletion !== undefined ||
        input.text.trimStart().startsWith("/") ||
        (input.createdBy !== undefined && input.createdBy !== "user")
      ) {
        return null;
      }
      const threadRecord = yield* loadThread(input.threadId).pipe(Effect.orElseSucceed(() => null));
      if (threadRecord === null) return null;
      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (currentSettings === null) return null;
      const providerDisplayName =
        currentSettings.providerInstances[threadRecord.thread.modelSelection.instanceId]
          ?.displayName;
      if (!isCoordinatorThread(threadRecord.thread, providerDisplayName)) {
        return null;
      }
      const rawSummary = yield* readRawRollingSummary(input.threadId).pipe(
        Effect.orElseSucceed(() => null),
      );
      const effectiveSettings = resolveCoordinatorRolloverSettings(
        currentSettings,
        threadRecord.thread.projectId,
      );
      if (!effectiveSettings.enabled && !(rawSummary?.pendingManualRollover ?? false)) {
        return null;
      }
      const records = yield* loadRecords(input.threadId).pipe(Effect.orElseSucceed(() => null));
      if (records === null) return null;
      const { summary } = yield* reconcileSummaryForRuns(
        input.threadId,
        records.runs,
        rawSummary,
      ).pipe(
        Effect.orElseSucceed(() => ({
          summary: isRollingSummaryInvalidatedByRollback(rawSummary, records.runs)
            ? null
            : rawSummary,
          invalidated: false,
        })),
      );
      const status = yield* computeStatusForRecords(records, summary, currentSettings).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (status === null || !status.isCoordinator || status.rolloverReason === null) {
        return null;
      }

      const reason = status.rolloverReason;
      // Avoid queuing duplicate automatic rollovers behind an already queued fresh-context rollover.
      if (
        reason !== "manual" &&
        records.runs.some((run) => run.status === "queued" && run.freshContext === true)
      ) {
        return null;
      }

      // Defer seed materialization when prior runs are still active or queued so completed turns
      // that finish before this rollover run starts are captured in the handoff seed.
      const hasPendingPriorRuns = records.runs.some(
        (run) => isActiveRun(run) || run.status === "queued",
      );
      const beforeTokenCount = status.usedTokens ?? undefined;

      if (hasPendingPriorRuns) {
        yield* persistSeedRow({
          messageId: input.messageId,
          threadId: input.threadId,
          seedText: "",
          reason,
          beforeTokenCount: status.usedTokens,
          afterTokenCount: null,
        });
        if (summary?.pendingManualRollover) {
          yield* setPendingManualRollover(
            input.threadId,
            records.thread.projectId,
            false,
            records.runs,
          ).pipe(Effect.ignore);
        }
        return {
          freshContext: true as const,
          coordinatorRollover: {
            reason,
            ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
            summary: formatRolloverNoticeSummary({
              reason,
              beforeTokenCount,
              afterTokenCount: undefined,
            }),
          },
        };
      }

      const materialized = yield* materializeSeedForRecords({
        records,
        messageId: input.messageId,
        reason,
        beforeTokenCount: status.usedTokens,
        recentTurnsToKeep: status.effectiveSettings.recentTurnsToKeep,
        initialSummary: summary,
      });

      if (summary?.pendingManualRollover) {
        yield* setPendingManualRollover(
          input.threadId,
          records.thread.projectId,
          false,
          records.runs,
        ).pipe(Effect.ignore);
      }

      return {
        freshContext: true as const,
        coordinatorRollover: {
          reason,
          ...(materialized.beforeTokenCount === undefined
            ? {}
            : { beforeTokenCount: materialized.beforeTokenCount }),
          afterTokenCount: materialized.afterTokenCount,
          summary: materialized.noticeSummary,
        },
      };
    });

  const getSeedForMessage: CoordinatorRolloverService["Service"]["getSeedForMessage"] = Effect.fn(
    "CoordinatorRolloverService.getSeedForMessage",
  )(function* (messageId) {
    const row = yield* findSeedRow(messageId).pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(row) && row.value.seedText.trim().length > 0 ? row.value.seedText : null;
  });

  const resolveSeedForMessage: CoordinatorRolloverService["Service"]["resolveSeedForMessage"] =
    Effect.fn("CoordinatorRolloverService.resolveSeedForMessage")(function* (input) {
      const seedRow = yield* findSeedRow(input.messageId).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(seedRow)) {
        return null;
      }
      const row = seedRow.value;
      const existingSeed = row.seedText.trim().length > 0 ? row.seedText : null;
      const records = yield* loadRecords(input.threadId).pipe(Effect.orElseSucceed(() => null));
      if (records === null) {
        return existingSeed;
      }

      const latestCompletedAt =
        records.runs
          .filter(
            (run) =>
              run.status === "completed" &&
              run.completedAt !== null &&
              (input.beforeRunOrdinal === undefined || run.ordinal < input.beforeRunOrdinal),
          )
          .flatMap((run) => (run.completedAt === null ? [] : [DateTime.formatIso(run.completedAt)]))
          .toSorted()
          .at(-1) ?? null;
      const hasNewerCompletedRun = latestCompletedAt !== null && latestCompletedAt > row.createdAt;
      const hasNewerRolledBackRun = records.runs.some(
        (run) =>
          run.status === "rolled_back" &&
          (input.beforeRunOrdinal === undefined || run.ordinal < input.beforeRunOrdinal) &&
          run.completedAt !== null &&
          DateTime.formatIso(run.completedAt) > row.createdAt,
      );

      if (existingSeed !== null && !hasNewerCompletedRun && !hasNewerRolledBackRun) {
        return existingSeed;
      }

      const currentSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (currentSettings === null) {
        return existingSeed;
      }
      const effectiveSettings = resolveCoordinatorRolloverSettings(
        currentSettings,
        records.thread.projectId,
      );
      const materialized = yield* materializeSeedForRecords({
        records,
        messageId: input.messageId,
        reason: row.reason,
        beforeTokenCount: row.beforeTokenCount,
        recentTurnsToKeep: effectiveSettings.recentTurnsToKeep,
        beforeRunOrdinal: input.beforeRunOrdinal,
      }).pipe(Effect.orElseSucceed(() => null));
      return materialized?.seedText ?? existingSeed;
    });

  const refreshSummaryIfDue = Effect.fn("CoordinatorRolloverService.refreshSummaryIfDue")(
    function* (threadId: ThreadId) {
      const { thread } = yield* loadThread(threadId);
      const currentSettings = yield* readSettings(threadId);
      const providerDisplayName =
        currentSettings.providerInstances[thread.modelSelection.instanceId]?.displayName;
      if (!isCoordinatorThread(thread, providerDisplayName)) return;
      const effectiveSettings = resolveCoordinatorRolloverSettings(
        currentSettings,
        thread.projectId,
      );
      if (!effectiveSettings.enabled) return;

      const records = yield* loadRecords(threadId);
      const { summary: existing } = yield* reconcileSummaryForRuns(threadId, records.runs);
      const newTurns = extractCompletedTurnPairs(records.runs, records.turnItems, {
        afterRunOrdinal: existing?.lastSummarizedRunOrdinal ?? 0,
      });
      if (newTurns.length === 0) return;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const status = evaluateCoordinatorContextStatus({
        records,
        settings: currentSettings,
        rollingSummary: existing,
        nowMs,
        estimatedSeedTokens: null,
      });
      if (
        !shouldAutoRefreshRollingSummary({
          status,
          existingSummary:
            existing !== null && existing.summaryText.trim().length > 0 ? existing : null,
          newTurnCount: newTurns.length,
        })
      ) {
        return;
      }
      yield* refreshSummaryForRecords(records);
    },
  );

  const invalidateSummaryOnRollback = Effect.fn(
    "CoordinatorRolloverService.invalidateSummaryOnRollback",
  )(function* (threadId: ThreadId) {
    const raw = yield* readRawRollingSummary(threadId);
    if (raw === null || raw.lastSummarizedRunOrdinal <= 0) return;
    const { runs } = yield* loadRuns(threadId);
    yield* reconcileSummaryForRuns(threadId, runs, raw);
  });

  const start: CoordinatorRolloverService["Service"]["start"] = Effect.fn(
    "CoordinatorRolloverService.start",
  )(function* () {
    const summarizers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        Effect.gen(function* () {
          if (ROLLOVER_STATUS_EVENT_TYPES.has(event.type)) {
            yield* notifyChanged(event.threadId);
          }
          if (event.type !== "run.updated") return;
          if (event.payload.status === "completed") {
            yield* FiberMap.run(
              summarizers,
              event.threadId,
              refreshSummaryIfDue(event.threadId).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("coordinator rolling summary background update failed", {
                    threadId: event.threadId,
                    cause,
                  }),
                ),
                Effect.asVoid,
              ),
            );
            return;
          }
          if (event.payload.status === "rolled_back") {
            yield* FiberMap.run(
              summarizers,
              event.threadId,
              invalidateSummaryOnRollback(event.threadId).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("coordinator rolling summary rollback invalidation failed", {
                    threadId: event.threadId,
                    cause,
                  }),
                ),
                Effect.asVoid,
              ),
            );
          }
        }),
      ),
    );
    yield* forkParked(Stream.runForEach(settings.streamChanges, () => notifyAllChanged()));
  });

  return CoordinatorRolloverService.of({
    start,
    subscribeChanges,
    getRollingSummary,
    getStatus,
    refreshSummary,
    triggerRollover,
    prepareDispatchRollover,
    getSeedForMessage,
    resolveSeedForMessage,
  });
});

export const readCoordinatorRolloverSeed = (
  sql: SqlClient.SqlClient,
  messageId: MessageId,
): Effect.Effect<string | null> =>
  sql<{ readonly seedText: string }>`
    SELECT seed_text AS "seedText"
    FROM coordinator_rollover_seeds
    WHERE message_id = ${messageId}
  `.pipe(
    Effect.map((rows) => {
      const seedText = rows[0]?.seedText ?? "";
      return seedText.trim().length > 0 ? seedText : null;
    }),
    Effect.orElseSucceed(() => null),
  );

export const layer = Layer.effect(CoordinatorRolloverService, make);
