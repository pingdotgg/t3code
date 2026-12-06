import { forkBuildCommitOf, isForkBuildVersion } from "@t3tools/shared/forkBuild";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import * as ForkRuntime from "../fork/ForkRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import {
  CliUpdateError,
  forkUpdateLayer,
  resolveForkHead,
  runForkUpdate,
  runUpdate,
} from "./update.ts";

const describeBuild = (version: string) =>
  forkBuildCommitOf(version) ?? `release ${version} (not built from the fork)`;

/** Works offline: it reads the saved source and the versions on this machine. */
const showFork = Effect.fn("cli.fork.show")(function* (
  source: Option.Option<ForkRuntime.ForkSource>,
) {
  if (Option.isNone(source)) {
    yield* Console.log(
      [
        `This T3 home follows T3 Code releases (t3 ${packageJson.version}).`,
        "  To build it from your own fork, run `t3 fork <repository>`.",
      ].join("\n"),
    );
    return;
  }
  const service = yield* BootService.BootService;
  const status = yield* service.status.pipe(Effect.option);
  const serviceVersion = Option.flatMapNullishOr(status, (value) =>
    value.installed && value.otherBaseDir === undefined ? value.installedVersion : undefined,
  );
  const restartPending = Option.exists(
    status,
    (value) => value.problems?.includes("restart-pending") === true,
  );
  yield* Console.log(
    [
      `This T3 home is built from ${ForkRuntime.forkSourceLabel(source.value)} (${source.value.branch}).`,
      `  Repository  ${source.value.repository}`,
      `  t3          ${describeBuild(packageJson.version)}`,
      ...(Option.isSome(serviceVersion)
        ? [
            `  Service     ${describeBuild(serviceVersion.value)}${restartPending ? " (after its next restart)" : ""}`,
          ]
        : []),
      "  `t3 update` moves to the fork's newest commit. `t3 fork --reset` goes back to releases.",
    ].join("\n"),
  );
});

export const forkCommand = Command.make("fork", {
  ...projectLocationFlags,
  repository: Argument.String("repository").pipe(
    Argument.withDescription(
      "Git repository to build T3 Code from, such as github.com/you/t3code. Its main branch is followed.",
    ),
    Argument.optional,
  ),
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Go back to the newest stable T3 Code release."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Trust the repository and restart the background service without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Build and run T3 Code from your own fork. With no repository, show what this machine follows. `t3 update` then moves it to the fork's newest commit.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      const failed = (error: ForkRuntime.ForkError) =>
        new CliUpdateError({ reason: error.reason, cause: error });
      const current = yield* ForkRuntime.readForkSource(config.baseDir).pipe(
        Effect.mapError(failed),
      );
      const paths = {
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
      };

      if (flags.reset) {
        if (Option.isSome(flags.repository)) {
          return yield* new CliUpdateError({
            reason: "`t3 fork --reset` takes no repository.",
          });
        }
        // A reset that failed after it stopped following the fork left a fork build behind.
        const service = yield* BootService.BootService.pipe(
          Effect.flatMap((bootService) => bootService.status),
          Effect.provide(CliService.layer(config)),
          Effect.option,
        );
        const onForkBuild =
          isForkBuildVersion(packageJson.version) ||
          Option.exists(
            service,
            (status) =>
              status.otherBaseDir === undefined && isForkBuildVersion(status.installedVersion),
          );
        if (Option.isNone(current) && !onForkBuild) {
          yield* Console.log("This T3 home already follows T3 Code releases.");
          return;
        }
        // The fork stays in place until a release is downloaded and has confirmed it can read
        // this database. A release that cannot leaves everything as it was.
        return yield* runUpdate({
          ...paths,
          channel: "stable",
          requestedVersion: undefined,
          allowDowngrade: true,
          assumeYes: flags.yes,
          beforeSwitch: ForkRuntime.removeForkSource(config.baseDir).pipe(Effect.mapError(failed)),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              CliService.layer(config),
              ProcessRunner.layer,
              FetchHttpClient.layer,
              ManagedPolicy.layer,
            ),
          ),
        );
      }

      if (Option.isNone(flags.repository)) {
        return yield* showFork(current).pipe(Effect.provide(CliService.layer(config)));
      }
      const parsed = ForkRuntime.parseForkRepository(flags.repository.value);
      if ("reason" in parsed) return yield* new CliUpdateError({ reason: parsed.reason });
      const { source } = parsed;

      return yield* Effect.gen(function* () {
        const commit = yield* resolveForkHead(source);
        yield* Console.log(
          [
            "t3 will build and run T3 Code from this repository:",
            `  ${source.repository} (${source.branch}, commit ${commit})`,
            "  Its build scripts and its server run as you on this machine, with access to everything you can reach.",
            "  Only continue for a repository you trust.",
          ].join("\n"),
        );
        if (!flags.yes) {
          if (!(process.stdin.isTTY && process.stdout.isTTY)) {
            return yield* new CliUpdateError({
              reason:
                "Refusing to build from a repository without confirmation. Run this from a terminal to confirm, or pass --yes.",
            });
          }
          const confirmed = yield* Prompt.run(
            Prompt.Confirm({ message: "Build this repository and switch to it?", initial: false }),
          ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
          if (!confirmed) {
            yield* Console.log("Left as is.");
            return;
          }
        }
        yield* runForkUpdate({
          ...paths,
          source,
          saveSource: true,
          // Choosing a source is not a question of version order.
          allowDowngrade: true,
          assumeYes: flags.yes,
          commit,
        });
      }).pipe(Effect.provide(forkUpdateLayer(config)));
    }),
  ),
);
