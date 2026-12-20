import { OrchestratorMcpFailure, type PanelWidgetError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as PanelWidgets from "../../../panelWidgets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type Caller, loadCaller } from "../../threadAccess.ts";
import { PanelWidgetToolkit } from "./tools.ts";

const PLACEMENT = "Saved. The user opens it from the + menu of the right panel, under Widgets.";

const toFailure = (error: PanelWidgetError) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

/** A widget belongs to the calling thread's project, so a caller without a thread has none. */
const projectOf = ({ caller }: Caller) =>
  caller === undefined
    ? Effect.fail(McpInvocationContext.threadCallerRequired("Panel widgets"))
    : Effect.succeed(caller.projectId);

export const layer = McpToolAccess.toLayer(PanelWidgetToolkit, {
  t3_panel_widget_set: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const projectId = yield* projectOf(yield* check);
      const { widget, waiting } = yield* widgets
        .set({ ...input, projectId })
        .pipe(Effect.mapError(toFailure));
      return {
        id: widget.id,
        ...(widget.refresh === undefined ? {} : { refresh: widget.refresh }),
        ...(waiting === undefined ? {} : { waiting }),
        placement: PLACEMENT,
      };
    }),
  ),
  t3_panel_widget_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const projectId = yield* projectOf(yield* loadCaller());
      return yield* widgets.list(projectId).pipe(Effect.mapError(toFailure));
    }),
  ),
  t3_panel_widget_delete: McpToolAccess.writesEnvironment(({ id }, check) =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const projectId = yield* projectOf(yield* check);
      yield* widgets.delete({ projectId, id }).pipe(Effect.mapError(toFailure));
      return { id };
    }),
  ),
});
