import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Electron from "electron";

import * as NetService from "@t3tools/shared/Net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopBootPrimaryShellSeed from "./DesktopBootPrimaryShellSeed.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopIdleHeapCompaction from "./desktopIdleHeapCompaction.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopRemoteUpdates from "../updates/DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;
// On Linux, binding 0.0.0.0 already detects any listener on 127.0.0.1.
const LINUX_DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["0.0.0.0", "::"] as const;
const PORT_SCAN_BATCH_SIZE = 4;
const DEFERRED_DESKTOP_SERVICES_LOAD_FALLBACK = Duration.seconds(5);
const BOOT_PRIMARY_SHELL_CACHE_REFRESH_DELAY = Duration.seconds(3);
const POST_BOOT_MAIN_HEAP_COMPACT_DELAY_MS = 5_100;
const POST_BOOT_MAIN_HEAP_COMPACT_DEV_DELAY_MS = 8_100;
const POST_BOOT_MAIN_HEAP_COMPACT_FALLBACK_DELAY_MS = 10_000;

function isLiveBrowserWindow(window: unknown): window is Electron.BrowserWindow {
  return (
    typeof window === "object" &&
    window !== null &&
    "isDestroyed" in window &&
    typeof window.isDestroyed === "function" &&
    "once" in window &&
    typeof window.once === "function" &&
    "webContents" in window &&
    typeof window.webContents === "object" &&
    window.webContents !== null &&
    "once" in window.webContents &&
    typeof window.webContents.once === "function"
  );
}

const awaitWindowFinishLoad = Effect.fn("desktop.awaitWindowFinishLoad")(function (
  window: Electron.BrowserWindow,
) {
  return Effect.callback<void>((resume) => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      resume(Effect.void);
      return;
    }
    const webContents = window.webContents;
    let settled = false;
    const cleanup = () => {
      if (!window.isDestroyed()) {
        window.removeListener("closed", finish);
      }
      if (!webContents.isDestroyed()) {
        webContents.removeListener("did-finish-load", finish);
        webContents.removeListener("did-fail-load", finish);
        webContents.removeListener("destroyed", finish);
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resume(Effect.void);
    };
    window.once("closed", finish);
    webContents.once("did-finish-load", finish);
    webContents.once("did-fail-load", finish);
    webContents.once("destroyed", finish);
    if (!webContents.isLoadingMainFrame() && webContents.getURL() !== "") {
      finish();
    }
    return Effect.sync(cleanup);
  });
});

const LinuxDesktopSessionConfig = Config.all({
  current: Config.String("XDG_CURRENT_DESKTOP").pipe(Config.option),
  session: Config.String("XDG_SESSION_DESKTOP").pipe(Config.option),
});

const makeDesktopRunId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "T3CODE_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const resolveDesktopBackendPort = Effect.fn("resolveDesktopBackendPort")(function* (
  configuredPort: Option.Option<number>,
) {
  if (Option.isSome(configuredPort)) {
    return {
      port: configuredPort.value,
      selectedByScan: false,
    } as const;
  }

  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const net = yield* NetService.NetService;
  const probeHosts: readonly string[] =
    environment.platform === "linux"
      ? LINUX_DESKTOP_BACKEND_PORT_PROBE_HOSTS
      : DESKTOP_BACKEND_PORT_PROBE_HOSTS;

  // Probe hosts sequentially per port: binding 0.0.0.0, 127.0.0.1, and :: concurrently on the same port self-collides.
  const isPortAvailable = Effect.fnUntraced(function* (port: number) {
    for (const host of probeHosts) {
      if (!(yield* net.canListenOnHost(port, host))) {
        return false;
      }
    }
    return true;
  });

  if (yield* isPortAvailable(DEFAULT_DESKTOP_BACKEND_PORT)) {
    return {
      port: DEFAULT_DESKTOP_BACKEND_PORT,
      selectedByScan: true,
    } as const;
  }

  // If the default port is occupied, scan subsequent ports in small parallel batches and take the lowest free port.
  for (
    let batchStart = DEFAULT_DESKTOP_BACKEND_PORT + 1;
    batchStart <= MAX_TCP_PORT;
    batchStart += PORT_SCAN_BATCH_SIZE
  ) {
    const batchEnd = Math.min(MAX_TCP_PORT, batchStart + PORT_SCAN_BATCH_SIZE - 1);
    const ports: number[] = [];
    for (let port = batchStart; port <= batchEnd; port += 1) {
      ports.push(port);
    }
    const results = yield* Effect.forEach(
      ports,
      (port) => isPortAvailable(port).pipe(Effect.map((available) => ({ port, available }))),
      { concurrency: "unbounded" },
    );
    const free = results.find((entry) => entry.available);
    if (free !== undefined) {
      return {
        port: free.port,
        selectedByScan: true,
      } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: probeHosts,
  });
});

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  error: unknown,
): Effect.fn.Return<
  void,
  never,
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
> {
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  yield* logStartupError("fatal startup error", {
    stage,
    message,
    ...(detail.length > 0 ? { detail } : {}),
  });
  const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      m(msg("T3 Code failed to start")),
      `Stage: ${stage}\n${message}${detail}`,
    );
  }
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
      { concurrency: "unbounded" },
    );
  },
);

// Spawns the local backend as soon as the protocol, IPC, and legacy storage that every window needs exist.
/**
 * The server reads T3CODE_FEATURE_FLAGS once at start, from the value cached at the last
 * discovery. When the login shell now sets different flags, restart it so they apply.
 */
const restartOnFeatureFlagChange = Effect.fn("desktop.restartOnFeatureFlagChange")(function* (
  backend: DesktopBackendManager.DesktopBackendInstance,
) {
  const state = yield* DesktopState.DesktopState;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  let startedWith = (yield* HostProcess.Environment).T3CODE_FEATURE_FLAGS;
  yield* shellEnvironment.updates.pipe(
    Stream.filter((snapshot) => snapshot.discovered),
    Stream.runForEach(
      Effect.fnUntraced(function* (snapshot) {
        const flags = snapshot.environment.T3CODE_FEATURE_FLAGS ?? undefined;
        if (flags === startedWith || (yield* Ref.get(state.quitting))) return;
        startedWith = flags;
        yield* logBootstrapInfo("restarting backend for changed T3CODE_FEATURE_FLAGS");
        yield* backend.stop();
        yield* backend.start;
      }),
    ),
  );
});

const prepareDesktopRendererSurface = Effect.fn("desktop.prepareRendererSurface")(function* (
  userDataPath: string,
  updatesConfigured: Deferred.Deferred<void>,
) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
  const legacyLocalStorage = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  yield* logBootstrapInfo("bootstrap start");
  // Before any window: protocol, custom frontend resolution, IPC handlers, updates capability,
  // and legacy storage must all be ready.
  yield* Effect.all(
    [
      Effect.gen(function* () {
        yield* electronProtocol.registerDesktopProtocol({
          custom: frontend.current,
          scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
          ...(environment.isDevelopment
            ? { targetOrigin: Option.getOrThrow(environment.devServerUrl) }
            : { assetDirectory: environment.clientAssetsDir }),
          clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
        });
        yield* installDesktopIpcHandlers();
        yield* logBootstrapInfo("bootstrap ipc handlers registered");
      }),
      Effect.gen(function* () {
        yield* frontend.start.pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              state.customFrontendActive !== undefined
                ? Ref.set(state.customFrontendActive, frontend.current() !== undefined)
                : Effect.void,
            ),
          ),
        );
        if (state.customFrontendActive !== undefined) {
          const activeRef = state.customFrontendActive;
          const runSync = Effect.runSyncWith(yield* Effect.context<never>());
          yield* frontend.onChange(() => {
            runSync(Ref.set(activeRef, frontend.current() !== undefined));
          });
        }
      }),
      updates.configure.pipe(
        Effect.catchCause((cause) =>
          logStartupError("desktop updates initialization failed", { cause: Cause.pretty(cause) }),
        ),
        Effect.ensuring(Deferred.succeed(updatesConfigured, undefined)),
      ),
      legacyLocalStorage.load(userDataPath),
    ],
    { concurrency: "unbounded", discard: true },
  );
});

const prepareLocalBackend = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;

  const settings = yield* desktopSettings.get;
  if (!settings.localEnvironmentEnabled) {
    yield* logBootstrapInfo("bootstrap skipping local environment (disabled in settings)");
    return false;
  }

  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;

  if (environment.isDevelopment && Option.isNone(environment.configuredBackendPort)) {
    return yield* new DesktopDevelopmentBackendPortRequiredError();
  }

  yield* DesktopBackendPool.recoverLocalBackend;
  // A backend started while another server holds this home's lock can only exit with code 78.
  if (
    !(settings.wslOnly && settings.wslBackendEnabled) &&
    !(yield* DesktopHomeOwner.awaitHomeAvailable())
  ) {
    const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
    yield* logBootstrapWarning("bootstrap found another server owning the T3 home", {
      owner: Option.getOrNull(owner),
    });
    yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
      m(msg("This T3 home is unavailable")),
      DesktopHomeOwner.homeOwnedMessage(owner),
    );
    yield* (yield* ElectronApp.ElectronApp).quit;
    return false;
  }

  const backendPortSelection = yield* resolveDesktopBackendPort(environment.configuredBackendPort);
  const backendPort = backendPortSelection.port;
  yield* logBootstrapInfo(
    backendPortSelection.selectedByScan
      ? "selected backend port via sequential scan"
      : "using configured backend port",
    {
      port: backendPort,
      ...(backendPortSelection.selectedByScan ? { startPort: DEFAULT_DESKTOP_BACKEND_PORT } : {}),
    },
  );

  if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
    yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
      mode: settings.serverExposureMode,
    });
  }
  const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
  const backendConfig = yield* serverExposure.backendConfig;
  yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
    baseUrl: backendConfig.httpBaseUrl.href,
  });
  if (serverExposureState.endpointUrl) {
    yield* logBootstrapInfo("bootstrap enabled network access", {
      endpointUrl: serverExposureState.endpointUrl,
    });
  } else if (
    settings.serverExposureMode === "network-accessible" &&
    serverExposureState.mode === "local-only"
  ) {
    yield* logBootstrapWarning(
      "bootstrap fell back to local-only because no advertised network host was available",
    );
  }
  return true;
}).pipe(Effect.withSpan("desktop.prepareLocalBackend"));

const launchLocalBackend = Effect.gen(function* () {
  const state = yield* DesktopState.DesktopState;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const settings = yield* desktopSettings.get;

  if (yield* Ref.get(state.quitting)) {
    return false;
  }
  if (settings.wslOnly === true && settings.wslBackendEnabled === true) {
    yield* desktopWindow.showConnectingSplash;
  }
  yield* primaryBackend.start;
  yield* logBootstrapInfo("bootstrap backend start requested");
  yield* Effect.forkScoped(restartOnFeatureFlagChange(primaryBackend));
  // The renderer asks for this token first; minting it at readiness saves a round trip.
  yield* Effect.forkScoped(
    (yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth).getBearerToken.pipe(
      Effect.ignore,
      Effect.ensuring(shellEnvironment.releaseStartupRefresh ?? Effect.void),
    ),
  );
  return true;
}).pipe(Effect.withSpan("desktop.startLocalBackend"));

const startDeferredDesktopServices = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const linuxUrlHandler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const snapShot = yield* DesktopSnapShot.DesktopSnapShot;

  // Defer non-boot desktop setup to background fibers so it never delays backend spawn or main window creation.
  // Do not query safeStorage.selectedStorageBackend eagerly: on Linux Electron's synchronous C++ call
  // blocks the main thread on D-Bus/libsecret for ~1.7s.
  yield* DesktopRemoteUpdates.listen.pipe(
    Effect.catchCause((cause) =>
      logStartupError("desktop remote updates listener failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.forkScoped,
  );
  yield* DesktopStartupRecovery.listen.pipe(
    Effect.catchCause((cause) =>
      logStartupError("desktop startup recovery listener failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.forkScoped,
  );
  yield* previewPasskeys.configure.pipe(
    Effect.catchCause((cause) =>
      logStartupError("preview passkeys initialization failed", { cause: Cause.pretty(cause) }),
    ),
    Effect.forkScoped,
  );
  // Start immediately so DesktopSnapShot's startupReady latch closes before any early IPC read races it.
  yield* Effect.forkScoped(
    snapShot.initialize.pipe(
      Effect.catchCause((cause) =>
        logStartupError("desktop snapshot initialization failed", { cause: Cause.pretty(cause) }),
      ),
    ),
    { startImmediately: true },
  );
  // Portal identity is prepared pre-ready; .desktop/icon sync and MIME helpers run post-ready.
  yield* (preReadyElectronOptions.syncLinuxDesktopEntry ?? Effect.void).pipe(
    Effect.andThen(linuxUrlHandler.register),
    Effect.forkScoped,
  );
  // Only the user's own login shell PATH shows every t3 a new terminal runs; a fresh install has
  // no cached one. Without it, the command is left to Settings.
  const installCli = (yield* DesktopCliCommand.DesktopCliCommand).installOnFirstLaunch;
  yield* Effect.forkScoped(
    (yield* DesktopShellEnvironment.DesktopShellEnvironment).awaitUserShellDiscovery.pipe(
      Effect.flatMap((found) =>
        found || environment.platform === "win32"
          ? installCli
          : logBootstrapInfo("skipped installing the t3 command without the shell PATH"),
      ),
    ),
  );
});

const bootstrap = Effect.fn("desktop.bootstrap")(function* (
  backendStarted: boolean,
  earlyMainWindow: Option.Option<Electron.BrowserWindow> = Option.none(),
) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const appActivation = yield* DesktopAppActivation.DesktopAppActivation;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const settings = yield* desktopSettings.get;
  const startAppActivation = appActivation.start.pipe(
    Effect.tap(() => logBootstrapInfo("desktop app control socket ready")),
    Effect.catch((error) => logStartupError("desktop app control socket unavailable", { error })),
  );
  if (yield* Ref.get(state.quitting)) {
    return;
  }
  if (settings.localEnvironmentEnabled && !backendStarted) {
    if (Option.isSome(earlyMainWindow)) {
      if (environment.platform !== "darwin") {
        yield* applicationMenu.configure.pipe(
          Effect.catchCause((cause) =>
            logStartupError("desktop application menu initialization failed", {
              cause: Cause.pretty(cause),
            }),
          ),
        );
      }
      yield* shellEnvironment.releaseStartupRefresh ?? Effect.void;
      yield* startDeferredDesktopServices;
    }
    return;
  }

  if (!settings.localEnvironmentEnabled) {
    yield* Effect.all(
      [
        Effect.gen(function* () {
          if (!(yield* Ref.get(state.quitting))) {
            yield* desktopWindow.createMainIfBackendReady;
          }
        }),
        // The backend config refreshes the launcher when the local environment runs; an update may move the app.
        DesktopCliShim.install,
        // `t3 <dir>` still reaches the renderer, which opens it on this machine's connected service.
        startAppActivation,
      ],
      { concurrency: "unbounded", discard: true },
    );
    if (environment.platform !== "darwin") {
      yield* applicationMenu.configure;
    }
    yield* shellEnvironment.releaseStartupRefresh ?? Effect.void;
    yield* startDeferredDesktopServices;
    yield* Effect.sync(() => {
      DesktopIdleHeapCompaction.markMainBootSettled();
      DesktopIdleHeapCompaction.scheduleMainIdleHeapCompaction(
        POST_BOOT_MAIN_HEAP_COMPACT_FALLBACK_DELAY_MS,
      );
    });
    return;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const config = yield* primaryBackend.currentConfig;
  let mainWindow: Electron.BrowserWindow | undefined = Option.getOrUndefined(earlyMainWindow);
  if (
    Option.isNone(earlyMainWindow) &&
    !environment.isDevelopment &&
    Option.isSome(config) &&
    Option.isNone(config.value.preflightFailure)
  ) {
    mainWindow = yield* desktopWindow.ensureMain;
  }
  const reconcileWsl = (yield* DesktopWslBackend.DesktopWslBackend).reconcile;
  if (isLiveBrowserWindow(mainWindow)) {
    // Keep native menus, control socket, WSL reconciliation, and non-boot services off
    // the main thread until the main window finishes its initial load so t3code:// asset
    // serving and renderer boot IPCs face zero contention.
    yield* awaitWindowFinishLoad(mainWindow).pipe(
      Effect.timeoutOption(DEFERRED_DESKTOP_SERVICES_LOAD_FALLBACK),
      Effect.andThen(
        Effect.all(
          [
            environment.platform === "darwin"
              ? Effect.void
              : applicationMenu.configure.pipe(
                  Effect.catchCause((cause) =>
                    logStartupError("desktop application menu initialization failed", {
                      cause: Cause.pretty(cause),
                    }),
                  ),
                ),
            Effect.forkScoped(startAppActivation),
            Effect.forkScoped(reconcileWsl),
          ],
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.andThen(startDeferredDesktopServices),
      Effect.andThen(
        environment.isDevelopment
          ? Effect.void
          : Effect.sleep(BOOT_PRIMARY_SHELL_CACHE_REFRESH_DELAY).pipe(
              Effect.andThen(
                Effect.promise(() =>
                  DesktopBootPrimaryShellSeed.refreshBootPrimaryShellSeedCacheAsync(
                    environment.stateDir,
                  ),
                ),
              ),
              Effect.ignoreCause,
            ),
      ),
      Effect.andThen(
        Effect.sync(() => {
          DesktopIdleHeapCompaction.markMainBootSettled();
          DesktopIdleHeapCompaction.scheduleMainIdleHeapCompaction(
            environment.isDevelopment
              ? POST_BOOT_MAIN_HEAP_COMPACT_DEV_DELAY_MS
              : POST_BOOT_MAIN_HEAP_COMPACT_DELAY_MS,
          );
        }),
      ),
      Effect.forkScoped,
    );
  } else {
    if (environment.platform !== "darwin") {
      yield* applicationMenu.configure;
    }
    yield* startDeferredDesktopServices;
    yield* Effect.forkScoped(startAppActivation);
    yield* Effect.forkScoped(reconcileWsl);
    yield* Effect.sync(() => {
      DesktopIdleHeapCompaction.markMainBootSettled();
      DesktopIdleHeapCompaction.scheduleMainIdleHeapCompaction(
        POST_BOOT_MAIN_HEAP_COMPACT_FALLBACK_DELAY_MS,
      );
    });
  }
});

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const clerk = yield* DesktopClerk.DesktopClerk;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  yield* shellEnvironment.deferStartupRefresh ?? Effect.void;
  const [, userDataPath, loadedSettings] = yield* Effect.all(
    [shellEnvironment.installIntoProcess, appIdentity.resolveUserDataPath, desktopSettings.load],
    { concurrency: "unbounded" },
  );
  const hasCommandLinePasswordStore =
    preReadyElectronOptions.linuxPasswordStoreCommandLine !== null;
  let configuredLinuxPasswordStore: string | null =
    preReadyElectronOptions.linux?.passwordStore ?? null;
  if (environment.platform === "linux" && !hasCommandLinePasswordStore) {
    const env = yield* HostProcess.Environment;
    configuredLinuxPasswordStore =
      DesktopPreReadyPlatform.resolveLinuxPasswordStoreCommandLineValue({
        preference: loadedSettings.linuxPasswordStore,
        env,
      });
    if (
      configuredLinuxPasswordStore !== null ||
      preReadyElectronOptions.linux?.passwordStore !== null
    ) {
      yield* electronApp.removeCommandLineSwitch("password-store");
    }
    if (configuredLinuxPasswordStore !== null) {
      yield* electronApp.appendCommandLineSwitch("password-store", configuredLinuxPasswordStore);
    }
  }
  yield* electronApp.setPath("userData", userDataPath);
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });

  if (
    environment.platform === "linux" &&
    (preReadyElectronOptions.linux !== null || !hasCommandLinePasswordStore)
  ) {
    const xdgDesktop = yield* LinuxDesktopSessionConfig;
    yield* logStartupInfo("linux password store configured", {
      passwordStore: hasCommandLinePasswordStore
        ? "command-line"
        : (configuredLinuxPasswordStore ?? "electron-default"),
      xdgCurrentDesktop: Option.getOrNull(xdgDesktop.current),
      xdgSessionDesktop: Option.getOrNull(xdgDesktop.session),
    });
  }

  yield* appIdentity.configure;
  yield* lifecycle.register;
  yield* clerk.configure;

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const settings = loadedSettings ?? (yield* desktopSettings.get);
  yield* electronTheme
    .setSource(settings.theme)
    .pipe(
      Effect.catch((error) =>
        logBootstrapWarning("failed to apply persisted desktop theme", { message: error.message }),
      ),
    );
  // Open the main window and launch the local backend concurrently so neither blocks the other.
  // On macOS, also configure the native menu bar immediately to prevent Electron's default menu flash.
  const canCreateMainWindowEarly =
    !environment.isDevelopment &&
    settings.localEnvironmentEnabled &&
    !(settings.wslOnly === true && settings.wslBackendEnabled === true);
  let earlyMainWindow: Option.Option<Electron.BrowserWindow> = Option.none();
  let backendStarted = false;
  const configureMacosApplicationMenu =
    environment.platform === "darwin"
      ? Effect.gen(function* () {
          if (yield* Ref.get(state.quitting)) return;
          yield* applicationMenu.configure.pipe(
            Effect.catchCause((cause) =>
              logStartupError("desktop application menu initialization failed", {
                cause: Cause.pretty(cause),
              }),
            ),
          );
        })
      : Effect.void;
  const rendererSurfaceReady = yield* Deferred.make<void>();
  const updatesConfigured = yield* Deferred.make<void>();
  if (state.rendererSurfaceReady !== undefined) {
    yield* Ref.set(state.rendererSurfaceReady, rendererSurfaceReady);
  }
  [, backendStarted] = yield* Effect.all(
    [
      Effect.gen(function* () {
        yield* prepareDesktopRendererSurface(userDataPath, updatesConfigured).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(updatesConfigured, undefined),
              Deferred.succeed(rendererSurfaceReady, undefined),
            ]),
          ),
        );
        if (canCreateMainWindowEarly && !(yield* Ref.get(state.quitting))) {
          const mainWindow = yield* desktopWindow.ensureMain;
          earlyMainWindow = Option.some(mainWindow);
        }
      }),
      Effect.gen(function* () {
        const prepared = yield* prepareLocalBackend;
        if (!prepared || (yield* Ref.get(state.quitting))) return false;
        // Wait for updates.configure so DesktopBackendConfiguration reads the resolved canInstallUpdates flag.
        yield* Deferred.await(updatesConfigured);
        if (yield* Ref.get(state.quitting)) return false;
        return yield* launchLocalBackend;
      }),
      configureMacosApplicationMenu,
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)));

  yield* bootstrap(backendStarted, earlyMainWindow).pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;

    yield* Effect.addFinalizer(() =>
      // Quit can outrun layer finalizers; stop pooled backends here so they receive SIGTERM before OS teardown.
      stopAllPoolInstances().pipe(
        Effect.ensuring(
          environment.isDevelopment
            ? Effect.void
            : Effect.sync(() => {
                DesktopBootPrimaryShellSeed.refreshBootPrimaryShellSeedCache(environment.stateDir);
              }),
        ),
        Effect.ensuring(rendererHistory.shutdown),
        Effect.ensuring(Effect.sync(DesktopIdleHeapCompaction.cancelMainIdleHeapCompaction)),
        Effect.ensuring(shutdown.markComplete),
        Effect.withSpan("desktop.app.shutdown"),
      ),
    );

    yield* startup;
    yield* shutdown.awaitRequest;
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
