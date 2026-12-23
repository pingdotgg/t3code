import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";

import { baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./theme.ts"));

const themeSetFlags = {
  baseDir: baseDirFlag,
  id: Flag.String("id").pipe(
    Flag.withDescription("Theme id to publish a file under, instead of its filename."),
    Flag.optional,
  ),
  theme: Argument.String("theme").pipe(
    Argument.withDescription(
      'A theme id (a built-in, or one this machine publishes, where themes/nightfall.json is "nightfall"), or a path to a theme JSON file to publish and set in one step.',
    ),
  ),
};
export type SetThemeFlags = Command.Command.Config.Infer<typeof themeSetFlags>;

const themeSetCommand = Command.make("set", themeSetFlags).pipe(
  Command.withDescription(
    "Set the environment's theme. The web app this server serves and the desktop app on this machine switch to it; a desktop app connected from another machine does not.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.setTheme(flags))),
);

const themeClearFlags = { baseDir: baseDirFlag };
export type ClearThemeFlags = Command.Command.Config.Infer<typeof themeClearFlags>;

const themeClearCommand = Command.make("clear", themeClearFlags).pipe(
  Command.withDescription("Remove the environment's theme; clients keep what they have."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.clearTheme(flags))),
);

const themeShowFlags = { baseDir: baseDirFlag };
export type ShowThemeFlags = Command.Command.Config.Infer<typeof themeShowFlags>;

const themeShowCommand = Command.make("show", themeShowFlags).pipe(
  Command.withDescription("Show the environment's theme and its published themes."),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.showTheme(flags))),
);

export const themeCommand = Command.make("theme").pipe(
  Command.withDescription("Inspect and set environment-wide theme defaults."),
  Command.withSubcommands([themeSetCommand, themeClearCommand, themeShowCommand]),
);
