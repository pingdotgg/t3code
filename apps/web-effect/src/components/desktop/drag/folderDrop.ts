import * as Command from "effect/ui/Command";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { messagesFor } from "../../../i18n/messages.ts";
import { DesktopBridgeRef } from "../../../lib/desktop.ts";
import * as Environments from "../../../services/Environments.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import * as SidebarApi from "../../../services/SidebarApi.ts";

/**
 * Splits dropped entries into files and folders. The drop hands over `File`s only, and a folder's
 * `File` can't be read, so a failed one-byte read marks a folder.
 */
export const splitDroppedFolders = (files: ReadonlyArray<File>) =>
  Effect.partition(
    files,
    (file) =>
      Effect.tryPromise({ try: () => file.slice(0, 1).arrayBuffer(), catch: () => file }).pipe(
        Effect.as(file),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map(([plainFiles, folders]) => ({ folders, files: plainFiles })));

/** The absolute path the desktop gives a dropped entry; null in a browser or when it has none. */
export const droppedPath = Effect.fn("FolderDrop.droppedPath")(function* (file: File) {
  const path = (yield* DesktopBridgeRef)?.getPathForFile(file);
  return typeof path === "string" && path.length > 0 ? path : null;
});

export const DroppedFolderNotice = Schema.Struct({
  title: Schema.String,
  description: Schema.String,
});
export type DroppedFolderNotice = typeof DroppedFolderNotice.Type;

const KnownProject = Schema.Struct({
  projectId: ProjectId,
  environmentId: Schema.String,
  workspaceRoot: Schema.String,
  archived: Schema.Boolean,
});

/**
 * apps/web's SidebarFolderDrop: folders dropped from the OS file manager open as projects in this
 * computer's environment, like `t3 <dir>`; an archived one comes back. Answers with the projects
 * opened, in drop order, and what to tell the user about the rest.
 */
export class OpenDroppedFolders extends Command.Service<OpenDroppedFolders>()(
  "sidebar/OpenDroppedFolders",
  {
    args: {
      files: Schema.Array(Schema.instanceOf(File)),
      projects: Schema.Array(KnownProject),
      locale: Schema.String,
    },
    success: Schema.Struct({
      opened: Schema.Array(ScopedProjectRef),
      notices: Schema.Array(DroppedFolderNotice),
    }),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const sidebar = yield* SidebarApi.SidebarApi;
      const environments = yield* Environments.Environments;
      const serverConfig = yield* ServerConfig.ServerConfig;
      return ({ files, projects, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const split = yield* splitDroppedFolders(files);
          const notices: Array<DroppedFolderNotice> = [];
          const opened: Array<ScopedProjectRef> = [];
          if (split.files.length > 0) {
            notices.push({
              title: m(msg("Only folders can be added as projects")),
              description: m(msg("Drop files on a thread to attach them.")),
            });
          }
          if (split.folders.length === 0) return { opened, notices };
          const desktopBridge = yield* DesktopBridgeRef;
          if (desktopBridge === undefined) {
            notices.push({
              title: m(msg("Dropping folders needs the desktop app")),
              description: m(
                msg("Browsers do not share folder paths. Use Add project to choose a folder."),
              ),
            });
            return { opened, notices };
          }
          const config = yield* Stream.runHead(serverConfig.config).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.map(Option.flatten),
          );
          const platform = desktopBridge.getClientPlatform();
          const clientOs = platform === "win32" ? "windows" : platform;
          if (Option.isNone(config) || config.value.environment.platform.os !== clientOs) {
            notices.push({
              title: m(msg("This computer's server is not connected yet")),
              description: m(msg("Try again when it connects.")),
            });
            return { opened, notices };
          }
          const environmentId = yield* environments.primaryId;
          const local = projects.filter((project) => project.environmentId === environmentId);
          // One at a time, so the last folder is the one left open.
          for (const folder of split.folders) {
            const workspaceRoot = yield* droppedPath(folder);
            const failed = (description: string) =>
              notices.push({
                title: m(msg`Could not add "${{ name: folder.name }}"`),
                description,
              });
            if (workspaceRoot === null) {
              failed(m(msg("T3 Code could not read the folder's path.")));
              continue;
            }
            const existing = findProjectByPath(local, workspaceRoot);
            const projectId = yield* existing === undefined
              ? sidebar
                  .addProject({ workspaceRoot, title: inferProjectTitleFromPath(workspaceRoot) })
                  .pipe(
                    Effect.map((id): ProjectId | null => id),
                    Effect.catch((error) =>
                      Effect.sync(() => {
                        failed(SidebarApi.sidebarErrorText(error));
                        return null;
                      }),
                    ),
                  )
              : Effect.succeed(existing.projectId);
            if (projectId === null) continue;
            if (existing?.archived === true) {
              yield* sidebar
                .updateProject({ projectId, archived: false })
                .pipe(Effect.ignore({ log: "Warn" }));
            }
            opened.push({ environmentId, projectId });
          }
          return { opened, notices };
        });
    }),
  );
}
