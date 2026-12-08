import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and creates directories.
  const { runServer } = yield* Effect.promise(() => import("../server.ts"));
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const {
    stagehandBrowser: stagehandOverride,
    experimentalChromePath: chromePathOverride,
    ...resolvedConfig
  } = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
  const { stagehandBrowser, experimentalChromePath } = yield* Effect.gen(function* () {
    const settings = yield* ServerSettings.readServerSettingsFromDisk;
    const { lockedPaths } = (yield* ManagedPolicy.ManagedPolicy).settings;
    const stagehandBrowser = lockedPaths.includes("enableStagehandBrowser")
      ? settings.enableStagehandBrowser
      : (stagehandOverride ?? settings.enableStagehandBrowser);
    const savedPath = stagehandBrowser ? settings.stagehandBrowserExecutablePath : null;
    const experimentalChromePath = lockedPaths.includes("stagehandBrowserExecutablePath")
      ? savedPath
      : (chromePathOverride ?? savedPath);
    return { stagehandBrowser, experimentalChromePath };
  }).pipe(
    Effect.provide(
      ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(resolvedConfig))),
    ),
  );
  const config = {
    ...resolvedConfig,
    stagehandBrowser,
    ...(experimentalChromePath === null ? {} : { experimentalChromePath }),
  };
  // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
  if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
    return yield* new CliError.UserError({
      cause:
        "Project paths cannot end in whitespace. Rename the folder or start T3 Code from another directory.",
    });
  }
  const run = Effect.raceFirst(
    DatabaseMaintenance.withReclaimOnExit(
      config,
      runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config)),
    ),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run).pipe(
    Effect.catchTags({
      MigrationError: (cause) =>
        Effect.fail(cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause),
    }),
  );
});

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "t3 --help" for commands or an explicit path such as "t3 ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `t3`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run T3 Code in this terminal, with no browser."),
  Command.withDescription(
    "Run T3 Code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `t3 pair`. To set up access from your other devices, run `t3 up`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
