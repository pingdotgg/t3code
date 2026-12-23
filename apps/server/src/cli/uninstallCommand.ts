import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./uninstall.ts"));

const uninstallFlags = {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
};
export type UninstallFlags = Command.Command.Config.Infer<typeof uninstallFlags>;

export const uninstallCommand = Command.make("uninstall", uninstallFlags).pipe(
  Command.withDescription(
    "Remove t3 from this machine: the background service, the launcher, and every downloaded version. Your projects and threads are kept.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.uninstall(flags))),
);
