import * as Schema from "effect/Schema";
import { NonNegativeInt, ThreadId, TurnItemId } from "./baseSchemas.ts";

export const SHOW_UI_DRAFT_MAX_LENGTH = 12_000;
export const ShowUiDraftBody = Schema.String.check(Schema.isMaxLength(SHOW_UI_DRAFT_MAX_LENGTH));
const reviewed = Schema.optional(Schema.Array(NonNegativeInt).check(Schema.isMaxLength(20)));
export const ShowUiDraftEdit = Schema.Struct({
  revision: NonNegativeInt,
  body: ShowUiDraftBody,
  reviewed,
});
export const ShowUiDraftEditInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  expectedRevision: NonNegativeInt,
  reviewed,
  body: ShowUiDraftBody,
});
