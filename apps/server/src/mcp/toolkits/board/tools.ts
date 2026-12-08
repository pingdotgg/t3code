import {
  Board,
  BoardCard,
  BoardError,
  IssueOperationError,
  IssueUnavailableError,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BoardService from "../../../board/BoardService.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BoardService.BoardService,
  IssueService.IssueService,
];

export const BoardToolError = Schema.Union([
  OrchestratorMcpFailure,
  McpCapabilityUnavailableError,
  BoardError,
  IssueUnavailableError,
  IssueOperationError,
]);
export type BoardToolError = typeof BoardToolError.Type;

const projectId = ProjectId.annotate({ description: "Project whose board to use." });

const BoardReadTool = Tool.make("board_read", {
  description: "Read a project's board: its columns and the issue cards in each.",
  parameters: Schema.Struct({ projectId }),
  success: Board,
  failure: BoardToolError,
  dependencies,
})
  .annotate(Tool.Title, "Read board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const BoardAddCardTool = Tool.make("board_add_card", {
  description: "Add an issue to a project's board as a card. Does not start any agent work.",
  parameters: Schema.Struct({
    projectId,
    issue: TrimmedNonEmptyString.annotate({
      description: "The issue's web URL, or its key in the project's tracker.",
    }),
    column: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Column name. Defaults to the first column.",
      }),
    ),
  }),
  success: BoardCard,
  failure: BoardToolError,
  dependencies,
})
  .annotate(Tool.Title, "Add card to board")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

const BoardMoveCardTool = Tool.make("board_move_card", {
  description:
    "Move a card to the end of a column. A column with an instruction gives the issue to an agent: a stage the card ran before continues its session, otherwise a session starts. A column with a tracker state updates the issue. Returns the card after that work; lastError says what failed.",
  parameters: Schema.Struct({
    projectId,
    card: TrimmedNonEmptyString.annotate({
      description: "The card's display key, such as #42, from board_read.",
    }),
    column: TrimmedNonEmptyString.annotate({ description: "Target column name." }),
    note: Schema.optional(
      Schema.String.check(Schema.isMaxLength(8000)).annotate({
        description:
          "Why the card moves, such as the failures a check found. The agent in the target column gets it.",
      }),
    ),
  }),
  success: BoardCard,
  failure: BoardToolError,
  dependencies,
})
  .annotate(Tool.Title, "Move board card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

export const BoardToolkit = Toolkit.make(BoardReadTool, BoardAddCardTool, BoardMoveCardTool);
