import {
  type Board,
  BoardCard,
  type BoardCardAddInput,
  type BoardCardMoveInput,
  type BoardCardMoveResult,
  type BoardCardRemoveInput,
  type BoardCardRetryInput,
  type BoardCardUndoInput,
  BoardColumn,
  type BoardColumnDeleteInput,
  type BoardColumnsReorderInput,
  type BoardColumnUpsertInput,
  BoardError,
  BoardId,
  BoardMoveId,
  ModelSelection,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as BoardMoveEffects from "./boardMoveEffects.ts";

const BOARD_UNDO_WINDOW = Duration.seconds(5);

// A pending move resumed after restart and a retry have no caller left; both only come from the UI.
const UI_ACTOR: BoardMoveEffects.BoardMoveActor = { createdBy: "user", creationSource: "web" };

type EffectsTrigger = { readonly fromColumnId: string } | "retry";

const DEFAULT_COLUMNS = [
  { name: "Backlog", instruction: null },
  { name: "Todo", instruction: null },
  { name: "In progress", instruction: "Implement this issue." },
  { name: "Review", instruction: "Review the changes on this branch for this issue." },
  { name: "QA", instruction: "Test this issue's changes and report problems." },
  { name: "Done", instruction: null },
] as const;

const PUBLIC_HOSTS: Readonly<Record<string, string>> = {
  github: "github.com",
  gitlab: "gitlab.com",
  linear: "linear.app",
};

const isBoardError = Schema.is(BoardError);
const boardError = (message: string, cause?: unknown) =>
  new BoardError(cause === undefined ? { message } : { message, cause });
const toBoardError = (cause: unknown) =>
  isBoardError(cause) ? cause : boardError("The board could not be updated.", cause);

interface ColumnRow {
  readonly column_id: string;
  readonly position: number;
  readonly name: string;
  readonly instruction: string | null;
  readonly session_mode: string;
  readonly tracker_state: string | null;
  readonly model_selection_json: string | null;
  readonly runtime_mode: string | null;
  readonly interaction_mode: string | null;
}

interface CardRow {
  readonly card_id: string;
  readonly board_id: string;
  readonly column_id: string;
  readonly position: number;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly display_key: string;
  readonly title: string;
  readonly url: string;
  readonly last_error: string | null;
  readonly pending_move_id: string | null;
  readonly pending_from_column_id: string | null;
  readonly pending_from_position: number | null;
  readonly pending_effects_at: string | null;
}

interface SessionRow {
  readonly card_id: string;
  readonly thread_id: string;
  readonly column_id: string;
  readonly launched_at: string;
}

const decodeColumn = Schema.decodeUnknownSync(BoardColumn);
const decodeCard = Schema.decodeUnknownSync(BoardCard);
const ModelSelectionJson = Schema.fromJsonString(ModelSelection);
const encodeModelSelection = Schema.encodeSync(ModelSelectionJson);
const decodeModelSelection = Schema.decodeUnknownSync(ModelSelectionJson);

const toColumn = (row: ColumnRow) =>
  decodeColumn({
    id: row.column_id,
    position: row.position,
    name: row.name,
    instruction: row.instruction,
    sessionMode: row.session_mode,
    trackerState: row.tracker_state,
    modelSelection:
      row.model_selection_json === null ? null : decodeModelSelection(row.model_selection_json),
    runtimeMode: row.runtime_mode,
    interactionMode: row.interaction_mode,
  });

const toCard = (row: CardRow, sessions: ReadonlyArray<SessionRow>): BoardCard =>
  decodeCard({
    id: row.card_id,
    columnId: row.column_id,
    position: row.position,
    tracker: row.tracker,
    host: row.host,
    scope: row.scope,
    key: row.key,
    displayKey: row.display_key,
    title: row.title,
    url: row.url,
    lastError: row.last_error,
    pendingMove:
      row.pending_move_id === null || row.pending_effects_at === null
        ? null
        : { moveId: row.pending_move_id, effectsAt: row.pending_effects_at },
    sessions: sessions
      .filter((session) => session.card_id === row.card_id)
      .map((session) => ({
        threadId: session.thread_id,
        columnId: session.column_id,
        launchedAt: session.launched_at,
      })),
  });

export class BoardService extends Context.Service<
  BoardService,
  {
    readonly get: (projectId: ProjectId) => Effect.Effect<Board, BoardError>;
    readonly subscribe: (projectId: ProjectId) => Stream.Stream<Board, BoardError>;
    readonly upsertColumn: (input: BoardColumnUpsertInput) => Effect.Effect<Board, BoardError>;
    readonly deleteColumn: (input: BoardColumnDeleteInput) => Effect.Effect<Board, BoardError>;
    readonly reorderColumns: (input: BoardColumnsReorderInput) => Effect.Effect<Board, BoardError>;
    readonly addCard: (input: BoardCardAddInput) => Effect.Effect<Board, BoardError>;
    readonly removeCard: (input: BoardCardRemoveInput) => Effect.Effect<Board, BoardError>;
    readonly moveCard: (
      input: BoardCardMoveInput,
      actor: BoardMoveEffects.BoardMoveActor,
    ) => Effect.Effect<BoardCardMoveResult, BoardError>;
    readonly undoMove: (input: BoardCardUndoInput) => Effect.Effect<void, BoardError>;
    readonly retryCard: (input: BoardCardRetryInput) => Effect.Effect<void, BoardError>;
  }
>()("t3/board/BoardService") {}

export const layer = Layer.effect(
  BoardService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const changes = yield* PubSub.sliding<void>(1);
    const runMoveEffects = yield* BoardMoveEffects.make;
    const effectRuns = yield* FiberSet.make();
    const cardLocks = new Map<string, Semaphore.Semaphore>();
    const publish = PubSub.publish(changes, undefined);

    const newId = () => random.uuidV4();
    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    const readBoard = Effect.fn("BoardService.readBoard")(function* (
      boardId: BoardId,
      projectId: ProjectId,
    ) {
      const columns = yield* sql<ColumnRow>`
        SELECT * FROM board_columns WHERE board_id = ${boardId} ORDER BY position
      `;
      const cards = yield* sql<CardRow>`
        SELECT * FROM board_cards WHERE board_id = ${boardId} ORDER BY position
      `;
      const sessions = yield* sql<SessionRow>`
        SELECT s.* FROM board_card_sessions s
        JOIN board_cards c ON c.card_id = s.card_id
        WHERE c.board_id = ${boardId}
        ORDER BY s.launched_at
      `;
      return {
        id: boardId,
        projectId,
        columns: columns.map(toColumn),
        cards: cards.map((row) => toCard(row, sessions)),
      } satisfies Board;
    });

    const ensureBoardId = Effect.fn("BoardService.ensureBoardId")(function* (projectId: ProjectId) {
      const existing = yield* sql<{ readonly board_id: string }>`
        SELECT board_id FROM board_boards WHERE project_id = ${projectId}
      `;
      if (existing[0] !== undefined) return BoardId.make(existing[0].board_id);
      const boardId = BoardId.make(`board:${yield* newId()}`);
      const now = yield* nowIso;
      yield* sql`
        INSERT INTO board_boards (board_id, project_id, created_at, updated_at)
        VALUES (${boardId}, ${projectId}, ${now}, ${now})
      `;
      for (const [position, column] of DEFAULT_COLUMNS.entries()) {
        yield* sql`
          INSERT INTO board_columns (column_id, board_id, position, name, instruction, session_mode)
          VALUES (${`column:${yield* newId()}`}, ${boardId}, ${position}, ${column.name}, ${column.instruction}, 'new')
        `;
      }
      return boardId;
    });

    const get: BoardService["Service"]["get"] = (projectId) =>
      sql
        .withTransaction(
          ensureBoardId(projectId).pipe(Effect.flatMap((boardId) => readBoard(boardId, projectId))),
        )
        .pipe(Effect.mapError(toBoardError));

    const subscribe: BoardService["Service"]["subscribe"] = (projectId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(get(projectId)),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => get(projectId))),
          );
        }),
      );

    const write = <A, E>(
      projectId: ProjectId,
      body: (boardId: BoardId) => Effect.Effect<A, E, never>,
    ) =>
      sql.withTransaction(ensureBoardId(projectId).pipe(Effect.flatMap(body))).pipe(
        Effect.tap(() => publish),
        Effect.mapError(toBoardError),
      );

    const writeBoard = <E>(
      projectId: ProjectId,
      body: (boardId: BoardId) => Effect.Effect<unknown, E, never>,
    ) =>
      write(projectId, (boardId) =>
        body(boardId).pipe(Effect.flatMap(() => readBoard(boardId, projectId))),
      );

    const columnIds = (boardId: BoardId) =>
      sql<{ readonly column_id: string }>`
        SELECT column_id FROM board_columns WHERE board_id = ${boardId} ORDER BY position
      `.pipe(Effect.map((rows) => rows.map((row) => row.column_id)));

    const cardIdsIn = (columnId: string) =>
      sql<{ readonly card_id: string }>`
        SELECT card_id FROM board_cards WHERE column_id = ${columnId} ORDER BY position
      `.pipe(Effect.map((rows) => rows.map((row) => row.card_id)));

    const placeCards = Effect.fn("BoardService.placeCards")(function* (
      columnId: string,
      cardIds: ReadonlyArray<string>,
    ) {
      for (const [position, cardId] of cardIds.entries()) {
        yield* sql`
          UPDATE board_cards SET column_id = ${columnId}, position = ${position}
          WHERE card_id = ${cardId}
        `;
      }
    });

    const closeGap = Effect.fn("BoardService.closeGap")(function* (
      columnId: string,
      removedCardId: string,
    ) {
      yield* placeCards(
        columnId,
        (yield* cardIdsIn(columnId)).filter((id) => id !== removedCardId),
      );
    });

    const requireColumn = Effect.fn("BoardService.requireColumn")(function* (
      boardId: BoardId,
      columnId: string,
    ) {
      if (!(yield* columnIds(boardId)).includes(columnId)) {
        return yield* boardError("That column no longer exists.");
      }
    });

    const requireCard = Effect.fn("BoardService.requireCard")(function* (
      boardId: BoardId,
      cardId: string,
    ) {
      const rows = yield* sql<CardRow>`
        SELECT * FROM board_cards WHERE card_id = ${cardId} AND board_id = ${boardId}
      `;
      if (rows[0] === undefined) return yield* boardError("That card no longer exists.");
      return rows[0];
    });

    const upsertColumn: BoardService["Service"]["upsertColumn"] = (input) =>
      writeBoard(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const modelSelection =
            input.modelSelection === null ? null : encodeModelSelection(input.modelSelection);
          if (input.id === undefined) {
            const position = (yield* columnIds(boardId)).length;
            yield* sql`
              INSERT INTO board_columns (
                column_id, board_id, position, name, instruction, session_mode, tracker_state,
                model_selection_json, runtime_mode, interaction_mode
              ) VALUES (
                ${`column:${yield* newId()}`}, ${boardId}, ${position}, ${input.name},
                ${input.instruction}, ${input.sessionMode}, ${input.trackerState},
                ${modelSelection}, ${input.runtimeMode}, ${input.interactionMode}
              )
            `;
            return;
          }
          yield* requireColumn(boardId, input.id);
          yield* sql`
            UPDATE board_columns SET
              name = ${input.name}, instruction = ${input.instruction},
              session_mode = ${input.sessionMode}, tracker_state = ${input.trackerState},
              model_selection_json = ${modelSelection}, runtime_mode = ${input.runtimeMode},
              interaction_mode = ${input.interactionMode}
            WHERE column_id = ${input.id}
          `;
        }),
      );

    const deleteColumn: BoardService["Service"]["deleteColumn"] = (input) =>
      writeBoard(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const ids = yield* columnIds(boardId);
          if (!ids.includes(input.id)) return yield* boardError("That column no longer exists.");
          if (ids.length === 1) return yield* boardError("A board needs at least one column.");
          if ((yield* cardIdsIn(input.id)).length > 0) {
            return yield* boardError("Move or remove this column's cards first.");
          }
          yield* sql`DELETE FROM board_columns WHERE column_id = ${input.id}`;
          for (const [position, columnId] of ids
            .filter((columnId) => columnId !== input.id)
            .entries()) {
            yield* sql`UPDATE board_columns SET position = ${position} WHERE column_id = ${columnId}`;
          }
        }),
      );

    const reorderColumns: BoardService["Service"]["reorderColumns"] = (input) =>
      writeBoard(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const existing = yield* columnIds(boardId);
          if (
            input.ids.length !== existing.length ||
            new Set(input.ids).size !== existing.length ||
            !input.ids.every((id) => existing.includes(id))
          ) {
            return yield* boardError("Reordering needs every column of the board exactly once.");
          }
          for (const [position, columnId] of input.ids.entries()) {
            yield* sql`UPDATE board_columns SET position = ${position} WHERE column_id = ${columnId}`;
          }
        }),
      );

    const addCard: BoardService["Service"]["addCard"] = (input) =>
      writeBoard(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const host = input.host ?? PUBLIC_HOSTS[input.tracker];
          if (host === undefined) return yield* boardError("This tracker needs a host.");
          const columnId = input.columnId ?? (yield* columnIds(boardId))[0];
          if (columnId === undefined) return yield* boardError("The board has no columns.");
          yield* requireColumn(boardId, columnId);
          const duplicate = yield* sql`
            SELECT 1 FROM board_cards
            WHERE board_id = ${boardId} AND tracker = ${input.tracker} AND host = ${host}
              AND scope = ${input.scope} AND key = ${input.key}
          `;
          if (duplicate.length > 0) {
            return yield* boardError("This issue is already on the board.");
          }
          const position = (yield* cardIdsIn(columnId)).length;
          const now = yield* nowIso;
          yield* sql`
            INSERT INTO board_cards (
              card_id, board_id, column_id, position, tracker, host, scope, key, display_key,
              title, url, created_at, updated_at
            ) VALUES (
              ${`card:${yield* newId()}`}, ${boardId}, ${columnId}, ${position}, ${input.tracker},
              ${host}, ${input.scope}, ${input.key}, ${input.displayKey}, ${input.title},
              ${input.url}, ${now}, ${now}
            )
          `;
        }),
      );

    const removeCard: BoardService["Service"]["removeCard"] = (input) =>
      writeBoard(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const card = yield* requireCard(boardId, input.id);
          yield* sql`DELETE FROM board_cards WHERE card_id = ${input.id}`;
          yield* closeGap(card.column_id, input.id);
        }),
      );

    const runEffectsNow = Effect.fn("BoardService.runEffectsNow")(
      function* (
        cardId: string,
        columnId: string,
        moveId: BoardMoveId,
        actor: BoardMoveEffects.BoardMoveActor,
        trigger: EffectsTrigger,
      ) {
        const cards = yield* sql<CardRow & { readonly project_id: string }>`
          SELECT c.*, b.project_id FROM board_cards c
          JOIN board_boards b ON b.board_id = c.board_id
          WHERE c.card_id = ${cardId}
        `;
        const card = cards[0];
        // A move committed while this run waited for the card owns the effects now.
        if (card === undefined || card.pending_move_id !== null || card.column_id !== columnId) {
          return;
        }
        const columns = yield* sql<ColumnRow>`
          SELECT * FROM board_columns WHERE board_id = ${card.board_id} ORDER BY position
        `;
        const column = columns.find((candidate) => candidate.column_id === card.column_id);
        if (column === undefined) return;
        const sessions = yield* sql<SessionRow>`
          SELECT * FROM board_card_sessions WHERE card_id = ${cardId} ORDER BY launched_at
        `;
        const from =
          trigger === "retry"
            ? undefined
            : columns.find((candidate) => candidate.column_id === trigger.fromColumnId);
        // People start agents only by moving forward; an agent may also send a card back, as after a
        // failed check. A retry never relaunches a stage that has a session.
        const startsAgent =
          trigger === "retry"
            ? !sessions.some((session) => session.column_id === column.column_id)
            : from !== undefined &&
              (column.position > from.position || actor.createdBy === "agent");
        yield* runMoveEffects({
          projectId: ProjectId.make(card.project_id),
          card: toCard(card, sessions),
          column: toColumn(column),
          columnNames: columns.map((candidate) => candidate.name),
          fromColumnName: from?.name ?? null,
          moveId,
          actor,
          startsAgent,
        });
        yield* publish;
      },
      Effect.catch((cause) => Effect.logWarning("Could not run a board move's effects", { cause })),
    );

    // The update is the at-most-once guard: an undo or a later move has already cleared the id.
    const claimAndRun = Effect.fn("BoardService.claimAndRun")(
      function* (
        cardId: string,
        moveId: BoardMoveId,
        actor: BoardMoveEffects.BoardMoveActor,
        fromColumnId: string,
      ) {
        const claimed = yield* sql<{ readonly column_id: string }>`
          UPDATE board_cards SET pending_move_id = NULL, pending_from_column_id = NULL,
            pending_from_position = NULL, pending_effects_at = NULL
          WHERE card_id = ${cardId} AND pending_move_id = ${moveId}
          RETURNING column_id
        `;
        const columnId = claimed[0]?.column_id;
        if (columnId === undefined) return;
        yield* publish;
        yield* runEffectsNow(cardId, columnId, moveId, actor, { fromColumnId });
      },
      Effect.catch((cause) => Effect.logWarning("Could not claim a board move", { cause })),
    );

    // One effects run per card at a time, never cut short; a run still waiting can be dropped.
    const exclusively = (cardId: string, effects: Effect.Effect<void>) => {
      const lock = cardLocks.get(cardId) ?? Semaphore.makeUnsafe(1);
      cardLocks.set(cardId, lock);
      return lock.withPermits(1)(Effect.uninterruptible(effects));
    };

    const runInBackground = (cardId: string, effects: Effect.Effect<void>) =>
      FiberSet.run(effectRuns, exclusively(cardId, effects));

    const scheduleEffects = (
      cardId: string,
      moveId: BoardMoveId,
      delay: Duration.Duration,
      actor: BoardMoveEffects.BoardMoveActor,
      fromColumnId: string,
    ) =>
      FiberSet.run(
        effectRuns,
        Effect.sleep(delay).pipe(
          Effect.andThen(exclusively(cardId, claimAndRun(cardId, moveId, actor, fromColumnId))),
        ),
      );

    const moveCard: BoardService["Service"]["moveCard"] = (input, actor) =>
      write(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const card = yield* requireCard(boardId, input.id);
          yield* requireColumn(boardId, input.columnId);
          const sameColumn = card.column_id === input.columnId;
          const target = (yield* cardIdsIn(input.columnId)).filter((id) => id !== input.id);
          target.splice(Math.min(input.position, target.length), 0, input.id);
          if (!sameColumn) yield* closeGap(card.column_id, input.id);
          yield* placeCards(input.columnId, target);
          if (sameColumn) return null;
          const moveId = BoardMoveId.make(`move:${yield* newId()}`);
          // A pending move never ran its effects, so its origin stays the card's origin.
          const fromColumnId = card.pending_from_column_id ?? card.column_id;
          const fromPosition = card.pending_from_position ?? card.position;
          if (!input.undoable) {
            yield* sql`
              UPDATE board_cards SET pending_move_id = NULL, pending_from_column_id = NULL,
                pending_from_position = NULL, pending_effects_at = NULL
              WHERE card_id = ${input.id}
            `;
            return { moveId, fromColumnId };
          }
          const effectsAt = DateTime.formatIso(
            DateTime.addDuration(yield* DateTime.now, BOARD_UNDO_WINDOW),
          );
          yield* sql`
            UPDATE board_cards SET
              pending_move_id = ${moveId}, pending_from_column_id = ${fromColumnId},
              pending_from_position = ${fromPosition}, pending_effects_at = ${effectsAt}
            WHERE card_id = ${input.id}
          `;
          return { moveId, fromColumnId };
        }),
      ).pipe(
        Effect.flatMap((move): Effect.Effect<BoardCardMoveResult> => {
          if (move === null) return Effect.succeed({ moveId: null });
          const { moveId, fromColumnId } = move;
          if (input.undoable) {
            return scheduleEffects(input.id, moveId, BOARD_UNDO_WINDOW, actor, fromColumnId).pipe(
              Effect.as({ moveId }),
            );
          }
          return runInBackground(
            input.id,
            runEffectsNow(input.id, input.columnId, moveId, actor, { fromColumnId }),
          ).pipe(Effect.flatMap(Fiber.join), Effect.as({ moveId: null }));
        }),
      );

    const undoMove: BoardService["Service"]["undoMove"] = (input) =>
      write(input.projectId, (boardId) =>
        Effect.gen(function* () {
          const card = yield* requireCard(boardId, input.id);
          if (
            card.pending_move_id !== input.moveId ||
            card.pending_from_column_id === null ||
            card.pending_from_position === null
          ) {
            return yield* boardError("This move can no longer be undone.");
          }
          yield* sql`
            UPDATE board_cards SET pending_move_id = NULL, pending_from_column_id = NULL,
              pending_from_position = NULL, pending_effects_at = NULL
            WHERE card_id = ${input.id}
          `;
          yield* closeGap(card.column_id, input.id);
          const restored = (yield* cardIdsIn(card.pending_from_column_id)).filter(
            (id) => id !== input.id,
          );
          restored.splice(Math.min(card.pending_from_position, restored.length), 0, input.id);
          yield* placeCards(card.pending_from_column_id, restored);
        }),
      );

    const retryCard: BoardService["Service"]["retryCard"] = (input) =>
      write(input.projectId, (boardId) =>
        requireCard(boardId, input.id).pipe(
          Effect.tap(
            () => sql`
              UPDATE board_cards SET last_error = NULL, pending_move_id = NULL,
                pending_from_column_id = NULL, pending_from_position = NULL, pending_effects_at = NULL
              WHERE card_id = ${input.id}
            `,
          ),
        ),
      ).pipe(
        Effect.flatMap((card) =>
          newId().pipe(
            Effect.map((id) => BoardMoveId.make(`move:${id}`)),
            Effect.flatMap((moveId) =>
              runInBackground(
                input.id,
                runEffectsNow(input.id, card.column_id, moveId, UI_ACTOR, "retry"),
              ),
            ),
          ),
        ),
        Effect.asVoid,
      );

    const pendingMoves = yield* sql<{
      readonly card_id: string;
      readonly pending_move_id: string;
      readonly pending_from_column_id: string;
      readonly pending_effects_at: string;
    }>`
      SELECT card_id, pending_move_id, pending_from_column_id, pending_effects_at FROM board_cards
      WHERE pending_move_id IS NOT NULL AND pending_from_column_id IS NOT NULL
        AND pending_effects_at IS NOT NULL
    `.pipe(Effect.orDie);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const pending of pendingMoves) {
      const remaining =
        DateTime.toEpochMillis(DateTime.makeUnsafe(pending.pending_effects_at)) - now;
      yield* scheduleEffects(
        pending.card_id,
        BoardMoveId.make(pending.pending_move_id),
        Duration.millis(Math.max(0, remaining)),
        UI_ACTOR,
        pending.pending_from_column_id,
      );
    }

    return BoardService.of({
      get,
      subscribe,
      upsertColumn,
      deleteColumn,
      reorderColumns,
      addCard,
      removeCard,
      moveCard,
      undoMove,
      retryCard,
    });
  }),
);
