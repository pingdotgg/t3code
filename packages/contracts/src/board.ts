import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { IssueRef, IssueTrackerKind } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const BoardId = TrimmedNonEmptyString.pipe(Schema.brand("BoardId"));
export type BoardId = typeof BoardId.Type;
export const BoardColumnId = TrimmedNonEmptyString.pipe(Schema.brand("BoardColumnId"));
export type BoardColumnId = typeof BoardColumnId.Type;
export const BoardCardId = TrimmedNonEmptyString.pipe(Schema.brand("BoardCardId"));
export type BoardCardId = typeof BoardCardId.Type;
export const BoardMoveId = TrimmedNonEmptyString.pipe(Schema.brand("BoardMoveId"));
export type BoardMoveId = typeof BoardMoveId.Type;

export const BoardSessionMode = Schema.Literals(["new", "continue"]);
export type BoardSessionMode = typeof BoardSessionMode.Type;

const BoardColumnName = TrimmedNonEmptyString.check(Schema.isMaxLength(60));
const BoardColumnInstruction = Schema.NullOr(Schema.String.check(Schema.isMaxLength(8000)));

export const BoardColumn = Schema.Struct({
  id: BoardColumnId,
  position: NonNegativeInt,
  name: BoardColumnName,
  instruction: BoardColumnInstruction,
  sessionMode: BoardSessionMode,
  trackerState: Schema.NullOr(TrimmedNonEmptyString),
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: Schema.NullOr(RuntimeMode),
  interactionMode: Schema.NullOr(ProviderInteractionMode),
});
export type BoardColumn = typeof BoardColumn.Type;

export const BoardCardSession = Schema.Struct({
  threadId: ThreadId,
  columnId: BoardColumnId,
  launchedAt: IsoDateTime,
});
export type BoardCardSession = typeof BoardCardSession.Type;

export const BoardCard = Schema.Struct({
  id: BoardCardId,
  columnId: BoardColumnId,
  position: NonNegativeInt,
  tracker: IssueTrackerKind,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  key: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  title: Schema.String,
  url: Schema.String,
  lastError: Schema.NullOr(Schema.String),
  pendingMove: Schema.NullOr(Schema.Struct({ moveId: BoardMoveId, effectsAt: IsoDateTime })),
  sessions: Schema.Array(BoardCardSession),
});
export type BoardCard = typeof BoardCard.Type;

export const Board = Schema.Struct({
  id: BoardId,
  projectId: ProjectId,
  columns: Schema.Array(BoardColumn),
  cards: Schema.Array(BoardCard),
});
export type Board = typeof Board.Type;

export const BoardSubscribeInput = Schema.Struct({ projectId: ProjectId });
export type BoardSubscribeInput = typeof BoardSubscribeInput.Type;

export const BoardColumnUpsertInput = Schema.Struct({
  projectId: ProjectId,
  id: Schema.optional(BoardColumnId),
  name: BoardColumnName,
  instruction: BoardColumnInstruction,
  sessionMode: BoardSessionMode,
  trackerState: Schema.NullOr(TrimmedNonEmptyString),
  modelSelection: Schema.NullOr(ModelSelection),
  runtimeMode: Schema.NullOr(RuntimeMode),
  interactionMode: Schema.NullOr(ProviderInteractionMode),
});
export type BoardColumnUpsertInput = typeof BoardColumnUpsertInput.Type;

export const BoardColumnDeleteInput = Schema.Struct({
  projectId: ProjectId,
  id: BoardColumnId,
});
export type BoardColumnDeleteInput = typeof BoardColumnDeleteInput.Type;

export const BoardColumnsReorderInput = Schema.Struct({
  projectId: ProjectId,
  ids: Schema.Array(BoardColumnId),
});
export type BoardColumnsReorderInput = typeof BoardColumnsReorderInput.Type;

export const BoardCardAddInput = Schema.Struct({
  ...IssueRef.fields,
  columnId: Schema.optional(BoardColumnId),
  displayKey: TrimmedNonEmptyString,
  title: Schema.String,
  url: Schema.String,
});
export type BoardCardAddInput = typeof BoardCardAddInput.Type;

export const BoardCardRemoveInput = Schema.Struct({
  projectId: ProjectId,
  id: BoardCardId,
});
export type BoardCardRemoveInput = typeof BoardCardRemoveInput.Type;

export const BoardCardMoveInput = Schema.Struct({
  projectId: ProjectId,
  id: BoardCardId,
  columnId: BoardColumnId,
  position: NonNegativeInt,
  undoable: Schema.Boolean,
});
export type BoardCardMoveInput = typeof BoardCardMoveInput.Type;

export const BoardCardMoveResult = Schema.Struct({ moveId: Schema.NullOr(BoardMoveId) });
export type BoardCardMoveResult = typeof BoardCardMoveResult.Type;

export const BoardCardUndoInput = Schema.Struct({
  projectId: ProjectId,
  id: BoardCardId,
  moveId: BoardMoveId,
});
export type BoardCardUndoInput = typeof BoardCardUndoInput.Type;

export const BoardCardRetryInput = Schema.Struct({
  projectId: ProjectId,
  id: BoardCardId,
});
export type BoardCardRetryInput = typeof BoardCardRetryInput.Type;

export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
