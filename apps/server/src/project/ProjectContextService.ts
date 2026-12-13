import {
  formatProjectContextForPrompt,
  IsoDateTime,
  ProjectId,
  type ProjectContextInstructions,
  type ProjectContextPromptHome,
  type ProjectContextSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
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
    readonly formatPromptContext: (input: {
      readonly projectId: ProjectId;
      readonly sinceIso?: string | null | undefined;
      readonly remoteHome?: ProjectContextPromptHome | undefined;
    }) => Effect.Effect<string, ProjectContextStorageError>;
  }
>()("t3/project/ProjectContextService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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

  const get: ProjectContextService["Service"]["get"] = Effect.fn("ProjectContextService.get")(
    function* (projectId) {
      const row = yield* findInstructionsRow(projectId).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectContextStorageError({
              operation: "read",
              projectId,
              cause,
            }),
        ),
      );
      if (Option.isNone(row)) {
        return {
          projectId,
          instructions: "",
          instructionsUpdatedAt: null,
        };
      }
      return {
        projectId: row.value.projectId,
        instructions: row.value.instructions,
        instructionsUpdatedAt: row.value.updatedAt,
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

  const formatPromptContext: ProjectContextService["Service"]["formatPromptContext"] = Effect.fn(
    "ProjectContextService.formatPromptContext",
  )(function* (input) {
    const snapshot = yield* get(input.projectId);
    const hasFreshInstructions =
      snapshot.instructions.trim().length > 0 &&
      (input.sinceIso == null ||
        snapshot.instructionsUpdatedAt === null ||
        snapshot.instructionsUpdatedAt > input.sinceIso);
    if (!hasFreshInstructions) return "";
    return formatProjectContextForPrompt({
      instructions: snapshot.instructions,
      remoteHome: input.remoteHome,
    });
  });

  return ProjectContextService.of({
    get,
    setInstructions,
    formatPromptContext,
  });
});

export const layer = Layer.effect(ProjectContextService, make);
