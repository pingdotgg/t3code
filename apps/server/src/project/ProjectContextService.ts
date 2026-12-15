// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic content digest for delivery watermarks, not random bytes.
import * as NodeCrypto from "node:crypto";
import {
  EnvironmentId,
  formatProjectContextForPrompt,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ProjectLibraryItemId,
  ProjectLibraryItemKind,
  ProjectLibraryItemOrigin,
  ProjectMemoryCategory,
  ProjectMemoryId,
  ProjectMemorySource,
  ProjectMemoryStatus,
  ProviderThreadId,
  ThreadId,
  type ProjectContextInstructions,
  type ProjectContextPromptHome,
  type ProjectContextSnapshot,
  type ProjectLibraryItem,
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

const InstructionsRow = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.String,
  updatedAt: IsoDateTime,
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
  revision: PositiveInt,
  source: MemorySourceFromJson,
  updatedBy: MemorySourceFromJson,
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

export type ProjectContextServiceError = ProjectContextStorageError | ProjectContextNotFoundError;

const DeliveryRow = Schema.Struct({
  deliveryKey: Schema.String,
  projectId: ProjectId,
  deliveredThroughIso: IsoDateTime,
  instructionsFingerprint: Schema.String,
  memoriesFingerprint: Schema.String,
  updatedAt: IsoDateTime,
});

export interface ProjectContextDeliveryWatermark {
  readonly deliveryKey: string;
  readonly projectId: ProjectId;
  readonly deliveredThroughIso: IsoDateTime;
  readonly instructionsFingerprint: string;
  readonly memoriesFingerprint: string;
}

export interface PreparedProjectContextDelivery {
  readonly text: string;
  readonly watermark: ProjectContextDeliveryWatermark;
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
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectContextServiceError>;
    readonly setMemoryStatus: (input: {
      readonly projectId: ProjectId;
      readonly memoryId: ProjectMemoryId;
      readonly status: ProjectMemoryStatus;
      readonly actor: ProjectMemorySource;
    }) => Effect.Effect<ProjectMemoryEntry, ProjectContextServiceError>;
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
    readonly formatPromptContext: (input: {
      readonly projectId: ProjectId;
      readonly sinceIso?: string | null | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
    }) => Effect.Effect<string, ProjectContextStorageError>;
    readonly preparePromptContextDelivery: (input: {
      readonly projectId: ProjectId;
      readonly deliveryKey: string;
      readonly priorDeliveryKeys?: ReadonlyArray<string> | undefined;
      readonly fallbackSinceIso?: string | null | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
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
  const changeStreams = new Map<
    ProjectId,
    { readonly pubsub: PubSub.PubSub<number>; subscribers: number }
  >();
  let changeRevision = 0;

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
        revision AS "revision",
        source_json AS "source",
        updated_by_json AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId}
      ORDER BY updated_at DESC, id ASC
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
        revision AS "revision",
        source_json AS "source",
        updated_by_json AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId} AND id = ${memoryId}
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

  const toEntry = (row: typeof MemoryRow.Type): ProjectMemoryEntry => ({
    id: row.id,
    projectId: row.projectId,
    category: row.category,
    title: row.title,
    content: row.content,
    status: row.status,
    revision: row.revision,
    source: row.source,
    updatedBy: row.updatedBy,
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
      const [instructionsRow, memoryRows, libraryRows] = yield* Effect.all([
        findInstructionsRow(projectId),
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
      yield* sql`
        INSERT INTO project_memories (
          id, project_id, category, title, content, status, revision,
          source_json, updated_by_json, created_at, updated_at
        )
        VALUES (
          ${id}, ${input.projectId}, ${input.category}, ${title}, ${content}, 'active', ${revision},
          ${actorJson}, ${actorJson}, ${now}, ${now}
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
        revision,
        source: input.actor,
        updatedBy: input.actor,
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
    yield* sql`
      UPDATE project_memories
      SET
        category = ${input.category},
        title = ${title},
        content = ${content},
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
    yield* sql`
      UPDATE project_memories
      SET
        status = ${input.status},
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
    yield* notifyChanged(input.projectId);
    return {
      ...toEntry(existing.value),
      status: input.status,
      revision: nextRevision,
      updatedBy: input.actor,
      updatedAt: now,
    };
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

  const formatPromptContext: ProjectContextService["Service"]["formatPromptContext"] = Effect.fn(
    "ProjectContextService.formatPromptContext",
  )(function* (input) {
    const snapshot = yield* get(input.projectId);
    const activeMemories = snapshot.memories.filter((entry) => entry.status === "active");
    const hasFreshInstructions =
      snapshot.instructions.trim().length > 0 &&
      (input.sinceIso == null ||
        snapshot.instructionsUpdatedAt === null ||
        snapshot.instructionsUpdatedAt > input.sinceIso);
    const hasFreshMemories =
      activeMemories.length > 0 &&
      (input.sinceIso == null || activeMemories.some((entry) => entry.updatedAt > input.sinceIso!));
    if (!hasFreshInstructions && !hasFreshMemories) return "";
    return formatProjectContextForPrompt({
      instructions: hasFreshInstructions ? snapshot.instructions : "",
      memories: hasFreshMemories ? activeMemories : undefined,
      remoteHome: input.remoteHome,
    });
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
      const instructionsFingerprint = fingerprintInstructions(snapshot.instructions);
      const memoriesFingerprint = fingerprintMemories(activeMemories);

      let hasFreshInstructions: boolean;
      let instructionsCleared = false;
      let hasFreshMemories: boolean;
      let memoriesCleared = false;
      if (Option.isSome(priorDelivery) && priorDelivery.value.projectId === input.projectId) {
        hasFreshInstructions =
          instructionsFingerprint !== "" &&
          priorDelivery.value.instructionsFingerprint !== instructionsFingerprint;
        instructionsCleared =
          priorDelivery.value.instructionsFingerprint !== "" && instructionsFingerprint === "";
        hasFreshMemories =
          memoriesFingerprint !== "" &&
          priorDelivery.value.memoriesFingerprint !== memoriesFingerprint;
        memoriesCleared =
          priorDelivery.value.memoriesFingerprint !== "" && memoriesFingerprint === "";
      } else {
        const sinceIso = input.fallbackSinceIso ?? null;
        hasFreshInstructions =
          instructionsFingerprint !== "" &&
          (sinceIso === null ||
            snapshot.instructionsUpdatedAt === null ||
            snapshot.instructionsUpdatedAt > sinceIso);
        hasFreshMemories =
          memoriesFingerprint !== "" &&
          (sinceIso === null || activeMemories.some((entry) => entry.updatedAt > sinceIso));
      }

      const text =
        !hasFreshInstructions && !instructionsCleared && !hasFreshMemories && !memoriesCleared
          ? ""
          : formatProjectContextForPrompt({
              instructions: hasFreshInstructions ? snapshot.instructions : "",
              instructionsCleared,
              memories: hasFreshMemories ? activeMemories : undefined,
              memoriesCleared,
              remoteHome: input.remoteHome,
            });

      const snapshotTimestamps = [
        ...(snapshot.instructionsUpdatedAt === null ? [] : [snapshot.instructionsUpdatedAt]),
        ...activeMemories.map((entry) => entry.updatedAt),
      ].toSorted();
      const deliveredThroughIso = snapshotTimestamps.at(-1) ?? preparedAt;

      return {
        text,
        watermark: {
          deliveryKey: input.deliveryKey,
          projectId: input.projectId,
          deliveredThroughIso,
          instructionsFingerprint,
          memoriesFingerprint,
        },
      };
    });

  const recordPromptContextDelivery: ProjectContextService["Service"]["recordPromptContextDelivery"] =
    Effect.fn("ProjectContextService.recordPromptContextDelivery")(function* (watermark) {
      const updatedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      yield* sql`
        INSERT INTO project_context_deliveries (
          delivery_key,
          project_id,
          delivered_through_iso,
          instructions_fingerprint,
          memories_fingerprint,
          updated_at
        )
        VALUES (
          ${watermark.deliveryKey},
          ${watermark.projectId},
          ${watermark.deliveredThroughIso},
          ${watermark.instructionsFingerprint},
          ${watermark.memoriesFingerprint},
          ${updatedAt}
        )
        ON CONFLICT (delivery_key) DO UPDATE SET
          project_id = excluded.project_id,
          delivered_through_iso = excluded.delivered_through_iso,
          instructions_fingerprint = excluded.instructions_fingerprint,
          memories_fingerprint = excluded.memories_fingerprint,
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
    listLibraryItems,
    addLibraryItem,
    setLibraryItemArchived,
    removeLibraryItem,
    formatPromptContext,
    preparePromptContextDelivery,
    recordPromptContextDelivery,
    invalidatePromptContextDeliveries,
  });
});

export const layer = Layer.effect(ProjectContextService, make);
