import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./project.ts"));

const projectAddFlags = {
  ...projectLocationFlags,
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Workspace root to add as a project."),
  ),
  title: Flag.String("title").pipe(Flag.withDescription("Optional project title."), Flag.optional),
  track: Flag.String("track").pipe(
    Flag.withDescription(
      "A folder outside the path that the project also works in. Repositories inside the path are found on their own. Repeat for more.",
    ),
    Flag.atLeast(0),
  ),
};
export type AddProjectFlags = Command.Command.Config.Infer<typeof projectAddFlags>;

const projectAddCommand = Command.make("add", projectAddFlags).pipe(
  Command.withDescription("Add a project."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.addProject(flags))),
);

const projectRemoveFlags = {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to remove."),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Delete the project and all of its threads."),
    Flag.withDefault(false),
  ),
};
export type RemoveProjectFlags = Command.Command.Config.Infer<typeof projectRemoveFlags>;

const projectRemoveCommand = Command.make("remove", projectRemoveFlags).pipe(
  Command.withDescription("Remove a project."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.removeProject(flags))),
);

const projectRenameFlags = {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withDescription("Project id or workspace root to rename."),
  ),
  title: Argument.String("title").pipe(Argument.withDescription("New project title.")),
};
export type RenameProjectFlags = Command.Command.Config.Infer<typeof projectRenameFlags>;

const projectRenameCommand = Command.make("rename", projectRenameFlags).pipe(
  Command.withDescription("Rename a project."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.renameProject(flags))),
);

export const projectCommand = Command.make("project").pipe(
  Command.withDescription("Manage projects."),
  Command.withSubcommands([projectAddCommand, projectRemoveCommand, projectRenameCommand]),
);
