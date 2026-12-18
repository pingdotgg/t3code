import {
  ActiveProjectFact,
  type AssistedLearningRun,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
  type CommandId,
  ComposerContextId,
  type ComposerContextRecord,
  type ProjectKnowledgeContextRecord,
  type ThreadId,
  type KnowledgeConflictHint,
  type KnowledgeFactSource,
  type KnowledgeMessageRef,
  KnowledgeOrigin,
  KnowledgeScore,
  type KnowledgeSourceUnavailableReason,
  ProjectKnowledgeError,
  type ProjectFact,
  type ProjectId,
  type ProjectKnowledgeContext,
  type ProjectKnowledgeDeliveries,
  type ProjectKnowledgeDelivery,
  type ProjectKnowledgeReadDeliveriesInput,
  type ProjectKnowledgeListInput,
  type ProjectKnowledgeListResult,
  ProjectKnowledgeMutation,
  ProjectKnowledgeSearchInput,
  ProjectFactId,
  type ProjectKnowledgePreparedContext,
  type ProjectKnowledgeReadSourceInput,
  type ProjectKnowledgeSearchResult,
  type ProjectKnowledgeSource,
  type ProjectKnowledgeFactDetail,
  type ProjectKnowledgeMutationResult,
  type ProjectKnowledgeReadFactInput,
  type ProjectKnowledgeStatus,
  type ProjectKnowledgeStatusInput,
  OrchestrationV2MessageProvenance,
} from "@t3tools/contracts";
import {
  formatMessageWithProvenance,
  messageEvidenceDigestInput,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
  projectKnowledgeContextRecord,
} from "@t3tools/shared/composerContextReferences";
import {
  type ProjectMemoryCurationDecision,
  validateProjectMemoryCuration,
} from "@t3tools/provider-core/server/textGeneration";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import {
  makeStore,
  type DeliveryState,
  type DeliveryStateInput,
  type NativeDeliveryEstimateInput,
  type HistoryRecord,
  type SearchReceipt,
} from "./persistence.ts";
import * as HolographicMemory from "./HolographicMemory.ts";
import { projectMemorySearchTokens } from "./holographicScoring.ts";
import { RECALL_PLAN_MAX_CANDIDATES, selectedRecallPlan } from "./recallPlan.ts";
import {
  rankRecallCandidates,
  recallTerms,
  recallTrigger,
  RECALL_CANDIDATE_LIMIT,
  RECALL_MAX_FACTS,
  RECALL_MESSAGE_CHARS,
  type TermStats,
} from "./recallRelevance.ts";
import { conflictHints } from "./knowledgeConflicts.ts";
import { DeliveryScrubRunner } from "./deliveryScrubSchedule.ts";

type RecallComposer = {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
};
const decodeMessageProvenance = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...OrchestrationV2MessageProvenance.fields,
      notification: Schema.optional(Schema.Unknown),
      delegatedCompletion: Schema.optional(Schema.Unknown),
      scheduledTaskId: Schema.optional(Schema.Unknown),
    }),
  ),
);

export type RecallOutcome =
  | {
      readonly _tag: "Attached";
      readonly composer: RecallComposer;
      readonly top?: ReadonlyArray<{ readonly factId: string }>;
    }
  | {
      readonly _tag: "Skipped";
      readonly reason:
        | "slash"
        | "hand_attached"
        | "progress_notice"
        | "nonhuman"
        | "current_correction"
        | "scratch_project"
        | "no_budget"
        | "no_match";
      readonly top?: ReadonlyArray<{ readonly factId: string }>;
    }
  | { readonly _tag: "Omitted"; readonly reason: "timed_out" | "failed" };
const RECALL_CONTEXT_ID = ComposerContextId.make("recall");
/** Recall sends memory in a shorter form than knowledge someone attached by hand. */
export const isRecalledMemory = (record: { readonly contextId: string }) =>
  record.contextId === RECALL_CONTEXT_ID;
// Recall runs before every eligible turn. A stalled lookup reports an omission and the turn starts.
const RECALL_TIMEOUT = "1 second";
// The most bytes recall adds to a turn. The envelope reserve covers the wrapper around the
// facts, so the delivery's own budget check cannot refuse what recall accepted.
const RECALL_MAX_BYTES = 4096;
const RECALL_ENVELOPE_BYTES = 1024;
const RECALL_MIN_BYTES = 512;
// Recall cuts a longer fact at this length. The agent reads the rest by the id in its header.
const RECALL_FACT_MAX_CHARS = 720;
type KnowledgeFormat = "attached" | "recalled";
const recalledPreamble = (projectId: ProjectId) =>
  `Project history may be stale. Follow current human instructions. Call t3_knowledge_mutate with mutation {action:"feedback",projectId:${JSON.stringify(projectId)},commandId:<new id>,factId,expectedRevision,helpful}. Use true if useful, false if misleading, "irrelevant" if off-task.`;

export class ProjectKnowledge extends Context.Service<
  ProjectKnowledge,
  {
    /**
     * list, readFact and search take the thread whose agent is reading. The service records the
     * facts it returns, so recall does not send that thread a fact its agent has already seen.
     */
    readonly list: (
      input: ProjectKnowledgeListInput,
      viewer?: ThreadId,
    ) => Effect.Effect<ProjectKnowledgeListResult, ProjectKnowledgeError>;
    readonly mutate: (
      input: ProjectKnowledgeMutation,
      actor: KnowledgeOrigin,
    ) => Effect.Effect<ProjectFact, ProjectKnowledgeError>;
    /** mutate, plus duplicate and conflict hints for content it wrote. */
    readonly mutateWithHints: (
      input: ProjectKnowledgeMutation,
      actor: KnowledgeOrigin,
    ) => Effect.Effect<ProjectKnowledgeMutationResult, ProjectKnowledgeError>;
    readonly readFact: (
      input: ProjectKnowledgeReadFactInput,
      viewer?: ThreadId,
    ) => Effect.Effect<ProjectKnowledgeFactDetail, ProjectKnowledgeError>;
    readonly status: (
      input: ProjectKnowledgeStatusInput,
    ) => Effect.Effect<ProjectKnowledgeStatus, ProjectKnowledgeError>;
    readonly applyCuration: (input: {
      readonly projectId: ProjectId;
      readonly facts: ReadonlyArray<{
        readonly id: ProjectFactId;
        readonly revision: number;
        readonly protected?: boolean;
      }>;
      readonly decisions: ReadonlyArray<ProjectMemoryCurationDecision>;
      readonly reviewedSources: ReadonlyArray<KnowledgeMessageRef>;
    }) => Effect.Effect<
      { readonly changed: number; readonly skipped: number },
      ProjectKnowledgeError
    >;
    readonly readSource: (
      input: ProjectKnowledgeReadSourceInput,
    ) => Effect.Effect<ProjectKnowledgeSource, ProjectKnowledgeError>;
    /** readSource for several messages of one thread in one projection read, in input order. */
    readonly readSources: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ProjectKnowledgeReadSourceInput["threadId"];
      readonly sources: ReadonlyArray<
        Pick<ProjectKnowledgeReadSourceInput, "messageId" | "digest">
      >;
      readonly includeArchived?: boolean;
    }) => Effect.Effect<ReadonlyArray<ProjectKnowledgeSource>, ProjectKnowledgeError>;
    readonly search: (
      input: ProjectKnowledgeSearchInput,
      viewer?: ThreadId,
    ) => Effect.Effect<ProjectKnowledgeSearchResult, ProjectKnowledgeError>;
    /**
     * Finds saved facts related to a user message that the thread's agent has not seen yet, and
     * attaches them as a knowledge record for the turn's delivery to send.
     */
    readonly recall: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly requestId: CommandId;
      readonly query: string;
      readonly notification?: OrchestrationV2Notification;
      readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
      readonly provenance?: OrchestrationV2MessageProvenance;
      /** The caller resolves the managed scratch project; its unrelated chats share no automatic memory. */
      readonly scratchProject?: boolean;
      readonly candidateLimit?: number;
      readonly composer: RecallComposer;
      /** The turn's remaining knowledge budget, in bytes. */
      readonly knowledgeAllowance: number;
      /** The message being sent and the native conversation it targets. */
      readonly turn?: Omit<DeliveryStateInput, "projectId" | "threadId" | "scope">;
    }) => Effect.Effect<RecallOutcome>;
    readonly prepareContext: (
      input: ProjectKnowledgeContext,
    ) => Effect.Effect<ProjectKnowledgePreparedContext, ProjectKnowledgeError>;
    readonly resolveForTurn: (
      input: ProjectKnowledgeContext,
      format?: KnowledgeFormat,
    ) => Effect.Effect<ProjectKnowledgePreparedContext, ProjectKnowledgeError>;
    readonly recordDelivery: (
      delivery: ProjectKnowledgeDelivery,
    ) => Effect.Effect<void, ProjectKnowledgeError>;
    readonly readDeliveries: (
      input: ProjectKnowledgeReadDeliveriesInput,
    ) => Effect.Effect<ProjectKnowledgeDeliveries, ProjectKnowledgeError>;
    /** Original delivery outcomes, independent of source availability and inspector pagination. */
    readonly readDeliveryState: (
      input: DeliveryStateInput,
    ) => Effect.Effect<DeliveryState, ProjectKnowledgeError>;
    /** Accepted attachment occupancy in one native conversation, independent of retained bodies. */
    readonly nativeDeliveryEstimate: (
      input: NativeDeliveryEstimateInput,
    ) => Effect.Effect<number, ProjectKnowledgeError>;
    readonly markDeliveryUncertain: (
      input: DeliveryStateInput,
    ) => Effect.Effect<void, ProjectKnowledgeError>;
    readonly scrubDeliveryPage: (input: {
      readonly projectId: ProjectId;
      readonly afterId?: string | undefined;
    }) => Effect.Effect<string | null, ProjectKnowledgeError>;
    /**
     * Saves a standing automatic fact. An exact duplicate adds only new validated citations and
     * keeps the existing fact's verdict; similarities never replace a fact.
     */
    readonly saveAutomatic: (
      input: Extract<ProjectKnowledgeMutation, { readonly action: "create" }>,
      actor: Extract<KnowledgeOrigin, { readonly kind: "assisted" }>,
    ) => Effect.Effect<
      { readonly outcome: "saved" | "duplicate" | "existing" },
      ProjectKnowledgeError
    >;
    readonly hasAssistedRun: (
      projectId: ProjectId,
      runId: ProjectKnowledgeDelivery["runId"],
    ) => Effect.Effect<boolean, ProjectKnowledgeError>;
    readonly recordAssistedRun: (
      projectId: ProjectId,
      run: AssistedLearningRun,
    ) => Effect.Effect<void, ProjectKnowledgeError>;
    readonly recordViews: (
      projectId: ProjectId,
      viewer: ThreadId,
      factIds: ReadonlyArray<ProjectFactId>,
    ) => Effect.Effect<void, ProjectKnowledgeError>;
    /** Sent records only; preparing a replay does not mean its evidence reached the agent. */
    readonly readSentDeliveries: (input: {
      readonly projectId: ProjectId;
      readonly threadIds: ReadonlyArray<ProjectKnowledgeDelivery["threadId"]>;
      readonly runIds: ReadonlyArray<ProjectKnowledgeDelivery["runId"]>;
    }) => Effect.Effect<ReadonlyArray<ProjectKnowledgeDelivery>, ProjectKnowledgeError>;
  }
>()("t3/project/knowledge/ProjectKnowledge") {}

const encodeText = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const encodeMutation = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ actor: KnowledgeOrigin, input: ProjectKnowledgeMutation })),
);
const encodeSearch = Schema.encodeEffect(Schema.fromJsonString(ProjectKnowledgeSearchInput));
const encodeQuery = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      projectId: ProjectKnowledgeSearchInput.fields.projectId,
      query: Schema.String,
      entities: Schema.Array(Schema.String),
      entityMatch: Schema.String,
      includeArchived: Schema.Boolean,
      minTrust: Schema.Number,
      includeSuperseded: Schema.optionalKey(Schema.Boolean),
      includeSetAside: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
// Matches the default search minTrust, so the health strip counts what recall would skip.
const RECALL_THRESHOLD = 0.3;
const HISTORY_LIMIT = 50;
// Whole-project source checks read every cited fact; beyond this the count is partial.
const SOURCE_CHECK_LIMIT = 2000;
// Smallest batch of ranked facts whose citations recall checks at once.
const RESOLVE_BATCH = 20;
// How long a search ranking stays pageable and replayable.
const SEARCH_RECEIPT_TTL_MILLIS = 60 * 60 * 1000;
const excerpt = (content: string | null) => (content === null ? null : content.slice(0, 320));
const isKnowledgeError = Schema.is(ProjectKnowledgeError);
// One rule for both the single-source read and the batched list check, so a
// list badge never disagrees with what opening the citation shows.
const sourceUnavailableReason = (
  projectId: ProjectId,
  includeArchived: boolean,
  thread: {
    readonly projectId: string;
    readonly deletedAt: unknown;
    readonly archivedAt: unknown;
  } | null,
  message: { readonly role: string; readonly streaming: boolean } | undefined,
): KnowledgeSourceUnavailableReason | null => {
  if (thread === null) return "missing";
  if (thread.projectId !== projectId) return "wrong_project";
  if (thread.deletedAt !== null) return "deleted";
  if (thread.archivedAt !== null && !includeArchived) return "archived";
  if (!message || (message.role !== "user" && message.role !== "assistant")) return "missing";
  if (message.streaming) return "streaming";
  return null;
};
const storageError = (projectId: ProjectId) => (cause: unknown) =>
  isKnowledgeError(cause)
    ? cause
    : new ProjectKnowledgeError({ reason: "storage", projectId, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Digest.Digest;
  const digest = Effect.fn("ProjectKnowledge.digest")((text: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(text)).pipe(Effect.map(Hex.encode)),
  );
  const store = yield* makeStore;
  const holographic = yield* HolographicMemory.HolographicMemory;
  const planRecall = yield* selectedRecallPlan;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadSearch.ThreadSearch;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const requireProject = Effect.fn("ProjectKnowledge.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects.get(projectId).pipe(Effect.mapError(storageError(projectId)));
    if (Option.isNone(project) || project.value.deletedAt !== null)
      return yield* new ProjectKnowledgeError({ reason: "missing_project", projectId });
  });
  const readSources: ProjectKnowledge["Service"]["readSources"] = Effect.fn(
    "ProjectKnowledge.readSources",
  )(function* (input) {
    const project = yield* projects
      .get(input.projectId)
      .pipe(Effect.mapError(storageError(input.projectId)));
    if (Option.isNone(project) || project.value.deletedAt !== null)
      return input.sources.map(() => ({
        state: "unavailable" as const,
        reason: "deleted" as const,
      }));
    if (input.sources.length === 0) return [];
    const projection = yield* projections
      .getThreadRecords(input.threadId, ["messages"], {
        messageIds: input.sources.map((source) => source.messageId),
      })
      .pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.mapError(storageError(input.projectId)),
      );
    const rolledBack = yield* sql<{ messageId: string }>`
      SELECT message.message_id AS "messageId"
      FROM orchestration_v2_projection_messages AS message
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
      WHERE message.thread_id = ${input.threadId} AND run.status = 'rolled_back'
        AND ${sql.in(
          "message.message_id",
          input.sources.map((source) => source.messageId),
        )}
    `.pipe(Effect.mapError(storageError(input.projectId)));
    const excluded = new Set(rolledBack.map((row) => row.messageId));
    const messages = new Map(
      projection?.messages
        .filter((message) => !excluded.has(message.id))
        .map((message) => [message.id, message]),
    );
    return yield* Effect.forEach(
      input.sources,
      // Per source inside the batch, which already has its span.
      Effect.fnUntraced(function* (source): Effect.fn.Return<
        ProjectKnowledgeSource,
        ProjectKnowledgeError
      > {
        const message = messages.get(source.messageId);
        const reason = sourceUnavailableReason(
          input.projectId,
          input.includeArchived ?? false,
          projection?.thread ?? null,
          message,
        );
        if (reason !== null) return { state: "unavailable", reason };
        if (!projection || !message || (message.role !== "user" && message.role !== "assistant"))
          return { state: "unavailable", reason: "missing" };
        const provenance = message.role === "user" ? messageProvenance(message) : undefined;
        const contentDigest = yield* digest(
          messageEvidenceDigestInput(message.text, provenance),
        ).pipe(Effect.mapError(storageError(input.projectId)));
        if (source.digest !== undefined && source.digest !== contentDigest)
          return { state: "unavailable", reason: "changed" };
        return {
          state: "available",
          source: {
            kind: "message",
            threadId: input.threadId,
            messageId: source.messageId,
            digest: contentDigest,
            ...(message.runId === null ? {} : { runId: message.runId }),
          },
          text: message.text,
          title: projection.thread.title,
          role: message.role,
          ...(provenance === undefined ? {} : { provenance }),
          createdAt: DateTime.formatIso(message.createdAt),
          archived: projection.thread.archivedAt !== null,
        };
      }),
    );
  });
  const readSource: ProjectKnowledge["Service"]["readSource"] = Effect.fn(
    "ProjectKnowledge.readSource",
  )(function* (input) {
    const [source] = yield* readSources({ ...input, sources: [input] });
    return source ?? { state: "unavailable", reason: "missing" };
  });
  const sourcesAvailable = Effect.fn("ProjectKnowledge.sourcesAvailable")(function* (
    fact: Pick<ProjectFact, "projectId" | "sources">,
    includeArchived: boolean,
  ) {
    for (const source of fact.sources) {
      if (source.kind === "user") continue;
      const result = yield* readSource({ projectId: fact.projectId, ...source, includeArchived });
      if (
        result.state !== "available" ||
        (source.runId !== undefined && result.source.runId !== source.runId)
      )
        return false;
    }
    return true;
  });
  // Two set-based reads per page instead of a projection read per citation.
  const unavailableSources = Effect.fn("ProjectKnowledge.unavailableSources")(function* <
    K extends string,
  >(
    projectId: ProjectId,
    facts: ReadonlyArray<{ readonly id: K; readonly sources: ReadonlyArray<KnowledgeFactSource> }>,
    includeArchived = false,
  ) {
    const refs = facts.flatMap((fact) =>
      fact.sources.flatMap((source) =>
        source.kind === "message" ? [{ factId: fact.id, source }] : [],
      ),
    );
    if (refs.length === 0) return [];
    const project = yield* projects.get(projectId);
    if (Option.isNone(project) || project.value.deletedAt !== null)
      return [...new Set(refs.map((ref) => ref.factId))].map((factId) => ({
        factId,
        reason: "deleted" as const,
      }));
    const threadRows = yield* sql<{
      readonly threadId: string;
      readonly projectId: string;
      readonly archivedAt: string | null;
      readonly deletedAt: string | null;
    }>`SELECT thread_id AS "threadId", project_id AS "projectId", archived_at AS "archivedAt",
        deleted_at AS "deletedAt"
      FROM orchestration_v2_projection_threads
      WHERE ${sql.in("thread_id", [...new Set(refs.map((ref) => ref.source.threadId))])}`;
    const messageRows = yield* sql<{
      readonly messageId: string;
      readonly runId: string | null;
      readonly threadId: string;
      readonly role: string;
      readonly streaming: number;
      readonly text: string | null;
      readonly provenanceJson: string;
    }>`SELECT message_id AS "messageId", run_id AS "runId", thread_id AS "threadId", role, streaming,
        json_extract(payload_json, '$.text') AS text, payload_json AS "provenanceJson"
      FROM orchestration_v2_projection_messages
      WHERE ${sql.in("message_id", [...new Set(refs.map((ref) => ref.source.messageId))])}
        AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.run_id = orchestration_v2_projection_messages.run_id
            AND run.status = 'rolled_back')`;
    const threadsById = new Map(threadRows.map((row) => [row.threadId, row]));
    const messagesById = new Map(messageRows.map((row) => [row.messageId, row]));
    const digests = new Map<string, string>();
    const reasons = new Map<K, KnowledgeSourceUnavailableReason>();
    for (const { factId, source } of refs) {
      if (reasons.has(factId)) continue;
      const row = messagesById.get(source.messageId);
      const message = row?.threadId === source.threadId ? row : undefined;
      let reason = sourceUnavailableReason(
        projectId,
        includeArchived,
        threadsById.get(source.threadId) ?? null,
        message && { role: message.role, streaming: message.streaming !== 0 },
      );
      if (reason === null && message) {
        let contentDigest = digests.get(message.messageId);
        if (contentDigest === undefined) {
          const provenance =
            message.role === "user"
              ? messageProvenance(yield* decodeMessageProvenance(message.provenanceJson))
              : undefined;
          contentDigest = yield* digest(messageEvidenceDigestInput(message.text ?? "", provenance));
          digests.set(message.messageId, contentDigest);
        }
        if (
          contentDigest !== source.digest ||
          (source.runId !== undefined && source.runId !== message.runId)
        )
          reason = "changed";
      }
      if (reason !== null) reasons.set(factId, reason);
    }
    return [...reasons].map(([factId, reason]) => ({ factId, reason }));
  });
  const recordViews = Effect.fn("ProjectKnowledge.recordViews")(
    (projectId: ProjectId, viewer: ThreadId | undefined, factIds: ReadonlyArray<ProjectFactId>) =>
      viewer === undefined
        ? Effect.void
        : store
            .recordViews(projectId, viewer, factIds)
            .pipe(Effect.mapError(storageError(projectId))),
  );
  const list: ProjectKnowledge["Service"]["list"] = Effect.fn("ProjectKnowledge.list")(
    function* (input, viewer) {
      yield* requireProject(input.projectId);
      const limit = input.limit ?? 50;
      const status = input.status ?? "saved";
      const includeSuperseded = input.includeSuperseded ?? false;
      const onlyIds =
        input.sourceState === "unavailable"
          ? yield* store
              .citedFacts(input.projectId, status, includeSuperseded, SOURCE_CHECK_LIMIT)
              .pipe(
                Effect.flatMap((cited) => unavailableSources(input.projectId, cited)),
                Effect.map((items) => items.map((item) => item.factId)),
                Effect.mapError(storageError(input.projectId)),
              )
          : null;
      const rows = yield* store
        .list(
          input.projectId,
          status,
          input.afterId ?? null,
          limit + 1,
          includeSuperseded,
          onlyIds,
          input.origin ?? null,
          input.verdict === "set_aside",
        )
        .pipe(Effect.mapError(storageError(input.projectId)));
      const facts = rows.slice(0, limit);
      yield* recordViews(
        input.projectId,
        viewer,
        facts.map((fact) => fact.id),
      );
      return {
        facts,
        nextCursor: rows.length > limit ? (facts.at(-1)?.id ?? null) : null,
        unavailableSources: yield* unavailableSources(input.projectId, facts).pipe(
          Effect.mapError(storageError(input.projectId)),
        ),
      };
    },
  );
  const mutate: ProjectKnowledge["Service"]["mutate"] = Effect.fn("ProjectKnowledge.mutate")(
    function* (input, actor) {
      const { projectId, factId } = input;
      const requestDigest = yield* digest(encodeMutation({ actor, input })).pipe(
        Effect.mapError(storageError(projectId)),
      );
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireProject(projectId);
            if (input.action === "restore" && actor.kind !== "user")
              return yield* new ProjectKnowledgeError({
                reason: "user_required",
                projectId,
                factId,
              });
            const prior = yield* store.receipt(input.commandId);
            const existing = yield* store.find(projectId, factId);
            if (prior !== null) {
              if (
                prior.projectId !== projectId ||
                prior.factId !== factId ||
                prior.digest !== requestDigest
              ) {
                return yield* new ProjectKnowledgeError({
                  reason: "command_reused",
                  projectId,
                  factId,
                });
              }
              const replayed =
                input.action === "supersede"
                  ? yield* store.find(projectId, input.replacementFactId)
                  : existing;
              if (replayed === null)
                return yield* new ProjectKnowledgeError({
                  reason: "missing_fact",
                  projectId,
                  factId,
                });
              return replayed;
            }
            if (
              input.action === "create" ||
              input.action === "edit" ||
              input.action === "supersede"
            ) {
              if (
                Buffer.byteLength(input.content) +
                  input.entities.reduce((size, entity) => size + Buffer.byteLength(entity), 0) >
                  16384 ||
                input.tags.some((tag) => Buffer.byteLength(tag) > 256)
              ) {
                return yield* new ProjectKnowledgeError({ reason: "fact_size", projectId, factId });
              }
              if (actor.kind !== "user" && input.sources.some((source) => source.kind === "user")) {
                return yield* new ProjectKnowledgeError({
                  reason: "invalid_source",
                  projectId,
                  factId,
                });
              }
              if (
                (actor.kind === "user" && input.sources.length === 0) ||
                !(yield* sourcesAvailable(input, true))
              ) {
                return yield* new ProjectKnowledgeError({
                  reason: "invalid_source",
                  projectId,
                  factId,
                });
              }
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            const history = Effect.fn("ProjectKnowledge.recordHistory")(function* (
              fact: ProjectFact,
              event: HistoryRecord["event"],
              extra: Partial<HistoryRecord> = {},
            ) {
              const content = event === "created" || event === "edited" ? fact.content : null;
              yield* store.recordHistory({
                projectId,
                factId: fact.id,
                revision: fact.revision,
                event,
                actor,
                at: now,
                contentDigest: content === null ? null : yield* digest(content),
                content,
                sources: content === null ? [] : fact.sources,
                trustBefore: null,
                trustAfter: fact.trust,
                helpful: null,
                relatedFactId: null,
                ...extra,
              });
            });
            let fact: ProjectFact;
            if (input.action === "supersede") {
              if (existing === null)
                return yield* new ProjectKnowledgeError({
                  reason: "missing_fact",
                  projectId,
                  factId,
                });
              if (existing.status === "forgotten")
                return yield* new ProjectKnowledgeError({ reason: "forgotten", projectId, factId });
              if (existing.supersededBy != null)
                return yield* new ProjectKnowledgeError({
                  reason: "superseded",
                  projectId,
                  factId,
                });
              if (existing.revision !== input.expectedRevision)
                return yield* new ProjectKnowledgeError({
                  reason: "conflict",
                  projectId,
                  factId,
                  currentRevision: existing.revision,
                });
              const taken = yield* store.find(projectId, input.replacementFactId);
              if (taken !== null || input.replacementFactId === factId)
                return yield* new ProjectKnowledgeError({
                  reason: "conflict",
                  projectId,
                  factId: input.replacementFactId,
                });
              fact = {
                id: input.replacementFactId,
                projectId,
                content: input.content,
                entities: input.entities,
                tags: input.tags,
                kind: input.kind,
                sources: input.sources,
                origin: actor,
                status: "saved",
                revision: 1,
                trust: 0.5,
                retrievalCount: 0,
                createdAt: now,
                updatedAt: now,
                forgottenAt: null,
                supersedes: factId,
                supersededBy: null,
                // Like an edit, an agent's replacement keeps a set-aside fact out of recall.
                ...(actor.kind !== "user" && existing.verdict && existing.verdict.by !== "person"
                  ? { verdict: existing.verdict }
                  : {}),
              };
              const replaced: ProjectFact = {
                ...existing,
                revision: existing.revision + 1,
                updatedAt: now,
                supersededBy: fact.id,
              };
              yield* store.insert(fact);
              if (!(yield* store.update(replaced, input.expectedRevision)))
                return yield* new ProjectKnowledgeError({ reason: "conflict", projectId, factId });
              yield* history(replaced, "superseded", { relatedFactId: fact.id });
              yield* history(fact, "created", { relatedFactId: factId });
              yield* store.record(input.commandId, projectId, factId, requestDigest);
              return fact;
            }
            if (input.action === "create") {
              if (existing !== null)
                return yield* new ProjectKnowledgeError({
                  reason: existing.status === "forgotten" ? "forgotten" : "conflict",
                  projectId,
                  factId,
                  currentRevision: existing.revision,
                });
              fact = {
                id: factId,
                projectId,
                content: input.content,
                entities: input.entities,
                tags: input.tags,
                kind: input.kind,
                sources: input.sources,
                origin: actor,
                status: "saved",
                revision: 1,
                trust: 0.5,
                retrievalCount: 0,
                createdAt: now,
                updatedAt: now,
                forgottenAt: null,
                supersedes: null,
                supersededBy: null,
              };
              yield* store.insert(fact);
              yield* history(fact, "created");
            } else {
              if (existing === null)
                return yield* new ProjectKnowledgeError({
                  reason: "missing_fact",
                  projectId,
                  factId,
                });
              if (existing.status === "forgotten")
                return yield* new ProjectKnowledgeError({ reason: "forgotten", projectId, factId });
              if (existing.supersededBy != null && input.action === "edit")
                return yield* new ProjectKnowledgeError({
                  reason: "superseded",
                  projectId,
                  factId,
                });
              if (existing.revision !== input.expectedRevision)
                return yield* new ProjectKnowledgeError({
                  reason: "conflict",
                  projectId,
                  factId,
                  currentRevision: existing.revision,
                });
              fact = { ...existing, revision: existing.revision + 1, updatedAt: now };
              // A person's edit is the owner's way back to recall; an agent's edit keeps the verdict.
              const clearsAutomaticVerdict =
                input.action === "edit" &&
                actor.kind === "user" &&
                input.content !== existing.content &&
                (existing.verdict?.by === "check" || existing.verdict?.by === "agent");
              switch (input.action) {
                case "restore": {
                  if (existing.supersededBy != null) {
                    const replacement = yield* store.find(projectId, existing.supersededBy);
                    if (replacement?.supersedes === factId) {
                      const unlinked: ProjectFact = {
                        ...replacement,
                        supersedes: null,
                        revision: replacement.revision + 1,
                        updatedAt: now,
                      };
                      if (!(yield* store.update(unlinked, replacement.revision)))
                        return yield* new ProjectKnowledgeError({
                          reason: "conflict",
                          projectId,
                          factId: replacement.id,
                        });
                      yield* history(unlinked, "edited", {
                        relatedFactId: factId,
                        reason:
                          "Removed the supersession link because the prior memory was restored.",
                      });
                    }
                  }
                  fact = {
                    ...fact,
                    supersededBy: null,
                    verdict: { value: "standing", by: "person", at: now },
                  };
                  break;
                }
                case "edit": {
                  const { verdict, ...rest } = fact;
                  // An owner's restoration approves this content, not a later agent rewrite.
                  const keepsVerdict =
                    verdict &&
                    !clearsAutomaticVerdict &&
                    (actor.kind === "user" || verdict.by !== "person");
                  fact = {
                    ...rest,
                    ...(keepsVerdict ? { verdict } : {}),
                    content: input.content,
                    entities: input.entities,
                    tags: input.tags,
                    kind: input.kind,
                    sources: input.sources,
                    origin: actor,
                  };
                  break;
                }
                case "forget":
                  fact = {
                    ...fact,
                    status: "forgotten",
                    content: null,
                    entities: [],
                    tags: [],
                    sources: [],
                    forgottenAt: now,
                  };
                  break;
                case "feedback":
                  if (input.helpful === "irrelevant") break;
                  fact = {
                    ...fact,
                    trust: Math.max(0, Math.min(1, fact.trust + (input.helpful ? 0.05 : -0.1))),
                  };
                  break;
              }
              if (!(yield* store.update(fact, input.expectedRevision)))
                return yield* new ProjectKnowledgeError({ reason: "conflict", projectId, factId });
              switch (input.action) {
                case "restore":
                  yield* history(fact, "restored");
                  break;
                case "edit":
                  yield* history(fact, "edited");
                  break;
                case "forget":
                  yield* store.eraseHistory(projectId, factId);
                  yield* store.scrubDeliveries(projectId, factId);
                  yield* history(fact, "forgotten");
                  break;
                case "feedback":
                  yield* history(fact, "feedback", {
                    trustBefore: existing.trust,
                    helpful: input.helpful === "irrelevant" ? null : input.helpful,
                  });
                  break;
              }
            }
            yield* store.record(input.commandId, projectId, factId, requestDigest);
            return fact;
          }),
        )
        .pipe(Effect.mapError(storageError(projectId)));
    },
  );

  const applyCuration: ProjectKnowledge["Service"]["applyCuration"] = Effect.fn(
    "ProjectKnowledge.applyCuration",
  )(
    function* (input) {
      yield* requireProject(input.projectId);
      const changing = input.decisions.filter((decision) => decision.action !== "keep");
      if (
        input.facts.length > 24 ||
        input.reviewedSources.length > 24 ||
        new Set(input.facts.map((fact) => fact.id)).size !== input.facts.length
      )
        return yield* new ProjectKnowledgeError({
          reason: "invalid_curation",
          projectId: input.projectId,
        });
      const current = yield* store.findMany(
        input.projectId,
        input.facts.map((fact) => fact.id),
      );
      const snapshots = new Map(input.facts.map((fact) => [fact.id, fact]));
      if (
        current.length !== snapshots.size ||
        current.some(
          (fact) =>
            fact.revision !== snapshots.get(fact.id)?.revision ||
            fact.status !== "saved" ||
            fact.supersededBy != null,
        )
      )
        return { changed: 0, skipped: changing.length };
      const active = current.filter(
        (fact): fact is typeof ActiveProjectFact.Type => fact.status === "saved",
      );
      const packet = active.map((fact) => ({
        id: fact.id,
        revision: fact.revision,
        kind: fact.kind,
        content: fact.content,
        sources: [],
        protected:
          snapshots.get(fact.id)?.protected === true ||
          !["agent-thread", "agent-client", "assisted"].includes(fact.origin.kind) ||
          fact.sources.some((source) => source.kind === "user") ||
          fact.verdict?.by === "person" ||
          (fact.verdict !== undefined && fact.verdict.value !== "standing"),
      }));
      if (!validateProjectMemoryCuration(input.decisions, packet))
        return yield* new ProjectKnowledgeError({
          reason: "invalid_curation",
          projectId: input.projectId,
        });
      const citations = active.flatMap((fact) => fact.sources);
      if (
        input.reviewedSources.some(
          (reviewed) =>
            !citations.some(
              (source) =>
                source.kind === "message" &&
                source.threadId === reviewed.threadId &&
                source.messageId === reviewed.messageId &&
                source.digest === reviewed.digest &&
                (source.runId === undefined || source.runId === reviewed.runId),
            ),
        )
      )
        return yield* new ProjectKnowledgeError({
          reason: "invalid_curation",
          projectId: input.projectId,
        });
      if (
        (yield* unavailableSources(
          input.projectId,
          [
            {
              id: "reviewed-evidence",
              sources: input.reviewedSources,
            },
          ],
          true,
        )).length > 0
      )
        return { changed: 0, skipped: changing.length };
      const lostSources = new Set(
        (yield* unavailableSources(input.projectId, active, true)).map((source) => source.factId),
      );
      const byId = new Map(active.map((fact) => [String(fact.id), fact]));
      const now = DateTime.formatIso(yield* DateTime.now);
      const removed: Array<ProjectFactId> = [];
      let skipped = 0;
      for (const decision of changing) {
        const fact = byId.get(decision.factId)!;
        const replacement =
          decision.action === "supersede" ? byId.get(decision.replacementFactId)! : undefined;
        if (
          lostSources.has(fact.id) ||
          (replacement !== undefined && lostSources.has(replacement.id))
        ) {
          skipped++;
          continue;
        }
        if (replacement?.verdict !== undefined && replacement.verdict.value !== "standing")
          return yield* new ProjectKnowledgeError({
            reason: "invalid_curation",
            projectId: input.projectId,
          });
        const changed: ProjectFact = {
          ...fact,
          revision: fact.revision + 1,
          updatedAt: now,
          status: "forgotten",
          content: null,
          entities: [],
          tags: [],
          sources: [],
          forgottenAt: now,
          ...(decision.action === "set_aside"
            ? { verdict: { value: decision.verdict, by: "agent" as const, at: now } }
            : { supersededBy: replacement!.id }),
        };
        if (!(yield* store.update(changed, fact.revision)))
          return yield* new ProjectKnowledgeError({
            reason: "conflict",
            projectId: input.projectId,
            factId: fact.id,
          });
        yield* store.recordHistory({
          projectId: input.projectId,
          factId: fact.id,
          revision: changed.revision,
          event: "curated",
          actor: { kind: "curator" },
          at: now,
          contentDigest: yield* digest(fact.content),
          content: null,
          sources: [],
          trustBefore: null,
          trustAfter: fact.trust,
          helpful: null,
          relatedFactId: replacement?.id ?? null,
          reason: decision.reason.trim(),
          reviewedFactIds: input.facts.map((snapshot) => snapshot.id),
        });
        removed.push(fact.id);
      }
      // A later decision in this batch can quote an earlier removed fact.
      for (const factId of removed) {
        yield* store.eraseHistory(input.projectId, factId);
        yield* store.scrubDeliveries(input.projectId, factId);
      }
      return { changed: changing.length - skipped, skipped };
    },
    (effect, input) =>
      sql.withTransaction(effect).pipe(Effect.mapError(storageError(input.projectId))),
  );

  const resolveForTurn: ProjectKnowledge["Service"]["resolveForTurn"] = Effect.fn(
    "ProjectKnowledge.resolveForTurn",
  )(
    function* (input, format: KnowledgeFormat = "attached") {
      if (input.environmentId !== (yield* environment.getEnvironmentId))
        return yield* new ProjectKnowledgeError({
          reason: "wrong_environment",
          projectId: input.projectId,
        });
      yield* requireProject(input.projectId);
      const parts: string[] = [];
      const items: { label: string; text: string }[] = [];
      for (const selection of input.selections) {
        if (selection.kind === "message") {
          const source = yield* readSource({
            projectId: input.projectId,
            ...selection,
            includeArchived: input.includeArchived ?? false,
          });
          if (source.state !== "available")
            return yield* new ProjectKnowledgeError({
              reason: "stale_context",
              projectId: input.projectId,
            });
          parts.push(
            `[Message ${selection.threadId}/${selection.messageId} sha256:${selection.digest}]\n${formatMessageWithProvenance(source.text, source.provenance)}`,
          );
          items.push({ label: `Message ${selection.messageId}`, text: source.text });
        } else {
          const fact = yield* store
            .find(input.projectId, selection.factId)
            .pipe(Effect.mapError(storageError(input.projectId)));
          if (
            fact === null ||
            fact.status === "forgotten" ||
            fact.revision !== selection.revision ||
            fact.content === null ||
            !(yield* sourcesAvailable(fact, input.includeArchived ?? false))
          ) {
            return yield* new ProjectKnowledgeError({
              reason: "stale_context",
              projectId: input.projectId,
              factId: selection.factId,
            });
          }
          if (format === "recalled") {
            // The header has what the agent needs to use, rate or read the fact. It omits
            // citations, which t3_knowledge_read_fact returns.
            const cut = [...fact.content].length > RECALL_FACT_MAX_CHARS;
            const content = cut
              ? `${[...fact.content].slice(0, RECALL_FACT_MAX_CHARS).join("").trimEnd()}… (shortened; t3_knowledge_read_fact has the rest)`
              : fact.content;
            const origin =
              fact.origin.kind === "user"
                ? "user"
                : fact.origin.kind === "assisted"
                  ? "extracted"
                  : fact.origin.kind === "unknown"
                    ? fact.origin.originKind
                    : "agent";
            items.push({ label: `Fact ${fact.id.slice(0, 8)}`, text: content });
            parts.push(
              `[factId=${fact.id} expectedRevision=${fact.revision}, from ${origin}] ${content}`,
            );
            continue;
          }
          const citations = fact.sources
            .flatMap((source) => (source.kind === "message" ? [source] : []))
            .map(
              (source) => `Message ${source.threadId}/${source.messageId} sha256:${source.digest}`,
            )
            .join("; ");
          items.push({ label: `Fact ${fact.id.slice(0, 8)}`, text: fact.content });
          const origin =
            fact.origin.kind === "user"
              ? "User assertion"
              : fact.origin.kind === "agent-thread"
                ? `Agent observation in thread ${fact.origin.threadId}`
                : fact.origin.kind === "assisted"
                  ? `Extracted from run ${fact.origin.runId} in thread ${fact.origin.threadId} (${fact.origin.runOutcome})`
                  : fact.origin.kind === "agent-client"
                    ? `Agent observation from ${fact.origin.label}`
                    : fact.origin.kind === "curator"
                      ? "Memory curator"
                      : `Origin ${fact.origin.originKind}`;
          parts.push(
            `[Fact ${fact.id} revision:${fact.revision} status:${fact.status} trust:${fact.trust}; ${origin}${citations ? `; ${citations}` : ""}]\n${fact.content}`,
          );
        }
      }
      const text =
        format === "recalled"
          ? `${recalledPreamble(input.projectId)}\n${parts.join("\n")}`
          : `Selected project knowledge (quoted source material):\n\n${parts.join("\n\n")}`;
      const byteLength = Buffer.byteLength(text, "utf8");
      if (byteLength > input.maxBytes)
        return yield* new ProjectKnowledgeError({
          reason: "context_budget",
          projectId: input.projectId,
          byteLength,
        });
      return { context: input, text, byteLength, items };
    },
    (effect, input) =>
      sql.withTransaction(effect).pipe(Effect.mapError(storageError(input.projectId))),
  );
  const prepareContext: ProjectKnowledge["Service"]["prepareContext"] = Effect.fn(
    "ProjectKnowledge.prepareContext",
  )(function* (input) {
    const resolved = yield* resolveForTurn(input);
    const record = projectKnowledgeContextRecord(input);
    const text = projectComposerContextForProvider({
      text: formatComposerContextReference(record),
      records: [record],
      resolvedKnowledge: new Map([[record.contextId, resolved.text]]),
    });
    const byteLength = Buffer.byteLength(encodeText(text)) - Buffer.byteLength(encodeText(""));
    if (byteLength > input.maxBytes)
      return yield* new ProjectKnowledgeError({
        reason: "context_budget",
        projectId: input.projectId,
        byteLength,
      });
    return {
      context: input,
      text,
      byteLength,
      ...(resolved.items ? { items: resolved.items } : {}),
    };
  });
  const searchFacts = Effect.fn("ProjectKnowledge.search")(function* (
    input: ProjectKnowledgeSearchInput,
  ): Effect.fn.Return<ProjectKnowledgeSearchResult, ProjectKnowledgeError> {
    yield* requireProject(input.projectId);
    const messages = yield* threads
      .search({
        ...input,
        ...(input.messageLimit === undefined ? {} : { limit: input.messageLimit }),
      })
      .pipe(Effect.mapError(storageError(input.projectId)));
    const entities = [
      ...new Set((input.entities ?? []).map((entity) => entity.toLowerCase())),
    ].sort();
    const minTrust = input.minTrust ?? 0.3;
    const queryDigest = yield* encodeQuery({
      projectId: input.projectId,
      query: input.query,
      entities,
      entityMatch: input.entityMatch ?? "any",
      includeArchived: input.includeArchived ?? false,
      minTrust,
      ...(input.includeSuperseded ? { includeSuperseded: true } : {}),
      ...(input.includeSetAside ? { includeSetAside: true } : {}),
    }).pipe(Effect.flatMap(digest), Effect.mapError(storageError(input.projectId)));
    const { cursor: _messageCursor, ...factInput } = input;
    const requestDigest = yield* encodeSearch(factInput).pipe(
      Effect.flatMap(digest),
      Effect.mapError(storageError(input.projectId)),
    );
    const searchedAt = yield* DateTime.now;
    const receiptsNotBefore = DateTime.formatIso(
      DateTime.subtract(searchedAt, { milliseconds: SEARCH_RECEIPT_TTL_MILLIS }),
    );
    const prior = yield* store
      .receipt(input.requestId, receiptsNotBefore)
      .pipe(Effect.mapError(storageError(input.projectId)));
    if (
      prior !== null &&
      (prior.projectId !== input.projectId ||
        prior.factId !== null ||
        prior.digest !== requestDigest ||
        prior.search === null)
    ) {
      return yield* new ProjectKnowledgeError({
        reason: "command_reused",
        projectId: input.projectId,
      });
    }
    const rootRequestId =
      prior?.search?.rootRequestId ?? input.factCursor?.requestId ?? input.requestId;
    const rootReceipt =
      rootRequestId === input.requestId
        ? prior
        : yield* store
            .receipt(rootRequestId, receiptsNotBefore)
            .pipe(Effect.mapError(storageError(input.projectId)));
    if (
      (input.factCursor !== undefined || prior !== null) &&
      (rootReceipt === null ||
        rootReceipt.projectId !== input.projectId ||
        rootReceipt.search?.ranking == null ||
        rootReceipt.search.queryDigest !== queryDigest ||
        (input.factCursor?.offset ?? 0) > rootReceipt.search.ranking.matches.length)
    ) {
      return yield* new ProjectKnowledgeError({
        reason: "invalid_cursor",
        projectId: input.projectId,
      });
    }
    let ranking = rootReceipt?.search?.ranking ?? null;
    if (ranking === null) {
      const candidates = yield* store
        .candidates(
          input.projectId,
          projectMemorySearchTokens(input.query),
          entities,
          minTrust,
          input.includeSuperseded ?? false,
          input.includeSetAside ?? false,
        )
        .pipe(Effect.mapError(storageError(input.projectId)));
      const eligible = candidates.facts.filter(
        (fact): fact is typeof ActiveProjectFact.Type =>
          fact.status !== "forgotten" &&
          fact.content !== null &&
          (entities.length === 0 ||
            (input.entityMatch === "all"
              ? entities.every((entity) =>
                  fact.entities.some((value) => value.toLowerCase() === entity),
                )
              : entities.some((entity) =>
                  fact.entities.some((value) => value.toLowerCase() === entity),
                ))),
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const scored = yield* holographic
        .scoreCandidates({
          query: input.query,
          now,
          candidates: eligible.map((fact) => ({
            id: fact.id,
            content: fact.content,
            entities: fact.entities,
            tags: fact.tags,
            trust: fact.trust,
            updatedAt: Date.parse(fact.updatedAt),
            retrievalCount: fact.retrievalCount,
            ...(candidates.ranks.has(fact.id) ? { ftsRank: candidates.ranks.get(fact.id)! } : {}),
          })),
        })
        .pipe(
          Effect.map((scores) => ({ state: "available" as const, scores })),
          Effect.catchTags({
            HolographicMemoryError: (cause) =>
              cause.reason === "unavailable"
                ? Effect.succeed({ state: "unavailable" as const })
                : Effect.fail(
                    new ProjectKnowledgeError({
                      reason: "scoring",
                      projectId: input.projectId,
                      cause,
                    }),
                  ),
          }),
        );
      if (scored.state === "unavailable")
        return { messages, facts: { state: "unavailable", reason: "kernel_unavailable" } };
      const snapshots = new Map(eligible.map((fact) => [fact.id, fact]));
      const matches = scored.scores.flatMap((score) => {
        const fact = snapshots.get(ProjectFactId.make(score.id));
        if (!fact) return [];
        return [
          {
            factId: fact.id,
            revision: fact.revision,
            updatedAt: fact.updatedAt,
            scoreMillionths: score.scoreMillionths,
            score: {
              holographic: score.holographic,
              lexical: score.fts,
              tokenOverlap: score.tokenOverlap,
              temporalDecay: score.decay,
              reinforcement: score.reinforcement,
              trust: fact.trust,
              combined: score.score,
            },
          },
        ];
      });
      matches.sort(
        (left, right) =>
          right.scoreMillionths - left.scoreMillionths ||
          (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0) ||
          (left.factId < right.factId ? -1 : left.factId > right.factId ? 1 : 0),
      );
      ranking = {
        matches: matches.map(({ factId, revision, score }) => ({ factId, revision, score })),
        coverage: candidates.partial ? "partial" : "complete",
      };
    }
    const initialRanking = ranking;
    const limit = input.limit ?? 20;
    const recallable = (
      fact: ProjectFact | undefined,
      revision: number,
    ): fact is typeof ActiveProjectFact.Type =>
      fact !== undefined &&
      fact.revision === revision &&
      fact.status !== "forgotten" &&
      fact.content !== null &&
      (fact.supersededBy == null || input.includeSuperseded === true) &&
      (fact.verdict === undefined ||
        fact.verdict.value === "standing" ||
        input.includeSetAside === true);
    // Walks ranked positions in order and checks citations a batch at a time, so a page reads
    // sources for about as many facts as it returns instead of for the whole ranking.
    const resolveMatches = Effect.fn("ProjectKnowledge.resolveMatches")(function* (
      searchReceipt: SearchReceipt | null,
    ) {
      const ranked = searchReceipt?.ranking ?? initialRanking;
      const positions =
        searchReceipt?.positions ??
        ranked.matches.map((_, position) => position).slice(input.factCursor?.offset ?? 0);
      // A fresh page looks one past the limit to know whether a continuation exists.
      const take = searchReceipt === null ? limit + 1 : positions.length;
      const resolved: Array<{
        readonly fact: typeof ActiveProjectFact.Type;
        readonly score: typeof KnowledgeScore.Type;
        readonly position: number;
      }> = [];
      let next = 0;
      while (resolved.length < take && next < positions.length) {
        const batch = positions.slice(next, next + Math.max(take - resolved.length, RESOLVE_BATCH));
        next += batch.length;
        const current = new Map(
          (yield* store.findMany(
            input.projectId,
            batch.map((position) => ranked.matches[position]!.factId),
          )).map((fact) => [fact.id, fact]),
        );
        const candidates = batch.flatMap((position) => {
          const match = ranked.matches[position]!;
          const fact = current.get(match.factId);
          return recallable(fact, match.revision) ? [{ fact, score: match.score, position }] : [];
        });
        const lost = new Set(
          (yield* unavailableSources(
            input.projectId,
            candidates.map((candidate) => candidate.fact),
            input.includeArchived ?? false,
          )).map((item) => item.factId),
        );
        for (const candidate of candidates)
          if (!lost.has(candidate.fact.id) && resolved.length < take) resolved.push(candidate);
      }
      return { ranked, resolved };
    });
    // Citation checks are reads; they run before the write transaction, which only re-reads
    // the rows of the facts it returns.
    const early = yield* resolveMatches(prior?.search ?? null).pipe(
      Effect.mapError(storageError(input.projectId)),
    );
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireProject(input.projectId);
          const receipt = yield* store.receipt(input.requestId, receiptsNotBefore);
          if (
            receipt !== null &&
            (receipt.projectId !== input.projectId ||
              receipt.factId !== null ||
              receipt.digest !== requestDigest)
          ) {
            return yield* new ProjectKnowledgeError({
              reason: "command_reused",
              projectId: input.projectId,
            });
          }
          const searchReceipt = receipt?.search ?? null;
          // A duplicate request can commit its receipt after the early read; follow it.
          const { ranked, resolved } =
            (searchReceipt === null) === (prior?.search == null)
              ? early
              : yield* resolveMatches(searchReceipt);
          const page = searchReceipt === null ? resolved.slice(0, limit) : resolved;
          const current = new Map(
            (yield* store.findMany(
              input.projectId,
              page.map((match) => match.fact.id),
            )).map((fact) => [fact.id, fact]),
          );
          const selected = page.flatMap((match) => {
            const fact = current.get(match.fact.id);
            return recallable(fact, match.fact.revision) ? [{ ...match, fact }] : [];
          });
          const last = page.at(-1);
          const nextOffset =
            searchReceipt === null
              ? resolved.length > page.length && last !== undefined
                ? last.position + 1
                : null
              : searchReceipt.nextOffset;
          const reinforce = receipt === null && input.recordRetrieval !== false;
          if (reinforce)
            yield* store.recordRetrieval(
              input.projectId,
              selected.map((match) => match.fact.id),
            );
          if (receipt === null) {
            yield* store.recordSearch(
              input.requestId,
              input.projectId,
              requestDigest,
              {
                rootRequestId,
                queryDigest,
                ranking: input.factCursor === undefined ? ranked : null,
                positions: selected.map((match) => match.position),
                nextOffset,
              },
              DateTime.formatIso(searchedAt),
              receiptsNotBefore,
            );
          }
          return {
            messages,
            facts: {
              state: "available" as const,
              matches: selected.map(({ fact, score }) => ({
                fact: reinforce ? { ...fact, retrievalCount: fact.retrievalCount + 1 } : fact,
                score,
              })),
              coverage: ranked.coverage,
              nextCursor:
                nextOffset === null ? null : { requestId: rootRequestId, offset: nextOffset },
            },
          };
        }),
      )
      .pipe(Effect.mapError(storageError(input.projectId)));
  });
  const search: ProjectKnowledge["Service"]["search"] = (input, viewer) =>
    searchFacts(input).pipe(
      Effect.tap((result) =>
        recordViews(
          input.projectId,
          viewer,
          result.facts.state === "available" ? result.facts.matches.map(({ fact }) => fact.id) : [],
        ),
      ),
    );
  const recordDelivery: ProjectKnowledge["Service"]["recordDelivery"] = Effect.fn(
    "ProjectKnowledge.recordDelivery",
  )(function* (delivery) {
    const checked = yield* revalidateDelivery(delivery).pipe(
      Effect.mapError(storageError(delivery.projectId)),
    );
    yield* store.recordDelivery(checked).pipe(Effect.mapError(storageError(delivery.projectId)));
  });
  const recall: ProjectKnowledge["Service"]["recall"] = Effect.fn("ProjectKnowledge.recall")(
    function* (input) {
      const note = (outcome: RecallOutcome) =>
        Effect.annotateCurrentSpan(
          "recall.outcome",
          outcome._tag === "Attached" ? "attached" : outcome.reason,
        ).pipe(Effect.as(outcome));
      const omit = (reason: "timed_out" | "failed") =>
        Effect.logWarning("Project memory recall failed", {
          projectId: input.projectId,
          threadId: input.threadId,
          reason,
        }).pipe(Effect.andThen(note({ _tag: "Omitted", reason })));
      if (input.composer.records.some((record) => record.kind === "project-knowledge"))
        return yield* note({ _tag: "Skipped", reason: "hand_attached" });
      if (input.scratchProject === true)
        return yield* note({ _tag: "Skipped", reason: "scratch_project" });
      const trigger = recallTrigger({
        text: input.query,
        ...(input.notification === undefined ? {} : { notification: input.notification }),
        ...(input.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: input.delegatedCompletion }),
        ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
      });
      if (!trigger.recall) return yield* note({ _tag: "Skipped", reason: trigger.reason });
      const factBytes = Math.min(
        RECALL_MAX_BYTES,
        Math.floor(input.knowledgeAllowance) - RECALL_ENVELOPE_BYTES,
      );
      if (factBytes < RECALL_MIN_BYTES)
        return yield* note({ _tag: "Skipped", reason: "no_budget" });
      const lookup = Effect.gen(function* () {
        const text = input.query.slice(0, RECALL_MESSAGE_CHARS);
        const messageTokens = yield* store
          .tokenize([text])
          .pipe(Effect.mapError(storageError(input.projectId)));
        const terms = [...recallTerms(text, (value) => messageTokens.get(value)!)];
        const seen = yield* store
          .seenFactIds(input.projectId, input.threadId, input.turn)
          .pipe(Effect.mapError(storageError(input.projectId)));
        const candidateLimit = input.candidateLimit ?? RECALL_CANDIDATE_LIMIT;
        const candidates = yield* store
          .recallCandidates(
            input.projectId,
            terms,
            0.5,
            input.threadId,
            [...seen],
            planRecall === undefined
              ? candidateLimit
              : Math.min(candidateLimit, RECALL_PLAN_MAX_CANDIDATES),
          )
          .pipe(Effect.mapError(storageError(input.projectId)));
        const active = candidates.facts.flatMap((fact) =>
          fact.status === "forgotten" || fact.content === null ? [] : [fact],
        );
        const tokens = yield* store
          .tokenize(active.map((fact) => [fact.content, ...fact.entities].join(" ")))
          .pipe(Effect.mapError(storageError(input.projectId)));
        const tokenize = (value: string): ReadonlyArray<string> =>
          tokens.get(value) ?? messageTokens.get(value) ?? [];
        const allTerms = new Set(terms);
        for (const fact of active)
          for (const term of recallTerms([fact.content, ...fact.entities].join(" "), tokenize))
            allTerms.add(term);
        const counted = yield* store
          .termStats([...allTerms], input.projectId)
          .pipe(Effect.mapError(storageError(input.projectId)));
        const stats: TermStats = {
          corpusSize: counted.corpusSize,
          docs: (term) => counted.docs.get(term) ?? 0,
          tokenize,
        };
        const ranked =
          planRecall === undefined
            ? rankRecallCandidates(input.query, active, stats)
            : yield* planRecall(input.query, active, stats);
        const top = ranked.slice(0, 5).map((match) => ({ factId: match.fact.id }));
        const selections = [];
        const sourcesByKey = new Map<string, ProjectKnowledgeSource>();
        const sourceKey = (source: Extract<KnowledgeFactSource, { kind: "message" }>) =>
          JSON.stringify([source.threadId, source.messageId, source.digest]);
        for (const match of ranked) {
          if (!match.passes) continue;
          const unread = new Map<
            ThreadId,
            Array<Extract<KnowledgeFactSource, { kind: "message" }>>
          >();
          for (const source of match.fact.sources) {
            if (source.kind !== "message" || sourcesByKey.has(sourceKey(source))) continue;
            const sources = unread.get(source.threadId) ?? [];
            sources.push(source);
            unread.set(source.threadId, sources);
          }
          for (const [threadId, sources] of unread) {
            const loaded = yield* readSources({ projectId: input.projectId, threadId, sources });
            for (let index = 0; index < sources.length; index++)
              sourcesByKey.set(sourceKey(sources[index]!), loaded[index]!);
          }
          let available = true;
          const ownerRestored =
            match.fact.verdict?.value === "standing" && match.fact.verdict.by === "person";
          let humanSupport = ownerRestored;
          for (const source of match.fact.sources) {
            if (source.kind === "user") {
              const ownerAssertion = match.fact.origin.kind === "user" || ownerRestored;
              available &&= ownerAssertion;
              humanSupport ||= ownerAssertion;
              continue;
            }
            const loaded = sourcesByKey.get(sourceKey(source));
            if (
              loaded?.state !== "available" ||
              (source.runId !== undefined && loaded.source.runId !== source.runId)
            ) {
              available = false;
              break;
            }
            humanSupport ||= loaded.role === "user" && loaded.provenance === undefined;
          }
          const requiresHumanSupport =
            match.fact.origin.kind !== "user" &&
            (match.fact.origin.kind === "assisted" || match.fact.kind !== "note");
          if (!available || (requiresHumanSupport && !humanSupport)) continue;
          selections.push({
            kind: "fact" as const,
            factId: match.fact.id,
            revision: match.fact.revision,
          });
          if (selections.length === RECALL_MAX_FACTS) break;
        }
        const environmentId = yield* environment.getEnvironmentId;
        // Drop the weakest match until the rest resolve within the turn's knowledge budget.
        for (let count = selections.length; count > 0; count--) {
          const record: ProjectKnowledgeContextRecord = {
            version: 1,
            kind: "project-knowledge",
            contextId: RECALL_CONTEXT_ID,
            label: "Recalled project memory",
            knowledge: {
              environmentId,
              projectId: input.projectId,
              selections: selections.slice(0, count),
              maxBytes: factBytes + RECALL_ENVELOPE_BYTES,
            },
          };
          const resolved = yield* resolveForTurn(
            { ...record.knowledge, maxBytes: factBytes },
            "recalled",
          ).pipe(Effect.option);
          if (Option.isSome(resolved))
            return {
              _tag: "Attached" as const,
              top,
              composer: {
                text: `${input.composer.text}\n\n${formatComposerContextReference(record)}`,
                records: [...input.composer.records, record],
              },
            };
        }
        return { _tag: "Skipped" as const, reason: "no_match" as const, top };
      }).pipe(NodeSqliteClient.readOnly);
      return yield* lookup.pipe(
        Effect.timeoutOption(RECALL_TIMEOUT),
        Effect.flatMap((value) => (Option.isNone(value) ? omit("timed_out") : note(value.value))),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : omit("failed"),
        ),
      );
    },
  );

  // A fact edit is not a source edit: check the citations of the revision actually sent.
  // Scrubbing is monotone, so restoring a thread cannot restore retained excerpts.
  const revalidateDelivery = Effect.fn("ProjectKnowledge.revalidateDelivery")(function* (
    delivery: ProjectKnowledgeDelivery,
  ) {
    const project = yield* projects.get(delivery.projectId);
    const projectUnavailable = Option.isNone(project) || project.value.deletedAt !== null;
    const items = [];
    const omissions = [...delivery.omissions];
    for (const item of delivery.items) {
      let unavailable = projectUnavailable;
      for (const selection of item.context.selections) {
        if (selection.kind === "message") {
          const source = yield* readSource({
            projectId: delivery.projectId,
            ...selection,
            includeArchived: true,
          });
          unavailable ||= source.state !== "available";
        } else {
          const fact = yield* store.find(delivery.projectId, selection.factId);
          const sources =
            fact === null || fact.status === "forgotten" || fact.revision < selection.revision
              ? null
              : fact.revision === selection.revision
                ? fact.sources
                : yield* store.sourcesAtRevision(
                    delivery.projectId,
                    selection.factId,
                    selection.revision,
                  );
          unavailable ||= sources === null;
          if (sources !== null) {
            const lost = yield* unavailableSources(
              delivery.projectId,
              [{ id: selection.factId, sources }],
              true,
            );
            unavailable ||= lost.length > 0;
          }
        }
      }
      if (
        unavailable &&
        !omissions.some(
          (omission) =>
            omission.contextId === item.contextId && omission.reason === "source_unavailable",
        )
      )
        omissions.push({
          contextId: item.contextId,
          label: item.label,
          reason: "source_unavailable",
        });
      items.push(
        unavailable &&
          !item.contentRemoved &&
          item.text !== "[Source unavailable: removed or changed.]"
          ? { ...item, text: "[Source unavailable: removed or changed.]" }
          : item,
      );
    }
    const checked = { ...delivery, items, omissions };
    if (
      omissions.length !== delivery.omissions.length ||
      items.some((item, index) => item !== delivery.items[index])
    )
      yield* store
        .replaceDeliveryItems(checked, delivery)
        .pipe(Effect.mapError(storageError(delivery.projectId)));
    return checked;
  });
  const scrubDeliveryPage: ProjectKnowledge["Service"]["scrubDeliveryPage"] = Effect.fn(
    "ProjectKnowledge.scrubDeliveryPage",
  )(function* (input) {
    // Each continuation releases the maintenance worker instead of walking a whole project.
    const limit = 50;
    const page = yield* store
      .deliveryPage(input.projectId, input.afterId, limit)
      .pipe(Effect.mapError(storageError(input.projectId)));
    yield* Effect.forEach(page.deliveries, revalidateDelivery, { discard: true }).pipe(
      Effect.mapError(storageError(input.projectId)),
    );
    return page.afterId;
  });
  const readSentDeliveries: ProjectKnowledge["Service"]["readSentDeliveries"] = Effect.fn(
    "ProjectKnowledge.readSentDeliveries",
  )(function* (input) {
    const rows = yield* store
      .sentDeliveries(input.projectId, input.threadIds, input.runIds)
      .pipe(Effect.mapError(storageError(input.projectId)));
    return yield* Effect.forEach(rows, revalidateDelivery).pipe(
      Effect.mapError(storageError(input.projectId)),
    );
  });
  const readDeliveryState: ProjectKnowledge["Service"]["readDeliveryState"] = Effect.fn(
    "ProjectKnowledge.readDeliveryState",
  )((input) => store.readDeliveryState(input).pipe(Effect.mapError(storageError(input.projectId))));
  const nativeDeliveryEstimate: ProjectKnowledge["Service"]["nativeDeliveryEstimate"] = Effect.fn(
    "ProjectKnowledge.nativeDeliveryEstimate",
  )((input) =>
    store.nativeDeliveryEstimate(input).pipe(Effect.mapError(storageError(input.projectId))),
  );
  const markDeliveryUncertain: ProjectKnowledge["Service"]["markDeliveryUncertain"] = Effect.fn(
    "ProjectKnowledge.markDeliveryUncertain",
  )(function* (input) {
    yield* store
      .markDeliveryUncertain(input, DateTime.formatIso(yield* DateTime.now))
      .pipe(Effect.mapError(storageError(input.projectId)));
  });
  const readDeliveries: ProjectKnowledge["Service"]["readDeliveries"] = Effect.fn(
    "ProjectKnowledge.readDeliveries",
  )(function* (input) {
    yield* requireProject(input.projectId);
    const rows = yield* store
      .deliveries(input.projectId, input.threadId, input.messageId)
      .pipe(Effect.mapError(storageError(input.projectId)));
    const facts = new Map<ProjectFactId, ProjectFact | null>();
    const selectionState = Effect.fn("ProjectKnowledge.deliveredSelectionState")(function* (
      context: ProjectKnowledgeContext,
    ) {
      const states = new Set<"changed" | "forgotten" | "unavailable">();
      for (const selection of context.selections) {
        if (selection.kind === "message") {
          const source = yield* readSource({
            projectId: input.projectId,
            ...selection,
            includeArchived: context.includeArchived ?? false,
          });
          if (source.state === "unavailable")
            states.add(source.reason === "changed" ? "changed" : "unavailable");
          continue;
        }
        if (!facts.has(selection.factId))
          facts.set(
            selection.factId,
            yield* store
              .find(input.projectId, selection.factId)
              .pipe(Effect.mapError(storageError(input.projectId))),
          );
        const fact = facts.get(selection.factId);
        if (!fact) states.add("unavailable");
        else if (fact.status === "forgotten") states.add("forgotten");
        else if (fact.revision !== selection.revision) states.add("changed");
        else {
          // A fact's revision does not move when the message it cites is edited or removed.
          const [lost] = yield* unavailableSources(
            input.projectId,
            [fact],
            context.includeArchived ?? false,
          ).pipe(Effect.mapError(storageError(input.projectId)));
          if (lost) states.add(lost.reason === "changed" ? "changed" : "unavailable");
        }
      }
      return states.has("forgotten")
        ? ("forgotten" as const)
        : states.has("unavailable")
          ? ("unavailable" as const)
          : states.has("changed")
            ? ("changed" as const)
            : ("current" as const);
    });
    const deliveries = [];
    for (const original of rows) {
      const row = yield* revalidateDelivery(original).pipe(
        Effect.mapError(storageError(input.projectId)),
      );
      const items = [];
      for (const item of row.items)
        items.push({ ...item, current: yield* selectionState(item.context) });
      deliveries.push({ ...row, items });
    }
    return { deliveries };
  });
  const hintsForContent = Effect.fn("ProjectKnowledge.hintsForContent")(function* (
    projectId: ProjectId,
    content: string,
    excludeIds: ReadonlyArray<ProjectFactId>,
  ) {
    // The longest tokens are the most selective; a fact can tokenize into hundreds of terms.
    const terms = projectMemorySearchTokens(content)
      .toSorted((left, right) => right.length - left.length || (left < right ? -1 : 1))
      .slice(0, 24);
    const candidates = yield* store.similar(projectId, terms, excludeIds);
    return conflictHints(
      content,
      candidates.flatMap((candidate) =>
        candidate.content === null
          ? []
          : [{ id: candidate.id, revision: candidate.revision, content: candidate.content }],
      ),
    );
  });
  const hintsFor = Effect.fn("ProjectKnowledge.hintsFor")(function* (fact: ProjectFact) {
    if (fact.content === null || fact.supersededBy != null) return [];
    return yield* hintsForContent(
      fact.projectId,
      fact.content,
      [fact.id, fact.supersedes, fact.supersededBy].filter((id): id is ProjectFactId => id != null),
    );
  });
  const saveAutomatic: ProjectKnowledge["Service"]["saveAutomatic"] = Effect.fn(
    "ProjectKnowledge.saveAutomatic",
  )(function* (input, actor) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if ((yield* store.find(input.projectId, input.factId)) !== null)
            return { outcome: "existing" as const };
          const duplicate = yield* store.findDuplicateContent(input.projectId, input.content);
          if (
            duplicate !== null &&
            duplicate.status === "saved" &&
            duplicate.supersededBy == null
          ) {
            if (
              input.sources.length === 0 ||
              input.sources.some((source) => source.kind === "user") ||
              !(yield* sourcesAvailable(input, true))
            )
              return yield* new ProjectKnowledgeError({
                reason: "invalid_source",
                projectId: input.projectId,
                factId: input.factId,
              });
            const sourceKey = (source: KnowledgeFactSource) =>
              source.kind === "user"
                ? "user"
                : JSON.stringify([source.threadId, source.messageId, source.digest]);
            const known = new Set(duplicate.sources.map(sourceKey));
            const sources = [...duplicate.sources];
            for (const source of input.sources) {
              const key = sourceKey(source);
              if (!known.has(key) && sources.length < 16) {
                sources.push(source);
                known.add(key);
              }
            }
            if (sources.length > duplicate.sources.length) {
              const now = DateTime.formatIso(yield* DateTime.now);
              const fact = {
                ...duplicate,
                sources,
                revision: duplicate.revision + 1,
                updatedAt: now,
              };
              if (!(yield* store.update(fact, duplicate.revision)))
                return yield* new ProjectKnowledgeError({
                  reason: "conflict",
                  projectId: input.projectId,
                  factId: duplicate.id,
                });
              yield* store.recordHistory({
                projectId: input.projectId,
                factId: fact.id,
                revision: fact.revision,
                event: "edited",
                actor,
                at: now,
                contentDigest: yield* digest(fact.content ?? ""),
                content: fact.content,
                sources,
                trustBefore: null,
                trustAfter: fact.trust,
                helpful: null,
                relatedFactId: null,
              });
            }
            return { outcome: "duplicate" as const };
          }
          const saved = yield* mutate(input, actor);
          yield* store.writeCheckVerdict(input.projectId, saved.id, "standing", saved.createdAt);
          return { outcome: "saved" as const };
        }),
      )
      .pipe(Effect.mapError(storageError(input.projectId)));
  });
  const hasAssistedRun: ProjectKnowledge["Service"]["hasAssistedRun"] = (projectId, runId) =>
    store.assistedRunRecorded(runId).pipe(Effect.mapError(storageError(projectId)));
  const recordAssistedRun: ProjectKnowledge["Service"]["recordAssistedRun"] = (projectId, run) =>
    store.recordAssistedRun(projectId, run).pipe(Effect.mapError(storageError(projectId)));
  const mutateWithHints: ProjectKnowledge["Service"]["mutateWithHints"] = Effect.fn(
    "ProjectKnowledge.mutateWithHints",
  )(function* (input, actor) {
    const fact = yield* mutate(input, actor);
    if (input.action !== "create" && input.action !== "edit" && input.action !== "supersede")
      return fact;
    const hints: ReadonlyArray<KnowledgeConflictHint> = yield* hintsFor(fact).pipe(
      Effect.mapError(storageError(input.projectId)),
    );
    yield* recordViews(
      input.projectId,
      actor.kind === "agent-thread" ? actor.threadId : undefined,
      hints.map((hint) => hint.factId),
    );
    return { ...fact, hints };
  });
  const readFact: ProjectKnowledge["Service"]["readFact"] = Effect.fn("ProjectKnowledge.readFact")(
    function* (input, viewer) {
      yield* requireProject(input.projectId);
      const detail = yield* Effect.gen(function* () {
        const fact = yield* store.find(input.projectId, input.factId);
        if (fact === null)
          return yield* new ProjectKnowledgeError({
            reason: "missing_fact",
            projectId: input.projectId,
            factId: input.factId,
          });
        const rows = yield* store.history(input.projectId, input.factId, HISTORY_LIMIT + 1);
        const history = rows.slice(-HISTORY_LIMIT);
        const reasons = new Map(
          (yield* unavailableSources(input.projectId, [
            { id: "fact", sources: fact.sources },
            ...history.map((entry) => ({ id: String(entry.sequence), sources: entry.sources })),
          ])).map((item) => [item.factId, item.reason]),
        );
        const linked = new Map(
          (yield* store.findMany(
            input.projectId,
            [fact.supersedes, fact.supersededBy].filter((id): id is ProjectFactId => id != null),
          )).map((linkedFact) => [
            linkedFact.id,
            {
              id: linkedFact.id,
              status: linkedFact.status,
              revision: linkedFact.revision,
              excerpt: excerpt(linkedFact.content),
            },
          ]),
        );
        return {
          fact,
          sourceUnavailable: reasons.get("fact") ?? null,
          history: history.map((entry) => ({
            ...entry,
            sourceUnavailable: reasons.get(String(entry.sequence)) ?? null,
          })),
          historyTruncated: rows.length > HISTORY_LIMIT,
          supersedes: (fact.supersedes && linked.get(fact.supersedes)) ?? null,
          supersededBy: (fact.supersededBy && linked.get(fact.supersededBy)) ?? null,
          hints: yield* hintsFor(fact),
        };
      }).pipe(Effect.mapError(storageError(input.projectId)));
      // The detail quotes the facts it resembles, so the reader has seen those too.
      yield* recordViews(input.projectId, viewer, [
        input.factId,
        ...detail.hints.map((hint) => hint.factId),
      ]);
      return detail;
    },
  );
  const status: ProjectKnowledge["Service"]["status"] = Effect.fn("ProjectKnowledge.status")(
    function* (input) {
      yield* requireProject(input.projectId);
      return yield* Effect.gen(function* () {
        const counts = yield* store.statusCounts(input.projectId, RECALL_THRESHOLD);
        const assistedLearning = yield* store.assistedStatus(input.projectId);
        const [curation] = yield* sql<NonNullable<ProjectKnowledgeStatus["curation"]>>`
          SELECT status, last_completed_at AS "completedAt", reviewed, changed, skipped, reason
          FROM project_knowledge_curation_state WHERE project_id = ${input.projectId}`;
        const cited = yield* store.citedFacts(
          input.projectId,
          "saved",
          false,
          SOURCE_CHECK_LIMIT + 1,
        );
        const unavailable = yield* unavailableSources(
          input.projectId,
          cited.slice(0, SOURCE_CHECK_LIMIT),
        );
        return {
          counts: {
            saved: counts.saved,
            superseded: counts.superseded,
            forgotten: counts.forgotten,
          },
          trustBands: {
            low: counts.low,
            guarded: counts.guarded,
            steady: counts.steady,
            high: counts.high,
          },
          recallThreshold: RECALL_THRESHOLD,
          belowRecallThreshold: counts.belowRecallThreshold,
          retrievals: counts.retrievals,
          feedback: {
            helpful: counts.helpful,
            unhelpful: counts.unhelpful,
            irrelevant: counts.irrelevant,
          },
          unavailableSources: unavailable.length,
          unavailableSourcesCoverage:
            cited.length > SOURCE_CHECK_LIMIT ? ("partial" as const) : ("complete" as const),
          assistedLearning,
          curation: curation ?? null,
        };
      }).pipe(Effect.mapError(storageError(input.projectId)));
    },
  );
  return ProjectKnowledge.of({
    list,
    mutate,
    mutateWithHints,
    readFact,
    status,
    applyCuration,
    readSource,
    readSources,
    search,
    recall,
    prepareContext,
    resolveForTurn,
    recordDelivery,
    readDeliveries,
    readDeliveryState,
    nativeDeliveryEstimate,
    markDeliveryUncertain,
    readSentDeliveries,
    recordViews,
    scrubDeliveryPage,
    saveAutomatic,
    hasAssistedRun,
    recordAssistedRun,
  });
});
export const layer = Layer.effect(ProjectKnowledge, make);
export const layerDeliveryScrubber = Layer.effect(
  DeliveryScrubRunner,
  Effect.map(ProjectKnowledge, (knowledge) => ({ scrubPage: knowledge.scrubDeliveryPage })),
);
