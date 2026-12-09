/**
 * Decoders for the read-only board layout: a project's teams, the boards a team has, and a
 * board's columns, as the `core` and `work` REST areas answer them through `az devops invoke`.
 *
 * @module source-control-azure-devops/server/azureDevOpsBoard
 */
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { IssueBoardColumn, IssueWorkflowCategory } from "@t3tools/contracts";

/** A project with more teams than this has its first ones read; each team costs an `az` call. */
export const BOARD_TEAM_LIMIT = 12;

/** What each stock process calls the board of its requirement backlog. */
const REQUIREMENT_BOARDS = ["stories", "backlog items", "requirements", "issues"];
const PORTFOLIO_BOARDS = new Set(["epics", "features"]);

const decodeNamedList = Schema.decodeUnknownResult(
  Schema.Struct({
    value: Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String), name: Schema.String })),
  }),
);

const decodeColumns = Schema.decodeUnknownResult(
  Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        columnType: Schema.optional(Schema.String),
        stateMappings: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
      }),
    ),
  }),
);

/** The teams' names, at most `BOARD_TEAM_LIMIT`, in the order Azure lists them. */
export function boardTeams(json: unknown): Result.Result<ReadonlyArray<string>, unknown> {
  return Result.map(decodeNamedList(json), (list) =>
    list.value
      .map((team) => team.name.trim())
      .filter((name) => name.length > 0)
      .slice(0, BOARD_TEAM_LIMIT),
  );
}

/**
 * The team's requirement board, which is where Stories, Bugs and Product Backlog Items sit.
 * Portfolio boards (Epics, Features) are only a last resort.
 */
export function requirementBoard(json: unknown): Result.Result<string | null, unknown> {
  return Result.map(decodeNamedList(json), (list) => {
    // The name, not the id: an id belongs to one team's board, and the other teams' columns are
    // read by the same key.
    const boards = list.value.map((board) => ({
      key: board.name.trim(),
      name: board.name.trim().toLowerCase(),
    }));
    for (const name of REQUIREMENT_BOARDS) {
      const board = boards.find((entry) => entry.name === name);
      if (board) return board.key;
    }
    return boards.find((entry) => !PORTFOLIO_BOARDS.has(entry.name))?.key ?? boards[0]?.key ?? null;
  });
}

const COLUMN_KINDS: Readonly<Record<string, IssueBoardColumn["kind"]>> = {
  incoming: "incoming",
  inprogress: "in-progress",
  outgoing: "outgoing",
};

/** A board's columns left to right. A column with no name is dropped. */
export function boardColumns(
  json: unknown,
): Result.Result<ReadonlyArray<IssueBoardColumn>, unknown> {
  return Result.map(decodeColumns(json), (list) =>
    list.value.flatMap((column): ReadonlyArray<IssueBoardColumn> => {
      const name = column.name.trim();
      if (name.length === 0) return [];
      const stateMappings: Record<string, string> = {};
      for (const [type, state] of Object.entries(column.stateMappings ?? {})) {
        if (type.trim() && state.trim()) stateMappings[type.trim()] = state.trim();
      }
      return [
        {
          name,
          kind: COLUMN_KINDS[column.columnType?.toLowerCase() ?? ""] ?? "in-progress",
          stateMappings,
        },
      ];
    }),
  );
}

const CATEGORIES: Readonly<Record<string, IssueWorkflowCategory>> = {
  proposed: "proposed",
  inprogress: "in-progress",
  resolved: "resolved",
  completed: "completed",
  removed: "removed",
};

/** Azure's state category; a custom category name it may add later reads as in progress. */
export function workflowCategory(category: string): IssueWorkflowCategory {
  return CATEGORIES[category.toLowerCase()] ?? "in-progress";
}
