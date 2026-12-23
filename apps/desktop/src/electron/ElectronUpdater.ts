// oxlint-disable effecttsgo/node-builtin-import -- Runs the same shell command electron-updater would, without blocking.
import * as NodeChildProcess from "node:child_process";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";
import type {
  AppImageUpdater as AppImageUpdaterType,
  autoUpdater as autoUpdaterType,
  DebUpdater as DebUpdaterType,
} from "electron-updater";

type ElectronUpdaterModule = typeof import("electron-updater");
type AutoUpdater = typeof autoUpdaterType;
type SpawnLog = (cmd: string, args?: Array<string>, ...rest: Array<unknown>) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a
// relaunched AppImage inherits them, so old runtimes and FUSE mounts never exit. bash (AppRun
// already needs it; dash cannot close multi-digit fds) closes them before exec'ing the AppImage.
// -p skips BASH_ENV and exported functions in the helper only; the AppImage still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

const relaunchWithoutInheritedDescriptors = (
  updater: AppImageUpdaterType,
  AppImageUpdater: ElectronUpdaterModule["AppImageUpdater"],
) => {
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
const runWithSudoInBackground = (
  updater: DebUpdaterInternals,
  commandWithArgs: Array<string>,
  DebUpdater: ElectronUpdaterModule["DebUpdater"],
) => {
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
  DebUpdater: ElectronUpdaterModule["DebUpdater"],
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
    await runWithSudoInBackground(updater, install!, DebUpdater).catch((error) => {
      if (install![0] !== "dpkg") throw error;
      updater._logger.warn(String(error instanceof Error ? error.message : error));
      updater._logger.warn(
        "dpkg installation failed, trying to fix broken dependencies with apt-get",
      );
      return runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y"], DebUpdater);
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
    (updater as unknown as DebUpdaterType).quitAndInstall(isSilent, isForceRunAfter);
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

type EventTargetUpdater = {
  on: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
  removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => void;
};

// Keep electron-updater (+ xmlbuilder, js-yaml, semver, sax, fs-extra) out of startup until the
// first update check, download, or install runs.
const pendingOperations: Array<(autoUpdater: AutoUpdater) => void> = [];
const pendingListeners = new Set<
  readonly [eventName: string, listener: (...args: Array<unknown>) => void]
>();
let cachedAllowDowngrade = false;
let loadedUpdaterModule: ElectronUpdaterModule | undefined;
let loadingUpdaterModule: Promise<ElectronUpdaterModule> | undefined;

const applyPendingToUpdater = (autoUpdater: AutoUpdater) => {
  for (const op of pendingOperations.splice(0)) {
    op(autoUpdater);
  }
  const eventTarget = autoUpdater as unknown as EventTargetUpdater;
  for (const [eventName, listener] of pendingListeners) {
    eventTarget.on(eventName, listener);
  }
  pendingListeners.clear();
};

const loadUpdaterModule = (): Effect.Effect<ElectronUpdaterModule> =>
  loadedUpdaterModule !== undefined
    ? Effect.succeed(loadedUpdaterModule)
    : Effect.promise(
        () =>
          (loadingUpdaterModule ??= import("electron-updater").then((mod) => {
            loadedUpdaterModule = mod;
            applyPendingToUpdater(mod.autoUpdater);
            return mod;
          })),
      );

const configureUpdater = (operation: (autoUpdater: AutoUpdater) => void): Effect.Effect<void> =>
  Effect.sync(() => {
    if (loadedUpdaterModule !== undefined) {
      operation(loadedUpdaterModule.autoUpdater);
    } else {
      pendingOperations.push(operation);
    }
  });

const prepareInstall = (() => {
  type Preparation = Deferred.Deferred<void, ElectronUpdaterQuitAndInstallError>;
  let current: Preparation | undefined;
  let inFlight: Preparation | undefined;
  const failure = (channel: string | null, cause: unknown) =>
    new ElectronUpdaterQuitAndInstallError({
      channel,
      isSilent: true,
      isForceRunAfter: true,
      cause,
    });

  const start = (autoUpdater: AutoUpdater) => {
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
      Deferred.doneUnsafe(staged, Effect.fail(failure(autoUpdater.channel, cause)));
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
      const { autoUpdater, MacUpdater } = yield* loadUpdaterModule();
      if (!(autoUpdater instanceof MacUpdater)) return;
      if (!current && inFlight) yield* Deferred.await(inFlight).pipe(Effect.ignore);
      yield* Deferred.await(current ?? start(autoUpdater));
    },
    Effect.timeoutOrElse({
      duration: "45 seconds",
      orElse: () =>
        Effect.fail(
          failure(
            loadedUpdaterModule?.autoUpdater.channel ?? null,
            new Error("Timed out preparing the macOS update."),
          ),
        ),
    }),
  );
})();

/** @public */
export const make = ElectronUpdater.of({
  setFeedURL: Effect.fn("ElectronUpdater.setFeedURL")(function (options) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.setFeedURL(options);
    });
  }),
  setAutoDownload: Effect.fn("ElectronUpdater.setAutoDownload")(function (value) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.autoDownload = value;
    });
  }),
  setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.setAutoInstallOnAppQuit")(function (value) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.autoInstallOnAppQuit = value;
    });
  }),
  setChannel: Effect.fn("ElectronUpdater.setChannel")(function (channel) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.channel = channel;
    });
  }),
  setAllowPrerelease: Effect.fn("ElectronUpdater.setAllowPrerelease")(function (value) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.allowPrerelease = value;
    });
  }),
  allowDowngrade: Effect.sync(() =>
    loadedUpdaterModule !== undefined
      ? loadedUpdaterModule.autoUpdater.allowDowngrade
      : cachedAllowDowngrade,
  ),
  setAllowDowngrade: Effect.fn("ElectronUpdater.setAllowDowngrade")(function (value) {
    return Effect.sync(() => {
      cachedAllowDowngrade = value;
      if (loadedUpdaterModule !== undefined) {
        loadedUpdaterModule.autoUpdater.allowDowngrade = value;
      } else {
        pendingOperations.push((autoUpdater) => {
          autoUpdater.allowDowngrade = value;
        });
      }
    });
  }),
  setFullChangelog: Effect.fn("ElectronUpdater.setFullChangelog")(function (value) {
    return configureUpdater((autoUpdater) => {
      autoUpdater.fullChangelog = value;
    });
  }),
  setDisableDifferentialDownload: Effect.fn("ElectronUpdater.setDisableDifferentialDownload")(
    function (value) {
      return configureUpdater((autoUpdater) => {
        autoUpdater.disableDifferentialDownload = value;
      });
    },
  ),
  checkForUpdates: Effect.fn("ElectronUpdater.checkForUpdates")(function* (manualInstall) {
    const { autoUpdater, AppImageUpdater } = yield* loadUpdaterModule();
    const channel = autoUpdater.channel;
    return yield* Effect.tryPromise({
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
  downloadUpdate: Effect.flatMap(loadUpdaterModule(), ({ autoUpdater, CancellationToken }) =>
    Effect.callback<void, ElectronUpdaterDownloadUpdateError>((resume) => {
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
  ),
  prepareInstall: prepareInstall(),
  quitAndInstall: Effect.fn("ElectronUpdater.quitAndInstall")(function* ({
    isSilent,
    isForceRunAfter,
  }) {
    const { autoUpdater, AppImageUpdater, DebUpdater } = yield* loadUpdaterModule();
    const channel = autoUpdater.channel;
    if (autoUpdater instanceof AppImageUpdater) {
      relaunchWithoutInheritedDescriptors(autoUpdater, AppImageUpdater);
    }
    if (autoUpdater instanceof DebUpdater) {
      const updater = autoUpdater as unknown as DebUpdaterInternals;
      return yield* Effect.tryPromise({
        try: () => installDebInBackground(updater, isSilent, isForceRunAfter, DebUpdater),
        catch: (cause) =>
          new ElectronUpdaterQuitAndInstallError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    }
    return yield* Effect.try({
      try: () => autoUpdater.quitAndInstall(isSilent, isForceRunAfter),
      catch: (cause) =>
        new ElectronUpdaterQuitAndInstallError({
          channel,
          isSilent,
          isForceRunAfter,
          cause,
        }),
    });
  }),
  on: Effect.fn("ElectronUpdater.on")(function (eventName, listener) {
    const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
    const entry = [eventName, untypedListener] as const;
    return Effect.acquireRelease(
      Effect.sync(() => {
        if (loadedUpdaterModule !== undefined) {
          (loadedUpdaterModule.autoUpdater as unknown as EventTargetUpdater).on(
            eventName,
            untypedListener,
          );
        } else {
          pendingListeners.add(entry);
        }
      }),
      () =>
        Effect.sync(() => {
          pendingListeners.delete(entry);
          if (loadedUpdaterModule !== undefined) {
            (loadedUpdaterModule.autoUpdater as unknown as EventTargetUpdater).removeListener(
              eventName,
              untypedListener,
            );
          }
        }),
    ).pipe(Effect.asVoid);
  }),
});

export const layer = Layer.succeed(ElectronUpdater, make);
