// oxlint-disable effecttsgo/node-builtin-import -- Runs the same shell command electron-updater would, without blocking.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";
import {
  AppImageUpdater,
  autoUpdater,
  CancellationToken,
  DebUpdater,
  MacUpdater,
  NsisUpdater,
} from "electron-updater";

import { CLOSE_INHERITED_FDS_THEN_EXEC } from "./appImageRelaunch.ts";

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
  readonly downloadedUpdateHelper: { readonly downloadedFileInfo: unknown } | null;
  quitAndInstallCalled: boolean;
  readonly app: { relaunch: () => void };
  readonly _logger: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
  hasCommand: (cmd: string) => boolean;
  detectPackageManager: (pms: Array<string>) => string;
  runCommandWithSudoIfNeeded: (commandWithArgs: Array<string>) => string;
  spawnSyncLog: (cmd: string, args?: Array<string>, env?: object) => string;
  sanitizeEnvPath: (envPath: string) => string;
  doInstall: (options: { readonly isForceRunAfter: boolean }) => boolean;
}

// DebUpdater runs pkexec/sudo and dpkg through spawnSync, which freezes the main thread for the
// whole polkit prompt and install. This resolves the exact command it would run (sudo choice,
// quoting, PATH sanitizing) and runs it asynchronously instead.
const runWithSudoInBackground = (updater: DebUpdaterInternals, commandWithArgs: Array<string>) => {
  let resolved: { cmd: string; args: Array<string> } | undefined;
  updater.spawnSyncLog = function (cmd, args = [], env) {
    if (cmd === "command") return DebUpdater.prototype["spawnSyncLog"].call(this, cmd, args, env);
    resolved = { cmd, args };
    return "";
  };
  try {
    updater.runCommandWithSudoIfNeeded(commandWithArgs);
  } finally {
    delete (updater as Partial<DebUpdaterInternals>).spawnSyncLog;
  }
  const { cmd, args } = resolved!;
  updater._logger.info(`Executing: ${cmd} with args: ${args}`);
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(cmd, args, {
      env: { ...process.env, PATH: updater.sanitizeEnvPath(process.env.PATH ?? "") },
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
      reject(new Error(`Command ${cmd} exited with code ${status}`));
    });
  });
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
      updater._logger.warn(String(error instanceof Error ? error.message : error));
      updater._logger.warn(
        "dpkg installation failed, trying to fix broken dependencies with apt-get",
      );
      // When a dependency is unavailable, apt's repair is to remove T3 Code itself.
      return runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y", "--no-remove"]);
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

interface NsisUpdaterInternals {
  quitAndInstallCalled: boolean;
  readonly app: { quit: () => void };
  install: (isSilent: boolean, isForceRunAfter: boolean) => boolean;
  spawnLog: SpawnLog;
  dispatchError: (error: Error) => void;
}

// Antivirus can hold a fresh installer for a moment. Waits about two seconds in all.
const LOCKED_INSTALLER_RETRY = { schedule: Schedule.spaced("100 millis"), times: 20 };

/**
 * electron-updater quits without waiting to hear whether the installer started, so a failed start
 * closed the app with nothing left to reopen it.
 */
const installNsisThenQuit = async (
  updater: NsisUpdaterInternals,
  isSilent: boolean,
  isForceRunAfter: boolean,
) => {
  const spawnLog = (NsisUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  let launch: Promise<boolean> | undefined;
  // Kept from the error event: the caller recovers from this failure once, when it is thrown.
  let refusal: Error | undefined;
  updater.dispatchError = (error) => {
    refusal = error;
  };
  updater.spawnLog = (...args) => {
    launch = Effect.tryPromise({
      try: () => spawnLog.apply(updater, args),
      catch: (cause) => ({ cause }),
    }).pipe(
      Effect.retry({
        ...LOCKED_INSTALLER_RETRY,
        while: ({ cause }) => (cause as NodeJS.ErrnoException).code === "EBUSY",
      }),
      // electron-updater picks its fallback from the error's code. It does not wait for the
      // ENOENT one, which opens the installer through the shell, so that runs here instead.
      Effect.catch(({ cause }) =>
        (cause as NodeJS.ErrnoException).code === "ENOENT"
          ? Effect.promise(() => Electron.shell.openPath(args[0])).pipe(
              Effect.flatMap((problem) =>
                problem === "" ? Effect.succeed(true) : Effect.die(new Error(problem)),
              ),
            )
          : Effect.die(cause),
      ),
      Effect.runPromise,
    );
    return launch;
  };
  try {
    if (!updater.install(isSilent, isForceRunAfter)) {
      throw refusal ?? new Error("The downloaded update could not be installed.");
    }
    for (;;) {
      const current = launch;
      try {
        await current;
        break;
      } catch (error) {
        // electron-updater may have answered this failure with an elevated launch.
        if (launch === current) throw error;
      }
    }
    Electron.autoUpdater.emit("before-quit-for-update");
    updater.app.quit();
  } catch (error) {
    updater.quitAndInstallCalled = false;
    throw error;
  } finally {
    delete (updater as Partial<NsisUpdaterInternals>).spawnLog;
    delete (updater as Partial<NsisUpdaterInternals>).dispatchError;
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
      if (autoUpdater instanceof NsisUpdater) {
        const updater = autoUpdater as unknown as NsisUpdaterInternals;
        return Effect.tryPromise({
          try: () => installNsisThenQuit(updater, isSilent, isForceRunAfter),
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
