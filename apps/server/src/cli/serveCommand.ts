import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command } from "effect/cli";

import { sharedServerCommandFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const server = Effect.promise(() => import("./serverCommand.ts"));

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `t3`."),
  Command.unlisted,
  Command.withHandler((flags) =>
    Effect.flatMap(server, (module) =>
      module.runServerCommand(flags, { rejectRunningServer: true }),
    ),
  ),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run T3 Code in this terminal, with no browser."),
  Command.withDescription(
    "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",
  ),
  Command.withHandler((flags) =>
    Effect.flatMap(server, (module) =>
      module.runServerCommand(
        { ...flags, autoBootstrapProjectFromCwd: Option.none() },
        {
          startupPresentation: "headless",
          forceAutoBootstrapProjectFromCwd: false,
        },
      ),
    ),
  ),
);
