import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  HomeWidgetId,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Agent-authored phone Home Screen widgets. Native renderers draw this fixed vocabulary; a widget
// never runs code, so new element types need a renderer on every platform first.

const WidgetText = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const HomeWidgetTone = Schema.Literals([
  "primary",
  "secondary",
  "accent",
  "success",
  "warning",
  "danger",
]);
export type HomeWidgetTone = typeof HomeWidgetTone.Type;

export const HomeWidgetText = Schema.Struct({
  type: Schema.Literal("text"),
  text: WidgetText,
  style: Schema.optionalKey(
    Schema.Literals(["title", "body", "caption", "metric"]).annotate({
      description: "`metric` is a large number or short value. Default `body`.",
    }),
  ),
  tone: Schema.optionalKey(HomeWidgetTone),
});
export type HomeWidgetText = typeof HomeWidgetText.Type;

export const HomeWidgetGauge = Schema.Struct({
  type: Schema.Literal("gauge"),
  label: WidgetText,
  value: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).annotate({
    description: "Fill from 0 to 1.",
  }),
  valueText: Schema.optionalKey(
    WidgetText.annotate({ description: "Shown instead of a percent." }),
  ),
  tone: Schema.optionalKey(HomeWidgetTone),
});
export type HomeWidgetGauge = typeof HomeWidgetGauge.Type;

export const HomeWidgetListItem = Schema.Struct({
  text: WidgetText,
  detail: Schema.optionalKey(WidgetText),
  done: Schema.optionalKey(Schema.Boolean.annotate({ description: "Draws a checkbox." })),
});
export type HomeWidgetListItem = typeof HomeWidgetListItem.Type;

export const HomeWidgetList = Schema.Struct({
  type: Schema.Literal("list"),
  items: Schema.Array(HomeWidgetListItem).check(Schema.isMaxLength(8)),
});
export type HomeWidgetList = typeof HomeWidgetList.Type;

export const HomeWidgetRow = Schema.Struct({
  type: Schema.Literal("row"),
  items: Schema.Array(Schema.Union([HomeWidgetText, HomeWidgetGauge]))
    .check(Schema.isMinLength(1), Schema.isMaxLength(4))
    .annotate({ description: "Side by side, equal widths." }),
});
export type HomeWidgetRow = typeof HomeWidgetRow.Type;

export const HomeWidgetElement = Schema.Union([
  HomeWidgetText,
  HomeWidgetGauge,
  HomeWidgetList,
  HomeWidgetRow,
]);
export type HomeWidgetElement = typeof HomeWidgetElement.Type;

/** What an agent writes: the content, top to bottom. */
export const HomeWidgetContent = Schema.Struct({
  title: WidgetText.check(Schema.isMaxLength(60)),
  elements: Schema.Array(HomeWidgetElement).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});
export type HomeWidgetContent = typeof HomeWidgetContent.Type;

export const HomeWidget = Schema.Struct({
  id: HomeWidgetId,
  title: TrimmedNonEmptyString,
  // Older clients skip element types they cannot draw.
  elements: ForwardCompatibleArray(HomeWidgetElement),
  /** The thread that last wrote it; tapping the widget opens it. */
  threadId: Schema.optional(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type HomeWidget = typeof HomeWidget.Type;

export const HomeWidgetListInput = Schema.Struct({});
export type HomeWidgetListInput = typeof HomeWidgetListInput.Type;

export const HomeWidgetListResult = Schema.Struct({
  widgets: ForwardCompatibleArray(HomeWidget),
});
export type HomeWidgetListResult = typeof HomeWidgetListResult.Type;

export const HomeWidgetDeleteInput = Schema.Struct({ id: HomeWidgetId });
export type HomeWidgetDeleteInput = typeof HomeWidgetDeleteInput.Type;

export const HomeWidgetDeleteResult = Schema.Struct({ id: HomeWidgetId });
export type HomeWidgetDeleteResult = typeof HomeWidgetDeleteResult.Type;

export class HomeWidgetError extends Schema.TaggedError<HomeWidgetError>()("HomeWidgetError", {
  message: Schema.String,
  widgetId: Schema.optional(HomeWidgetId),
  cause: Schema.optional(Schema.Defect()),
}) {}
