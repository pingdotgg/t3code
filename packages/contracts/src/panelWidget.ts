import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const PANEL_WIDGET_MAX_HTML_LENGTH = 64_000;
export const PANEL_WIDGET_MAX_DATA_BYTES = 256 * 1024;

/** The caller names it, so setting the same id again updates the widget. */
export const PanelWidgetId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/),
).annotate({ description: "Lowercase letters, digits and hyphens, such as `build-status`." });
export type PanelWidgetId = typeof PanelWidgetId.Type;

export const PanelWidgetRefresh = Schema.Struct({
  type: Schema.Literal("file"),
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type PanelWidgetRefresh = typeof PanelWidgetRefresh.Type;

export const PanelWidget = Schema.Struct({
  id: PanelWidgetId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  html: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(PANEL_WIDGET_MAX_HTML_LENGTH),
  ),
  refresh: Schema.optionalKey(PanelWidgetRefresh),
  updatedAt: IsoDateTime,
});
export type PanelWidget = typeof PanelWidget.Type;

export const PanelWidgetListInput = Schema.Struct({ projectId: ProjectId });
export type PanelWidgetListInput = typeof PanelWidgetListInput.Type;

export const PanelWidgetListResult = Schema.Struct({ widgets: Schema.Array(PanelWidget) });
export type PanelWidgetListResult = typeof PanelWidgetListResult.Type;

export const PanelWidgetTarget = Schema.Struct({ projectId: ProjectId, id: PanelWidgetId });
export type PanelWidgetTarget = typeof PanelWidgetTarget.Type;

/**
 * `waiting` comes only before the first readable content. After that a missing or half-written file
 * sends nothing, so the page keeps the last data it was given.
 */
export const PanelWidgetDataEvent = Schema.Union([
  /** The file as written, already checked to parse, so a push is not walked by a schema twice. */
  Schema.TaggedStruct("data", { json: Schema.String }),
  Schema.TaggedStruct("waiting", { problem: Schema.String }),
]);
export type PanelWidgetDataEvent = typeof PanelWidgetDataEvent.Type;

export class PanelWidgetError extends Schema.TaggedError<PanelWidgetError>()("PanelWidgetError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
