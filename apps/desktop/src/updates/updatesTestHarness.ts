import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  DesktopQuietRestartDetachRequest,
  DesktopTelemetryQuietRestartDetachResult,
  DesktopUpdateState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";

export const flushCallbacks = Effect.yieldNow;

export const pathHasFileName = (path: string, fileName: string) =>
  path.split(/[\\/]/).at(-1) === fileName;

export interface UpdatesHarnessOptions {
  readonly checkForUpdates?: Effect.Effect<
    void,
    ElectronUpdater.ElectronUpdaterCheckForUpdatesError
  >;
  readonly beforeSetUpdateChannel?: Effect.Effect<void>;
  readonly setUpdateChannelError?: DesktopAppSettings.DesktopSettingsWriteError;
  readonly setDisableDifferentialDownload?: Effect.Effect<void>;
  readonly downloadUpdate?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterDownloadUpdateError>;
  readonly quitAndInstall?: Effect.Effect<void, ElectronUpdater.ElectronUpdaterQuitAndInstallError>;
  readonly stopBackend?: Effect.Effect<void>;
  readonly startBackend?: Effect.Effect<void>;
  readonly backendDesiredRunning?: boolean;
  readonly backendInstances?: ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly packageType?: string | undefined;
  readonly installRecord?: string | undefined;
  readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
  readonly appVersion?: string;
  /** Starts from in-memory settings with this track saved, as after a restart. */
  readonly savedChannel?: DesktopAppSettings.DesktopSettings["updateChannel"];
  /** Adds a WSL backend beside the primary, as on a Windows host with WSL enabled. */
  readonly wslBackend?: boolean;
  /** Fails writes of the quiet relaunch marker, as on a full or read-only disk. */
  readonly failQuietRelaunchMarkerWrite?: boolean;
  readonly activeTunnelCount?: Effect.Effect<number>;
  readonly acquireQuietInstallFence?: Effect.Effect<boolean>;
  readonly releaseQuietInstallFence?: Effect.Effect<void>;
  readonly liveHomeOwner?: {
    readonly pid: number;
    readonly port: number;
    readonly serverVersion?: string;
  };
  readonly primaryCurrentConfig?: Option.Option<DesktopBackendManager.DesktopBackendStartConfig>;
  /** The PID the primary reports it spawned (default: the live home owner's PID). */
  readonly primaryActivePid?: Option.Option<number>;
  /** Controls how the test backend answers `quietRestartDetach` requests (default: "ack"). */
  readonly detachHandshake?: "ack" | "refuse" | "timeout";
}

export function makeHarness(options: UpdatesHarnessOptions = {}) {
  let checkCount = 0;
  let quitAndInstallCount = 0;
  let downloadCount = 0;
  let allowDowngrade = false;
  const checkAllowedDowngrade: boolean[] = [];
  let fullChangelog = false;
  const feedUrls: ElectronUpdater.ElectronUpdaterFeedUrl[] = [];
  const listeners = new Map<string, Set<(...args: readonly unknown[]) => void>>();
  const sentStates: DesktopUpdateState[] = [];
  const installSteps: string[] = [];
  const detachRequests: DesktopQuietRestartDetachRequest[] = [];
  let sshQuietInstallFenceHeld = false;
  let sshQuietInstallFenceAcquires = 0;
  let sshQuietInstallFenceReleases = 0;

  const addListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName) ?? new Set();
    eventListeners.add(listener);
    listeners.set(eventName, eventListeners);
  };

  const removeListener = (eventName: string, listener: (...args: readonly unknown[]) => void) => {
    const eventListeners = listeners.get(eventName);
    if (!eventListeners) {
      return;
    }
    eventListeners.delete(listener);
    if (eventListeners.size === 0) {
      listeners.delete(eventName);
    }
  };

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedUrls.push(options);
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: () => Effect.void,
    setAllowPrerelease: () => Effect.void,
    allowDowngrade: Effect.sync(() => allowDowngrade),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngrade = value;
      }),
    setFullChangelog: (value) =>
      Effect.sync(() => {
        fullChangelog = value;
      }),
    setDisableDifferentialDownload: () => options.setDisableDifferentialDownload ?? Effect.void,
    checkForUpdates: Effect.sync(() => {
      checkCount += 1;
      checkAllowedDowngrade.push(allowDowngrade);
    }).pipe(Effect.andThen(options.checkForUpdates ?? Effect.void)),
    downloadUpdate: Effect.sync(() => {
      downloadCount += 1;
    }).pipe(Effect.andThen(options.downloadUpdate ?? Effect.void)),
    quitAndInstall: () =>
      Effect.sync(() => {
        quitAndInstallCount += 1;
        installSteps.push("quitAndInstall");
      }).pipe(Effect.andThen(options.quitAndInstall ?? Effect.void)),
    on: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          addListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
        }),
        () =>
          Effect.sync(() => {
            removeListener(eventName, listener as unknown as (...args: readonly unknown[]) => void);
          }),
      ).pipe(Effect.asVoid),
  } satisfies ElectronUpdater.ElectronUpdater["Service"]);

  const layerPowerMonitor = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
    onSimpleEvent: (eventName, listener) =>
      Effect.acquireRelease(
        Effect.sync(() => addListener(eventName, listener)),
        () => Effect.sync(() => removeListener(eventName, listener)),
      ),
  });

  const layerWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeedNone,
    list: Effect.succeed([]),
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: (_channel, state) =>
      Effect.sync(() => {
        sentStates.push(state as DesktopUpdateState);
      }),
    destroyAll: Effect.sync(() => {
      installSteps.push("destroyAll");
    }),
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerTelemetry = Layer.effect(
    DesktopTelemetryPublisher.DesktopTelemetryPublisher,
    Effect.gen(function* () {
      const detachResults = yield* PubSub.unbounded<DesktopTelemetryQuietRestartDetachResult>();
      const mode = options.detachHandshake ?? "ack";
      return {
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        publishUpdateReport: () => Effect.void,
        publishQuietRestartProbe: () => Effect.void,
        publishQuietRestartRelease: () => Effect.void,
        publishQuietRestartDetach: Effect.fn("publishQuietRestartDetach")(function* (request) {
          detachRequests.push(request);
          installSteps.push(request.detached ? "detachBackend" : "rearmBackend");
          if (mode === "timeout") return;
          const result: DesktopTelemetryQuietRestartDetachResult = {
            version: 1,
            type: "quietRestartDetachResult",
            requestId: request.requestId,
            detached: mode === "ack" ? request.detached : false,
          };
          yield* PubSub.publish(detachResults, result);
        }),
        updateRequests: Stream.empty,
        updateCommits: Stream.empty,
        updateCancellations: Stream.empty,
        quietRestartProbeResults: Stream.empty,
        quietRestartIdleTransitions: Stream.empty,
        quietRestartDetachResults: Stream.fromPubSub(detachResults),
      } satisfies DesktopTelemetryPublisher.DesktopTelemetryPublisher["Service"];
    }),
  );

  const layerSshEnvironment = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    activeTunnelCount: options.activeTunnelCount ?? Effect.succeed(0),
    acquireQuietInstallFence:
      options.acquireQuietInstallFence ??
      Effect.sync(() => {
        sshQuietInstallFenceAcquires += 1;
        if (sshQuietInstallFenceHeld) return false;
        sshQuietInstallFenceHeld = true;
        return true;
      }),
    releaseQuietInstallFence:
      options.releaseQuietInstallFence ??
      Effect.sync(() => {
        sshQuietInstallFenceReleases += 1;
        sshQuietInstallFenceHeld = false;
      }),
    closeAllTunnels: Effect.sync(() => {
      installSteps.push("closeSshTunnels");
    }),
  });

  let backendDesiredRunning = options.backendDesiredRunning ?? true;
  const defaultPrimaryCurrentConfig =
    options.primaryCurrentConfig ??
    (options.liveHomeOwner === undefined
      ? Option.none()
      : Option.some<DesktopBackendManager.DesktopBackendStartConfig>({
          executablePath: "/electron",
          args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
          entryPath: "/server/bin.mjs",
          cwd: "/server",
          env: {},
          extendEnv: true,
          bootstrap: {
            mode: "desktop",
            noBrowser: true,
            port: options.liveHomeOwner.port,
            t3Home: "/tmp/t3",
            host: "127.0.0.1",
            desktopBootstrapToken: "test-bootstrap-token",
            desktopBootstrapSecret: "test-bootstrap-secret",
            tailscaleServeEnabled: false,
            tailscaleServePort: 443,
          },
          bootstrapDelivery: "fd3",
          httpBaseUrl: new URL(`http://127.0.0.1:${options.liveHomeOwner.port}`),
          captureOutput: true,
          preflightFailure: Option.none(),
        }));
  const stubBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    start: Effect.sync(() => {
      backendDesiredRunning = true;
      installSteps.push("startBackend");
    }).pipe(Effect.andThen(options.startBackend ?? Effect.void)),
    stop: () =>
      Effect.sync(() => {
        backendDesiredRunning = false;
      }).pipe(Effect.andThen(options.stopBackend ?? Effect.void)),
    currentConfig: Effect.succeed(defaultPrimaryCurrentConfig),
    snapshot: Effect.sync(() => ({
      desiredRunning: backendDesiredRunning,
      ready: false,
      activePid: options.primaryActivePid ?? Option.fromNullishOr(options.liveHomeOwner?.pid),
      restartAttempt: 0,
      restartScheduled: false,
    })),
    waitForReady: () => Effect.succeed(true),
  };
  const layerBackend = DesktopBackendPool.layerTest(
    options.backendInstances ??
      (options.wslBackend
        ? [
            stubBackendInstance,
            {
              ...stubBackendInstance,
              id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
              label: Effect.succeed("Ubuntu"),
            },
          ]
        : [stubBackendInstance]),
  );

  const layerConfig = Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return DesktopConfig.layerTest({
        T3CODE_HOME: path.join(NodeOS.tmpdir(), `t3-desktop-updates-test-${process.pid}`),
        T3CODE_DESKTOP_MOCK_UPDATES: "true",
        T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT: "4141",
        ...options.env,
      });
    }),
  ).pipe(Layer.provide(NodeServices.layer));
  const layerEnvironment = Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: path.join(NodeOS.tmpdir(), `t3-desktop-updates-home-${process.pid}`),
        platform: options.platform ?? "darwin",
        processArch: "x64",
        appVersion: options.appVersion ?? "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, layerConfig)));

  let testSettings: DesktopAppSettings.DesktopSettings = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...(options.savedChannel === undefined
      ? {}
      : { updateChannel: options.savedChannel, updateChannelConfiguredByUser: true }),
  };
  const setUpdateChannelError = options.setUpdateChannelError;
  const layerSettings =
    setUpdateChannelError || options.beforeSetUpdateChannel || options.savedChannel
      ? Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
          get: Effect.sync(() => testSettings),
          load: Effect.sync(() => testSettings),
          setMainWindowBounds: () => Effect.die("unexpected main window bounds update"),
          setServerExposureMode: () => Effect.die("unexpected server exposure update"),
          setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
          setUpdateChannel: (channel) =>
            setUpdateChannelError
              ? Effect.fail(setUpdateChannelError)
              : (options.beforeSetUpdateChannel ?? Effect.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      const changed = testSettings.updateChannel !== channel;
                      testSettings = {
                        ...testSettings,
                        updateChannel: channel,
                        updateChannelConfiguredByUser: true,
                      };
                      return { settings: testSettings, changed };
                    }),
                  ),
                ),
          setUpdateAutomation: (mode) =>
            Effect.sync(() => {
              const changed = testSettings.updateAutomation !== mode;
              testSettings = { ...testSettings, updateAutomation: mode };
              return { settings: testSettings, changed };
            }),
          setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
          setWslDistro: () => Effect.die("unexpected WSL distro change"),
          setCustomFrontend: () => Effect.die("unexpected custom frontend change"),
          setLocalEnvironmentEnabled: () => Effect.die("unexpected local environment toggle"),
          setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
          applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
          applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
        } satisfies DesktopAppSettings.DesktopAppSettings["Service"])
      : DesktopAppSettings.layer;

  const updateRestartMarkers = new Set<string>();
  const updateMarkerContents = new Map<string, string>();
  const installRecords = new Map<string, string>();
  const deletedFiles = new Set<string>();
  let previousInstallRecord = options.installRecord;
  const isInstallRecord = (path: string) =>
    pathHasFileName(path, DesktopUpdates.DESKTOP_UPDATE_INSTALL_RECORD_FILE);
  const layerFileSystem = FileSystem.layerNoop({
    readFileString: (path) => {
      const installRecord = isInstallRecord(path)
        ? (installRecords.get(path) ?? previousInstallRecord)
        : undefined;
      if (installRecord !== undefined) return Effect.succeed(installRecord);
      if (pathHasFileName(path, "server-runtime.json") && options.liveHomeOwner !== undefined) {
        return Effect.succeed(JSON.stringify(options.liveHomeOwner));
      }
      return path === "/missing/resources/package-type" && options.packageType !== undefined
        ? Effect.succeed(options.packageType)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "readFileString",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          );
    },
    exists: (path) => Effect.succeed(!deletedFiles.has(path)),
    makeDirectory: () => Effect.void,
    writeFileString: (path, data) =>
      options.failQuietRelaunchMarkerWrite && path.includes("desktop-quiet-relaunch.json")
        ? Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "writeFileString",
              _tag: "PermissionDenied",
              pathOrDescriptor: path,
            }),
          )
        : Effect.sync(() => {
            if (isInstallRecord(path)) installRecords.set(path, data);
            else {
              if (pathHasFileName(path, "desktop-update-restart")) updateRestartMarkers.add(path);
              updateMarkerContents.set(path, data);
            }
          }),
    rename: (from, to) =>
      Effect.sync(() => {
        const contents = updateMarkerContents.get(from);
        if (contents !== undefined) updateMarkerContents.set(to, contents);
        updateMarkerContents.delete(from);
      }),
    remove: (path) =>
      Effect.sync(() => {
        updateRestartMarkers.delete(path);
        updateMarkerContents.delete(path);
        installRecords.delete(path);
        if (isInstallRecord(path)) previousInstallRecord = undefined;
      }),
  });

  const layer = DesktopUpdates.layer.pipe(
    Layer.provide(layerFileSystem),
    Layer.provide(DesktopUpdatePolicy.layerTest(options.policy)),
    Layer.provideMerge(layerUpdater),
    Layer.provideMerge(layerPowerMonitor),
    Layer.provideMerge(layerWindow),
    Layer.provideMerge(layerBackend),
    Layer.provideMerge(layerTelemetry),
    Layer.provideMerge(layerSshEnvironment),
    Layer.provideMerge(DesktopState.layer),
    Layer.provideMerge(layerSettings),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return {
    layer,
    checkCount: () => checkCount,
    quitAndInstalls: () => quitAndInstallCount,
    installSteps,
    sshQuietInstallFenceHeld: () => sshQuietInstallFenceHeld,
    sshQuietInstallFenceAcquires: () => sshQuietInstallFenceAcquires,
    sshQuietInstallFenceReleases: () => sshQuietInstallFenceReleases,
    updateRestartMarkers,
    updateInProgressMarker: () =>
      [...updateMarkerContents].find(([path]) =>
        pathHasFileName(path, "desktop-update-in-progress"),
      )?.[1],
    quietRelaunchMarker: () =>
      [...updateMarkerContents].find(([path]) =>
        pathHasFileName(path, "desktop-quiet-relaunch.json"),
      )?.[1],
    detachedBackendHandoff: () =>
      [...updateMarkerContents].find(([path]) =>
        pathHasFileName(path, "desktop-detached-backend.json"),
      )?.[1],
    detachRequests,
    installRecords,
    /** Paths removed behind the app's back, as by a cache cleaner. */
    deletedFiles,
    previousInstallRecord: () => previousInstallRecord,
    downloadCount: () => downloadCount,
    feedUrls: (): ElectronUpdater.ElectronUpdaterFeedUrl[] => feedUrls,
    fullChangelog: () => fullChangelog,
    /** Whether each feed check could offer an older release, and the flag now. */
    checkAllowedDowngrade,
    allowDowngrade: () => allowDowngrade,
    listenerCount: () =>
      Array.from(listeners.values()).reduce(
        (total, eventListeners) => total + eventListeners.size,
        0,
      ),
    sentStates,
    emit: (eventName: string, payload?: unknown) => {
      for (const listener of listeners.get(eventName) ?? []) {
        listener(payload);
      }
    },
  };
}
