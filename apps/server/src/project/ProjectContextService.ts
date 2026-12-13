import {
  formatProjectContextForPrompt,
  IsoDateTime,
  PositiveInt,
  ProjectId,
  ProjectMemoryCategory,
  ProjectMemoryId,
  ProjectMemorySource,
  ProjectMemoryStatus,
  type ProjectContextInstructions,
  type ProjectContextPromptHome,
  type ProjectContextSnapshot,
  type ProjectMemoryEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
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
    entity: Schema.Literals(["memory"]),
    projectId: ProjectId,
    id: Schema.String,
  },
) {
  override get message(): string {
    return `Project ${this.entity} '${this.id}' was not found in project ${this.projectId}.`;
  }
}

export type ProjectContextServiceError = ProjectContextStorageError | ProjectContextNotFoundError;

export class ProjectContextService extends Context.Service<
  ProjectContextService,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<ProjectContextSnapshot, ProjectContextStorageError>;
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
    readonly formatPromptContext: (input: {
      readonly projectId: ProjectId;
      readonly sinceIso?: string | null | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
    }) => Effect.Effect<string, ProjectContextStorageError>;
  }
>()("t3/project/ProjectContextService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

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

  const get: ProjectContextService["Service"]["get"] = Effect.fn("ProjectContextService.get")(
    function* (projectId) {
      const [instructionsRow, memoryRows] = yield* Effect.all([
        findInstructionsRow(projectId),
        listAllMemoryRows(projectId),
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
    return {
      ...toEntry(existing.value),
      status: input.status,
      revision: nextRevision,
      updatedBy: input.actor,
      updatedAt: now,
    };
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

  return ProjectContextService.of({
    get,
    setInstructions,
    listMemories,
    upsertMemory,
    setMemoryStatus,
    formatPromptContext,
  });
});

export const layer = Layer.effect(ProjectContextService, make);
