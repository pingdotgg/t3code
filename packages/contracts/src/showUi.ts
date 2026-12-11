import * as Schema from "effect/Schema";
import { isNonBlank, ThreadId, TrimmedNonEmptyString, TurnItemId } from "./baseSchemas.ts";

import { ShowUiDraftBody } from "./showUiDraft.ts";

const id = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/));
const text = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
const uniqueIds = Schema.makeFilter(
  (items: ReadonlyArray<{ readonly id: string }>) =>
    new Set(items.map((item) => item.id)).size === items.length || "Option IDs must be unique.",
);
export const ShowUiView = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("plan"),
    title: text(120),
    plans: Schema.Array(Schema.Struct({ id, title: text(80), detail: text(400) })).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(4),
      uniqueIds,
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("checklist"),
    title: text(120),
    items: Schema.Array(Schema.Struct({ id, label: text(200) })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
      uniqueIds,
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("composition"),
    title: text(120),
    mode: Schema.Literals(["display", "question"]),
    source: Schema.String.check(Schema.isMaxLength(24_000), isNonBlank),
  }),
  Schema.Struct({
    type: Schema.Literal("draft"),
    title: text(120),
    body: ShowUiDraftBody,
    suggestions: Schema.optional(
      Schema.Array(
        Schema.Struct({
          before: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
          after: Schema.String.check(Schema.isMaxLength(2000)),
        }),
      ).check(Schema.isMaxLength(20)),
    ),
  }),
]);
export type ShowUiView = typeof ShowUiView.Type;
export const showUiIsDisplay = (view: ShowUiView) =>
  view.type === "draft" || (view.type === "composition" && view.mode === "display");

export const ShowUiInput = Schema.Struct({
  view: ShowUiView,
  clientRequestId: text(120).annotate({
    description: "Unique per card within the run. Reuse on retry.",
  }),
});
export type ShowUiInput = typeof ShowUiInput.Type;
function withinCompositionDepth(value: Schema.Json, depth: number): boolean {
  if (value === null || typeof value !== "object") return true;
  return (
    depth <= 8 && Object.values(value).every((child) => withinCompositionDepth(child, depth + 1))
  );
}

export const ShowUiCompositionValues = Schema.JsonObject.check(
  Schema.isMaxProperties(64),
  Schema.makeFilter(
    (values) =>
      (withinCompositionDepth(values, 0) && JSON.stringify(values).length <= 16_384) ||
      "Composition answers exceed the depth or size limit.",
  ),
);

export const ShowUiAnswerResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("cancelled") }),
  Schema.Struct({
    status: Schema.Literal("submitted"),
    answer: Schema.Union([
      Schema.Struct({
        type: Schema.Literal("plan"),
        planId: id,
        note: Schema.String.check(Schema.isMaxLength(2000)),
      }),
      Schema.Struct({
        type: Schema.Literal("checklist"),
        checkedIds: Schema.Array(id).check(
          Schema.isMaxLength(20),
          Schema.makeFilter((ids) => new Set(ids).size === ids.length || "Duplicate checked ID."),
        ),
      }),
      Schema.Struct({ type: Schema.Literal("composition"), values: ShowUiCompositionValues }),
    ]),
  }),
]);
export type ShowUiAnswerResult = typeof ShowUiAnswerResult.Type;
export const ShowUiResult = Schema.Union([
  ShowUiAnswerResult,
  Schema.Struct({ status: Schema.Literal("displayed") }),
]);
export type ShowUiResult = typeof ShowUiResult.Type;
export const ShowUiAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  result: ShowUiAnswerResult,
});
export type ShowUiAnswerInput = typeof ShowUiAnswerInput.Type;
