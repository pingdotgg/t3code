// oxlint-disable effecttsgo/node-builtin-import -- Runs the same shell command electron-updater would, without blocking.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";
import {
  AppImageUpdater,
  autoUpdater,
  CancellationToken,
  DebUpdater,
  MacUpdater,
} from "electron-updater";

import { CLOSE_INHERITED_FDS_THEN_EXEC } from "./appImageRelaunch.ts";
import {
  hasGraphicalSession,
  isMissingElevationAgentFailure,
  NON_INTERACTIVE_SUDO,
} from "./linuxDebElevation.ts";

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      ...rest,
    );
  };
};

interface DebUpdaterInternals {
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper: {
    readonly downloadedFileInfo: unknown;
    readonly file?: string | null;
  } | null;
  quitAndInstallCalled: boolean;
  readonly app: { relaunch: () => void };
  readonly _logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  hasCommand: (cmd: string) => boolean;
  isRunningAsRoot: () => boolean;
  detectPackageManager: (pms: Array<string>) => string;
  sudoWithArgs: (installComment: string) => Array<string>;
  runCommandWithSudoIfNeeded: (commandWithArgs: Array<string>) => string;
  spawnSyncLog: (cmd: string, args?: Array<string>, env?: object) => string;
  sanitizeEnvPath: (envPath: string) => string;
  doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean;
}

interface ResolvedCommand {
  readonly cmd: string;
  readonly args: Array<string>;
}

const stderrSummary = (stderr: string): string => {
  const line =
    stderr
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find(Boolean) ?? "";
  return line.slice(0, 300);
};

// POSIX single-quote escaping for a command shown to the user: inside single quotes nothing is
// expanded, and a literal single quote is written as '\''.
const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

// electron-updater's installerPath getter escapes the raw path for its own shell:true spawn.
// The manual-install hint needs the unescaped path so it can quote it itself.
const rawInstallerPath = (updater: DebUpdaterInternals): string | null =>
  updater.downloadedUpdateHelper?.file ?? updater.installerPath;

// sudo's own refusals when -n cannot ask for a password. The spawn below runs with LC_ALL=C, so
// these messages stay in English regardless of the user's locale. sudo-rs prints the
// "interactive authentication" variant.
const NON_INTERACTIVE_SUDO_REFUSAL =
  /^sudo: (?:a password is required|interactive authentication is required|a terminal is required|no tty present|sorry, user .+ is not allowed)/i;

const isNonInteractiveSudoRefusal = (stderr: string): boolean =>
  stderr.split(/\r?\n/).some((line) => NON_INTERACTIVE_SUDO_REFUSAL.test(line.trim()));

class DebInstallCommandError extends Schema.TaggedError<DebInstallCommandError>()(
  "DebInstallCommandError",
  {
    command: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    // First stderr line only, bounded: the full output stays in the log.
    stderr: Schema.String,
    // sudo -n refused to elevate, so running another command through it cannot help.
    elevationRefused: Schema.Boolean,
    hint: Schema.String,
  },
) {
  override get message(): string {
    return `Command ${this.command} exited with code ${this.exitCode}${this.stderr ? `: ${this.stderr}` : ""}${this.hint}`;
  }
}

const isDebInstallCommandError = Schema.is(DebInstallCommandError);

// Resolves the DebUpdater command electron-updater would run. Without a display, no graphical
// helper can prompt (pkexec is also run with --disable-internal-agent), so sudo -n is used
// instead: it installs where passwordless sudo is configured and fails immediately where not.
const resolveInstallCommand = (
  updater: DebUpdaterInternals,
  commandWithArgs: Array<string>,
  nonInteractiveSudo: boolean,
): ResolvedCommand => {
  if (nonInteractiveSudo && !updater.isRunningAsRoot() && !updater.hasCommand("sudo")) {
    const installerPath = rawInstallerPath(updater);
    const manualInstall = installerPath
      ? `dpkg -i ${shellQuote(installerPath)}`
      : "dpkg -i <path-to-downloaded>.deb";
    throw new Error(
      `Could not authorize the update: sudo is not installed and no graphical password prompt is available. Install the downloaded .deb manually as root: ${manualInstall}`,
    );
  }
  let resolved: ResolvedCommand | undefined;
  updater.spawnSyncLog = function (cmd, args = [], env) {
    if (cmd === "command") return DebUpdater.prototype["spawnSyncLog"].call(this, cmd, args, env);
    resolved = { cmd, args };
    return "";
  };
  if (nonInteractiveSudo) {
    // Upstream's sudoWithArgs calls determineSudoCommand(); replacing it skips the graphical
    // helpers and adds -n so sudo never waits for a password on a terminal.
    updater.sudoWithArgs = () => [...NON_INTERACTIVE_SUDO];
  }
  try {
    updater.runCommandWithSudoIfNeeded(commandWithArgs);
  } finally {
    delete (updater as Partial<DebUpdaterInternals>).spawnSyncLog;
    delete (updater as Partial<DebUpdaterInternals>).sudoWithArgs;
  }
  return resolved!;
};

const runInstallCommand = (
  updater: DebUpdaterInternals,
  { cmd, args }: ResolvedCommand,
  commandWithArgs: Array<string>,
) => {
  updater._logger.info(`Executing: ${cmd} with args: ${args}`);
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(cmd, args, {
      env: {
        ...process.env,
        // sudo prints its refusal in English, so elevationRefused below recognizes it.
        LC_ALL: "C",
        PATH: updater.sanitizeEnvPath(process.env.PATH ?? ""),
      },
      shell: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (status) => {
      if (status === 0) return resolve();
      updater._logger.error(stderr);
      const detail = stderrSummary(stderr);
      const elevationRefused =
        cmd === "sudo" && args[0] === "-n" && isNonInteractiveSudoRefusal(stderr);
      const installerPath = commandWithArgs[0] === "dpkg" ? rawInstallerPath(updater) : null;
      const hint =
        elevationRefused && installerPath
          ? `. Elevation was refused. Install the update manually: sudo dpkg -i ${shellQuote(installerPath)}`
          : "";
      reject(
        new DebInstallCommandError({
          command: cmd,
          exitCode: status,
          stderr: detail,
          elevationRefused,
          hint,
        }),
      );
    });
  });
};

// DebUpdater runs pkexec/sudo and dpkg through spawnSync, which freezes the main thread for the
// whole polkit prompt and install. This resolves the exact command it would run (sudo choice,
// quoting, PATH sanitizing) and runs it asynchronously instead.
const runWithSudoInBackground = async (
  updater: DebUpdaterInternals,
  commandWithArgs: Array<string>,
) => {
  const graphicalSession = hasGraphicalSession(process.env);
  try {
    await runInstallCommand(
      updater,
      resolveInstallCommand(updater, commandWithArgs, !graphicalSession),
      commandWithArgs,
    );
  } catch (error) {
    // A graphical helper can exist while no agent answers it: no polkit agent is running, it
    // stopped after a restart, or the dialog was dismissed on the remote machine. Passwordless
    // sudo may still be configured, so try it before failing with the helper's own error.
    if (
      graphicalSession &&
      isDebInstallCommandError(error) &&
      isMissingElevationAgentFailure(error.command, error.exitCode)
    ) {
      updater._logger.warn(
        `${error.command} could not elevate the update; retrying with ${NON_INTERACTIVE_SUDO.join(" ")}`,
      );
      try {
        await runInstallCommand(
          updater,
          resolveInstallCommand(updater, commandWithArgs, true),
          commandWithArgs,
        );
        return;
      } catch (sudoError) {
        updater._logger.warn(
          `Non-interactive sudo fallback failed: ${sudoError instanceof Error ? sudoError.message : String(sudoError)}`,
        );
        // Keep the helper's diagnostics, but carry the refusal so apt-get is not retried
        // through the same refused sudo.
        if (isDebInstallCommandError(sudoError) && sudoError.elevationRefused) {
          throw new DebInstallCommandError({
            command: error.command,
            exitCode: error.exitCode,
            stderr: error.stderr,
            elevationRefused: true,
            hint: sudoError.hint,
          });
        }
      }
    }
    throw error;
  }
};

const installDebInBackground = async (
  updater: DebUpdaterInternals,
  isSilent: boolean,
  isForceRunAfter: boolean,
) => {
  if (updater.quitAndInstallCalled) return;
  const installerPath = updater.installerPath;
  if (installerPath === null || updater.downloadedUpdateHelper?.downloadedFileInfo == null) {
    throw new Error("No update filepath provided, can't quit and install");
  }
  if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt")) {
    throw new Error("Neither dpkg nor apt command found. Cannot install .deb package.");
  }
  // Only the first command is recorded: the runner never throws, so upstream's fallback never runs.
  let install: Array<string> | undefined;
  DebUpdater.installWithCommandRunner(
    updater.detectPackageManager(["dpkg", "apt"]) as "dpkg" | "apt",
    installerPath,
    (commandWithArgs) => {
      install ??= commandWithArgs;
    },
    updater._logger,
  );
  updater.quitAndInstallCalled = true;
  try {
    await runWithSudoInBackground(updater, install!).catch((error) => {
      if (install![0] !== "dpkg") throw error;
      // Passwordless sudo was refused; apt-get through the same sudo -n would be refused too,
      // and its error would hide the manual install hint.
      if (isDebInstallCommandError(error) && error.elevationRefused) throw error;
      updater._logger.warn(String(error instanceof Error ? error.message : error));
      updater._logger.warn(
        "dpkg installation failed, trying to fix broken dependencies with apt-get",
      );
      return runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y"]);
    });
  } finally {
    updater.quitAndInstallCalled = false;
  }
  // The package is installed; let electron-updater's own quitAndInstall relaunch and quit.
  updater.doInstall = function ({ isForceRunAfter }) {
    if (isForceRunAfter) this.app.relaunch();
    return true;
  };
  try {
    (updater as unknown as DebUpdater).quitAndInstall(isSilent, isForceRunAfter);
  } finally {
    delete (updater as Partial<DebUpdaterInternals>).doInstall;
  }
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: (
      manualInstall: boolean,
    ) => Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly prepareInstall: Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

const prepareInstall = (() => {
  type Preparation = Deferred.Deferred<void, ElectronUpdaterQuitAndInstallError>;
  let current: Preparation | undefined;
  let inFlight: Preparation | undefined;
  const failure = (cause: unknown) =>
    new ElectronUpdaterQuitAndInstallError({
      channel: autoUpdater.channel,
      isSilent: true,
      isForceRunAfter: true,
      cause,
    });

  const start = () => {
    const native = Electron.autoUpdater;
    const staged = Deferred.makeUnsafe<void, ElectronUpdaterQuitAndInstallError>();
    current = staged;
    inFlight = staged;
    const invalidate = () => {
      current = undefined;
    };
    const cleanup = () => {
      inFlight = undefined;
      native.removeListener("update-downloaded", ready);
      native.removeListener("update-not-available", unavailable);
      native.removeListener("error", fail);
    };
    const ready = () => {
      cleanup();
      Deferred.doneUnsafe(staged, Effect.void);
    };
    const fail = (cause: unknown) => {
      cleanup();
      autoUpdater.removeListener("update-downloaded", invalidate);
      invalidate();
      Deferred.doneUnsafe(staged, Effect.fail(failure(cause)));
    };
    const unavailable = () => fail(new Error("The downloaded macOS update is unavailable."));
    // MacUpdater closes its loopback feed on quitAndInstall. Reuse success until a new ZIP arrives.
    autoUpdater.once("update-downloaded", invalidate);
    native.once("update-downloaded", ready);
    native.once("update-not-available", unavailable);
    native.once("error", fail);
    try {
      native.checkForUpdates();
    } catch (cause) {
      fail(cause);
    }
    return staged;
  };

  // Timing out a caller cannot cancel Squirrel. Even a replacement ZIP must wait its turn.
  return Effect.fn("ElectronUpdater.prepareInstall")(
    function* () {
      if (!(autoUpdater instanceof MacUpdater)) return;
      if (!current && inFlight) yield* Deferred.await(inFlight).pipe(Effect.ignore);
      yield* Deferred.await(current ?? start());
    },
    Effect.timeoutOrElse({
      duration: "45 seconds",
      orElse: () => Effect.fail(failure(new Error("Timed out preparing the macOS update."))),
    }),
  );
})();

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return Effect.suspend(() => {
      autoUpdater.setFeedURL(options);
      return Effect.void;
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoDownload = value;
      return Effect.void;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.autoInstallOnAppQuit = value;
      return Effect.void;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return Effect.suspend(() => {
      autoUpdater.channel = channel;
      return Effect.void;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowPrerelease = value;
      return Effect.void;
    });
  }),
  allowDowngrade: Effect.sync(() => autoUpdater.allowDowngrade),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.allowDowngrade = value;
      return Effect.void;
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return Effect.suspend(() => {
      autoUpdater.fullChangelog = value;
      return Effect.void;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return Effect.suspend(() => {
        autoUpdater.disableDifferentialDownload = value;
        return Effect.void;
      });
    },
  ),
  checkForUpdates: Effect.fn("ElectronUpdater.checkForUpdates")(function (manualInstall) {
    const channel = autoUpdater.channel;
    return Effect.tryPromise({
      try: () => {
        if (!manualInstall || !(autoUpdater instanceof AppImageUpdater))
          return autoUpdater.checkForUpdates();
        // AppImageUpdater skips even metadata without APPIMAGE. The activation check is
        // synchronous. Packaged apps still read resources/app-update.yml.
        const previous = autoUpdater.forceDevUpdateConfig;
        try {
          autoUpdater.forceDevUpdateConfig = true;
          return autoUpdater.checkForUpdates();
        } finally {
          autoUpdater.forceDevUpdateConfig = previous;
        }
      },
      catch: (cause) => new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
    }).pipe(Effect.asVoid);
  }),
  downloadUpdate: Effect.callback<void, ElectronUpdaterDownloadUpdateError>((resume) => {
    const channel = autoUpdater.channel;
    const token = new CancellationToken();
    const settled = Promise.try(() => autoUpdater.downloadUpdate(token)).then(
      () => resume(Effect.void),
      (cause) => resume(Effect.fail(new ElectronUpdaterDownloadUpdateError({ channel, cause }))),
    );
    // electron-updater reuses the same promise across channels until cancellation cleanup finishes.
    return Effect.promise(() => {
      token.cancel();
      return settled;
    });
  }),
  prepareInstall: prepareInstall(),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function ({
    isSilent,
    isForceRunAfter,
  }) {
    return Effect.suspend(() => {
      const channel = autoUpdater.channel;
      if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
      if (autoUpdater instanceof DebUpdater) {
        const updater = autoUpdater as unknown as DebUpdaterInternals;
        return Effect.tryPromise({
          try: () => installDebInBackground(updater, isSilent, isForceRunAfter),
          catch: (cause) =>
            new ElectronUpdaterQuitAndInstallError({
              channel,
              isSilent,
              isForceRunAfter,
              cause,
            }),
        });
      }
      return Effect.try({
        try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const eventTarget = autoUpdater as unknown as {
      on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
      removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
    };
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    return Effect.acquireRelease(
      Effect.sync(() => {
        eventTarget.on(eventName, untypedListener);
      }),
      () =>
        Effect.sync(() => {
          eventTarget.removeListener(eventName, untypedListener);
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
