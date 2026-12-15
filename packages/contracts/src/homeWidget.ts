import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  HomeWidgetId,
  IsoDateTime,
  ScheduledTaskId,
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
  toggleable: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Tapping an item on the phone checks it off; the change syncs back.",
    }),
  ),
});
export type HomeWidgetList = typeof HomeWidgetList.Type;

export const HomeWidgetAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("url"),
    url: Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/), Schema.isMaxLength(2000)),
  }),
  Schema.Struct({
    type: Schema.Literal("prompt"),
    text: WidgetText.annotate({ description: "Sent to the thread that set the widget." }),
  }),
  Schema.Struct({ type: Schema.Literal("runTask"), scheduledTaskId: ScheduledTaskId }),
]);
export type HomeWidgetAction = typeof HomeWidgetAction.Type;

export const HomeWidgetButton = Schema.Struct({
  type: Schema.Literal("button"),
  label: WidgetText.check(Schema.isMaxLength(40)),
  action: HomeWidgetAction,
  tone: Schema.optionalKey(HomeWidgetTone),
});
export type HomeWidgetButton = typeof HomeWidgetButton.Type;

export const HomeWidgetCounter = Schema.Struct({
  type: Schema.Literal("counter"),
  label: WidgetText,
  value: Schema.Int,
  step: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "Default 1." }),
  ),
  tone: Schema.optionalKey(HomeWidgetTone),
});
export type HomeWidgetCounter = typeof HomeWidgetCounter.Type;

export const HomeWidgetRow = Schema.Struct({
  type: Schema.Literal("row"),
  items: Schema.Array(Schema.Union([HomeWidgetText, HomeWidgetGauge, HomeWidgetButton]))
    .check(Schema.isMinLength(1), Schema.isMaxLength(4))
    .annotate({ description: "Side by side, equal widths." }),
});
export type HomeWidgetRow = typeof HomeWidgetRow.Type;

export const HomeWidgetElement = Schema.Union([
  HomeWidgetText,
  HomeWidgetGauge,
  HomeWidgetList,
  HomeWidgetRow,
  HomeWidgetButton,
  HomeWidgetCounter,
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

/** Taps on the phone since `baseUpdatedAt`; indexes point into the widget's top-level elements. */
export const HomeWidgetApplyEditsInput = Schema.Struct({
  id: HomeWidgetId,
  baseUpdatedAt: IsoDateTime,
  elementCount: Schema.Int.annotate({
    description: "Elements the phone drew; an older app drops kinds it does not know.",
  }),
  items: Schema.Array(
    Schema.Struct({ element: Schema.Int, item: Schema.Int, done: Schema.Boolean }),
  ),
  counters: Schema.Array(Schema.Struct({ element: Schema.Int, value: Schema.Int })),
});
export type HomeWidgetApplyEditsInput = typeof HomeWidgetApplyEditsInput.Type;

/**
 * `applied: false` when an agent rewrote the widget after the taps; they are dropped. Otherwise
 * `updatedAt` is the version the taps produced, which later taps on the same phone build on.
 */
export const HomeWidgetApplyEditsResult = Schema.Struct({
  applied: Schema.Boolean,
  updatedAt: Schema.optionalKey(IsoDateTime),
});
export type HomeWidgetApplyEditsResult = typeof HomeWidgetApplyEditsResult.Type;

export class HomeWidgetError extends Schema.TaggedError<HomeWidgetError>()("HomeWidgetError", {
  message: Schema.String,
  widgetId: Schema.optional(HomeWidgetId),
  cause: Schema.optional(Schema.Defect()),
}) {}
