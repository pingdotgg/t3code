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
      const { references, waiter } = yield* surfaces
        .apply({
          threadId: thread.threadId,
          messages: input.messages,
          origin: { type: "t3" },
          wait: input.wait === true,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "A2uiRenderError"
              ? failure("invalid_request", `A2UI messages were not applied:\n${error.message}`)
              : failure("orchestration_error", error.message),
          ),
        );
      const a2uiSurfaces = references.map(({ mcp: _mcp, ...reference }) => reference);
      if (waiter === undefined) {
        return {
          a2uiSurfaces,
          message:
            input.wait === true
              ? "Applied. No surface is left open to wait on."
              : "Shown to the user. Their action arrives as their next message.",
        };
      }
      const seconds = Math.min(
        UI_RENDER_MAX_WAIT_SECONDS,
        Math.max(10, input.waitSeconds ?? UI_RENDER_DEFAULT_WAIT_SECONDS),
      );
      const delivered = yield* surfaces.awaitAction(waiter, Duration.seconds(seconds));
      return Option.match(delivered, {
        onNone: () => ({
          a2uiSurfaces,
          message: `The user has not acted after ${seconds} seconds. The surface stays open; their action will arrive as their next message.`,
        }),
        onSome: ({ action, a2uiRendererDataModel }) => ({
          a2uiSurfaces,
          message: "The user acted on the surface.",
          action,
          ...(a2uiRendererDataModel === undefined ? {} : { metadata: { a2uiRendererDataModel } }),
        }),
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof UiToolkit.tools>;

export const layer = McpToolAccess.toLayer(UiToolkit, handlers);
