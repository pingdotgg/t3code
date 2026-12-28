import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { isForkBuild, readForkRepository } from "../cloud/forkHome.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import { CliUpdateError, layerUpdate, runForkUpdate, runUpdate, updatePaths } from "./update.ts";

export const forkCommand = Command.make("fork", {
  ...projectLocationFlags,
  repository: Argument.String("repository").pipe(
    Argument.withDescription(
      "Git repository of the fork, such as github.com/you/t3code. Its default branch is built. Leave it out to show what this machine runs.",
    ),
    Argument.optional,
  ),
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Go back to the newest stable release."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Build your own fork of T3 Code on this machine and switch to it. `t3 update` then moves to the fork's newest commit.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      const repository = yield* readForkRepository(config.baseDir);
      if (flags.reset && Option.isSome(flags.repository)) {
        return yield* new CliUpdateError({ reason: "`t3 fork --reset` takes no repository." });
      }
      if (flags.reset) {
        // Without the record, a fork's t3 or service is a reset that stopped halfway.
        const { installedVersion = "" } = yield* BootService.BootService.pipe(
          Effect.flatMap((service) => service.status),
          Effect.provide(CliService.layer(config)),
        );
        if (
          repository === undefined &&
          !isForkBuild(packageJson.version) &&
          !isForkBuild(installedVersion)
        ) {
          yield* Console.log(
            "This T3 home already follows T3 Code releases. Run `t3 update` to move to a newer one, or to finish a switch whose service did not restart.",
          );
          return;
        }
        return yield* runUpdate({
          ...updatePaths(config),
          channel: "stable",
          requestedVersion: undefined,
          fork: "reset",
          allowDowngrade: true,
          assumeYes: flags.yes,
        }).pipe(Effect.provide(layerUpdate(config)));
      }
      if (Option.isSome(flags.repository)) {
        yield* Console.log(
          [
            "  This runs the fork's build scripts and server as you. Only use a repository you trust.",
            "  If the fork changes the database, `t3 fork --reset` waits for a stable release with the same changes.",
          ].join("\n"),
        );
        return yield* runForkUpdate({
          config,
          repository: flags.repository.value,
          assumeYes: flags.yes,
        });
      }
      yield* Console.log(
        repository === undefined
          ? `This T3 home follows T3 Code releases. This t3 is ${packageJson.version}.`
          : `This T3 home is built from ${repository}. This t3 is ${packageJson.version}.`,
      );
    }),
  ),
);
