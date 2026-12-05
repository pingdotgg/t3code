import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as A2uiSurfaces from "../../../a2ui/A2uiSurfaces.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { UI_RENDER_DEFAULT_WAIT_SECONDS, UI_RENDER_MAX_WAIT_SECONDS, UiToolkit } from "./tools.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const handlers = {
  ui_render: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "ui_render");
      if (scope.a2uiSurfaces !== true) {
        return yield* failure(
          "capability_denied",
          "Interactive forms are off on this server. The user can turn them on in Settings → Labs.",
        );
      }
      const surfaces = yield* A2uiSurfaces.A2uiSurfaces;
      const toFailure = (error: A2uiSurfaces.A2uiRenderError | A2uiSurfaces.A2uiStoreError) =>
        error._tag === "A2uiRenderError"
          ? failure("invalid_request", `A2UI messages were not applied:\n${error.message}`)
          : failure("orchestration_error", error.message);
      const target = {
        threadId: thread.threadId,
        messages: input.messages,
        origin: { type: "t3" } as const,
      };
      if (input.wait !== true) {
        const { references } = yield* surfaces.apply(target).pipe(Effect.mapError(toFailure));
        return {
          a2uiSurfaces: references,
          message: "Shown to the user. Their action arrives as their next message.",
        };
      }
      const seconds = Math.min(
        UI_RENDER_MAX_WAIT_SECONDS,
        Math.max(10, input.waitSeconds ?? UI_RENDER_DEFAULT_WAIT_SECONDS),
      );
      const { references, delivered } = yield* surfaces
        .applyAndWait({ ...target, timeout: Duration.seconds(seconds) })
        .pipe(Effect.mapError(toFailure));
      return Option.match(delivered, {
        onNone: () => ({
          a2uiSurfaces: references,
          message: `No answer after ${seconds} seconds, or nothing was left open to answer. An answer to a surface still open arrives as the user's next message.`,
        }),
        onSome: ({ action, a2uiRendererDataModel }) => ({
          a2uiSurfaces: references,
          message: "The user acted on the surface.",
          action,
          ...(a2uiRendererDataModel === undefined ? {} : { metadata: { a2uiRendererDataModel } }),
        }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof UiToolkit.tools>;

export const layer = McpToolAccess.toLayer(UiToolkit, handlers);
