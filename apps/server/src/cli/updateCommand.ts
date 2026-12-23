import { CLI_RELEASE_CHANNELS } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";
import { projectLocationFlags } from "./serverFlags.ts";

// Loaded when a command runs, so `--help` skips contracts and the server modules.
const handlers = Effect.promise(() => import("./update.ts"));

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      "Release channel to follow. Defaults to the channel this t3 was published on.",
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  githubToken: Flag.String("github-token").pipe(
    Flag.withDescription(
      "GitHub token for listing and downloading unlisted preview releases. Defaults to GH_TOKEN or GITHUB_TOKEN.",
    ),
    Flag.optional,
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

const updateCommandFlags = {
  ...updateFlags,
  version: versionArgument,
};
export type UpdateFlags = Command.Command.Config.Infer<typeof updateCommandFlags>;

export const updateCommand = Command.make("update", updateCommandFlags).pipe(
  Command.withDescription(
    "Download a newer t3 and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) => Effect.flatMap(handlers, (module) => module.update(flags))),
);
