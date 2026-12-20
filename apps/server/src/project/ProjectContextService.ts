// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic content digest for delivery watermarks, not random bytes.
import * as NodeCrypto from "node:crypto";
import {
  EnvironmentId,
  formatPinnedProjectMemoriesForPrompt,
  formatProgressiveProjectContextForPrompt,
  formatProjectContextDeltaResultForPrompt,
  formatProjectContextReanchorResultForPrompt,
  formatSelectedProjectContextForPrompt,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  PROJECT_CONTEXT_REANCHOR_CONTEXT_RATIO,
  PROJECT_CONTEXT_REANCHOR_MAX_TURN_SPAN,
  PROJECT_CONTEXT_REANCHOR_TOKEN_DELTA,
  PROJECT_CONTEXT_REANCHOR_TURN_SPAN,
  PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS,
  PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS,
  PROJECT_REANCHOR_INSTRUCTIONS_MAX_CHARS,
  PROJECT_REANCHOR_PINNED_MAX_CHARS,
  ProjectId,
  ProjectLibraryItemId,
  ProjectLibraryItemKind,
  ProjectLibraryItemOrigin,
  ProjectMemoryCategory,
  ProjectMemoryId,
  ProjectMemorySource,
  ProjectMemoryStatus,
  ProviderThreadId,
  resolveCoordinatorRolloverSettings,
  ThreadId,
  type ProjectContextApplyMemoryAuditResult,
  type ProjectContextInstructions,
  type ProjectContextPromptHome,
  type ProjectContextReanchorReason,
  type ProjectContextSnapshot,
  type ProjectLibraryItem,
  type ProjectMemoryAuditApplyAction,
  type ProjectMemoryAuditFallbackReason,
  type ProjectMemoryAuditReport,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { selectCheapestSummaryModel } from "../orchestration-v2/CoordinatorRollover.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  buildMemoryAuditPrompt,
  buildRuleBasedMemoryAuditSuggestions,
  sanitizeLlmMemoryAuditSuggestions,
} from "./ProjectMemoryAudit.ts";
import * as ProjectService from "./ProjectService.ts";

const MEMORY_HIT_COOLDOWN_MS = 60_000;
const MAX_TRACKED_HIT_KEYS = 2_000;

const InstructionsRow = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  updatedAt: IsoDateTime,
});

const AuditStateRow = Schema.Struct({
  projectId: ProjectId,
  lastAuditAt: IsoDateTime,
});

const MemorySourceFromJson = Schema.fromJsonString(ProjectMemorySource);
const encodeMemorySourceJson = Schema.encodeEffect(MemorySourceFromJson);

const MemoryRow = Schema.Struct({
  id: ProjectMemoryId,
  projectId: ProjectId,
  category: ProjectMemoryCategory,
  title: Schema.String,
  content: Schema.String,
  status: ProjectMemoryStatus,
  pinned: Schema.Number,
  revision: PositiveInt,
  source: MemorySourceFromJson,
  updatedBy: MemorySourceFromJson,
  archivedAt: Schema.NullOr(IsoDateTime),
  lastUsedAt: Schema.NullOr(IsoDateTime),
  hitCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const LibraryItemRow = Schema.Struct({
  id: ProjectLibraryItemId,
  projectId: ProjectId,
  kind: ProjectLibraryItemKind,
  origin: ProjectLibraryItemOrigin,
  title: Schema.String,
  summary: Schema.NullOr(Schema.String),
  filePath: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  environmentId: Schema.NullOr(EnvironmentId),
  threadId: Schema.NullOr(ThreadId),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const DeliveredMemoryWatermark = Schema.Struct({
  revision: PositiveInt,
  tier: Schema.Literals(["l0", "l1", "l2", "omitted"]),
});

const DeliveredLibraryWatermark = Schema.Struct({
  updatedAt: IsoDateTime,
  tier: Schema.Literals(["l1", "l2", "omitted"]),
});

const DeliveredProjectContextItems = Schema.Struct({
  version: Schema.Literal(1),
  memories: Schema.Record(Schema.String, DeliveredMemoryWatermark),
  library: Schema.Record(Schema.String, DeliveredLibraryWatermark),
});
type DeliveredProjectContextItems = typeof DeliveredProjectContextItems.Type;

const ProjectContextAnchorState = Schema.Struct({
  version: Schema.Literal(1),
  deliveredTurnCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  l0AnchoredAtTurn: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  l0AnchoredAtTokens: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  lastObservedTokens: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  lastCompactionOrdinal: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
type ProjectContextAnchorState = typeof ProjectContextAnchorState.Type;

const DeliveredItemsFromJson = Schema.fromJsonString(DeliveredProjectContextItems);
const AnchorStateFromJson = Schema.fromJsonString(ProjectContextAnchorState);
const decodeDeliveredItems = Schema.decodeUnknownOption(DeliveredItemsFromJson);
const decodeAnchorState = Schema.decodeUnknownOption(AnchorStateFromJson);
const encodeDeliveredItems = Schema.encodeSync(DeliveredItemsFromJson);
const encodeAnchorState = Schema.encodeSync(AnchorStateFromJson);

const DEFAULT_ANCHOR_STATE: ProjectContextAnchorState = {
  version: 1,
  deliveredTurnCount: 0,
  l0AnchoredAtTurn: 0,
  l0AnchoredAtTokens: null,
  lastObservedTokens: null,
  lastCompactionOrdinal: 0,
};

export interface ProjectContextReanchorPolicy {
  readonly tokenDeltaThreshold?: number | undefined;
  readonly contextRatioThreshold?: number | undefined;
  readonly turnSpanThreshold?: number | undefined;
  readonly maxTurnSpanThreshold?: number | undefined;
}

export interface ProjectContextDeliverySessionMetrics {
  readonly usedTokens?: number | null | undefined;
  readonly maxTokens?: number | null | undefined;
  readonly compactionOrdinal?: number | undefined;
  readonly forceL0Reanchor?: boolean | undefined;
  readonly reanchorPolicy?: ProjectContextReanchorPolicy | undefined;
}

export class ProjectContextStorageError extends Schema.TaggedError<ProjectContextStorageError>()(
  "ProjectContextStorageError",
  {
    operation: Schema.String,
    projectId: ProjectId,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} project context for project ${this.projectId}.`;
  }
}

export class ProjectContextNotFoundError extends Schema.TaggedError<ProjectContextNotFoundError>()(
  "ProjectContextNotFoundError",
  {
    entity: Schema.Literals(["memory", "library_item"]),
    projectId: ProjectId,
    id: Schema.String,
  },
) {
  override get message(): string {
    return `Project ${this.entity} '${this.id}' was not found in project ${this.projectId}.`;
  }
}

export class ProjectContextValidationError extends Schema.TaggedError<ProjectContextValidationError>()(
  "ProjectContextValidationError",
  {
    operation: Schema.String,
    projectId: ProjectId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type ProjectContextServiceError =
  | ProjectContextStorageError
  | ProjectContextNotFoundError
  | ProjectContextValidationError;

const DeliveryRow = Schema.Struct({
  deliveryKey: Schema.String,
  projectId: ProjectId,
  deliveredThroughIso: IsoDateTime,
  instructionsFingerprint: Schema.String,
  memoriesFingerprint: Schema.String,
  deliveredItemsJson: Schema.String,
  anchorStateJson: Schema.String,
  updatedAt: IsoDateTime,
});

export interface ProjectContextDeliveryWatermark {
  readonly deliveryKey: string;
  readonly projectId: ProjectId;
  readonly deliveredThroughIso: IsoDateTime;
  readonly instructionsFingerprint: string;
  readonly memoriesFingerprint: string;
  readonly deliveredItemsJson?: string | undefined;
  readonly anchorStateJson?: string | undefined;
}

export interface PreparedProjectContextDelivery {
  readonly text: string;
  readonly watermark: ProjectContextDeliveryWatermark;
  readonly reanchoredReason?: ProjectContextReanchorReason | undefined;
}

export interface ReadProjectContextItemsResult {
  readonly projectId: ProjectId;
  readonly instructions?: string | undefined;
  readonly memories: ReadonlyArray<ProjectMemoryEntry>;
  readonly libraryItems: ReadonlyArray<ProjectLibraryItem>;
  readonly missingIds: ReadonlyArray<string>;
}

function hashText(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

function fingerprintInstructions(instructions: string): string {
  const normalized = instructions.trim();
  return normalized.length === 0 ? "" : hashText(normalized);
}

function fingerprintMemories(memories: ReadonlyArray<ProjectMemoryEntry>): string {
  if (memories.length === 0) return "";
  return hashText(
    JSON.stringify(
      memories.map((entry) => [
        entry.id,
        entry.revision,
        entry.category,
        entry.pinned,
        entry.title,
        entry.content,
        entry.updatedAt,
      ]),
    ),
  );
}

function fingerprintMemoriesLegacy(memories: ReadonlyArray<ProjectMemoryEntry>): string {
  if (memories.length === 0) return "";
  return hashText(
    JSON.stringify(
      memories.map((entry) => [
        entry.id,
        entry.revision,
        entry.category,
        entry.title,
        entry.content,
        entry.updatedAt,
      ]),
    ),
  );
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTokenCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function evaluateReanchorReason(input: {
  readonly hasL0Content: boolean;
  readonly priorAnchor: ProjectContextAnchorState;
  readonly nextTurnCount: number;
  readonly sessionMetrics: ProjectContextDeliverySessionMetrics | undefined;
}): ProjectContextReanchorReason | null {
  if (!input.hasL0Content) return null;
  const metrics = input.sessionMetrics;
  if (metrics?.forceL0Reanchor === true) return "forced";

  const compactionOrdinal = Math.max(0, Math.floor(metrics?.compactionOrdinal ?? 0));
  if (compactionOrdinal > input.priorAnchor.lastCompactionOrdinal) {
    return "compaction";
  }

  const usedTokens = normalizeTokenCount(metrics?.usedTokens);
  const maxTokens = normalizeTokenCount(metrics?.maxTokens);
  const policy = metrics?.reanchorPolicy;
  const tokenDeltaThreshold = policy?.tokenDeltaThreshold ?? PROJECT_CONTEXT_REANCHOR_TOKEN_DELTA;
  const contextRatioThreshold =
    policy?.contextRatioThreshold ?? PROJECT_CONTEXT_REANCHOR_CONTEXT_RATIO;
  const turnSpanThreshold = policy?.turnSpanThreshold ?? PROJECT_CONTEXT_REANCHOR_TURN_SPAN;
  const maxTurnSpanThreshold =
    policy?.maxTurnSpanThreshold ?? PROJECT_CONTEXT_REANCHOR_MAX_TURN_SPAN;

  if (input.priorAnchor.l0AnchoredAtTurn === 0) {
    return null;
  }

  if (usedTokens !== null) {
    // A sharp drop vs the previous turn's observed token count (>=40% drop from >=20k) signals provider-side compaction.
    const dropBaseline =
      input.priorAnchor.lastObservedTokens ?? input.priorAnchor.l0AnchoredAtTokens;
    if (
      dropBaseline !== null &&
      dropBaseline >= 20_000 &&
      usedTokens <= Math.floor(dropBaseline * 0.6)
    ) {
      return "compaction";
    }
    if (input.priorAnchor.l0AnchoredAtTokens !== null) {
      const tokenGrowth = Math.max(0, usedTokens - input.priorAnchor.l0AnchoredAtTokens);
      const effectiveTokenThreshold =
        maxTokens !== null && maxTokens > 0
          ? Math.min(
              tokenDeltaThreshold,
              Math.max(8_000, Math.floor(maxTokens * contextRatioThreshold)),
            )
          : tokenDeltaThreshold;
      if (tokenGrowth >= effectiveTokenThreshold) {
        return "token_span";
      }
    }
  }

  const turnsSinceAnchor = input.nextTurnCount - input.priorAnchor.l0AnchoredAtTurn;
  const effectiveTurnLimit = usedTokens === null ? turnSpanThreshold : maxTurnSpanThreshold;
  if (effectiveTurnLimit > 0 && turnsSinceAnchor >= effectiveTurnLimit) {
    return "turn_span";
  }

  return null;
}

export class ProjectContextService extends Context.Service<
  ProjectContextService,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextStorageError>;
    readonly subscribeChanges: (projectId: ProjectId) => Stream.Stream<number>;
    readonly setInstructions: (input: {
      readonly projectId: ProjectId;
      readonly instructions: string;
    }) => Effect.Effect<ProjectContextInstructions, ProjectContextStorageError>;
    readonly listMemories: (input: {
      readonly projectId: ProjectId;
      readonly category?: ProjectMemoryCategory | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<ProjectMemoryEntry>, ProjectContextStorageError>;
    readonly upsertMemory: (input: {
      readonly projectId: ProjectId;
      readonly memoryId?: ProjectMemoryId | undefined;
      readonly category: ProjectMemoryCategory;
      readonly title: string;
      readonly content: string;
      readonly pinned?: boolean | undefined;
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectContextServiceError>;
    readonly setMemoryStatus: (input: {
      readonly projectId: ProjectId;
      readonly memoryId: ProjectMemoryId;
      readonly status: ProjectMemoryStatus;
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectContextServiceError>;
    readonly setMemoryPinned: (input: {
      readonly projectId: ProjectId;
      readonly memoryId: ProjectMemoryId;
      readonly pinned: boolean;
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectContextServiceError>;
    readonly removeMemory: (input: {
      readonly projectId: ProjectId;
      readonly memoryId: ProjectMemoryId;
    }) => Effect.Effect<
      { readonly removed: boolean; readonly title: string | null },
      ProjectContextStorageError
    >;
    readonly runMemoryAudit: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectMemoryAuditReport, ProjectContextStorageError>;
    readonly applyMemoryAudit: (input: {
      readonly projectId: ProjectId;
      readonly actions: ReadonlyArray<ProjectMemoryAuditApplyAction>;
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectContextApplyMemoryAuditResult, ProjectContextServiceError>;
    readonly listLibraryItems: (input: {
      readonly projectId: ProjectId;
      readonly kind?: ProjectLibraryItemKind | undefined;
      readonly origin?: ProjectLibraryItemOrigin | undefined;
      readonly includeArchived?: boolean | undefined;
    }) => Effect.Effect<ReadonlyArray<ProjectLibraryItem>, ProjectContextStorageError>;
    readonly addLibraryItem: (input: {
      readonly projectId: ProjectId;
      readonly kind: ProjectLibraryItemKind;
      readonly origin: ProjectLibraryItemOrigin;
      readonly title: string;
      readonly summary?: string | null | undefined;
      readonly filePath?: string | null | undefined;
      readonly url?: string | null | undefined;
      readonly environmentId?: EnvironmentId | null | undefined;
      readonly threadId?: ThreadId | null | undefined;
    }) => Effect.Effect<ProjectLibraryItem, ProjectContextStorageError>;
    readonly setLibraryItemArchived: (input: {
      readonly projectId: ProjectId;
      readonly itemId: ProjectLibraryItemId;
      readonly archived: boolean;
    }) => Effect.Effect<ProjectLibraryItem, ProjectContextServiceError>;
    readonly removeLibraryItem: (input: {
      readonly projectId: ProjectId;
      readonly itemId: ProjectLibraryItemId;
    }) => Effect.Effect<boolean, ProjectContextStorageError>;
    readonly readContextItems: (input: {
      readonly projectId: ProjectId;
      readonly memoryIds?: ReadonlyArray<ProjectMemoryId> | undefined;
      readonly libraryItemIds?: ReadonlyArray<ProjectLibraryItemId> | undefined;
      readonly includeInstructions?: boolean | undefined;
    }) => Effect.Effect<ReadProjectContextItemsResult, ProjectContextStorageError>;
    readonly formatSelectedContextForPrompt: (input: {
      readonly projectId: ProjectId;
      readonly ids: ReadonlyArray<string>;
    }) => Effect.Effect<string, ProjectContextStorageError>;
    readonly formatPromptContext: (input: {
      readonly projectId: ProjectId;
      readonly sinceIso?: string | null | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
      readonly preExpandIds?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<string, ProjectContextStorageError>;
    readonly preparePromptContextDelivery: (input: {
      readonly projectId: ProjectId;
      readonly deliveryKey: string;
      readonly priorDeliveryKeys?: ReadonlyArray<string> | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
      readonly preExpandedIds?: ReadonlyArray<string> | undefined;
      readonly sessionMetrics?: ProjectContextDeliverySessionMetrics | undefined;
    }) => Effect.Effect<PreparedProjectContextDelivery, ProjectContextStorageError>;
    readonly recordPromptContextDelivery: (
      watermark: ProjectContextDeliveryWatermark,
    ) => Effect.Effect<void, ProjectContextStorageError>;
    readonly invalidatePromptContextDeliveries: (input: {
      readonly projectId: ProjectId;
      readonly providerThreadId: ProviderThreadId;
      readonly attemptIds?: ReadonlyArray<string> | undefined;
    }) => Effect.Effect<void, ProjectContextStorageError>;
  }
>()("t3/project/ProjectContextService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const providerRegistryOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const textGenerationOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const changeStreams = new Map<
    ProjectId,
    { readonly pubsub: PubSub.PubSub<number>; subscribers: number }
  >();
  const memoryHitRecordedAt = new Map<string, number>();
  let changeRevision = 0;

  const memoryHitKey = (projectId: ProjectId, memoryId: ProjectMemoryId) =>
    `${projectId}:${memoryId}`;

  const forgetMemoryHitKeys = (projectId: ProjectId, memoryIds: ReadonlyArray<ProjectMemoryId>) => {
    for (const id of memoryIds) {
      memoryHitRecordedAt.delete(memoryHitKey(projectId, id));
    }
  };

  const pruneHitCooldownCache = (nowMs: number) => {
    if (memoryHitRecordedAt.size <= MAX_TRACKED_HIT_KEYS) return;
    for (const [key, recordedAt] of memoryHitRecordedAt) {
      if (nowMs - recordedAt >= MEMORY_HIT_COOLDOWN_MS) {
        memoryHitRecordedAt.delete(key);
      }
    }
    while (memoryHitRecordedAt.size > MAX_TRACKED_HIT_KEYS) {
      const oldest = memoryHitRecordedAt.keys().next();
      if (oldest.done) break;
      memoryHitRecordedAt.delete(oldest.value);
    }
  };

  const notifyChanged = (projectId: ProjectId) =>
    Effect.suspend(() => {
      changeRevision += 1;
      const entry = changeStreams.get(projectId);
      return entry === undefined
        ? Effect.void
        : PubSub.publish(entry.pubsub, changeRevision).pipe(Effect.asVoid);
    });

  const subscribeChanges: ProjectContextService["Service"]["subscribeChanges"] = (projectId) =>
    Stream.unwrap(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const existing = changeStreams.get(projectId);
          const entry = existing ?? { pubsub: yield* PubSub.sliding<number>(1), subscribers: 0 };
          const subscription = yield* PubSub.subscribe(entry.pubsub);
          if (existing === undefined) {
            changeStreams.set(projectId, entry);
          }
          entry.subscribers += 1;
          return { entry, subscription };
        }),
        ({ entry }) =>
          Effect.sync(() => {
            entry.subscribers -= 1;
            if (entry.subscribers === 0 && changeStreams.get(projectId) === entry) {
              changeStreams.delete(projectId);
            }
          }),
      ).pipe(Effect.map(({ subscription }) => Stream.fromSubscription(subscription))),
    );

  const findInstructionsRow = SqlSchema.findOneOption({
    Request: ProjectId,
    Result: InstructionsRow,
    execute: (projectId) => sql`
      SELECT
        project_id AS "projectId",
        instructions AS "instructions",
        updated_at AS "updatedAt"
      FROM project_instructions
      WHERE project_id = ${projectId}
    `,
  });

  const findAuditStateRow = SqlSchema.findOneOption({
    Request: ProjectId,
    Result: AuditStateRow,
    execute: (projectId) => sql`
      SELECT
        project_id AS "projectId",
        last_audit_at AS "lastAuditAt"
      FROM project_memory_audit_state
      WHERE project_id = ${projectId}
    `,
  });

  const findDeliveryRow = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: DeliveryRow,
    execute: (deliveryKey) => sql`
      SELECT
        delivery_key AS "deliveryKey",
        project_id AS "projectId",
        delivered_through_iso AS "deliveredThroughIso",
        instructions_fingerprint AS "instructionsFingerprint",
        memories_fingerprint AS "memoriesFingerprint",
        delivered_items_json AS "deliveredItemsJson",
        anchor_state_json AS "anchorStateJson",
        updated_at AS "updatedAt"
      FROM project_context_deliveries
      WHERE delivery_key = ${deliveryKey}
    `,
  });

  const listAllMemoryRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: MemoryRow,
    execute: (projectId) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        category AS "category",
        title AS "title",
        content AS "content",
        status AS "status",
        pinned AS "pinned",
        revision AS "revision",
        source_json AS "source",
        updated_by_json AS "updatedBy",
        archived_at AS "archivedAt",
        last_used_at AS "lastUsedAt",
        hit_count AS "hitCount",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId}
      ORDER BY pinned DESC, updated_at DESC, id ASC
    `,
  });

  const findMemoryRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, memoryId: ProjectMemoryId }),
    Result: MemoryRow,
    execute: ({ projectId, memoryId }) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        category AS "category",
        title AS "title",
        content AS "content",
        status AS "status",
        pinned AS "pinned",
        revision AS "revision",
        source_json AS "source",
        updated_by_json AS "updatedBy",
        archived_at AS "archivedAt",
        last_used_at AS "lastUsedAt",
        hit_count AS "hitCount",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId} AND id = ${memoryId}
    `,
  });

  const findMemoryRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: ProjectId,
      memoryIds: Schema.Array(ProjectMemoryId),
    }),
    Result: MemoryRow,
    execute: ({ projectId, memoryIds }) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        category AS "category",
        title AS "title",
        content AS "content",
        status AS "status",
        pinned AS "pinned",
        revision AS "revision",
        source_json AS "source",
        updated_by_json AS "updatedBy",
        archived_at AS "archivedAt",
        last_used_at AS "lastUsedAt",
        hit_count AS "hitCount",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId} AND id IN ${sql.in(memoryIds)}
    `,
  });

  const listAllLibraryRows = SqlSchema.findAll({
    Request: ProjectId,
    Result: LibraryItemRow,
    execute: (projectId) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        kind AS "kind",
        origin AS "origin",
        title AS "title",
        summary AS "summary",
        file_path AS "filePath",
        url AS "url",
        environment_id AS "environmentId",
        thread_id AS "threadId",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_library_items
      WHERE project_id = ${projectId}
      ORDER BY updated_at DESC, id ASC
    `,
  });

  const findLibraryRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ projectId: ProjectId, itemId: ProjectLibraryItemId }),
    Result: LibraryItemRow,
    execute: ({ projectId, itemId }) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        kind AS "kind",
        origin AS "origin",
        title AS "title",
        summary AS "summary",
        file_path AS "filePath",
        url AS "url",
        environment_id AS "environmentId",
        thread_id AS "threadId",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_library_items
      WHERE project_id = ${projectId} AND id = ${itemId}
    `,
  });

  const findLibraryRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: ProjectId,
      itemIds: Schema.Array(ProjectLibraryItemId),
    }),
    Result: LibraryItemRow,
    execute: ({ projectId, itemIds }) => sql`
      SELECT
        id AS "id",
        project_id AS "projectId",
        kind AS "kind",
        origin AS "origin",
        title AS "title",
        summary AS "summary",
        file_path AS "filePath",
        url AS "url",
        environment_id AS "environmentId",
        thread_id AS "threadId",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_library_items
      WHERE project_id = ${projectId} AND id IN ${sql.in(itemIds)}
    `,
  });

  const toEntry = (row: typeof MemoryRow.Type): ProjectMemoryEntry => ({
    id: row.id,
    projectId: row.projectId,
    category: row.category,
    title: row.title,
    content: row.content,
    status: row.status,
    pinned: row.status === "active" && row.pinned !== 0,
    revision: row.revision,
    source: row.source,
    updatedBy: row.updatedBy,
    archivedAt: row.archivedAt,
    lastUsedAt: row.lastUsedAt,
    hitCount: row.hitCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const toLibraryItem = (row: typeof LibraryItemRow.Type): ProjectLibraryItem => ({
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    origin: row.origin,
    title: row.title,
    summary: row.summary,
    filePath: row.filePath,
    url: row.url,
    environmentId: row.environmentId,
    threadId: row.threadId,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

  const get: ProjectContextService["Service"]["get"] = Effect.fn("ProjectContextService.get")(
    function* (projectId) {
      const [instructionsRow, auditStateRow, memoryRows, libraryRows] = yield* Effect.all([
        findInstructionsRow(projectId),
        findAuditStateRow(projectId),
        listAllMemoryRows(projectId),
        listAllLibraryRows(projectId),
      ]).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "read",
              projectId,
              cause,
            }),
        ),
      );
      return {
        projectId,
        instructions: Option.isSome(instructionsRow) ? instructionsRow.value.instructions : "",
        instructionsUpdatedAt: Option.isSome(instructionsRow)
          ? instructionsRow.value.updatedAt
          : null,
        lastMemoryAuditAt: Option.isSome(auditStateRow) ? auditStateRow.value.lastAuditAt : null,
        memories: memoryRows.map(toEntry),
        libraryItems: libraryRows.map(toLibraryItem),
      };
    },
  );

  const setInstructions: ProjectContextService["Service"]["setInstructions"] = Effect.fn(
    "ProjectContextService.setInstructions",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const normalized = input.instructions.trim();
    if (normalized.length === 0) {
      yield* sql`
        DELETE FROM project_instructions
        WHERE project_id = ${input.projectId}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "clear instructions",
              projectId: input.projectId,
              cause,
            }),
        ),
      );
      yield* notifyChanged(input.projectId);
      return {
        projectId: input.projectId,
        instructions: "",
        updatedAt: null,
      };
    }
    yield* sql`
      INSERT INTO project_instructions (project_id, instructions, updated_at)
      VALUES (${input.projectId}, ${normalized}, ${now})
      ON CONFLICT (project_id) DO UPDATE SET
        instructions = excluded.instructions,
        updated_at = excluded.updated_at
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "save instructions",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    yield* notifyChanged(input.projectId);
    return {
      projectId: input.projectId,
      instructions: normalized,
      updatedAt: now,
    };
  });

  const listMemories: ProjectContextService["Service"]["listMemories"] = Effect.fn(
    "ProjectContextService.listMemories",
  )(function* (input) {
    const rows = yield* listAllMemoryRows(input.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "list memories",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    return rows
      .filter(
        (row) =>
          (input.includeArchived === true || row.status === "active") &&
          (input.category === undefined || row.category === input.category),
      )
      .map(toEntry);
  });

  const upsertMemory: ProjectContextService["Service"]["upsertMemory"] = Effect.fn(
    "ProjectContextService.upsertMemory",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const title = input.title.trim();
    const content = input.content.trim();
    const actorJson = yield* encodeMemorySourceJson(input.actor).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "encode memory actor",
            projectId: input.projectId,
            cause,
          }),
      ),
    );

    if (input.memoryId === undefined) {
      const id = ProjectMemoryId.make(`pmem_${yield* random.uuidV4()}`);
      const revision = PositiveInt.make(1);
      const pinned = input.pinned === true;
      yield* sql`
        INSERT INTO project_memories (
          id, project_id, category, title, content, status, pinned, revision,
          source_json, updated_by_json, archived_at, last_used_at, hit_count, created_at, updated_at
        )
        VALUES (
          ${id}, ${input.projectId}, ${input.category}, ${title}, ${content}, 'active', ${pinned ? 1 : 0}, ${revision},
          ${actorJson}, ${actorJson}, ${null}, ${null}, ${0}, ${now}, ${now}
        )
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "create memory",
              projectId: input.projectId,
              cause,
            }),
        ),
      );
      yield* notifyChanged(input.projectId);
      return {
        id,
        projectId: input.projectId,
        category: input.category,
        title,
        content,
        status: "active",
        pinned,
        revision,
        source: input.actor,
        updatedBy: input.actor,
        archivedAt: null,
        lastUsedAt: null,
        hitCount: NonNegativeInt.make(0),
        createdAt: now,
        updatedAt: now,
      };
    }

    const existing = yield* findMemoryRow({
      projectId: input.projectId,
      memoryId: input.memoryId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (Option.isNone(existing)) {
      return yield* new ProjectContextNotFoundError({
        entity: "memory",
        projectId: input.projectId,
        id: input.memoryId,
      });
    }
    const nextRevision = PositiveInt.make(existing.value.revision + 1);
    const nextPinned =
      existing.value.status === "archived"
        ? false
        : input.pinned === undefined
          ? existing.value.pinned !== 0
          : input.pinned;
    yield* sql`
      UPDATE project_memories
      SET
        category = ${input.category},
        title = ${title},
        content = ${content},
        pinned = ${nextPinned ? 1 : 0},
        revision = ${nextRevision},
        updated_by_json = ${actorJson},
        updated_at = ${now}
      WHERE project_id = ${input.projectId} AND id = ${input.memoryId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "update memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    yield* notifyChanged(input.projectId);
    return {
      ...toEntry(existing.value),
      category: input.category,
      title,
      content,
      pinned: nextPinned,
      revision: nextRevision,
      updatedBy: input.actor,
      updatedAt: now,
    };
  });

  const setMemoryStatus: ProjectContextService["Service"]["setMemoryStatus"] = Effect.fn(
    "ProjectContextService.setMemoryStatus",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const existing = yield* findMemoryRow({
      projectId: input.projectId,
      memoryId: input.memoryId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (Option.isNone(existing)) {
      return yield* new ProjectContextNotFoundError({
        entity: "memory",
        projectId: input.projectId,
        id: input.memoryId,
      });
    }
    const actorJson = yield* encodeMemorySourceJson(input.actor).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "encode memory actor",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    const nextRevision = PositiveInt.make(existing.value.revision + 1);
    const nextPinned = false;
    const nextArchivedAt = input.status === "archived" ? (existing.value.archivedAt ?? now) : null;
    yield* sql`
      UPDATE project_memories
      SET
        status = ${input.status},
        pinned = ${0},
        archived_at = ${nextArchivedAt},
        revision = ${nextRevision},
        updated_by_json = ${actorJson},
        updated_at = ${now}
      WHERE project_id = ${input.projectId} AND id = ${input.memoryId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "update memory status",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (input.status === "archived") {
      forgetMemoryHitKeys(input.projectId, [input.memoryId]);
    }
    yield* notifyChanged(input.projectId);
    return {
      ...toEntry(existing.value),
      status: input.status,
      pinned: nextPinned,
      archivedAt: nextArchivedAt,
      revision: nextRevision,
      updatedBy: input.actor,
      updatedAt: now,
    };
  });

  const setMemoryPinned: ProjectContextService["Service"]["setMemoryPinned"] = Effect.fn(
    "ProjectContextService.setMemoryPinned",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const existing = yield* findMemoryRow({
      projectId: input.projectId,
      memoryId: input.memoryId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (Option.isNone(existing)) {
      return yield* new ProjectContextNotFoundError({
        entity: "memory",
        projectId: input.projectId,
        id: input.memoryId,
      });
    }
    if (existing.value.status === "archived" && input.pinned) {
      return yield* new ProjectContextValidationError({
        operation: "update memory pinned state",
        projectId: input.projectId,
        reason: "Cannot pin an archived memory to L0. Restore it to active first.",
      });
    }
    const actorJson = yield* encodeMemorySourceJson(input.actor).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "encode memory actor",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    const nextRevision = PositiveInt.make(existing.value.revision + 1);
    yield* sql`
      UPDATE project_memories
      SET
        pinned = ${input.pinned ? 1 : 0},
        revision = ${nextRevision},
        updated_by_json = ${actorJson},
        updated_at = ${now}
      WHERE project_id = ${input.projectId} AND id = ${input.memoryId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "update memory pinned state",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    yield* notifyChanged(input.projectId);
    return {
      ...toEntry(existing.value),
      pinned: input.pinned,
      revision: nextRevision,
      updatedBy: input.actor,
      updatedAt: now,
    };
  });

  const removeMemory: ProjectContextService["Service"]["removeMemory"] = Effect.fn(
    "ProjectContextService.removeMemory",
  )(function* (input) {
    const existing = yield* findMemoryRow({
      projectId: input.projectId,
      memoryId: input.memoryId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (Option.isNone(existing)) {
      return { removed: false, title: null };
    }
    yield* sql`
      DELETE FROM project_memories
      WHERE project_id = ${input.projectId} AND id = ${input.memoryId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "remove memory",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    forgetMemoryHitKeys(input.projectId, [input.memoryId]);
    yield* notifyChanged(input.projectId);
    return { removed: true, title: existing.value.title };
  });

  const resolveProjectCwd = Effect.fn("ProjectContextService.resolveProjectCwd")(function* (
    projectId: ProjectId,
  ) {
    if (Option.isNone(projectServiceOpt)) return process.cwd();
    const project = yield* projectServiceOpt.value
      .getById(projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) ? project.value.workspaceRoot : process.cwd();
  });

  const runMemoryAudit: ProjectContextService["Service"]["runMemoryAudit"] = Effect.fn(
    "ProjectContextService.runMemoryAudit",
  )(function* (input) {
    const now = yield* DateTime.now;
    const nowIso = IsoDateTime.make(DateTime.formatIso(now));
    const nowMs = DateTime.toEpochMillis(now);
    const activeMemories = yield* listMemories({
      projectId: input.projectId,
      includeArchived: false,
    });
    if (activeMemories.length === 0) {
      return {
        projectId: input.projectId,
        generatedAt: nowIso,
        mode: "rule_based",
        modelLabel: null,
        fallbackReason: null,
        analyzedActiveCount: NonNegativeInt.make(0),
        suggestions: [],
      };
    }

    let fallbackReason: ProjectMemoryAuditFallbackReason = "no_model_available";
    if (
      Option.isSome(textGenerationOpt) &&
      Option.isSome(serverSettingsOpt) &&
      Option.isSome(providerRegistryOpt)
    ) {
      const currentSettings = yield* serverSettingsOpt.value.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      const providers = yield* providerRegistryOpt.value.getProviders.pipe(
        Effect.orElseSucceed(() => []),
      );
      if (currentSettings !== null) {
        const effectiveSettings = resolveCoordinatorRolloverSettings(
          currentSettings,
          input.projectId,
        );
        const auditModel = selectCheapestSummaryModel({
          settings: currentSettings,
          providers,
          projectId: input.projectId,
          effectiveSettings,
        });
        if (auditModel !== null) {
          const cwd = yield* resolveProjectCwd(input.projectId);
          const prompt = buildMemoryAuditPrompt({
            activeMemories,
            nowIso,
            nowMs,
          });
          const llmResult = yield* textGenerationOpt.value
            .generateProjectMemoryAudit({
              cwd,
              prompt,
              modelSelection: auditModel,
              projectId: input.projectId,
            })
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Project memory audit LLM fallback to rule-based", {
                  projectId: input.projectId,
                  modelSelection: auditModel,
                  cause,
                }),
              ),
              Effect.orElseSucceed(() => null),
            );
          if (llmResult !== null) {
            const generatorLabel = currentSettings.textGenerators[auditModel.instanceId]?.label;
            const providerDisplayName =
              currentSettings.providerInstances[auditModel.instanceId]?.displayName;
            const hostLabel = generatorLabel || providerDisplayName || auditModel.instanceId;
            return {
              projectId: input.projectId,
              generatedAt: nowIso,
              mode: "llm",
              modelLabel: `${hostLabel} · ${auditModel.model}`,
              fallbackReason: null,
              analyzedActiveCount: NonNegativeInt.make(activeMemories.length),
              suggestions: sanitizeLlmMemoryAuditSuggestions({
                rawSuggestions: llmResult.suggestions,
                activeMemories,
              }),
            };
          }
          fallbackReason = "model_failed";
        }
      }
    }

    return {
      projectId: input.projectId,
      generatedAt: nowIso,
      mode: "rule_based",
      modelLabel: null,
      fallbackReason,
      analyzedActiveCount: NonNegativeInt.make(activeMemories.length),
      suggestions: buildRuleBasedMemoryAuditSuggestions({
        activeMemories,
        nowMs,
      }),
    };
  });

  const applyMemoryAudit: ProjectContextService["Service"]["applyMemoryAudit"] = Effect.fn(
    "ProjectContextService.applyMemoryAudit",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const seenTargetIds = new Set<ProjectMemoryId>();
    const normalizedActions: Array<
      | { readonly kind: "archive"; readonly memoryId: ProjectMemoryId }
      | { readonly kind: "delete"; readonly memoryId: ProjectMemoryId }
      | {
          readonly kind: "merge";
          readonly sourceMemoryIds: ReadonlyArray<ProjectMemoryId>;
          readonly category: ProjectMemoryCategory;
          readonly title: string;
          readonly content: string;
          readonly pinned: boolean;
        }
    > = [];

    for (const action of input.actions) {
      if (action.kind === "archive" || action.kind === "delete") {
        if (seenTargetIds.has(action.memoryId)) {
          return yield* new ProjectContextValidationError({
            operation: "apply memory audit",
            projectId: input.projectId,
            reason: `Conflicting audit actions target the same memory '${action.memoryId}'.`,
          });
        }
        seenTargetIds.add(action.memoryId);
        normalizedActions.push(action);
        continue;
      }

      const uniqueSources = [...new Set(action.sourceMemoryIds)];
      if (uniqueSources.length < 2) {
        return yield* new ProjectContextValidationError({
          operation: "apply memory audit",
          projectId: input.projectId,
          reason: "A merge action requires at least two distinct source memories.",
        });
      }
      for (const sourceId of uniqueSources) {
        if (seenTargetIds.has(sourceId)) {
          return yield* new ProjectContextValidationError({
            operation: "apply memory audit",
            projectId: input.projectId,
            reason: `Conflicting audit actions target the same memory '${sourceId}'.`,
          });
        }
        seenTargetIds.add(sourceId);
      }
      const title = action.title.trim();
      const content = action.content.trim();
      if (title.length === 0 || content.length === 0) {
        return yield* new ProjectContextValidationError({
          operation: "apply memory audit",
          projectId: input.projectId,
          reason: "Merged memory title and content must be non-empty.",
        });
      }
      normalizedActions.push({
        kind: "merge",
        sourceMemoryIds: uniqueSources,
        category: action.category,
        title,
        content,
        pinned: action.pinned,
      });
    }

    const actorJson = yield* encodeMemorySourceJson(input.actor).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "encode memory actor",
            projectId: input.projectId,
            cause,
          }),
      ),
    );

    const result = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const allTargetIds = [...seenTargetIds];
          const existingRows =
            allTargetIds.length > 0
              ? yield* findMemoryRowsByIds({
                  projectId: input.projectId,
                  memoryIds: allTargetIds,
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectContextStorageError({
                        operation: "load audit target memories",
                        projectId: input.projectId,
                        cause,
                      }),
                  ),
                )
              : [];
          const existingById = new Map(existingRows.map((row) => [row.id, row]));

          for (const targetId of allTargetIds) {
            if (!existingById.has(targetId)) {
              return yield* new ProjectContextNotFoundError({
                entity: "memory",
                projectId: input.projectId,
                id: targetId,
              });
            }
          }

          for (const action of normalizedActions) {
            if (action.kind === "merge") {
              for (const sourceId of action.sourceMemoryIds) {
                const sourceRow = existingById.get(sourceId);
                if (sourceRow !== undefined && sourceRow.status !== "active") {
                  return yield* new ProjectContextValidationError({
                    operation: "apply memory audit",
                    projectId: input.projectId,
                    reason: `Cannot merge already archived memory '${sourceId}'.`,
                  });
                }
              }
            }
          }

          let archivedCount = 0;
          let mergedCount = 0;
          let deletedCount = 0;
          const createdMemoryIds: Array<ProjectMemoryId> = [];

          for (const action of normalizedActions) {
            if (action.kind === "archive") {
              const row = existingById.get(action.memoryId)!;
              if (row.status === "active") {
                const nextRevision = PositiveInt.make(row.revision + 1);
                yield* sql`
                  UPDATE project_memories
                  SET
                    status = 'archived',
                    pinned = ${0},
                    archived_at = ${now},
                    revision = ${nextRevision},
                    updated_by_json = ${actorJson},
                    updated_at = ${now}
                  WHERE project_id = ${input.projectId} AND id = ${action.memoryId}
                `.pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProjectContextStorageError({
                        operation: "archive memory during audit",
                        projectId: input.projectId,
                        cause,
                      }),
                  ),
                );
                archivedCount += 1;
              }
              continue;
            }

            if (action.kind === "delete") {
              yield* sql`
                DELETE FROM project_memories
                WHERE project_id = ${input.projectId} AND id = ${action.memoryId}
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectContextStorageError({
                      operation: "delete memory during audit",
                      projectId: input.projectId,
                      cause,
                    }),
                ),
              );
              deletedCount += 1;
              continue;
            }

            const sources = action.sourceMemoryIds.map((id) => existingById.get(id)!);
            const mergedHitCount = sources.reduce((sum, row) => sum + row.hitCount, 0);
            const mergedLastUsedAt =
              sources
                .map((row) => row.lastUsedAt)
                .filter((value): value is IsoDateTime => value !== null)
                .toSorted()
                .at(-1) ?? null;
            const newId = ProjectMemoryId.make(`pmem_${yield* random.uuidV4()}`);
            yield* sql`
              INSERT INTO project_memories (
                id, project_id, category, title, content, status, pinned, revision,
                source_json, updated_by_json, archived_at, last_used_at, hit_count, created_at, updated_at
              )
              VALUES (
                ${newId}, ${input.projectId}, ${action.category}, ${action.title}, ${action.content},
                'active', ${action.pinned ? 1 : 0}, ${1},
                ${actorJson}, ${actorJson}, ${null}, ${mergedLastUsedAt}, ${mergedHitCount}, ${now}, ${now}
              )
            `.pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectContextStorageError({
                    operation: "create merged memory during audit",
                    projectId: input.projectId,
                    cause,
                  }),
              ),
            );
            for (const sourceRow of sources) {
              const nextRevision = PositiveInt.make(sourceRow.revision + 1);
              yield* sql`
                UPDATE project_memories
                SET
                  status = 'archived',
                  pinned = ${0},
                  archived_at = ${now},
                  revision = ${nextRevision},
                  updated_by_json = ${actorJson},
                  updated_at = ${now}
                WHERE project_id = ${input.projectId} AND id = ${sourceRow.id}
              `.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectContextStorageError({
                      operation: "archive merged source memory during audit",
                      projectId: input.projectId,
                      cause,
                    }),
                ),
              );
            }
            createdMemoryIds.push(newId);
            mergedCount += 1;
          }

          yield* sql`
            INSERT INTO project_memory_audit_state (project_id, last_audit_at)
            VALUES (${input.projectId}, ${now})
            ON CONFLICT (project_id) DO UPDATE SET
              last_audit_at = excluded.last_audit_at
          `.pipe(
            Effect.mapError(
              (cause) =>
                new ProjectContextStorageError({
                  operation: "record memory audit timestamp",
                  projectId: input.projectId,
                  cause,
                }),
            ),
          );

          return {
            projectId: input.projectId,
            archivedCount: NonNegativeInt.make(archivedCount),
            mergedCount: NonNegativeInt.make(mergedCount),
            deletedCount: NonNegativeInt.make(deletedCount),
            createdMemoryIds,
            lastMemoryAuditAt: now,
          } satisfies ProjectContextApplyMemoryAuditResult;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "ProjectContextStorageError" ||
          cause._tag === "ProjectContextNotFoundError" ||
          cause._tag === "ProjectContextValidationError"
            ? cause
            : new ProjectContextStorageError({
                operation: "apply memory audit transaction",
                projectId: input.projectId,
                cause,
              }),
        ),
      );

    forgetMemoryHitKeys(input.projectId, [...seenTargetIds]);
    yield* notifyChanged(input.projectId);
    return result;
  });

  const listLibraryItems: ProjectContextService["Service"]["listLibraryItems"] = Effect.fn(
    "ProjectContextService.listLibraryItems",
  )(function* (input) {
    const rows = yield* listAllLibraryRows(input.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "list library items",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    return rows
      .filter(
        (row) =>
          (input.includeArchived === true || row.archivedAt === null) &&
          (input.kind === undefined || row.kind === input.kind) &&
          (input.origin === undefined || row.origin === input.origin),
      )
      .map(toLibraryItem);
  });

  const addLibraryItem: ProjectContextService["Service"]["addLibraryItem"] = Effect.fn(
    "ProjectContextService.addLibraryItem",
  )(function* (input) {
    const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const id = ProjectLibraryItemId.make(`plib_${yield* random.uuidV4()}`);
    const title = input.title.trim();
    const summary = normalizeOptionalText(input.summary);
    const filePath = normalizeOptionalText(input.filePath);
    const url = normalizeOptionalText(input.url);
    const environmentId = input.environmentId ?? null;
    const threadId = input.threadId ?? null;
    yield* sql`
      INSERT INTO project_library_items (
        id, project_id, kind, origin, title, summary, file_path, url,
        environment_id, thread_id, archived_at, created_at, updated_at
      )
      VALUES (
        ${id}, ${input.projectId}, ${input.kind}, ${input.origin}, ${title}, ${summary},
        ${filePath}, ${url}, ${environmentId}, ${threadId}, ${null}, ${now}, ${now}
      )
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "add library item",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    yield* notifyChanged(input.projectId);
    return {
      id,
      projectId: input.projectId,
      kind: input.kind,
      origin: input.origin,
      title,
      summary,
      filePath,
      url,
      environmentId,
      threadId,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
  });

  const setLibraryItemArchived: ProjectContextService["Service"]["setLibraryItemArchived"] =
    Effect.fn("ProjectContextService.setLibraryItemArchived")(function* (input) {
      const now = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const existing = yield* findLibraryRow({
        projectId: input.projectId,
        itemId: input.itemId,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "read library item",
              projectId: input.projectId,
              cause,
            }),
        ),
      );
      if (Option.isNone(existing)) {
        return yield* new ProjectContextNotFoundError({
          entity: "library_item",
          projectId: input.projectId,
          id: input.itemId,
        });
      }
      const archivedAt = input.archived ? now : null;
      yield* sql`
        UPDATE project_library_items
        SET archived_at = ${archivedAt}, updated_at = ${now}
        WHERE project_id = ${input.projectId} AND id = ${input.itemId}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "update library item archive state",
              projectId: input.projectId,
              cause,
            }),
        ),
      );
      yield* notifyChanged(input.projectId);
      return {
        ...toLibraryItem(existing.value),
        archivedAt,
        updatedAt: now,
      };
    });

  const removeLibraryItem: ProjectContextService["Service"]["removeLibraryItem"] = Effect.fn(
    "ProjectContextService.removeLibraryItem",
  )(function* (input) {
    const existing = yield* findLibraryRow({
      projectId: input.projectId,
      itemId: input.itemId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read library item",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    if (Option.isNone(existing)) return false;
    yield* sql`
      DELETE FROM project_library_items
      WHERE project_id = ${input.projectId} AND id = ${input.itemId}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "remove library item",
            projectId: input.projectId,
            cause,
          }),
      ),
    );
    yield* notifyChanged(input.projectId);
    return true;
  });

  const readContextItems: ProjectContextService["Service"]["readContextItems"] = Effect.fn(
    "ProjectContextService.readContextItems",
  )(function* (input) {
    const uniqueMemoryIds = [...new Set(input.memoryIds ?? [])];
    const uniqueLibraryIds = [...new Set(input.libraryItemIds ?? [])];
    const [instructionsRow, memoryRows, libraryRows] = yield* Effect.all([
      input.includeInstructions === true
        ? findInstructionsRow(input.projectId)
        : Effect.succeed(Option.none<typeof InstructionsRow.Type>()),
      uniqueMemoryIds.length > 0
        ? findMemoryRowsByIds({ projectId: input.projectId, memoryIds: uniqueMemoryIds })
        : Effect.succeed([] as ReadonlyArray<typeof MemoryRow.Type>),
      uniqueLibraryIds.length > 0
        ? findLibraryRowsByIds({ projectId: input.projectId, itemIds: uniqueLibraryIds })
        : Effect.succeed([] as ReadonlyArray<typeof LibraryItemRow.Type>),
    ]).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectContextStorageError({
            operation: "read context items",
            projectId: input.projectId,
            cause,
          }),
      ),
    );

    const memoryById = new Map(
      memoryRows
        .filter((row) => row.status === "active")
        .map((row) => [row.id, toEntry(row)] as const),
    );
    const libraryById = new Map(libraryRows.map((row) => [row.id, toLibraryItem(row)]));
    const memories: Array<ProjectMemoryEntry> = [];
    const libraryItems: Array<ProjectLibraryItem> = [];
    const missingIds: Array<string> = [];

    for (const id of uniqueMemoryIds) {
      const match = memoryById.get(id);
      if (match === undefined) {
        missingIds.push(id);
      } else {
        memories.push(match);
      }
    }
    for (const id of uniqueLibraryIds) {
      const match = libraryById.get(id);
      if (match === undefined) {
        missingIds.push(id);
      } else {
        libraryItems.push(match);
      }
    }

    if (memories.length > 0) {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const nowIso = IsoDateTime.make(DateTime.formatIso(now));
      const idsToTrack: Array<ProjectMemoryId> = [];
      for (const entry of memories) {
        const key = memoryHitKey(input.projectId, entry.id);
        const prevRecordedAt = memoryHitRecordedAt.get(key);
        if (prevRecordedAt === undefined || nowMs - prevRecordedAt >= MEMORY_HIT_COOLDOWN_MS) {
          idsToTrack.push(entry.id);
        }
      }
      if (idsToTrack.length > 0) {
        // Update cold/hot stats without bumping revision, updated_at, or change streams so
        // read-side telemetry never triggers context replays or write amplification.
        const recorded = yield* sql`
          UPDATE project_memories
          SET
            hit_count = hit_count + 1,
            last_used_at = ${nowIso}
          WHERE project_id = ${input.projectId}
            AND id IN ${sql.in(idsToTrack)}
            AND status = 'active'
        `.pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to update project memory usage telemetry", {
              projectId: input.projectId,
              memoryCount: idsToTrack.length,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (recorded) {
          const trackedSet = new Set<ProjectMemoryId>(idsToTrack);
          for (const id of idsToTrack) {
            memoryHitRecordedAt.set(memoryHitKey(input.projectId, id), nowMs);
          }
          pruneHitCooldownCache(nowMs);
          for (let index = 0; index < memories.length; index += 1) {
            const entry = memories[index]!;
            if (trackedSet.has(entry.id)) {
              memories[index] = {
                ...entry,
                hitCount: NonNegativeInt.make(entry.hitCount + 1),
                lastUsedAt: nowIso,
              };
            }
          }
        }
      }
    }

    return {
      projectId: input.projectId,
      ...(input.includeInstructions === true
        ? { instructions: Option.isSome(instructionsRow) ? instructionsRow.value.instructions : "" }
        : {}),
      memories,
      libraryItems,
      missingIds,
    };
  });

  const formatSelectedContextForPrompt: ProjectContextService["Service"]["formatSelectedContextForPrompt"] =
    Effect.fn("ProjectContextService.formatSelectedContextForPrompt")(function* (input) {
      const uniqueIds = [
        ...new Set(input.ids.map((id) => id.trim()).filter((id) => id.length > 0)),
      ];
      if (uniqueIds.length === 0) return "";
      const activeMemories = yield* listMemories({ projectId: input.projectId });
      const pinnedL0Ids = new Set<string>(
        formatPinnedProjectMemoriesForPrompt(activeMemories).includedIds,
      );
      const memoryIds = uniqueIds
        .filter((id) => !id.startsWith("plib_") && !pinnedL0Ids.has(id))
        .map((id) => ProjectMemoryId.make(id));
      const libraryItemIds = uniqueIds
        .filter((id) => !id.startsWith("pmem_"))
        .map((id) => ProjectLibraryItemId.make(id));
      if (memoryIds.length === 0 && libraryItemIds.length === 0) return "";
      const items = yield* readContextItems({
        projectId: input.projectId,
        memoryIds,
        libraryItemIds,
      });
      return formatSelectedProjectContextForPrompt({
        memories: items.memories,
        libraryItems: items.libraryItems,
        tagName: "project_context_selected",
      }).text;
    });

  const formatPromptContext: ProjectContextService["Service"]["formatPromptContext"] = Effect.fn(
    "ProjectContextService.formatPromptContext",
  )(function* (input) {
    const snapshot = yield* get(input.projectId);
    const activeMemories = snapshot.memories.filter((entry) => entry.status === "active");
    const activeLibrary = snapshot.libraryItems.filter((item) => item.archivedAt === null);
    const hasFreshInstructions =
      snapshot.instructions.trim().length > 0 &&
      (input.sinceIso == null ||
        snapshot.instructionsUpdatedAt === null ||
        snapshot.instructionsUpdatedAt > input.sinceIso);
    const hasFreshMemories =
      activeMemories.length > 0 &&
      (input.sinceIso == null || activeMemories.some((entry) => entry.updatedAt > input.sinceIso!));
    const hasFreshLibrary =
      activeLibrary.length > 0 &&
      (input.sinceIso == null || activeLibrary.some((item) => item.updatedAt > input.sinceIso!));
    if (!hasFreshInstructions && !hasFreshMemories && !hasFreshLibrary) return "";
    return formatProgressiveProjectContextForPrompt({
      instructions: hasFreshInstructions ? snapshot.instructions : "",
      memories: hasFreshMemories ? activeMemories : [],
      libraryItems: hasFreshLibrary ? activeLibrary : [],
      preExpandIds: input.preExpandIds,
      remoteHome: input.remoteHome,
    }).text;
  });

  const findDeliveryRowsByKeys = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: ProjectId,
      deliveryKeys: Schema.Array(Schema.String),
    }),
    Result: DeliveryRow,
    execute: ({ projectId, deliveryKeys }) => sql`
      SELECT
        delivery_key AS "deliveryKey",
        project_id AS "projectId",
        delivered_through_iso AS "deliveredThroughIso",
        instructions_fingerprint AS "instructionsFingerprint",
        memories_fingerprint AS "memoriesFingerprint",
        delivered_items_json AS "deliveredItemsJson",
        anchor_state_json AS "anchorStateJson",
        updated_at AS "updatedAt"
      FROM project_context_deliveries
      WHERE project_id = ${projectId} AND delivery_key IN ${sql.in(deliveryKeys)}
    `,
  });

  const findLatestPriorDelivery = Effect.fn("ProjectContextService.findLatestPriorDelivery")(
    function* (
      projectId: ProjectId,
      deliveryKey: string,
      priorDeliveryKeys: ReadonlyArray<string> | undefined,
    ) {
      if (priorDeliveryKeys === undefined) {
        return yield* findDeliveryRow(deliveryKey);
      }
      if (priorDeliveryKeys.length === 0) {
        return Option.none<typeof DeliveryRow.Type>();
      }
      const chunkSize = 100;
      for (let index = 0; index < priorDeliveryKeys.length; index += chunkSize) {
        const chunk = priorDeliveryKeys.slice(index, index + chunkSize);
        const rows = yield* findDeliveryRowsByKeys({ projectId, deliveryKeys: chunk });
        if (rows.length === 0) continue;
        const rowsByKey = new Map(rows.map((row) => [row.deliveryKey, row]));
        for (const candidateKey of chunk) {
          const match = rowsByKey.get(candidateKey);
          if (match !== undefined) return Option.some(match);
        }
      }
      return Option.none<typeof DeliveryRow.Type>();
    },
  );

  const preparePromptContextDelivery: ProjectContextService["Service"]["preparePromptContextDelivery"] =
    Effect.fn("ProjectContextService.preparePromptContextDelivery")(function* (input) {
      const preparedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const [snapshot, priorDelivery] = yield* Effect.all([
        get(input.projectId),
        findLatestPriorDelivery(input.projectId, input.deliveryKey, input.priorDeliveryKeys).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectContextStorageError({
                operation: "read delivery watermark",
                projectId: input.projectId,
                cause,
              }),
          ),
        ),
      ]);
      const activeMemories = snapshot.memories.filter((entry) => entry.status === "active");
      const activeLibrary = snapshot.libraryItems.filter((item) => item.archivedAt === null);
      const activeMemoryById = new Map(activeMemories.map((entry) => [entry.id, entry]));
      const activeLibraryById = new Map(activeLibrary.map((item) => [item.id, item]));
      const instructionsFingerprint = fingerprintInstructions(snapshot.instructions);
      const memoriesFingerprint = fingerprintMemories(activeMemories);
      const preExpandedSet = new Set(input.preExpandedIds ?? []);
      const usedTokens = normalizeTokenCount(input.sessionMetrics?.usedTokens);
      const compactionOrdinal = Math.max(
        0,
        Math.floor(input.sessionMetrics?.compactionOrdinal ?? 0),
      );
      const pinnedBudget = formatPinnedProjectMemoriesForPrompt(activeMemories);
      const l0PinnedIdSet = new Set<string>(pinnedBudget.includedIds);
      const hasL0Content = instructionsFingerprint !== "" || pinnedBudget.includedCount > 0;

      const snapshotTimestamps = [
        ...(snapshot.instructionsUpdatedAt === null ? [] : [snapshot.instructionsUpdatedAt]),
        ...activeMemories.map((entry) => entry.updatedAt),
        ...activeLibrary.map((item) => item.updatedAt),
      ].toSorted();
      const deliveredThroughIso = snapshotTimestamps.at(-1) ?? preparedAt;

      const buildWatermark = (
        deliveredItems: DeliveredProjectContextItems,
        anchorState: ProjectContextAnchorState,
      ): ProjectContextDeliveryWatermark => ({
        deliveryKey: input.deliveryKey,
        projectId: input.projectId,
        deliveredThroughIso,
        instructionsFingerprint,
        memoriesFingerprint,
        deliveredItemsJson: encodeDeliveredItems(deliveredItems),
        anchorStateJson: encodeAnchorState(anchorState),
      });

      const hasMatchingPrior =
        Option.isSome(priorDelivery) && priorDelivery.value.projectId === input.projectId;

      if (!hasMatchingPrior) {
        const formatted = formatProgressiveProjectContextForPrompt({
          instructions: snapshot.instructions,
          memories: activeMemories,
          libraryItems: activeLibrary,
          alreadyExpandedIds: input.preExpandedIds,
          remoteHome: input.remoteHome,
        });
        const nextMemoryWatermarks: Record<string, typeof DeliveredMemoryWatermark.Type> = {};
        for (const [id, tier] of Object.entries(formatted.deliveredMemoryTiers)) {
          const entry = activeMemoryById.get(id as ProjectMemoryId);
          if (entry !== undefined) {
            nextMemoryWatermarks[id] = { revision: entry.revision, tier };
          }
        }
        const nextLibraryWatermarks: Record<string, typeof DeliveredLibraryWatermark.Type> = {};
        for (const [id, tier] of Object.entries(formatted.deliveredLibraryTiers)) {
          const item = activeLibraryById.get(id as ProjectLibraryItemId);
          if (item !== undefined) {
            nextLibraryWatermarks[id] = { updatedAt: item.updatedAt, tier };
          }
        }
        const nextDeliveredItems: DeliveredProjectContextItems = {
          version: 1,
          memories: nextMemoryWatermarks,
          library: nextLibraryWatermarks,
        };
        const nextAnchorState: ProjectContextAnchorState = {
          version: 1,
          deliveredTurnCount: 1,
          l0AnchoredAtTurn: hasL0Content ? 1 : 0,
          l0AnchoredAtTokens: hasL0Content ? (usedTokens ?? 0) : null,
          lastObservedTokens: usedTokens,
          lastCompactionOrdinal: compactionOrdinal,
        };
        return {
          text: formatted.text,
          watermark: buildWatermark(nextDeliveredItems, nextAnchorState),
        };
      }

      const prior = priorDelivery.value;
      const parsedPriorItems = Option.getOrNull(decodeDeliveredItems(prior.deliveredItemsJson));
      const priorAnchor = Option.getOrElse(decodeAnchorState(prior.anchorStateJson), () => ({
        ...DEFAULT_ANCHOR_STATE,
        deliveredTurnCount: 1,
        l0AnchoredAtTurn: prior.instructionsFingerprint !== "" ? 1 : 0,
        l0AnchoredAtTokens: prior.instructionsFingerprint !== "" ? 0 : null,
        lastObservedTokens: null,
      }));
      const nextTurnCount = priorAnchor.deliveredTurnCount + 1;

      // Upgrade legacy whole-block watermark rows cleanly without spuriously re-injecting unchanged data.
      const effectivePriorItems: DeliveredProjectContextItems =
        parsedPriorItems ??
        (() => {
          const legacyUnchanged =
            prior.memoriesFingerprint !== "" &&
            (prior.memoriesFingerprint === memoriesFingerprint ||
              prior.memoriesFingerprint === fingerprintMemoriesLegacy(activeMemories));
          const memories: Record<string, typeof DeliveredMemoryWatermark.Type> = {};
          if (legacyUnchanged) {
            for (const entry of activeMemories) {
              memories[entry.id] = {
                revision: entry.revision,
                tier: l0PinnedIdSet.has(entry.id) ? "l0" : "l1",
              };
            }
          }
          const library: Record<string, typeof DeliveredLibraryWatermark.Type> = {};
          for (const item of activeLibrary) {
            library[item.id] = { updatedAt: item.updatedAt, tier: "l1" };
          }
          return { version: 1, memories, library };
        })();

      const instructionsChanged =
        instructionsFingerprint !== "" && prior.instructionsFingerprint !== instructionsFingerprint;
      const instructionsCleared =
        prior.instructionsFingerprint !== "" && instructionsFingerprint === "";

      const nextMemories: Record<string, typeof DeliveredMemoryWatermark.Type> = {
        ...effectivePriorItems.memories,
      };
      const deltaPinnedMemories: Array<ProjectMemoryEntry> = [];
      const deltaManifestMemories: Array<{
        readonly entry: ProjectMemoryEntry;
        readonly note?: string | undefined;
      }> = [];
      const removedMemoryIds: Array<string> = [];

      for (const entry of activeMemories) {
        const prev = effectivePriorItems.memories[entry.id];
        const alreadyExpanded = preExpandedSet.has(entry.id);
        const desiredTier: "l0" | "l1" | "l2" = alreadyExpanded
          ? "l2"
          : l0PinnedIdSet.has(entry.id)
            ? "l0"
            : "l1";
        if (alreadyExpanded) {
          nextMemories[entry.id] = { revision: entry.revision, tier: "l2" };
          continue;
        }
        if (prev !== undefined && prev.revision === entry.revision) {
          if (
            prev.tier === desiredTier ||
            (prev.tier === "l2" && desiredTier === "l1") ||
            (prev.tier === "omitted" && desiredTier === "l1")
          ) {
            continue;
          }
          if (desiredTier === "l0") {
            deltaPinnedMemories.push(entry);
            nextMemories[entry.id] = { revision: entry.revision, tier: "l0" };
          } else {
            deltaManifestMemories.push({ entry, note: "unpinned" });
            nextMemories[entry.id] = { revision: entry.revision, tier: "l1" };
          }
          continue;
        }
        if (desiredTier === "l0") {
          deltaPinnedMemories.push(entry);
          nextMemories[entry.id] = { revision: entry.revision, tier: "l0" };
        } else {
          const note =
            prev === undefined || prev.tier === "omitted"
              ? undefined
              : prev.tier === "l0"
                ? "unpinned, updated"
                : "updated";
          deltaManifestMemories.push({ entry, note });
          nextMemories[entry.id] = { revision: entry.revision, tier: "l1" };
        }
      }

      for (const priorId of Object.keys(effectivePriorItems.memories)) {
        if (!activeMemoryById.has(priorId as ProjectMemoryId)) {
          if (effectivePriorItems.memories[priorId]?.tier !== "omitted") {
            removedMemoryIds.push(priorId);
          }
          delete nextMemories[priorId];
        }
      }
      const hadVisiblePriorMemories =
        Object.values(effectivePriorItems.memories).some((entry) => entry.tier !== "omitted") ||
        (parsedPriorItems === null && prior.memoriesFingerprint !== "");
      const allMemoriesCleared = activeMemories.length === 0 && hadVisiblePriorMemories;

      const nextLibrary: Record<string, typeof DeliveredLibraryWatermark.Type> = {
        ...effectivePriorItems.library,
      };
      const deltaManifestLibrary: Array<ProjectLibraryItem> = [];
      const removedLibraryIds: Array<string> = [];

      for (const item of activeLibrary) {
        const prev = effectivePriorItems.library[item.id];
        if (preExpandedSet.has(item.id)) {
          nextLibrary[item.id] = { updatedAt: item.updatedAt, tier: "l2" };
          continue;
        }
        if (prev === undefined || prev.updatedAt !== item.updatedAt) {
          deltaManifestLibrary.push(item);
          nextLibrary[item.id] = { updatedAt: item.updatedAt, tier: "l1" };
        }
      }

      for (const priorId of Object.keys(effectivePriorItems.library)) {
        if (!activeLibraryById.has(priorId as ProjectLibraryItemId)) {
          if (effectivePriorItems.library[priorId]?.tier !== "omitted") {
            removedLibraryIds.push(priorId);
          }
          delete nextLibrary[priorId];
        }
      }

      const reanchorReason = evaluateReanchorReason({
        hasL0Content,
        priorAnchor,
        nextTurnCount,
        sessionMetrics: input.sessionMetrics,
      });

      const applyDeltaWatermarks = (
        deltaResult: ReturnType<typeof formatProjectContextDeltaResultForPrompt>,
      ) => {
        for (const id of deltaResult.omittedPinnedIds) {
          const entry = activeMemoryById.get(id);
          if (entry !== undefined) {
            nextMemories[id] = { revision: entry.revision, tier: "omitted" };
          }
        }
        for (const id of deltaResult.omittedManifestMemoryIds) {
          const entry = activeMemoryById.get(id);
          if (entry !== undefined) {
            nextMemories[id] = { revision: entry.revision, tier: "omitted" };
          }
        }
        for (const id of deltaResult.omittedManifestLibraryIds) {
          const item = activeLibraryById.get(id);
          if (item !== undefined) {
            nextLibrary[id] = { updatedAt: item.updatedAt, tier: "omitted" };
          }
        }
      };

      const sections: Array<string> = [];
      if (reanchorReason !== null) {
        // Never truncate freshly updated instructions or pinned memories down to the tighter re-anchor budget.
        const reanchorResult = formatProjectContextReanchorResultForPrompt({
          reason: reanchorReason,
          instructions: snapshot.instructions,
          memories: activeMemories,
          maxInstructionChars: instructionsChanged
            ? PROJECT_INSTRUCTIONS_INJECT_MAX_CHARS
            : PROJECT_REANCHOR_INSTRUCTIONS_MAX_CHARS,
          maxPinnedChars:
            deltaPinnedMemories.length > 0
              ? PROJECT_MEMORY_PINNED_INJECT_MAX_CHARS
              : PROJECT_REANCHOR_PINNED_MAX_CHARS,
          remoteHome: input.remoteHome,
        });
        if (reanchorResult.text.length > 0) {
          sections.push(reanchorResult.text);
        }
        const reanchoredPinnedSet = new Set<string>(reanchorResult.includedPinnedIds);
        for (const entry of deltaPinnedMemories) {
          if (!reanchoredPinnedSet.has(entry.id)) {
            deltaManifestMemories.push({ entry, note: "pinned, overflowed L0" });
            nextMemories[entry.id] = { revision: entry.revision, tier: "l1" };
          }
        }
        // Any remaining non-L0 delta items (L1 index updates, removals, clears) stay separate.
        const residualDelta = formatProjectContextDeltaResultForPrompt({
          instructionsCleared,
          manifestMemories: deltaManifestMemories,
          removedMemoryIds,
          allMemoriesCleared,
          manifestLibraryItems: deltaManifestLibrary,
          removedLibraryIds,
          remoteHome: input.remoteHome,
        });
        applyDeltaWatermarks(residualDelta);
        if (residualDelta.text.length > 0) {
          sections.push(residualDelta.text);
        }
      } else {
        const deltaResult = formatProjectContextDeltaResultForPrompt({
          instructions: instructionsChanged ? snapshot.instructions : undefined,
          instructionsCleared,
          pinnedMemories: deltaPinnedMemories,
          manifestMemories: deltaManifestMemories,
          removedMemoryIds,
          allMemoriesCleared,
          manifestLibraryItems: deltaManifestLibrary,
          removedLibraryIds,
          remoteHome: input.remoteHome,
        });
        applyDeltaWatermarks(deltaResult);
        if (deltaResult.text.length > 0) {
          sections.push(deltaResult.text);
        }
      }

      const allL0DeliveredFreshly =
        hasL0Content &&
        (instructionsFingerprint === "" || instructionsChanged) &&
        pinnedBudget.includedIds.every((id) =>
          deltaPinnedMemories.some((entry) => entry.id === id),
        );
      const shouldResetAnchor =
        reanchorReason !== null ||
        (hasL0Content && priorAnchor.l0AnchoredAtTurn === 0) ||
        allL0DeliveredFreshly;

      const nextAnchorState: ProjectContextAnchorState = {
        version: 1,
        deliveredTurnCount: nextTurnCount,
        l0AnchoredAtTurn: !hasL0Content
          ? 0
          : shouldResetAnchor
            ? nextTurnCount
            : priorAnchor.l0AnchoredAtTurn,
        l0AnchoredAtTokens: !hasL0Content
          ? null
          : shouldResetAnchor
            ? (usedTokens ?? 0)
            : priorAnchor.l0AnchoredAtTokens,
        lastObservedTokens: usedTokens ?? priorAnchor.lastObservedTokens,
        lastCompactionOrdinal: Math.max(priorAnchor.lastCompactionOrdinal, compactionOrdinal),
      };

      const nextDeliveredItems: DeliveredProjectContextItems = {
        version: 1,
        memories: nextMemories,
        library: nextLibrary,
      };

      return {
        text: sections.join("\n\n"),
        watermark: buildWatermark(nextDeliveredItems, nextAnchorState),
        ...(reanchorReason === null ? {} : { reanchoredReason: reanchorReason }),
      };
    });

  const recordPromptContextDelivery: ProjectContextService["Service"]["recordPromptContextDelivery"] =
    Effect.fn("ProjectContextService.recordPromptContextDelivery")(function* (watermark) {
      const updatedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const deliveredItemsJson = watermark.deliveredItemsJson ?? "{}";
      const anchorStateJson = watermark.anchorStateJson ?? "{}";
      yield* sql`
        INSERT INTO project_context_deliveries (
          delivery_key,
          project_id,
          delivered_through_iso,
          instructions_fingerprint,
          memories_fingerprint,
          delivered_items_json,
          anchor_state_json,
          updated_at
        )
        VALUES (
          ${watermark.deliveryKey},
          ${watermark.projectId},
          ${watermark.deliveredThroughIso},
          ${watermark.instructionsFingerprint},
          ${watermark.memoriesFingerprint},
          ${deliveredItemsJson},
          ${anchorStateJson},
          ${updatedAt}
        )
        ON CONFLICT (delivery_key) DO UPDATE SET
          project_id = excluded.project_id,
          delivered_through_iso = excluded.delivered_through_iso,
          instructions_fingerprint = excluded.instructions_fingerprint,
          memories_fingerprint = excluded.memories_fingerprint,
          delivered_items_json = excluded.delivered_items_json,
          anchor_state_json = excluded.anchor_state_json,
          updated_at = excluded.updated_at
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "save delivery watermark",
              projectId: watermark.projectId,
              cause,
            }),
        ),
      );
    });

  const invalidatePromptContextDeliveries: ProjectContextService["Service"]["invalidatePromptContextDeliveries"] =
    Effect.fn("ProjectContextService.invalidatePromptContextDeliveries")(function* (input) {
      const prefix = `${input.providerThreadId}:`;
      if (input.attemptIds === undefined) {
        yield* sql`
          DELETE FROM project_context_deliveries
          WHERE project_id = ${input.projectId}
            AND (
              delivery_key = ${input.providerThreadId}
              OR substr(delivery_key, 1, ${prefix.length}) = ${prefix}
            )
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectContextStorageError({
                operation: "invalidate delivery watermarks",
                projectId: input.projectId,
                cause,
              }),
          ),
        );
        return;
      }

      // Clear any legacy non-attempt row for this provider thread so rollback cannot reuse it.
      yield* sql`
        DELETE FROM project_context_deliveries
        WHERE project_id = ${input.projectId}
          AND (
            delivery_key = ${input.providerThreadId}
            OR substr(delivery_key, 1, ${prefix.length}) = ${prefix}
          )
          AND instr(delivery_key, ':attempt:') = 0
      `.pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "invalidate legacy delivery watermarks",
              projectId: input.projectId,
              cause,
            }),
        ),
      );

      const attemptIds = [...new Set(input.attemptIds)];
      const chunkSize = 100;
      for (let index = 0; index < attemptIds.length; index += chunkSize) {
        const chunk = attemptIds.slice(index, index + chunkSize);
        yield* sql`
          DELETE FROM project_context_deliveries
          WHERE project_id = ${input.projectId}
            AND substr(delivery_key, 1, ${prefix.length}) = ${prefix}
            AND instr(delivery_key, ':attempt:') > 0
            AND substr(delivery_key, instr(delivery_key, ':attempt:') + 9) IN ${sql.in(chunk)}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectContextStorageError({
                operation: "invalidate rolled-back delivery watermarks",
                projectId: input.projectId,
                cause,
              }),
          ),
        );
      }
    });

  return ProjectContextService.of({
    get,
    subscribeChanges,
    setInstructions,
    listMemories,
    upsertMemory,
    setMemoryStatus,
    setMemoryPinned,
    removeMemory,
    runMemoryAudit,
    applyMemoryAudit,
    listLibraryItems,
    addLibraryItem,
    setLibraryItemArchived,
    removeLibraryItem,
    readContextItems,
    formatSelectedContextForPrompt,
    formatPromptContext,
    preparePromptContextDelivery,
    recordPromptContextDelivery,
    invalidatePromptContextDeliveries,
  });
});

export const layer = Layer.effect(ProjectContextService, make);
