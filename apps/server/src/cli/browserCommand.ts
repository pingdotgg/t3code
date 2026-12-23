import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";
import { authLocationFlags, baseDirFlag } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./browser.ts"));

const browserSetupFlags = { baseDir: baseDirFlag };
export type SetUpBrowserFlags = Command.Command.Config.Infer<typeof browserSetupFlags>;

const browserSetupCommand = Command.make("setup", browserSetupFlags).pipe(
  Command.withDescription(
    "Set up this Linux host for T3's browser: allow Chrome's sandbox and install its libraries and fonts.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.setUpBrowser(flags))),
);

const browserOpenFlags = {
  ...authLocationFlags,
  url: Argument.String("url").pipe(Argument.withDescription("The page to open.")),
};
export type OpenInBrowserFlags = Command.Command.Config.Infer<typeof browserOpenFlags>;

const browserOpenCommand = Command.make("open", browserOpenFlags).pipe(
  Command.withDescription(
    "Open a URL in the browser of the thread whose terminal runs this, or else in this host's browser.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.openInBrowser(flags))),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Open pages in T3's browser and set it up on this host."),
  Command.withSubcommands([browserSetupCommand, browserOpenCommand]),
);
