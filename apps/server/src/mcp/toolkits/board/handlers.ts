import { BoardError, type Board, type BoardColumn, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as BoardService from "../../../board/BoardService.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { BoardToolkit } from "./tools.ts";

const sameName = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

const findColumn = (board: Board, name: string): Effect.Effect<BoardColumn, BoardError> => {
  const found = board.columns.find((column) => sameName(column.name, name));
  return found === undefined
    ? Effect.fail(
        new BoardError({
          message: `No column named "${name}". Columns: ${board.columns.map((column) => column.name).join(", ")}.`,
        }),
      )
    : Effect.succeed(found);
};

const make = Effect.gen(function* () {
  const boards = yield* BoardService.BoardService;
  const issues = yield* IssueService.IssueService;

  const readBoard = Effect.fn("BoardToolkit.readBoard")(function* (projectId: ProjectId) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    return yield* boards.get(projectId);
  });

  return {
    board_read: McpToolAccess.reads((input) => readBoard(input.projectId)),
    board_add_card: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const board = yield* readBoard(input.projectId);
        const columnId =
          input.column === undefined ? undefined : (yield* findColumn(board, input.column)).id;
        const resolved = /^https?:\/\//i.test(input.issue)
          ? yield* issues.resolveUrl(input.issue, input.projectId)
          : {
              ...(yield* issues.projectScope(input.projectId, { key: input.issue })),
              key: input.issue,
            };
        if (resolved.projectId !== input.projectId) {
          return yield* new BoardError({
            message:
              "This issue belongs to another project. Add it to that project's board instead.",
          });
        }
        const issue = yield* issues.linkMetadata(resolved);
        const added = yield* boards.addCard({
          projectId: input.projectId,
          tracker: resolved.tracker,
          host: resolved.host,
          scope: resolved.scope,
          key: resolved.key,
          ...(columnId === undefined ? {} : { columnId }),
          displayKey: issue.displayKey,
          title: issue.title,
          url: issue.url,
        });
        const card = added.cards.find(
          (candidate) =>
            candidate.tracker === resolved.tracker &&
            candidate.host === resolved.host &&
            candidate.scope === resolved.scope &&
            candidate.key === resolved.key,
        );
        return card ?? (yield* new BoardError({ message: "The card was not found after adding." }));
      }),
    ),
    board_move_card: McpToolAccess.startsThreads(
      () => ({}),
      (input, { runtimeMode, interactionMode }) =>
        Effect.gen(function* () {
          const caller = yield* McpInvocationContext.McpInvocationContext;
          const board = yield* readBoard(input.projectId);
          const column = yield* findColumn(board, input.column);
          const card = board.cards.find((candidate) => sameName(candidate.displayKey, input.card));
          if (card === undefined) {
            return yield* new BoardError({
              message: `No card ${input.card} on this board. Use board_read to list cards.`,
            });
          }
          const position = board.cards.filter(
            (candidate) => candidate.columnId === column.id && candidate.id !== card.id,
          ).length;
          yield* boards.moveCard(
            {
              projectId: input.projectId,
              id: card.id,
              columnId: column.id,
              position,
              undoable: false,
            },
            {
              createdBy: "agent",
              creationSource: "mcp",
              limits: { runtimeMode, interactionMode },
              ...(caller.thread === undefined ? {} : { callerThreadId: caller.thread.threadId }),
              ...(input.note === undefined ? {} : { note: input.note }),
            },
          );
          const moved = (yield* boards.get(input.projectId)).cards.find(
            (candidate) => candidate.id === card.id,
          );
          return (
            moved ?? (yield* new BoardError({ message: "The card was not found after moving." }))
          );
        }),
      { refused: "move board cards" },
    ),
  } satisfies McpToolAccess.Handlers<typeof BoardToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(BoardToolkit, make);
