import {
  type OrchestrationV2ThreadShell,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";

export class SourceControlMedia extends Context.Service<
  SourceControlMedia,
  {
    readonly uploadGitHubAttachment: (
      thread: OrchestrationV2ThreadShell,
      input: { readonly repository: string; readonly path: string },
    ) => Effect.Effect<
      { readonly url: string; readonly markdown: string },
      SourceControlRepositoryError
    >;
  }
>()("t3/sourceControl/SourceControlMedia") {}

const attachment = { provider: SourceControlProviderKind.make("github"), operation: "uploadMedia" };

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const projects = yield* ProjectService.ProjectService;
  const path = yield* Path.Path;
  const maxRuntimeMode = (yield* ServerSettings.ServerSettingsService).managedPolicy?.limits
    ?.maxRuntimeMode;

  return SourceControlMedia.of({
    uploadGitHubAttachment: Effect.fn("SourceControlMedia.uploadGitHubAttachment")(
      function* (thread, input) {
        if (
          TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode) !==
          "permitted"
        ) {
          return yield* new SourceControlRepositoryError({
            ...attachment,
            detail:
              "Uploading a local file to GitHub requires a Full access thread outside plan mode.",
          });
        }
        let file = input.path;
        if (!path.isAbsolute(file)) {
          let root = thread.worktreePath;
          if (root === null) {
            const project = yield* projects.getShell(thread.projectId).pipe(
              Effect.mapError(
                (cause) =>
                  new SourceControlRepositoryError({
                    ...attachment,
                    detail: "Could not read this thread's project.",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(project) || !project.value.workspaceRoot) {
              return yield* new SourceControlRepositoryError({
                ...attachment,
                detail: "This thread has no workspace. Pass an absolute file path.",
              });
            }
            root = project.value.workspaceRoot;
          }
          file = path.resolve(root, file);
        }
        const upload = (yield* drivers.get(attachment.provider))?.uploadMedia;
        if (upload === undefined) {
          return yield* new SourceControlRepositoryError({
            ...attachment,
            detail: "GitHub uploads are unavailable on this server.",
          });
        }
        return yield* upload({ repository: input.repository, path: file });
      },
    ),
  });
});

export const layer = Layer.effect(SourceControlMedia, make);
