import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  DesktopAppActivationRequest,
  type DesktopAppActivationResponse,
} from "@t3tools/contracts/desktopAppActivation";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../lib/pasteAsText.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as SidebarApi from "../../services/SidebarApi.ts";
import { AppMessage } from "./appSchema.ts";

/**
 * The Edit menu's "Paste as text": the focused composer arms first, since Electron's native
 * paste can land before any renderer round trip.
 */
export class PasteAsText extends Command.Service<PasteAsText>()("t3/PasteAsText", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      return () =>
        Effect.sync(() => {
          (document.activeElement ?? window).dispatchEvent(
            new Event(DESKTOP_PASTE_AS_TEXT_EVENT, { bubbles: true }),
          );
        }).pipe(Effect.andThen(shell.pasteAsText), Effect.as(Component.noop));
    }),
  );
}

const failure = (
  request: DesktopAppActivationRequest,
  code: Extract<DesktopAppActivationResponse, { ok: false }>["code"],
  message: string,
): DesktopAppActivationResponse => ({
  version: 1,
  requestId: request.requestId,
  ok: false,
  code,
  message,
});

/**
 * apps/web's useOpenLocalWorkspace, for `t3 <dir>`: the folder opens as a project in this
 * computer's environment (an archived one comes back, an unknown one is added) and a new
 * thread starts in it. The desktop hears the outcome; App opens the draft.
 */
export class OpenLocalWorkspace extends Command.Service<OpenLocalWorkspace>()(
  "t3/OpenLocalWorkspace",
  {
    args: {
      request: DesktopAppActivationRequest,
      environmentId: EnvironmentId,
      /** The project already at the folder, if any. */
      existing: Schema.NullOr(Schema.Struct({ projectId: ProjectId, archived: Schema.Boolean })),
    },
    success: Schema.Union([AppMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      const sidebar = yield* SidebarApi.SidebarApi;
      const serverConfig = yield* ServerConfig.ServerConfig;
      return ({ request, environmentId, existing }) =>
        Effect.gen(function* () {
          const config = yield* Stream.runHead(serverConfig.config);
          if (Option.isNone(config)) {
            return failure(
              request,
              "environment-unavailable",
              "The desktop app's primary local environment is not connected.",
            );
          }
          const serverOs = config.value.environment.platform.os;
          const requestOs = request.platform === "win32" ? "windows" : request.platform;
          if (requestOs !== serverOs) {
            return failure(
              request,
              "platform-mismatch",
              `The command path is for ${requestOs}, but the desktop app's primary environment uses ${serverOs}. Cross-platform path mapping is not supported.`,
            );
          }
          const projectId =
            existing !== null
              ? existing.projectId
              : yield* sidebar
                  .addProject({
                    workspaceRoot: request.workspaceRoot,
                    title: inferProjectTitleFromPath(request.workspaceRoot),
                  })
                  .pipe(Effect.mapError(SidebarApi.sidebarErrorText));
          if (existing?.archived === true) {
            yield* sidebar
              .updateProject({ projectId, archived: false })
              .pipe(Effect.ignore({ log: "Warn" }));
          }
          // The thread is a draft until its first message, as apps/web's; this id names it.
          return {
            version: 1,
            requestId: request.requestId,
            ok: true,
            projectId,
            threadId: ThreadId.make(SecureRandom.uuidV4Unsafe()),
          } satisfies DesktopAppActivationResponse;
        }).pipe(
          Effect.catch((message: string) =>
            Effect.succeed(
              failure(
                request,
                "project-create-failed",
                message.trim() || "T3 Code could not add the project.",
              ),
            ),
          ),
          Effect.tap((response) => shell.completeActivation(response)),
          Effect.map((response) =>
            response.ok
              ? AppMessage.RequestedCreateThread({
                  project: { environmentId, projectId: response.projectId },
                })
              : Component.noop,
          ),
        );
    }),
  );
}
