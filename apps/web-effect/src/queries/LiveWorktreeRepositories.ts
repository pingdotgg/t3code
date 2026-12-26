import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { worktreeRepositoryChoices } from "@t3tools/client-runtime/state/thread-repositories";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ComposerApi } from "../services/ComposerApi.ts";
import { SettingsDataApi } from "../services/SettingsDataApi.ts";
import { environmentRouter } from "./environment.ts";

export const WorktreeRepositoryChoice = Schema.Struct({
  repositoryPath: Schema.String,
  name: Schema.String,
  relativePath: Schema.optionalKey(Schema.String),
});
export type WorktreeRepositoryChoice = typeof WorktreeRepositoryChoice.Type;

/** apps/web's useWorktreeRepositoryChoices. */
export const WorktreeRepositories = Schema.Struct({
  /** The project's tracked Git folders; null while unreadable, and the server then decides. */
  choices: Schema.NullOr(Schema.Array(WorktreeRepositoryChoice)),
  /** Whether a worktree thread has a repository to work in besides the project folder. */
  tracksGitRepositories: Schema.Boolean,
});
export type WorktreeRepositories = typeof WorktreeRepositories.Type;

const NO_TRACKED_FOLDERS: WorktreeRepositories = { choices: [], tracksGitRepositories: false };

/** The tracked repositories a new worktree thread of the project can take; none are read without any. */
export class LiveWorktreeRepositories extends Query.StreamService<LiveWorktreeRepositories>()(
  "newThread/LiveWorktreeRepositories",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId, workspaceRoot: Schema.String },
    success: WorktreeRepositories,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ComposerApi | SettingsDataApi>();
      return ({ environmentId, projectId, workspaceRoot }) =>
        route.stream(
          environmentId,
          Stream.unwrap(
            Effect.map(Effect.all([ComposerApi, SettingsDataApi]), ([composer, data]) =>
              composer.tracksFolders(projectId).pipe(
                Stream.switchMap((tracks) =>
                  !tracks
                    ? Stream.succeed(NO_TRACKED_FOLDERS)
                    : Stream.fromEffect(
                        data.listFolders(projectId).pipe(
                          Effect.match({
                            onSuccess: (folders): WorktreeRepositories => ({
                              choices: worktreeRepositoryChoices({
                                folders,
                                projectRoot: workspaceRoot,
                              }),
                              // A repository with no commit yet is no choice, but the server
                              // still plans the worktree.
                              tracksGitRepositories: folders.some(
                                (folder) => folder.state === "git",
                              ),
                            }),
                            onFailure: (): WorktreeRepositories => ({
                              choices: null,
                              tracksGitRepositories: true,
                            }),
                          }),
                        ),
                      ),
                ),
              ),
            ),
          ),
        );
    }),
  );
}
