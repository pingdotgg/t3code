import { isRuntimeModeAbove, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Canvas from "../../../canvas/Canvas.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { htmlPreviewOutput, htmlRenderFailure } from "../html/handlers.ts";
import { CanvasScreenshotToolkit, CanvasStandardToolkit } from "./tools.ts";

// The server reads these files for the caller, so the rule for an html_preview path applies.
const callerThread = Effect.fn("CanvasToolkit.callerThread")(function* () {
  const caller = yield* loadCaller();
  if (
    caller.caller === undefined ||
    caller.scope.client !== undefined ||
    callerLinkOrigin(caller) !== undefined
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Canvas tools require a thread started on this environment.",
    });
  }
  if (
    caller.limits.runtimeMode !== "full-access" ||
    isRuntimeModeAbove("full-access", caller.scope.runtimeModeCeiling)
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Canvas tools read files for you, so only full-access threads may use them. Read design.canvas with your file tools and pass the HTML to html_preview or html_render.",
    });
  }
  return caller.caller;
});

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag.startsWith("Canvas")
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
    : htmlRenderFailure(error);

export const layerStandard = McpToolAccess.toLayer(CanvasStandardToolkit, {
  canvas_read: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const thread = yield* callerThread();
      const canvas = yield* Canvas.Canvas;
      return yield* canvas.read(thread).pipe(Effect.mapError(toFailure));
    }),
  ),
  canvas_show: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const thread = yield* callerThread();
      const canvas = yield* Canvas.Canvas;
      const htmlRender = yield* canvas.show(thread, input).pipe(Effect.mapError(toFailure));
      return { htmlRender, message: "Shown in this thread." };
    }),
  ),
});

export const layerScreenshot = McpToolAccess.toLayer(CanvasScreenshotToolkit, {
  canvas_screenshot: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const thread = yield* callerThread();
      const canvas = yield* Canvas.Canvas;
      return yield* canvas
        .screenshot(thread, input.frame)
        .pipe(Effect.map(htmlPreviewOutput), Effect.mapError(toFailure));
    }),
  ),
});
