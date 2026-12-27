import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { baseDirFlag } from "./config.ts";
import { formatServiceRpcCause, isServiceRpcError, withServiceRpc } from "./serviceRpc.ts";

class MigrateCommandError extends Schema.TaggedError<MigrateCommandError>()("MigrateCommandError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const mapRpcFailure =
  (fallbackMessage: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isServiceRpcError(cause)
          ? cause
          : new MigrateCommandError({
              message: formatServiceRpcCause(cause, fallbackMessage),
              cause,
            }),
      ),
    );

const jsonFlag = Flag.Boolean("json").pipe(Flag.withDescription("Emit JSON output."));

const statusSubcommand = Command.make("status", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show AK Code / T3 Code migration and data directory status."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope],
        clientLabel: "akcode migrate status",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.status")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverGetMigrationStatus]({}).pipe(
          mapRpcFailure("Could not read migration status."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          [
            `Active track: ${status.activeTrack === "akcode" ? "AK Code" : "T3 Code"}`,
            `Data directory: ${status.baseDir} (${status.dataDirSource})`,
            ...(status.pointerBaseDir ? [`Saved pointer: ${status.pointerBaseDir}`] : []),
            `AK Code CLI (akcode): ${status.akcodeCliLinked ? "installed" : "not installed"}`,
            ...(status.platform === "linux"
              ? [
                  `GNOME desktop launcher: ${status.desktopLauncherInstalled ? "installed" : "not installed"}`,
                  `Headless Linux runtime: ${status.headlessRuntimeInstalled ? "installed" : "not installed"}`,
                  ...(status.isArchLinux
                    ? [`Arch Linux AUR: ${status.aurHelper ?? "yay"} -S akcode-bin akcode-cli-bin`]
                    : []),
                ]
              : []),
            `Shell progress profile hook: ${status.shellProgressInstalled ? "installed" : "not installed"}`,
            ...(status.restartRecommended
              ? ["Restart the app or background service to switch to the saved data directory."]
              : []),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const toAkcodeSubcommand = Command.make("to-akcode", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Migrate this host to AK Code while keeping existing T3 data."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate to-akcode",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.toAkcode")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverMigrateTrack]({ track: "akcode" }).pipe(
          mapRpcFailure("Could not migrate this host to AK Code."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          `Migrated to AK Code using shared data at ${status.baseDir}. Official auto-updates are disabled so AK Code stays active.`,
        );
      }),
    ),
  ),
);

const toT3codeSubcommand = Command.make("to-t3code", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Migrate this host back to official T3 Code."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate to-t3code",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.toT3code")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverMigrateTrack]({ track: "t3code" }).pipe(
          mapRpcFailure("Could not migrate this host back to T3 Code."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          `Migrated back to T3 Code. Your shared data at ${status.baseDir} is preserved.`,
        );
      }),
    ),
  ),
);

const dataDirSubcommand = Command.make("data-dir", {
  destination: Argument.String("path").pipe(
    Argument.withDescription("New absolute path for the data directory (created if missing)."),
    Argument.optional,
  ),
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Reset saved data directory pointer back to ~/.t3."),
  ),
  noCopy: Flag.Boolean("no-copy").pipe(
    Flag.withDescription("Save the new location without copying existing userdata."),
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Move and save the T3/AK Code data directory to another drive or folder.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate data-dir",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.dataDir")(function* (rpc) {
        const target = Option.getOrUndefined(flags.destination);
        const result = yield* rpc[WS_METHODS.serverMoveDataDirectory](
          flags.reset
            ? { resetToDefault: true }
            : {
                ...(target !== undefined ? { targetBaseDir: target } : {}),
                copyExisting: !flags.noCopy,
              },
        ).pipe(mapRpcFailure("Could not move the data directory."));
        if (flags.json) {
          yield* Console.log(encodeJson(result));
          return;
        }
        yield* Console.log(
          flags.reset
            ? `Reset data directory to ${result.destinationBaseDir}. Restart the app or service to apply.`
            : `Saved data directory ${result.destinationBaseDir} (${result.copiedEntries} items copied). Restart the app or service to switch to it.`,
        );
      }),
    ),
  ),
);

const desktopLauncherSubcommand = Command.make("desktop-launcher", {
  appImage: Flag.String("appimage").pipe(
    Flag.withDescription("Path to AK-Code-*.AppImage to install into ~/.local/share/akcode."),
    Flag.optional,
  ),
  uninstall: Flag.Boolean("uninstall").pipe(
    Flag.withDescription("Remove the AK Code GNOME/freedesktop launcher and icon."),
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Install or remove the AK Code AppImage and GNOME desktop launcher."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate desktop-launcher",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.desktopLauncher")(function* (rpc) {
        const appImagePath = Option.getOrUndefined(flags.appImage);
        const result = yield* rpc[WS_METHODS.serverInstallLinuxDesktopLauncher]({
          action: flags.uninstall ? "uninstall" : "install",
          ...(appImagePath ? { appImagePath } : {}),
        }).pipe(mapRpcFailure("Could not update Linux desktop launcher."));
        if (flags.json) {
          yield* Console.log(encodeJson(result));
          return;
        }
        yield* Console.log(
          result.installed
            ? `Installed AK Code GNOME launcher at ${result.desktopEntryPath}.`
            : `Removed AK Code GNOME launcher at ${result.desktopEntryPath}.`,
        );
      }),
    ),
  ),
);

const installHeadlessSubcommand = Command.make("install-headless", {
  version: Flag.String("version").pipe(
    Flag.withDescription("Release version to install (defaults to latest)."),
    Flag.optional,
  ),
  restart: Flag.Boolean("restart").pipe(
    Flag.withDescription("Enable and start ~/.config/systemd/user/akcode.service after install."),
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Download and install the standalone headless akcode Linux CLI and systemd user service.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate install-headless",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.installHeadless")(function* (rpc) {
        const version = Option.getOrUndefined(flags.version);
        const result = yield* rpc[WS_METHODS.serverInstallHeadlessRuntime]({
          ...(version ? { version } : {}),
          restartService: flags.restart,
        }).pipe(mapRpcFailure("Could not install headless AK Code runtime."));
        if (flags.json) {
          yield* Console.log(encodeJson(result));
          return;
        }
        yield* Console.log(
          [
            `Installed akcode ${result.version} at ${result.akcodeBinPath}.`,
            ...(result.serviceUnitPath ? [`Systemd user unit: ${result.serviceUnitPath}`] : []),
            ...(result.aurCommand ? [`On Arch Linux you can also use: ${result.aurCommand}`] : []),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const shellProgressSubcommand = Command.make("shell-progress", {
  uninstall: Flag.Boolean("uninstall").pipe(
    Flag.withDescription("Remove the akcode-progress block from bash/zsh/fish profiles."),
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Install or remove akcode-progress shell integration (~/.bashrc, ~/.zshrc, fish).",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "akcode migrate shell-progress",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.shellProgress")(function* (rpc) {
        const result = yield* rpc[WS_METHODS.serverConfigureShellProgress]({
          action: flags.uninstall ? "uninstall" : "install",
        }).pipe(mapRpcFailure("Could not configure shell progress integration."));
        if (flags.json) {
          yield* Console.log(encodeJson(result));
          return;
        }
        yield* Console.log(
          result.installed
            ? `Enabled akcode-progress shell integration (${result.updatedFiles.join(", ") || "already up to date"}).`
            : `Removed akcode-progress shell integration (${result.updatedFiles.join(", ") || "already removed"}).`,
        );
      }),
    ),
  ),
);

export const migrateCommand = Command.make("migrate").pipe(
  Command.withDescription(
    "Migrate between T3 Code and AK Code, install Linux/GNOME launchers, or configure shell progress.",
  ),
  Command.withSubcommands([
    statusSubcommand,
    toAkcodeSubcommand,
    toT3codeSubcommand,
    dataDirSubcommand,
    desktopLauncherSubcommand,
    installHeadlessSubcommand,
    shellProgressSubcommand,
  ]),
);
