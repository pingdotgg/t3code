import {
  makePopoutWindowsController,
  normalBoundsOnWindowDisplay,
  readDisplayBoundsOrEmpty,
  windowFitsWithinDisplay,
  type DisplayBounds,
} from "./PopoutWindows.ts";
import { makeWindowStateReader, returnToDisplayAfterRestore } from "./WindowRestore.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import {
  type DatabaseMigrationProgress,
  type DesktopPopoutFocusTarget,
  type DesktopPopoutWindowKind,
  type DesktopPopoutWindowsStartupState,
  type DesktopSnapShotEvent,
  DEFAULT_CLIENT_SETTINGS,
} from "@t3tools/contracts";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { writeClipboardPng } from "../electron/ElectronClipboard.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { getDesktopOrigin, getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  MENU_ACTION_CHANNEL,
  QUIT_SHORTCUT_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
  SYSTEM_RESUME_CHANNEL,
  TRACKPAD_SCROLL_BEGIN_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import { trackHostComposition } from "../preview/GuestInput.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import { isPopoutMirroredWebContents } from "../preview/PopoutBrowserMirror.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as WslImagePaste from "./WslImagePaste.ts";
import { makeAltMenuTap } from "./AltMenuTap.ts";
import { linuxTrayHostAvailable } from "./LinuxTrayHost.ts";
import { watchMacKeyHold } from "./MacKeyHold.ts";
import { makeQuitShortcutHandler } from "./QuitHold.ts";
import { copyContextMenuImage } from "./ContextMenuImage.ts";
import { installMainWindowRemoteRequestHeaderPolicy } from "./RemoteRequestHeaders.ts";
import { resolveSpellCheckerLanguages } from "./SpellCheckerLanguages.ts";

const WINDOWS_TITLEBAR_HEIGHT = 40;

class ContextMenuImageCopyError extends Schema.TaggedError<ContextMenuImageCopyError>()(
  "ContextMenuImageCopyError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not copy the context-menu image.";
  }
}
// Match --workspace-topbar-height in apps/web/src/index.css; native macOS buttons stay 14 points at any zoom.
const WORKSPACE_TOPBAR_HEIGHT = 52;
const MACOS_WINDOW_BUTTON_RADIUS = 7;

function parseMailtoAddress(rawUrl: string): Option.Option<string> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Option.none();
  }
  if (url.protocol !== "mailto:" || url.pathname === "") return Option.none();
  try {
    return Option.some(decodeURIComponent(url.pathname));
  } catch {
    return Option.some(url.pathname);
  }
}

function syncMacosWindowButtons(window: Electron.BrowserWindow): void {
  if (window.isDestroyed() || window.isFullScreen()) return;
  window.setWindowButtonPosition({
    x: 16,
    y: Math.round(
      (WORKSPACE_TOPBAR_HEIGHT * window.webContents.getZoomFactor()) / 2 -
        MACOS_WINDOW_BUTTON_RADIUS,
    ),
  });
}

const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";
const MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS = 500;
const DEVELOPMENT_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const RENDERER_RECOVERY_RELOAD_DELAY_MS = 500;
const RENDERER_RECOVERY_MAX_ATTEMPTS = 3;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([-2, -7, -9, -102, -105, -106, -118]);

type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

type DesktopWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopAssets.DesktopAssets
  | DesktopAppSettings.DesktopAppSettings
  | DesktopClientSettings.DesktopClientSettings
  | ElectronApp.ElectronApp
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopRendererHistory.DesktopRendererHistory
  | PreviewManager.PreviewManager;

export type DesktopWindowError =
  | ElectronWindow.ElectronWindowCreateError
  | PreviewManager.PreviewManagerError;

export type MainWindowZoomDirection = "in" | "out" | "reset";
export type MainWindowContentsCommand = "reload" | "forceReload" | "toggleDevTools";

export class DesktopWindow extends Context.Service<
  DesktopWindow,
  {
    readonly createMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly ensureMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly revealOrCreateMain: Effect.Effect<Electron.BrowserWindow, DesktopWindowError>;
    readonly activate: Effect.Effect<void, DesktopWindowError>;
    readonly createMainIfBackendReady: Effect.Effect<void, DesktopWindowError>;
    readonly showConnectingSplash: Effect.Effect<void>;
    readonly handleBackendReady: (httpBaseUrl: URL) => Effect.Effect<void, DesktopWindowError>;
    readonly handleBackendNotReady: Effect.Effect<void>;
    readonly flushMainWindowBounds: Effect.Effect<void>;
    readonly prepareCaptureReveal: Effect.Effect<void>;
    readonly dispatchMenuAction: (
      action: string,
      options?: { readonly reveal?: boolean },
    ) => Effect.Effect<void, DesktopWindowError>;
    readonly dispatchSnapShotEvent: (
      event: DesktopSnapShotEvent,
    ) => Effect.Effect<void, DesktopWindowError>;
    // Electron zoom roles target focused guests; zoomMain must always target the app.
    readonly zoomMain: (direction: MainWindowZoomDirection) => Effect.Effect<void>;
    readonly runMainContentsCommand: (command: MainWindowContentsCommand) => Effect.Effect<void>;
    readonly syncAppearance: Effect.Effect<void>;
    readonly consumePopoutStartupState: Effect.Effect<DesktopPopoutWindowsStartupState>;
    readonly setPopoutWindowOpen: (
      kind: DesktopPopoutWindowKind,
      open: boolean,
    ) => Effect.Effect<void>;
    readonly focusPopoutOrMainWindow: (target: DesktopPopoutFocusTarget) => Effect.Effect<boolean>;
    readonly revealChildWindow: (frameName: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/window/DesktopWindow") {}

const { logInfo: logWindowInfo, logWarning: logWindowWarning } =
  makeComponentLogger("desktop-window");

function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
  platform: NodeJS.Platform,
): { icon: string } | Record<string, never> {
  if (platform === "darwin") return {};
  const ext = platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#000000" : "#ffffff";
}

function windowBoundsEqual(
  left: DesktopAppSettings.DesktopWindowBounds,
  right: DesktopAppSettings.DesktopWindowBounds,
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export function resolveInitialMainWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null,
  displays: readonly DisplayBounds[],
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE {
  if (
    persistedBounds !== null &&
    displays.some((display) => windowFitsWithinDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }
  return DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
}

function buildConnectingSplashDataUrl(
  shouldUseDarkColors: boolean,
  progress: DatabaseMigrationProgress | null,
): string {
  const background = getInitialWindowBackgroundColor(shouldUseDarkColors);
  const label = shouldUseDarkColors ? "#9ca3af" : "#6b7280";
  const accent = shouldUseDarkColors ? "#f8fafc" : "#1f2937";
  const track = shouldUseDarkColors ? "rgba(248,250,252,0.18)" : "rgba(31,41,55,0.18)";
  const message = progress
    ? `Upgrading database (${progress.current} of ${progress.total})`
    : "Connecting to WSL…";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%}body{background:${background};color:${label};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.spinner{width:26px;height:26px;border:3px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="spinner"></div><div class="label">${message}</div></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function isSameOriginRendererNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  try {
    const applicationUrl = new URL(input.applicationUrl);
    const navigationUrl = new URL(input.navigationUrl);
    // Node serializes custom-scheme origins as "null", even for different hosts and schemes.
    return (
      applicationUrl.host !== "" &&
      navigationUrl.protocol === applicationUrl.protocol &&
      navigationUrl.host === applicationUrl.host
    );
  } catch {
    return false;
  }
}

function isRetryableDevelopmentRendererLoadFailure(input: {
  readonly applicationUrl: string;
  readonly errorCode: number;
  readonly isMainFrame: boolean;
  readonly validatedUrl: string;
}): boolean {
  return (
    input.isMainFrame &&
    DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(input.errorCode) &&
    isSameOriginRendererNavigation({
      applicationUrl: input.applicationUrl,
      navigationUrl: input.validatedUrl,
    })
  );
}

function concealPendingQuitWindow(
  window: Pick<
    Electron.BrowserWindow,
    "isDestroyed" | "isFullScreen" | "setFullScreen" | "setOpacity"
  >,
): void {
  if (window.isDestroyed()) return;
  if (window.isFullScreen()) {
    window.setFullScreen(false);
  }
  // Linux lacks Electron window opacity; release-gated quits remain visible there.
  window.setOpacity(0);
}

function getWindowTitleBarOptions(
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowTitleBarOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: {
        x: 16,
        y: WORKSPACE_TOPBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS,
      },
    };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: platform === "win32" ? WINDOWS_TITLEBAR_HEIGHT : WORKSPACE_TOPBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

function syncWindowAppearance(
  window: Electron.BrowserWindow,
  hasTitleBarOverlay: boolean,
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(getInitialWindowBackgroundColor(shouldUseDarkColors));
    const { titleBarOverlay } = getWindowTitleBarOptions(shouldUseDarkColors, platform);
    if (hasTitleBarOverlay && typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

type RevealSubscription = (listener: () => void) => void;

function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const env = yield* HostProcess.Environment;
  const isWsl = environment.platform === "linux" && (env.WSL_DISTRO_NAME || env.WSL_INTEROP);
  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const previewManager = yield* PreviewManager.PreviewManager;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const electronApp = yield* ElectronApp.ElectronApp;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  const backendReadyRef = yield* Ref.make(false);
  let backendHasStarted = false;
  let mainClosedDuringStartup = false;
  const splashWindowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  const context = yield* Effect.context<DesktopWindowRuntimeServices>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  const mainWindowMutex = yield* Semaphore.make(1);
  const pendingMainReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  const revealMain = Effect.fn("desktop.window.revealMain")((window: Electron.BrowserWindow) =>
    Effect.suspend(() => pendingMainReveals.get(window) ?? electronWindow.reveal(window)).pipe(
      Effect.tap(() => Effect.sync(() => popoutController.restoreTrayHidden())),
    ),
  );
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;
  let remoteRequestHeaderOwner: Electron.BrowserWindow | null = null;
  let cachedDesktopSettings = DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  let latestDarkColors = false;
  const popoutController = yield* makePopoutWindowsController({
    desktopSettings,
    readDisplays: readDisplayBoundsOrEmpty,
    getCachedSettings: () => cachedDesktopSettings,
    logWarning: logWindowWarning,
  });

  const dismissConnectingSplash = Effect.gen(function* () {
    const splash = yield* Ref.getAndSet(splashWindowRef, Option.none());
    if (Option.isSome(splash) && !splash.value.isDestroyed()) {
      splash.value.close();
    }
  });

  // Electron's first-window fallback can select the unregistered connecting splash; exclude it so main creation retries.
  const withoutSplash = (window: Option.Option<Electron.BrowserWindow>) =>
    Ref.get(splashWindowRef).pipe(
      Effect.map((splash) =>
        Option.isSome(splash) && Option.isSome(window) && window.value === splash.value
          ? Option.none<Electron.BrowserWindow>()
          : window,
      ),
    );

  const currentMainWindow = electronWindow.currentMainOrFirst.pipe(Effect.flatMap(withoutSplash));

  const zoomWindow = Effect.fn("desktop.window.zoomWindow")(function* (
    window: Electron.BrowserWindow,
    direction: MainWindowZoomDirection,
    isMain = true,
  ) {
    const webContents = window.webContents;
    webContents.setZoomLevel(
      direction === "reset" ? 0 : webContents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5),
    );
    if (isMain && environment.platform === "darwin") syncMacosWindowButtons(window);
    if (isMain) {
      // App zoom propagates to guests; restore each preview's own zoom.
      yield* previewManager.reapplyZoom();
    }
  });

  const getFocusedTrackedChild = Effect.map(electronWindow.focusedMainOrFirst, (focused) =>
    Option.isSome(focused) && popoutController.isTrackedChildWindow(focused.value)
      ? focused.value
      : null,
  );

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (): Effect.fn.Return<
    Option.Option<Electron.BrowserWindow>,
    DesktopWindowError
  > {
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    yield* previewManager.getBrowserSession();
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths, environment.platform);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
    cachedDesktopSettings = persistedSettings;
    latestDarkColors = shouldUseDarkColors;
    let mainWindowClosing = false;
    const persistedBounds = persistedSettings.mainWindowBounds;
    const displayBoundsResult = yield* Effect.sync(() => {
      try {
        return {
          _tag: "Success" as const,
          bounds: Electron.screen.getAllDisplays().map((display) => display.bounds),
        };
      } catch (cause) {
        return { _tag: "Failure" as const, cause };
      }
    });
    const displayBounds =
      displayBoundsResult._tag === "Success"
        ? displayBoundsResult.bounds
        : yield* logWindowWarning("failed to read connected displays; using defaults", {
            cause: displayBoundsResult.cause,
          }).pipe(Effect.as<readonly Electron.Rectangle[]>([]));
    const initialBounds = resolveInitialMainWindowBounds(persistedBounds, displayBounds);
    const restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;
    if (persistedBounds !== null && initialBounds === DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE) {
      yield* logWindowWarning("saved main window bounds could not be restored; using defaults");
    }
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const window = yield* electronWindow.create({
      ...initialBounds,
      minWidth: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.width,
      minHeight: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.height,
      show: false,
      autoHideMenuBar: true,
      ...(environment.platform === "darwin" ? { disableAutoHideCursor: true } : {}),
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      ...iconOption,
      title: environment.displayName,
      ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
      webPreferences: {
        preload: environment.preloadPath,
        scrollBounce: true,
        // Hidden-renderer throttling stalls first paint; re-enable it after the first reveal.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: true,
        // Guest fullscreen propagates to the embedder; both must opt out to keep it inside the webview.
        // The app's own fullscreen elements reach OS fullscreen through syncHtmlFullscreen.
        disableHtmlFullscreenWindowResize: true,
      },
    });
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return Option.none();
    }

    if (isWsl) WslImagePaste.trackWslImagePaste(window.webContents);
    pendingMainReveals.set(window, Effect.void);
    yield* rendererHistory.register(window.webContents, { surface: "main" });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }
    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    const readPersistableState = makeWindowStateReader(
      window,
      restoredPersistedBounds
        ? { bounds: persistedBounds, isMaximized: persistedSettings.mainWindowMaximized }
        : null,
    );
    const fallbackWindowBounds = boundsPersistenceEnabled
      ? null
      : (readPersistableState()?.bounds ?? null);
    const fallbackWindowMaximized = persistedSettings.mainWindowMaximized;
    const persistCurrentBounds = (): Fiber.Fiber<void, never> | undefined => {
      if (!boundsPersistenceEnabled) {
        return pendingBoundsPersistFiber;
      }
      const state = readPersistableState();
      if (state === null) {
        return pendingBoundsPersistFiber;
      }
      pendingBoundsPersistFiber = runFork(
        desktopSettings.setMainWindowBounds(state.bounds, state.isMaximized).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            logWindowWarning("failed to persist main window bounds", {
              message: error.message,
            }),
          ),
        ),
      );
      return pendingBoundsPersistFiber;
    };
    const scheduleBoundsPersist = () => {
      const state = readPersistableState();
      if (
        !boundsPersistenceEnabled &&
        (state === null ||
          (fallbackWindowBounds !== null &&
            windowBoundsEqual(state.bounds, fallbackWindowBounds) &&
            state.isMaximized === fallbackWindowMaximized))
      )
        return;
      boundsPersistenceEnabled = true;
      if (boundsPersistFiber !== undefined) {
        const fiber = boundsPersistFiber;
        boundsPersistFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      }
      boundsPersistFiber = runFork(
        Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              boundsPersistFiber = undefined;
              void persistCurrentBounds();
            }),
          ),
        ),
      );
    };
    const clearBoundsPersist = () => {
      if (boundsPersistFiber === undefined) return;
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };
    const flushBoundsPersist = Effect.sync(() => {
      clearBoundsPersist();
      return persistCurrentBounds();
    }).pipe(
      Effect.flatMap((fiber) =>
        fiber === undefined ? Effect.void : Fiber.join(fiber).pipe(Effect.asVoid),
      ),
    );
    flushMainWindowBounds = flushBoundsPersist;

    yield* previewManager.setMainWindow(window);
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return Option.none();
    }
    window.webContents.on("dom-ready", () => {
      void trackHostComposition(window.webContents).catch(() => {});
    });
    window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
      if (
        typeof params.partition !== "string" ||
        !previewManager.isBrowserPartition(params.partition)
      ) {
        event.preventDefault();
        return;
      }
      // The guest always runs the app's own preload, whatever the element asked for.
      webPreferences.preload = environment.previewPickPreloadPath;
      webPreferences.sandbox = true;
      webPreferences.nodeIntegration = false;
      webPreferences.nodeIntegrationInSubFrames = false;
      webPreferences.contextIsolation = true;
      webPreferences.disableHtmlFullscreenWindowResize = true;
      // Default mode keys zoom by host across the partition and resets it to app zoom on every
      // cross-document commit; isolated keeps each tab's zoom on its own frame across navigations.
      webPreferences.zoomMode = "isolated";
      if (previewPasskeys.bridgeEnabled) {
        webPreferences.additionalArguments = [
          ...(webPreferences.additionalArguments ?? []),
          PASSKEY_BRIDGE_ARGUMENT,
        ];
      }
      if (!primaryPaste.enabled) {
        webPreferences.additionalArguments = [
          ...(webPreferences.additionalArguments ?? []),
          PRIMARY_PASTE_DISABLED_ARGUMENT,
        ];
      }
    });

    const contextMenuContents = new WeakSet<Electron.WebContents>();
    const installContextMenu = (
      ownerWindow: Electron.BrowserWindow,
      contents: Electron.WebContents,
      isBrowserContents = false,
    ): void => {
      if (contextMenuContents.has(contents)) return;
      contextMenuContents.add(contents);
      contents.on("context-menu", (event, params) => {
        event.preventDefault();
        if (contents.isDestroyed() || ownerWindow.isDestroyed()) return;
        const rightPanelPopout = isBrowserContents
          ? popoutController.getLiveWindow("right-panel")
          : null;
        const mirroredInPopout =
          isBrowserContents &&
          rightPanelPopout !== null &&
          !rightPanelPopout.isDestroyed() &&
          isPopoutMirroredWebContents(contents.id);
        const popupWindow = mirroredInPopout ? rightPanelPopout : ownerWindow;
        // Right-clicking a guest may leave native editing roles targeting the host renderer.
        // Skip focusing the hidden main-window guest when mirroring into the pop-out window.
        if (!mirroredInPopout) {
          contents.focus();
        }

        const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

        if (isBrowserContents) {
          menuTemplate.push(
            {
              label: m(msg("Reload")),
              click: () => {
                if (!contents.isDestroyed()) contents.reload();
              },
            },
            { type: "separator" },
          );
        }

        if (params.misspelledWord) {
          for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
            menuTemplate.push({
              label: suggestion,
              click: () => {
                if (!contents.isDestroyed()) contents.replaceMisspelling(suggestion);
              },
            });
          }
          if (params.dictionarySuggestions.length === 0) {
            menuTemplate.push({ label: m(msg("No suggestions")), enabled: false });
          }
          menuTemplate.push({ type: "separator" });
        }

        if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
          menuTemplate.push(
            {
              label: m(msg("Copy Link")),
              click: () => {
                void runPromise(electronShell.copyText(params.linkURL));
              },
            },
            { type: "separator" },
          );
        }

        const mailtoAddress = parseMailtoAddress(params.linkURL);
        if (Option.isSome(mailtoAddress)) {
          menuTemplate.push(
            {
              label: m(msg("Copy Email Address")),
              click: () => {
                void runPromise(electronShell.copyText(mailtoAddress.value));
              },
            },
            { type: "separator" },
          );
        }

        if (params.mediaType === "image") {
          menuTemplate.push({
            label: m(msg("Copy Image")),
            click: () => {
              void runPromise(
                Effect.tryPromise({
                  try: () =>
                    copyContextMenuImage(contents, params, (png) =>
                      runPromise(writeClipboardPng(png)),
                    ),
                  catch: (cause) => new ContextMenuImageCopyError({ cause }),
                }).pipe(Effect.catch(() => logWindowWarning("failed to copy context-menu image"))),
              );
            },
          });
          menuTemplate.push({ type: "separator" });
        }

        if (mirroredInPopout) {
          menuTemplate.push(
            {
              label: m(msg("Cut", { $context: "Edit menu item" })),
              enabled: params.editFlags.canCut,
              click: () => {
                if (!contents.isDestroyed()) contents.cut();
              },
            },
            {
              label: m(msg("Copy", { $context: "Edit menu item" })),
              enabled: params.editFlags.canCopy,
              click: () => {
                if (!contents.isDestroyed()) contents.copy();
              },
            },
            {
              label: m(msg("Paste", { $context: "Edit menu item" })),
              enabled: params.editFlags.canPaste,
              click: () => {
                if (!contents.isDestroyed()) contents.paste();
              },
            },
            {
              label: m(msg("Select All", { $context: "Edit menu item" })),
              enabled: params.editFlags.canSelectAll,
              click: () => {
                if (!contents.isDestroyed()) contents.selectAll();
              },
            },
          );
        } else {
          menuTemplate.push(
            {
              role: "cut",
              label: m(msg("Cut", { $context: "Edit menu item" })),
              enabled: params.editFlags.canCut,
            },
            {
              role: "copy",
              label: m(msg("Copy", { $context: "Edit menu item" })),
              enabled: params.editFlags.canCopy,
            },
            {
              role: "paste",
              label: m(msg("Paste", { $context: "Edit menu item" })),
              enabled: params.editFlags.canPaste,
            },
            {
              role: "selectAll",
              label: m(msg("Select All", { $context: "Edit menu item" })),
              enabled: params.editFlags.canSelectAll,
            },
          );
        }

        void runPromise(
          electronMenu.popupTemplate({
            window: popupWindow,
            template: menuTemplate,
            ...(!mirroredInPopout && params.frame ? { frame: params.frame } : {}),
          }),
        );
      });
      contents.on("did-create-window", (popup) => {
        installContextMenu(popup, popup.webContents, isBrowserContents);
      });
    };
    installContextMenu(window, window.webContents);
    window.webContents.on("did-attach-webview", (_event, contents) => {
      installContextMenu(window, contents, true);
      void runPromise(previewManager.prepareWebview(contents));
    });

    const quitShortcutHandler = makeQuitShortcutHandler({
      platform: environment.platform,
      getMode: () =>
        runPromise(
          Effect.map(
            clientSettings.get,
            Option.match({
              onNone: () => DEFAULT_CLIENT_SETTINGS.confirmQuit,
              onSome: (settings) => settings.confirmQuit,
            }),
          ),
        ),
      watchKeyHold: environment.platform === "darwin" ? watchMacKeyHold : undefined,
      notify: (hint) => {
        if (!window.isDestroyed()) {
          window.webContents.send(QUIT_SHORTCUT_CHANNEL, hint);
        }
      },
      // Hold focus until shortcut release so remaining repeats cannot reach the next app.
      concealWindow: () => {
        concealPendingQuitWindow(window);
        for (const child of popoutController.getLiveChildWindows()) {
          concealPendingQuitWindow(child);
        }
      },
      quit: () => {
        void runPromise(electronApp.quit);
      },
    });
    const altMenuTap =
      environment.platform === "darwin"
        ? undefined
        : makeAltMenuTap(() => {
            if (window.isDestroyed()) return;
            Electron.Menu.getApplicationMenu()?.popup({
              window,
              x: 0,
              y:
                environment.platform === "win32"
                  ? WINDOWS_TITLEBAR_HEIGHT
                  : WORKSPACE_TOPBAR_HEIGHT,
            });
          });
    if (altMenuTap) {
      window.on("blur", altMenuTap.reset);
    }

    const installWindowInputGuards = (
      targetWindow: Electron.BrowserWindow,
      { isChild }: { readonly isChild: boolean },
    ): void => {
      targetWindow.webContents.on("before-input-event", (event, input) => {
        quitShortcutHandler(event, input);
        if (targetWindow.isDestroyed()) return;
        if (!isChild) altMenuTap?.onKey(input);
        const modifier = environment.platform === "darwin" ? input.meta : input.control;
        const lowerKey = input.key.toLowerCase();
        // Cmd/Ctrl+W reaches the renderer; on portal-backed child windows Cmd/Ctrl+R also bypasses
        // native reload so it reaches preview.refresh without destroying the React portal.
        targetWindow.webContents.setIgnoreMenuShortcuts(
          modifier &&
            !input.alt &&
            !input.shift &&
            (lowerKey === "w" || (isChild && lowerKey === "r")),
        );
        // A held Cmd/Ctrl+W closes one tab or terminal, not each one behind it.
        if (input.type !== "keyDown" || !input.isAutoRepeat) return;
        if (modifier && !input.alt && !input.shift && lowerKey === "w") {
          event.preventDefault();
        }
      });
      // Ctrl+wheel bypasses menus; guest contents emit their own zoom-changed event.
      targetWindow.webContents.on("zoom-changed", (_event, direction) => {
        if (targetWindow.isDestroyed()) return;
        runFork(zoomWindow(targetWindow, direction, !isChild));
      });
    };

    popoutController.installForOwner({
      owner: window,
      applicationUrl,
      iconOption,
      getBackgroundColor: () => getInitialWindowBackgroundColor(latestDarkColors),
      openExternal: (url) => {
        if (Option.isSome(ElectronShell.parseWebExternalUrl(url))) {
          void runPromise(electronShell.openExternal(url));
        }
      },
      installContextMenu: (childWindow, childContents) => {
        if (isWsl) WslImagePaste.trackWslImagePaste(childContents);
        installContextMenu(childWindow, childContents);
      },
      installChildInputGuards: (childWindow) => {
        installWindowInputGuards(childWindow, { isChild: true });
      },
      isOwnerClosingOrQuitting: () => mainWindowClosing || runSync(Ref.get(desktopState.quitting)),
      normalBoundsOnDisplay: normalBoundsOnWindowDisplay,
    });
    // Chromium asks this before handing a navigation to an OS protocol handler, and grants it
    // when nothing answers. External links are opened through ElectronShell only.
    window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(permission !== "openExternal"),
    );
    // macOS's native checker follows the system languages; elsewhere Chromium keeps en-US.
    if (environment.platform !== "darwin") {
      const session = window.webContents.session;
      const spellCheckerLanguages = resolveSpellCheckerLanguages(
        session.getSpellCheckerLanguages(),
        yield* electronApp.preferredSystemLanguages,
        session.availableSpellCheckerLanguages,
      );
      if (spellCheckerLanguages) session.setSpellCheckerLanguages(spellCheckerLanguages);
    }
    window.webContents.on("will-navigate", (event, url) => {
      if (
        isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: url,
        })
      ) {
        return;
      }

      event.preventDefault();
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
    });

    // A focused Browser page receives the keys instead of the app page.
    window.webContents.on("did-attach-webview", (_event, contents) => {
      contents.on("before-input-event", (inputEvent, input) => {
        // Agent input reaches unfocused pages too; only a page holding keyboard focus counts.
        if (window.isDestroyed() || !contents.isFocused() || contents.focusedFrame === null) {
          return;
        }
        quitShortcutHandler(inputEvent, input);
        if (window.isDestroyed()) return;
        altMenuTap?.onKey(input);
      });
      if (altMenuTap) {
        contents.on("input-event", (_inputEvent, input) => {
          if (input.type === "mouseDown" || input.type === "mouseWheel") altMenuTap.disarm();
        });
      }
    });
    installWindowInputGuards(window, { isChild: false });
    window.webContents.on("input-event", (_event, input) => {
      if (window.isDestroyed()) return;
      if (input.type === "mouseDown" || input.type === "mouseWheel") altMenuTap?.disarm();
      if (input.type === "gestureScrollBegin") {
        window.webContents.send(TRACKPAD_SCROLL_BEGIN_CHANNEL);
      } else if (input.type === "gestureScrollEnd") {
        window.webContents.send(TRACKPAD_SCROLL_END_CHANNEL);
      }
    });

    // The renderer titles the window after the open thread; only a blank title
    // falls back to the app name.
    window.on("page-title-updated", (event, title) => {
      if (title.trim() !== "") return;
      event.preventDefault();
      window.setTitle(environment.displayName);
    });
    window.on("resize", scheduleBoundsPersist);
    window.on("move", scheduleBoundsPersist);
    window.on("maximize", scheduleBoundsPersist);
    window.on("unmaximize", scheduleBoundsPersist);
    const shouldHideOnClose = Effect.gen(function* () {
      if (yield* Ref.get(desktopState.quitting)) return false;
      return yield* Ref.get(desktopState.closeToTray);
    });
    let sessionEnding = false;
    // A session-end query can be canceled; bypass the tray only once logoff is final.
    window.on("session-end", () => {
      sessionEnding = true;
    });
    let trayHostCheck: "none" | "pending" | "missing" = "none";
    window.on("close", (event) => {
      runFork(Effect.all([flushBoundsPersist, popoutController.flushAllBounds], { discard: true }));
      if (sessionEnding || trayHostCheck === "missing" || !runSync(shouldHideOnClose)) {
        mainWindowClosing = true;
        return;
      }
      event.preventDefault();
      if (environment.platform !== "linux") {
        window.hide();
        popoutController.hideAllForTray();
        return;
      }
      if (trayHostCheck === "pending") return;
      trayHostCheck = "pending";
      runFork(
        Effect.gen(function* () {
          const canHide = yield* linuxTrayHostAvailable;
          if (window.isDestroyed()) return;
          if (canHide && (yield* shouldHideOnClose)) {
            trayHostCheck = "none";
            window.hide();
            popoutController.hideAllForTray();
            return;
          }
          // Hidden without an icon, the app would run with no way to see or stop it.
          trayHostCheck = "missing";
          window.close();
        }),
      );
    });
    if (environment.platform === "win32") {
      returnToDisplayAfterRestore(window, readPersistableState);
    }

    if (environment.platform === "darwin") {
      // Mouse drivers can deliver Back/Forward as macOS swipe gestures instead of buttons.
      window.on("swipe", (_event, direction) => {
        const history = window.webContents.navigationHistory;
        if (direction === "left" && history.canGoBack()) history.goBack();
        else if (direction === "right" && history.canGoForward()) history.goForward();
      });
      window.on("enter-full-screen", () => {
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true);
      });
      window.on("leave-full-screen", () => {
        syncMacosWindowButtons(window);
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, false);
      });
    }

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void, never> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) return;
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (!window.isDestroyed()) void window.loadURL(applicationUrl).catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) return undefined;

      const retryIndex = Math.min(
        developmentLoadRetryIndex,
        DEVELOPMENT_LOAD_RETRY_DELAYS_MS.length - 1,
      );
      const retryInMs = DEVELOPMENT_LOAD_RETRY_DELAYS_MS[retryIndex] ?? 2_000;
      developmentLoadRetryIndex += 1;
      developmentLoadRetryFiber = runFork(
        Effect.sleep(retryInMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              developmentLoadRetryFiber = undefined;
              if (!window.isDestroyed()) {
                loadApplication();
              }
            }),
          ),
        ),
      );
      return retryInMs;
    };

    window.webContents.on("did-finish-load", () => {
      if (
        environment.isDevelopment &&
        !isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: window.webContents.getURL(),
        })
      ) {
        return;
      }
      clearDevelopmentLoadRetry();
      developmentLoadRetryIndex = 0;
      if (environment.platform === "darwin") syncMacosWindowButtons(window);
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        const retryInMs =
          environment.isDevelopment &&
          isRetryableDevelopmentRendererLoadFailure({
            applicationUrl,
            errorCode,
            isMainFrame,
            validatedUrl: validatedURL,
          })
            ? scheduleDevelopmentLoadRetry()
            : undefined;
        void runPromise(
          logWindowWarning("main window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
            ...(retryInMs === undefined ? {} : { retryInMs }),
          }),
        );
      },
    );
    window.webContents.on("render-process-gone", (_event, details) => {
      const recoverable =
        details.reason === "crashed" ||
        details.reason === "oom" ||
        details.reason === "killed" ||
        details.reason === "abnormal-exit";

      runFork(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          rendererRecoveryTimestamps = rendererRecoveryTimestamps.filter(
            (timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS,
          );
          const shouldRecover = recoverable && !window.isDestroyed();
          // Past the budget, wait for the oldest attempt to leave the window instead of
          // giving up, so a crash loop backs off but never leaves the window blank.
          const oldestAttempt =
            rendererRecoveryTimestamps.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
              ? rendererRecoveryTimestamps[
                  rendererRecoveryTimestamps.length - RENDERER_RECOVERY_MAX_ATTEMPTS
                ]
              : undefined;
          const reloadInMs =
            oldestAttempt === undefined
              ? RENDERER_RECOVERY_RELOAD_DELAY_MS
              : Math.max(
                  RENDERER_RECOVERY_RELOAD_DELAY_MS,
                  oldestAttempt + RENDERER_RECOVERY_WINDOW_MS - now,
                );
          yield* logWindowWarning("main window render process gone", {
            reason: details.reason,
            exitCode: details.exitCode,
            recovering: shouldRecover,
            ...(shouldRecover ? { reloadInMs } : {}),
          });
          if (!shouldRecover) {
            return;
          }
          rendererRecoveryTimestamps.push(now + reloadInMs);
          yield* Effect.sleep(reloadInMs);
          if (!window.isDestroyed()) {
            loadApplication();
          }
        }),
      );
    });

    const revealSubscribers: RevealSubscription[] = [(fire) => window.once("ready-to-show", fire)];
    if (environment.platform === "linux") {
      revealSubscribers.push((fire) => window.webContents.once("did-finish-load", fire));
    }
    let rendererReady = false;
    let firstRevealComplete = false;
    const revealWhenReady = Effect.gen(function* () {
      if (
        !rendererReady ||
        firstRevealComplete ||
        window.isDestroyed() ||
        (yield* Ref.get(desktopState.quitting))
      )
        return;
      firstRevealComplete = true;
      pendingMainReveals.delete(window);
      window.webContents.setBackgroundThrottling(true);
      if (persistedSettings.mainWindowMaximized) window.maximize();
      yield* electronWindow.reveal(window);
      yield* dismissConnectingSplash;
    });
    pendingMainReveals.set(window, revealWhenReady);
    bindFirstRevealTrigger(revealSubscribers, () => {
      rendererReady = true;
      void runPromise(revealWhenReady);
    });

    // Desktop IPC only answers the main window, so register it before its renderer can call in.
    yield* electronWindow.setMain(window);
    remoteRequestHeaderOwner = window;
    const detachRemoteRequestHeaders = installMainWindowRemoteRequestHeaderPolicy(
      window.webContents.session,
      {
        desktopOrigin: getDesktopOrigin(environment.isDevelopment),
        mainWebContentsId: window.webContents.id,
        devServerOrigin: Option.getOrUndefined(
          Option.map(environment.devServerUrl, (url) => url.origin),
        ),
        isDevelopment: environment.isDevelopment,
      },
    );
    loadApplication();
    if (environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    window.on("closed", () => {
      if (!backendHasStarted) mainClosedDuringStartup = true;
      clearDevelopmentLoadRetry();
      clearBoundsPersist();
      if (remoteRequestHeaderOwner === window) {
        remoteRequestHeaderOwner = null;
        detachRemoteRequestHeaders();
      }
      void runPromise(electronWindow.clearMain(Option.some(window)));
    });

    return Option.some(window);
  });

  const createMain = Effect.gen(function* () {
    const window = yield* createWindow();
    if (Option.isSome(window)) {
      mainClosedDuringStartup = false;
      yield* logWindowInfo("main window created");
    }
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  const ensureMain = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return Option.none<Electron.BrowserWindow>();
    const existingWindow = yield* electronWindow.main;
    if (Option.isSome(existingWindow)) {
      return existingWindow;
    }
    return yield* createMain;
  }).pipe(mainWindowMutex.withPermits(1), Effect.withSpan("desktop.window.ensureMain"));

  const requireWindow = (window: Option.Option<Electron.BrowserWindow>) =>
    Option.match(window, {
      onNone: () => Effect.interrupt,
      onSome: Effect.succeed,
    });

  const revealOrCreateMain = Effect.gen(function* () {
    const window = yield* ensureMain.pipe(Effect.flatMap(requireWindow));
    yield* revealMain(window);
    return window;
  }).pipe(Effect.withSpan("desktop.window.revealOrCreateMain"));

  const waitingForBackend = Effect.gen(function* () {
    if (yield* Ref.get(backendReadyRef)) return false;
    return (yield* desktopSettings.get).localEnvironmentEnabled;
  });

  const createMainIfBackendReady = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return;
    if (yield* waitingForBackend) return;
    yield* ensureMain;
  }).pipe(Effect.withSpan("desktop.window.createMainIfBackendReady"));

  const showConnectingSplash = Effect.gen(function* () {
    if (yield* Ref.get(desktopState.quitting)) return;
    const existingSplash = yield* Ref.get(splashWindowRef);
    if (Option.isSome(existingSplash)) return;
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) return;

    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    if (yield* Ref.get(desktopState.quitting)) return;
    const splash = yield* electronWindow.create({
      width: 360,
      height: 220,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      center: true,
      show: false,
      skipTaskbar: false,
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      title: environment.displayName,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return;
    }
    yield* rendererHistory.register(splash.webContents, { surface: "splash" });
    yield* Ref.set(splashWindowRef, Option.some(splash));
    let renderedUrl: string | undefined;
    const progressFiber = runFork(
      Effect.gen(function* () {
        if (splash.isDestroyed() || (yield* Ref.get(desktopState.quitting))) return;
        const progress = yield* Ref.get(desktopState.databaseMigrationProgress);
        const url = buildConnectingSplashDataUrl(shouldUseDarkColors, progress);
        if (url === renderedUrl) return;
        const loaded = yield* Effect.promise(() =>
          splash.loadURL(url).then(
            () => true,
            () => false,
          ),
        );
        if (loaded) renderedUrl = url;
      }).pipe(Effect.repeat(Schedule.spaced("1 second"))),
    );
    splash.once("closed", () => {
      runFork(
        Fiber.interrupt(progressFiber).pipe(
          Effect.andThen(Ref.set(splashWindowRef, Option.none())),
        ),
      );
    });
    splash.once("ready-to-show", () => {
      if (!splash.isDestroyed()) {
        splash.show();
      }
    });
    yield* logWindowInfo("connecting splash shown");
  }).pipe(
    Effect.catch((error) =>
      logWindowWarning("failed to show connecting splash", { message: error.message }),
    ),
    Effect.withSpan("desktop.window.showConnectingSplash"),
  );

  const dispatchRendererEvent = Effect.fn("desktop.window.dispatchRendererEvent")(function* (
    channel: string,
    payload: unknown,
    { reveal = true }: { readonly reveal?: boolean } = {},
  ) {
    if (yield* Ref.get(desktopState.quitting)) return;
    // Only the main renderer loads the app preload that listens on these channels.
    const existingWindow = yield* electronWindow.main;
    if (Option.isNone(existingWindow) && (!reveal || (yield* waitingForBackend))) return;
    const window = Option.isSome(existingWindow) ? existingWindow : yield* ensureMain;
    if (Option.isNone(window) || window.value.isDestroyed()) return;
    const targetWindow = window.value;
    const send = Effect.sync(() => {
      if (targetWindow.isDestroyed()) return;
      if (Option.isNone(existingWindow) && payload === "open-settings") {
        // A new window starts listening only after this load, so its address carries the request.
        const url = `${getDesktopUrl(environment.isDevelopment)}#/settings`;
        void targetWindow.loadURL(url).catch(() => undefined);
        return;
      }
      targetWindow.webContents.send(channel, payload);
    });
    // Send before best-effort reveal; another process may refuse to yield foreground focus.
    const dispatch = reveal
      ? send.pipe(Effect.andThen(revealMain(targetWindow).pipe(Effect.ignoreCause)))
      : send;
    if (targetWindow.webContents.isLoadingMainFrame()) {
      targetWindow.webContents.once("did-finish-load", () => void runPromise(dispatch));
      return;
    }
    yield* dispatch;
  });

  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  yield* powerMonitor.onSimpleEvent("resume", () => {
    runFork(dispatchRendererEvent(SYSTEM_RESUME_CHANNEL, undefined, { reveal: false }));
  });

  return DesktopWindow.of({
    createMain: createMain.pipe(Effect.flatMap(requireWindow)),
    ensureMain: ensureMain.pipe(Effect.flatMap(requireWindow)),
    revealOrCreateMain,
    prepareCaptureReveal: Effect.gen(function* () {
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow) && !pendingMainReveals.has(existingWindow.value)) {
        yield* electronWindow.prepareReveal(existingWindow.value);
      }
    }),
    activate: Effect.gen(function* () {
      if (yield* Ref.get(desktopState.quitting)) return;
      const existingWindow = yield* currentMainWindow;
      if (Option.isSome(existingWindow)) {
        yield* revealMain(existingWindow.value);
        return;
      }
      if (mainClosedDuringStartup) {
        yield* ensureMain;
        return;
      }
      const backendReady = yield* Ref.get(backendReadyRef);
      if (!backendReady) {
        const splash = yield* Ref.get(splashWindowRef);
        if (Option.isSome(splash)) {
          yield* electronWindow.reveal(splash.value);
          return;
        }
      }
      yield* createMainIfBackendReady;
    }).pipe(Effect.withSpan("desktop.window.activate")),
    createMainIfBackendReady,
    showConnectingSplash,
    handleBackendReady: Effect.fn("desktop.window.handleBackendReady")(function* (httpBaseUrl) {
      backendHasStarted = true;
      yield* Ref.set(backendReadyRef, true);
      yield* logWindowInfo("backend ready", { source: "http", url: httpBaseUrl.href });
      if (!mainClosedDuringStartup) yield* createMainIfBackendReady;
    }),
    handleBackendNotReady: Ref.set(backendReadyRef, false).pipe(
      Effect.withSpan("desktop.window.handleBackendNotReady"),
    ),
    flushMainWindowBounds: Effect.suspend(() =>
      Effect.all([flushMainWindowBounds, popoutController.flushAllBounds], { discard: true }),
    ).pipe(Effect.withSpan("desktop.window.flushMainWindowBounds")),
    consumePopoutStartupState: popoutController.consumeStartupState.pipe(
      Effect.tap(() =>
        Effect.map(desktopSettings.get, (next) => {
          cachedDesktopSettings = next;
        }),
      ),
    ),
    setPopoutWindowOpen: Effect.fn("DesktopWindow.setPopoutWindowOpen")(function* (kind, open) {
      yield* popoutController.setWindowOpen(kind, open);
      cachedDesktopSettings = yield* desktopSettings.get;
    }),
    focusPopoutOrMainWindow: Effect.fn("DesktopWindow.focusPopoutOrMainWindow")((target) =>
      popoutController.focusWindow(
        target,
        revealMain,
        Effect.map(electronWindow.main, Option.getOrNull),
      ),
    ),
    revealChildWindow: Effect.fn("DesktopWindow.revealChildWindow")(function* (frameName) {
      const revealed = yield* popoutController.revealChildWindow(frameName, electronWindow.reveal);
      cachedDesktopSettings = yield* desktopSettings.get;
      return revealed;
    }),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action, options) {
      yield* Effect.annotateCurrentSpan({ action });
      const focusedChild = action === "paste-as-text" ? yield* getFocusedTrackedChild : null;
      const resolvedOptions =
        focusedChild !== null ? { ...options, reveal: options?.reveal ?? false } : options;
      yield* dispatchRendererEvent(MENU_ACTION_CHANNEL, action, resolvedOptions);
    }),
    dispatchSnapShotEvent: Effect.fn("desktop.window.dispatchSnapShotEvent")(function* (event) {
      yield* Effect.annotateCurrentSpan({
        event: event.type,
        captureId: "id" in event ? (event.id ?? null) : null,
      });
      yield* dispatchRendererEvent(SNAP_SHOT_EVENT_CHANNEL, event, {
        reveal: event.type === "started",
      });
    }),
    zoomMain: Effect.fn("desktop.window.zoomMain")(function* (direction) {
      yield* Effect.annotateCurrentSpan({ direction });
      const focusedChild = yield* getFocusedTrackedChild;
      if (focusedChild !== null) {
        yield* zoomWindow(focusedChild, direction, false);
        return;
      }
      const window = yield* electronWindow.main;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      yield* zoomWindow(window.value, direction, true);
    }),
    runMainContentsCommand: Effect.fn("desktop.window.runMainContentsCommand")(function* (command) {
      yield* Effect.annotateCurrentSpan({ command });
      const focusedChild = yield* getFocusedTrackedChild;
      if (focusedChild !== null) {
        // Portal-backed child windows cannot safely reload themselves or main.
        if (command === "toggleDevTools") focusedChild.webContents.toggleDevTools();
        return;
      }
      // A focused OAuth popup must not receive the app's Reload command.
      const window = yield* electronWindow.main;
      if (Option.isNone(window) || window.value.isDestroyed()) return;
      const webContents = window.value.webContents;
      if (command === "reload") webContents.reload();
      else if (command === "forceReload") webContents.reloadIgnoringCache();
      else webContents.toggleDevTools();
    }),
    syncAppearance: Effect.gen(function* () {
      const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      latestDarkColors = shouldUseDarkColors;
      yield* electronWindow.syncAllAppearance((window, { titleBarOverlay }) =>
        syncWindowAppearance(window, titleBarOverlay, shouldUseDarkColors, environment.platform),
      );
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
