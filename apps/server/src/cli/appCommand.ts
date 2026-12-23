import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";

import { baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./app.ts"));

const appFlags = {
  baseDir: baseDirFlag,
  workspaceRoot: Argument.String("path").pipe(
    Argument.withDescription("Project directory. Default: current directory."),
    Argument.optional,
  ),
};
export type OpenAppFlags = Command.Command.Config.Infer<typeof appFlags>;

export const appCommand = Command.make("app", appFlags).pipe(
  Command.withDescription("Open a project in the running T3 Code desktop app."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.openApp(flags))),
);
