import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  ClientSettingsSchema,
  type ClientSettings,
  type DatabaseMigrationProgress,
  type DesktopEnvironmentBootstrap,
  type DesktopSnapShotEvent,
  DEFAULT_CLIENT_SETTINGS,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import {
  hasSavedConnectionCatalogFilesAsync,
  readBootPrimaryShellSeedJsonAsync,
} from "../app/DesktopBootPrimaryShellSeed.ts";
import * as DesktopClerk from "../app/DesktopClerk.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "../app/DesktopLegacyLocalStorage.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopOrigin, getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  LOCAL_ENVIRONMENT_TOPOLOGY_CHANGED_CHANNEL,
  MENU_ACTION_CHANNEL,
  QUIT_SHORTCUT_CHANNEL,
  SNAP_SHOT_EVENT_CHANNEL,
  TRACKPAD_SCROLL_BEGIN_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import {
  PASSKEY_BRIDGE_ARGUMENT,
  PRIMARY_PASTE_DISABLED_ARGUMENT,
} from "../preview/GuestProtocol.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import { makeAltMenuTap } from "./AltMenuTap.ts";
import { makeQuitShortcutHandler } from "./QuitHold.ts";
import { copyContextMenuImage } from "./ContextMenuImage.ts";
import { installMainWindowRemoteRequestHeaderPolicy } from "./RemoteRequestHeaders.ts";
import { resolveSpellCheckerLanguages } from "./SpellCheckerLanguages.ts";
import { holdBackgroundThrottlingOff } from "./backgroundThrottling.ts";

const WINDOWS_TITLEBAR_HEIGHT = 40;
const MAX_PRELOAD_CLIENT_SETTINGS_BYTES = 4_096;
const encodeClientSettingsJson = Schema.encodeEffect(Schema.fromJsonString(ClientSettingsSchema));
const SPELL_CHECKER_SETUP_DELAY = Duration.seconds(6);
let preloadBootSequence = 0;

function toWebSocketBaseUrl(httpBaseUrl: URL): string {
  const url = new URL(httpBaseUrl.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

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
const MAIN_WINDOW_BOUNDS_BOOT_PERSIST_DEBOUNCE_MS = 2_000;
const MAIN_WINDOW_BOUNDS_BOOT_GRACE_WINDOW_MS = 2_500;
const MAIN_WINDOW_REVEAL_FALLBACK_PROD_MS = 1_500;
const MAIN_WINDOW_REVEAL_FALLBACK_DEV_MS = 4_000;
const MAIN_WINDOW_REVEAL_FALLBACK_MIGRATION_MS = 400;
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
    readonly revealFromRenderer?: (webContentsId: number) => Effect.Effect<void>;
    readonly takePreloadBoot?: Effect.Effect<unknown>;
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
    /** Lets the app's next `window.open("about:blank", name)` become a thread pop-out window. */
    readonly allowThreadPopout: (name: string) => Effect.Effect<void>;
    readonly revealThreadPopout: (name: string) => Effect.Effect<void>;
    readonly runMainContentsCommand: (command: MainWindowContentsCommand) => Effect.Effect<void>;
    readonly syncAppearance: Effect.Effect<void>;
    readonly notifyLocalEnvironmentTopologyChanged?: Effect.Effect<void>;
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

type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

// A window snapped to a display edge can be reported 1px past that edge.
const SAVED_BOUNDS_EDGE_TOLERANCE_PX = 1;

function windowFitsWithinDisplay(
  windowBounds: DesktopAppSettings.DesktopWindowBounds,
  displayBounds: DisplayBounds,
): boolean {
  const tolerance = SAVED_BOUNDS_EDGE_TOLERANCE_PX;
  return (
    windowBounds.x >= displayBounds.x - tolerance &&
    windowBounds.y >= displayBounds.y - tolerance &&
    windowBounds.x + windowBounds.width <= displayBounds.x + displayBounds.width + tolerance &&
    windowBounds.y + windowBounds.height <= displayBounds.y + displayBounds.height + tolerance
  );
}

function overlapArea(left: DisplayBounds, right: DisplayBounds): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function displayMatching(
  bounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds | undefined {
  let match: DisplayBounds | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
}

// Normal bounds of a maximized window can sit on, or straddle into, another display than the window.
function normalBoundsOnWindowDisplay(
  normalBounds: DisplayBounds,
  windowBounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds {
  const target = displayMatching(windowBounds, displays);
  if (target === undefined || windowFitsWithinDisplay(normalBounds, target)) {
    return normalBounds;
  }
  const source = displayMatching(normalBounds, displays) ?? target;
  const width = Math.min(normalBounds.width, target.width);
  const height = Math.min(normalBounds.height, target.height);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return {
    x: clamp(target.x + normalBounds.x - source.x, target.x, target.x + target.width - width),
    y: clamp(target.y + normalBounds.y - source.y, target.y, target.y + target.height - height),
    width,
    height,
  };
}

function readDisplayBoundsOrEmpty(): readonly DisplayBounds[] {
  try {
    return Electron.screen.getAllDisplays().map((display) => display.bounds);
  } catch {
    return [];
  }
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

type MainWindowRevealState =
  | {
      readonly _tag: "Pending";
      readonly windowPainted: boolean;
      readonly rendererUiReady: boolean;
      readonly fallbackArmed: boolean;
    }
  | {
      readonly _tag: "Revealed";
      readonly reason: "gates-ready" | "fallback-timeout" | "load-failure" | "render-process-gone";
    }
  | { readonly _tag: "Closed" };

type MainWindowRevealEvent =
  | { readonly _tag: "NavigationStarted" }
  | { readonly _tag: "WindowPainted" }
  | { readonly _tag: "DocumentLoaded" }
  | { readonly _tag: "RendererUiReady" }
  | { readonly _tag: "FallbackTimeout" }
  | { readonly _tag: "NonRetryableLoadFailure" }
  | { readonly _tag: "RenderProcessGone" }
  | { readonly _tag: "WindowClosed" };

type MainWindowRevealAction = "none" | "arm-fallback" | "reveal" | "close";

function transitionMainWindowReveal(
  state: MainWindowRevealState,
  event: MainWindowRevealEvent,
  platform: NodeJS.Platform,
): {
  readonly state: MainWindowRevealState;
  readonly action: MainWindowRevealAction;
} {
  if (state._tag !== "Pending") {
    return { state, action: "none" };
  }
  switch (event._tag) {
    case "WindowClosed":
      return { state: { _tag: "Closed" }, action: "close" };
    case "FallbackTimeout":
      return { state: { _tag: "Revealed", reason: "fallback-timeout" }, action: "reveal" };
    case "NonRetryableLoadFailure":
      return { state: { _tag: "Revealed", reason: "load-failure" }, action: "reveal" };
    case "RenderProcessGone":
      return { state: { _tag: "Revealed", reason: "render-process-gone" }, action: "reveal" };
    case "NavigationStarted": {
      if (state.fallbackArmed) {
        return { state, action: "none" };
      }
      return {
        state: {
          ...state,
          fallbackArmed: true,
        },
        action: "arm-fallback",
      };
    }
    case "WindowPainted":
    case "DocumentLoaded":
    case "RendererUiReady": {
      const windowPainted =
        state.windowPainted ||
        event._tag === "WindowPainted" ||
        (event._tag === "DocumentLoaded" && platform === "linux");
      const rendererUiReady = state.rendererUiReady || event._tag === "RendererUiReady";
      if (rendererUiReady && (windowPainted || platform === "linux")) {
        return { state: { _tag: "Revealed", reason: "gates-ready" }, action: "reveal" };
      }
      const shouldArmFallback = !state.fallbackArmed;
      return {
        state: {
          _tag: "Pending",
          windowPainted,
          rendererUiReady,
          fallbackArmed: true,
        },
        action: shouldArmFallback ? "arm-fallback" : "none",
      };
    }
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const previewManager = yield* PreviewManager.PreviewManager;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const primaryPaste = yield* DesktopPrimaryPaste.DesktopPrimaryPaste;
  const legacyLocalStorage = yield* Effect.serviceOption(
    DesktopLegacyLocalStorage.DesktopLegacyLocalStorage,
  );
  const serverExposure = yield* Effect.serviceOption(DesktopServerExposure.DesktopServerExposure);
  const hostEnvironment = yield* Effect.serviceOption(HostProcess.Environment);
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
  const mainWindowMutex = yield* Semaphore.make(1);
  const pendingMainReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  let pendingPreloadBoot: unknown = null;
  const revealMain = Effect.fn("desktop.window.revealMain")((window: Electron.BrowserWindow) =>
    Effect.suspend(() =>
      pendingMainReveals.has(window) ? Effect.void : electronWindow.reveal(window),
    ),
  );
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;
  let remoteRequestHeaderOwner: Electron.BrowserWindow | null = null;
  // A thread pop-out is an empty window the main renderer draws into, so it shares that page's
  // process and state. One IPC call from the app's top frame buys one window with that name.
  const allowedThreadPopoutNames = new Set<string>();
  const threadPopouts = new Map<string, Electron.BrowserWindow>();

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
  ) {
    const webContents = window.webContents;
    webContents.setZoomLevel(
      direction === "reset" ? 0 : webContents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5),
    );
    if (environment.platform === "darwin") syncMacosWindowButtons(window);
    for (const popout of threadPopouts.values()) {
      popout.webContents.setZoomLevel(webContents.getZoomLevel());
    }
    // App zoom propagates to guests; restore each preview's own zoom.
    yield* previewManager.reapplyZoom();
  });

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (): Effect.fn.Return<
    Option.Option<Electron.BrowserWindow>,
    DesktopWindowError
  > {
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
    const persistedBounds = persistedSettings.mainWindowBounds;
    const displayBoundsResult = yield* Effect.sync(() => {
      try {
        return {
          _tag: "Success" as const,
          displays: Electron.screen.getAllDisplays().map((display) => display.bounds),
        };
      } catch (cause) {
        return { _tag: "Failure" as const, cause };
      }
    });
    const displayBounds =
      displayBoundsResult._tag === "Success"
        ? displayBoundsResult.displays
        : yield* logWindowWarning("failed to read connected displays; using defaults", {
            cause: displayBoundsResult.cause,
          }).pipe(Effect.as<readonly DisplayBounds[]>([]));
    const initialBounds = resolveInitialMainWindowBounds(persistedBounds, displayBounds);
    const restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;
    if (persistedBounds !== null && initialBounds === DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE) {
      yield* logWindowWarning("saved main window bounds could not be restored; using defaults");
    }
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const readOptional = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<Option.Option<A>> =>
      effect.pipe(
        Effect.exit,
        Effect.map((exit) => (Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none())),
      );
    const shouldReadBootSeed =
      !environment.isDevelopment && persistedSettings.localEnvironmentEnabled;
    const [
      iconPathsOption,
      systemLocaleOption,
      preferredSystemLanguagesOption,
      legacyStorageOption,
      clientSettingsReadOption,
      bootPrimaryShellSeedJsonOption,
      hasSavedConnectionCatalog,
    ] = yield* Effect.all(
      [
        environment.platform === "darwin" ? Effect.succeedNone : readOptional(assets.iconPaths),
        readOptional(electronApp.systemLocale),
        readOptional(electronApp.preferredSystemLanguages),
        Option.isSome(legacyLocalStorage) && legacyLocalStorage.value.hasItems !== undefined
          ? readOptional(legacyLocalStorage.value.hasItems)
          : Effect.succeedNone,
        shouldReadBootSeed ? readOptional(clientSettings.get) : Effect.succeedNone,
        shouldReadBootSeed
          ? Effect.promise(() => readBootPrimaryShellSeedJsonAsync(environment.stateDir)).pipe(
              Effect.map(Option.fromUndefinedOr),
            )
          : Effect.succeedNone,
        shouldReadBootSeed
          ? Effect.promise(() => hasSavedConnectionCatalogFilesAsync(environment.stateDir))
          : Effect.succeed(true),
      ],
      { concurrency: "unbounded" },
    );
    const iconOption = Option.match(iconPathsOption, {
      onNone: () => ({}),
      onSome: (iconPaths) => getIconOption(iconPaths, environment.platform),
    });
    const preferredSystemLanguages = Option.getOrUndefined(preferredSystemLanguagesOption);
    let hasInitialClientSettings = false;
    let initialClientSettings: ClientSettings | null = null;
    if (Option.isSome(clientSettingsReadOption)) {
      if (Option.isNone(clientSettingsReadOption.value)) {
        hasInitialClientSettings = true;
        initialClientSettings = null;
      } else {
        const encodedSettings = yield* encodeClientSettingsJson(
          clientSettingsReadOption.value.value,
        ).pipe(Effect.option);
        if (
          Option.isSome(encodedSettings) &&
          Buffer.byteLength(encodedSettings.value, "utf8") <= MAX_PRELOAD_CLIENT_SETTINGS_BYTES
        ) {
          hasInitialClientSettings = true;
          initialClientSettings = clientSettingsReadOption.value.value;
        }
      }
    }
    let localEnvironmentBootstraps: readonly DesktopEnvironmentBootstrap[] | undefined;
    if (
      persistedSettings.localEnvironmentEnabled &&
      !persistedSettings.wslBackendEnabled &&
      !persistedSettings.wslOnly &&
      Option.isSome(serverExposure)
    ) {
      const backendConfig = yield* serverExposure.value.backendConfig;
      if (backendConfig.port > 0) {
        localEnvironmentBootstraps = [
          {
            id: PRIMARY_LOCAL_ENVIRONMENT_ID,
            label: environment.platform === "win32" ? "Windows" : "Local environment",
            runningDistro: null,
            httpBaseUrl: backendConfig.httpBaseUrl.href,
            wsBaseUrl: toWebSocketBaseUrl(backendConfig.httpBaseUrl),
          },
        ];
      }
    }
    const relayTelemetryEnabled =
      Option.isSome(hostEnvironment) && !isRelayTracingEnabled(hostEnvironment.value)
        ? false
        : undefined;
    const bootId = `${yield* Clock.currentTimeMillis}-${++preloadBootSequence}`;
    const preloadBootPayload = {
      bootId,
      branding: environment.branding,
      primaryPasteEnabled: primaryPaste.enabled,
      localEnvironmentEnabled: persistedSettings.localEnvironmentEnabled,
      windowFullscreen: false,
      ...(relayTelemetryEnabled !== undefined ? { relayTelemetryEnabled } : {}),
      ...(localEnvironmentBootstraps !== undefined ? { localEnvironmentBootstraps } : {}),
      ...(shouldReadBootSeed && !hasSavedConnectionCatalog
        ? { initialConnectionCatalogNull: true }
        : {}),
      ...(hasInitialClientSettings ? { initialClientSettings } : {}),
      ...(Option.isSome(legacyStorageOption)
        ? { hasLegacyLocalStorage: legacyStorageOption.value }
        : {}),
      ...(Option.isSome(systemLocaleOption) ? { systemLocale: systemLocaleOption.value } : {}),
      ...(preferredSystemLanguages !== undefined ? { preferredSystemLanguages } : {}),
      ...(Option.isSome(bootPrimaryShellSeedJsonOption)
        ? { bootPrimaryShellSeedJson: bootPrimaryShellSeedJsonOption.value }
        : {}),
    };
    pendingPreloadBoot = preloadBootPayload;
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
        // Hidden-renderer throttling stalls first paint; released after first reveal via holdBackgroundThrottlingOff.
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
      pendingPreloadBoot = null;
      yield* electronWindow.destroyAll;
      return Option.none();
    }
    holdBackgroundThrottlingOff(window.webContents, "initial-reveal", true);

    // Active custom frontends (local dir or dev server) may not emit the built-in reveal IPC; reveal on ready-to-show.
    const isCustomFrontendActive =
      desktopState.customFrontendActive !== undefined
        ? yield* Ref.get(desktopState.customFrontendActive)
        : false;
    let revealState: MainWindowRevealState = {
      _tag: "Pending",
      windowPainted: false,
      rendererUiReady: isCustomFrontendActive,
      fallbackArmed: false,
    };
    let revealFallbackFiber: Fiber.Fiber<void, never> | undefined;
    const clearRevealFallback = Effect.gen(function* () {
      if (revealFallbackFiber === undefined) {
        return;
      }
      const fiber = revealFallbackFiber;
      revealFallbackFiber = undefined;
      yield* Fiber.interrupt(fiber);
    });
    const performFirstReveal = Effect.gen(function* () {
      yield* clearRevealFallback;
      pendingMainReveals.delete(window);
      if (window.isDestroyed() || (yield* Ref.get(desktopState.quitting))) {
        return;
      }
      holdBackgroundThrottlingOff(window.webContents, "initial-reveal", false);
      if (environment.platform === "darwin") {
        syncMacosWindowButtons(window);
      }
      if (persistedSettings.mainWindowMaximized) {
        window.maximize();
      }
      yield* electronWindow.reveal(window);
      yield* dismissConnectingSplash;
    });
    const runRevealTimeout = Effect.gen(function* () {
      revealFallbackFiber = undefined;
      const transition = transitionMainWindowReveal(
        revealState,
        { _tag: "FallbackTimeout" },
        environment.platform,
      );
      revealState = transition.state;
      if (transition.action === "reveal") {
        yield* performFirstReveal;
      }
    });
    const dispatchRevealEvent = Effect.fnUntraced(function* (event: MainWindowRevealEvent) {
      const transition = transitionMainWindowReveal(revealState, event, environment.platform);
      revealState = transition.state;
      if (transition.action === "close") {
        yield* clearRevealFallback;
        pendingMainReveals.delete(window);
        return;
      }
      if (transition.action === "arm-fallback") {
        const migrationProgress = yield* Ref.get(desktopState.databaseMigrationProgress);
        const delayMs =
          migrationProgress !== null
            ? MAIN_WINDOW_REVEAL_FALLBACK_MIGRATION_MS
            : environment.isDevelopment
              ? MAIN_WINDOW_REVEAL_FALLBACK_DEV_MS
              : MAIN_WINDOW_REVEAL_FALLBACK_PROD_MS;
        if (revealState._tag === "Pending") {
          revealFallbackFiber = yield* Effect.forkDetach(
            Effect.sleep(delayMs).pipe(Effect.andThen(runRevealTimeout)),
          );
        }
        return;
      }
      if (transition.action === "reveal") {
        yield* performFirstReveal;
      }
    });
    pendingMainReveals.set(window, dispatchRevealEvent({ _tag: "RendererUiReady" }));
    window.once("ready-to-show", () => {
      void runPromise(dispatchRevealEvent({ _tag: "WindowPainted" }));
    });

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void, never> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) {
        return;
      }
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (window.isDestroyed()) {
        return;
      }
      void window.loadURL(applicationUrl).catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) {
        return undefined;
      }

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
      void runPromise(dispatchRevealEvent({ _tag: "DocumentLoaded" }));
    });
    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        const isRetryableDevLoad =
          environment.isDevelopment &&
          isRetryableDevelopmentRendererLoadFailure({
            applicationUrl,
            errorCode,
            isMainFrame,
            validatedUrl: validatedURL,
          });
        const retryInMs = isRetryableDevLoad ? scheduleDevelopmentLoadRetry() : undefined;
        if (!isRetryableDevLoad && errorCode !== -3) {
          void runPromise(dispatchRevealEvent({ _tag: "NonRetryableLoadFailure" }));
        }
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
    // A pop-out is empty once the page that draws it reloads, crashes or closes.
    const closeThreadPopouts = () => {
      for (const popout of threadPopouts.values()) popout.destroy();
    };
    window.webContents.on("render-process-gone", (_event, details) => {
      closeThreadPopouts();
      void runPromise(dispatchRevealEvent({ _tag: "RenderProcessGone" }));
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

    // Attach navigation, popup, permission, webview sandbox, and remote header policies
    // synchronously before starting document load so no early request or navigation can race them.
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

    // Popups from every frame in this window arrive here without a caller, so only web links
    // pass. The app opens editors and other applications over IPC.
    const openWebLink = ({ url }: { readonly url: string }) => {
      if (Option.isSome(ElectronShell.parseWebExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" } as const;
    };
    window.webContents.setWindowOpenHandler((details) => {
      if (details.url !== "about:blank" || !allowedThreadPopoutNames.delete(details.frameName)) {
        return openWebLink(details);
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 820,
          height: 740,
          minWidth: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.width,
          minHeight: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.height,
          autoHideMenuBar: true,
          backgroundColor: window.getBackgroundColor(),
          ...iconOption,
        },
      };
    });
    // Chromium asks this before handing a navigation to an OS protocol handler, and grants it
    // when nothing answers. External links are opened through ElectronShell only.
    window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(permission !== "openExternal"),
    );
    let spellCheckerFiber: Fiber.Fiber<void, never> | undefined;
    const clearSpellCheckerSetup = () => {
      if (spellCheckerFiber === undefined) return;
      const fiber = spellCheckerFiber;
      spellCheckerFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };
    // macOS's native checker follows the system languages; elsewhere wait until window focus
    // plus an idle delay so Hunspell dictionary loading never competes with boot or idle RAM.
    if (environment.platform !== "darwin") {
      let spellCheckerScheduled = false;
      const scheduleSpellCheckerSetup = () => {
        if (spellCheckerScheduled || window.isDestroyed()) return;
        spellCheckerScheduled = true;
        spellCheckerFiber = runFork(
          Effect.sleep(SPELL_CHECKER_SETUP_DELAY).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                spellCheckerFiber = undefined;
                if (window.isDestroyed() || (yield* Ref.get(desktopState.quitting))) return;
                const session = window.webContents.session;
                const languages =
                  preferredSystemLanguages ?? (yield* electronApp.preferredSystemLanguages);
                const spellCheckerLanguages = resolveSpellCheckerLanguages(
                  session.getSpellCheckerLanguages(),
                  languages,
                  session.availableSpellCheckerLanguages,
                );
                if (spellCheckerLanguages) session.setSpellCheckerLanguages(spellCheckerLanguages);
              }),
            ),
            Effect.ignoreCause,
          ),
        );
      };
      if (typeof window.isFocused === "function" && window.isFocused()) {
        scheduleSpellCheckerSetup();
      } else {
        window.once("focus", scheduleSpellCheckerSetup);
      }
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

    remoteRequestHeaderOwner = window;
    const detachRemoteRequestHeaders = installMainWindowRemoteRequestHeaderPolicy(
      window.webContents.session,
      {
        desktopOrigin: getDesktopOrigin(environment.isDevelopment),
        mainWebContentsId: window.webContents.id,
        clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
        devServerOrigin: Option.getOrUndefined(
          Option.map(environment.devServerUrl, (url) => url.origin),
        ),
        isDevelopment: environment.isDevelopment,
      },
    );

    yield* rendererHistory.register(window.webContents, { surface: "main" });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }
    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    // Defer initial WM resize/move writes past packaged startup so settings disk I/O never competes with boot.
    const bootBoundsGraceUntilMs = environment.isPackaged
      ? (yield* Clock.currentTimeMillis) + MAIN_WINDOW_BOUNDS_BOOT_GRACE_WINDOW_MS
      : 0;
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    let restoredMaximizedNormalBounds: DesktopAppSettings.DesktopWindowBounds | null =
      restoredPersistedBounds && persistedSettings.mainWindowMaximized ? persistedBounds : null;
    let lastPersistableState: {
      readonly bounds: DesktopAppSettings.DesktopWindowBounds;
      readonly isMaximized: boolean;
    } | null =
      restoredMaximizedNormalBounds !== null
        ? { bounds: restoredMaximizedNormalBounds, isMaximized: true }
        : null;
    const readPersistableState = () => {
      if (window.isDestroyed()) {
        return null;
      }
      // Minimized windows report stale state on some platforms (macOS: not maximized, the
      // pre-move normal frame; Windows: -32000), so they keep the state seen before minimizing.
      if (window.isMinimized()) {
        return lastPersistableState;
      }
      const currentBounds = window.getBounds();
      const isMaximized = window.isMaximized();
      if (!isMaximized && !window.isFullScreen()) {
        restoredMaximizedNormalBounds = null;
      }
      const bounds =
        window.isFullScreen() || isMaximized
          ? (() => {
              const rawNormalBounds = window.getNormalBounds();
              const normalBounds =
                restoredMaximizedNormalBounds !== null &&
                windowBoundsEqual(rawNormalBounds, currentBounds)
                  ? restoredMaximizedNormalBounds
                  : rawNormalBounds;
              return normalBoundsOnWindowDisplay(
                normalBounds,
                currentBounds,
                readDisplayBoundsOrEmpty(),
              );
            })()
          : currentBounds;
      const persistableBounds = DesktopAppSettings.normalizeMainWindowBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
      lastPersistableState =
        persistableBounds === null ? null : { bounds: persistableBounds, isMaximized };
      return lastPersistableState;
    };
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
      ) {
        return;
      }
      boundsPersistenceEnabled = true;
      if (boundsPersistFiber !== undefined) {
        const fiber = boundsPersistFiber;
        boundsPersistFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      }
      boundsPersistFiber = runFork(
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((nowMs) => {
            const delayMs =
              bootBoundsGraceUntilMs > 0
                ? Math.max(
                    MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS,
                    Math.min(
                      MAIN_WINDOW_BOUNDS_BOOT_PERSIST_DEBOUNCE_MS,
                      bootBoundsGraceUntilMs - nowMs,
                    ),
                  )
                : MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS;
            return Effect.sleep(delayMs);
          }),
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
      if (boundsPersistFiber === undefined) {
        return;
      }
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
      yield* clearRevealFallback;
      pendingMainReveals.delete(window);
      if (remoteRequestHeaderOwner === window) {
        remoteRequestHeaderOwner = null;
        detachRemoteRequestHeaders();
      }
      yield* electronWindow.destroyAll;
      return Option.none();
    }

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
        // Right-clicking a guest may leave native editing roles targeting the host renderer.
        contents.focus();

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
                  try: () => copyContextMenuImage(contents, params),
                  catch: (cause) => new ContextMenuImageCopyError({ cause }),
                }).pipe(Effect.catch(() => logWindowWarning("failed to copy context-menu image"))),
              );
            },
          });
          menuTemplate.push({ type: "separator" });
        }

        menuTemplate.push(
          {
            role: "cut",
            label: m(msg({ context: "Edit menu item" })`Cut`),
            enabled: params.editFlags.canCut,
          },
          {
            role: "copy",
            label: m(msg({ context: "Edit menu item" })`Copy`),
            enabled: params.editFlags.canCopy,
          },
          {
            role: "paste",
            label: m(msg({ context: "Edit menu item" })`Paste`),
            enabled: params.editFlags.canPaste,
          },
          {
            role: "selectAll",
            label: m(msg({ context: "Edit menu item" })`Select All`),
            enabled: params.editFlags.canSelectAll,
          },
        );

        void runPromise(
          electronMenu.popupTemplate({
            window: ownerWindow,
            template: menuTemplate,
            ...(params.frame ? { frame: params.frame } : {}),
            source: Option.some(params.menuSourceType),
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
      notify: (hint) => {
        if (!window.isDestroyed()) {
          window.webContents.send(QUIT_SHORTCUT_CHANNEL, hint);
        }
      },
      // Hold focus until shortcut release so remaining repeats cannot reach the next app.
      concealWindow: () => concealPendingQuitWindow(window),
      quit: () => {
        void runPromise(electronApp.quit);
      },
    });
    window.webContents.on("did-create-window", (popout, { frameName }) => {
      threadPopouts.set(frameName, popout);
      // The app runs in this window's page. A covered or minimized page stops its frames,
      // timers and resize observers, which would freeze every pop-out it draws.
      holdBackgroundThrottlingOff(window.webContents, "thread-popouts", true);
      popout.webContents.setZoomLevel(window.webContents.getZoomLevel());
      popout.webContents.setWindowOpenHandler(openWebLink);
      // A focused pop-out must not let the quit shortcut skip its confirmation.
      popout.webContents.on("before-input-event", quitShortcutHandler);
      // The document must stay the empty one the app draws into.
      popout.webContents.on("will-navigate", (event, url) => {
        event.preventDefault();
        if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
          void runPromise(electronShell.openExternal(url));
        }
      });
      popout.once("closed", () => {
        threadPopouts.delete(frameName);
        if (threadPopouts.size === 0 && !window.isDestroyed()) {
          holdBackgroundThrottlingOff(window.webContents, "thread-popouts", false);
        }
      });
    });
    // A committed load replaces the page. A link that `will-navigate` cancels does not.
    window.webContents.on("did-navigate", closeThreadPopouts);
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
      // A focused Browser page receives the keys instead of the app page.
      window.webContents.on("did-attach-webview", (_event, contents) => {
        contents.on("before-input-event", (_inputEvent, input) => {
          // Agent input reaches unfocused pages too; only a page holding keyboard focus counts.
          if (window.isDestroyed() || !contents.isFocused() || contents.focusedFrame === null) {
            return;
          }
          altMenuTap.onKey(input);
        });
        contents.on("input-event", (_inputEvent, input) => {
          if (input.type === "mouseDown" || input.type === "mouseWheel") altMenuTap.disarm();
        });
      });
    }
    window.webContents.on("before-input-event", (event, input) => {
      quitShortcutHandler(event, input);
      if (window.isDestroyed()) return;
      altMenuTap?.onKey(input);
      // Cmd/Ctrl+W reaches the renderer; DevTools uses the native menu shortcut.
      window.webContents.setIgnoreMenuShortcuts(
        (environment.platform === "darwin" ? input.meta : input.control) &&
          !input.alt &&
          !input.shift &&
          input.key.toLowerCase() === "w",
      );
      // A held Cmd/Ctrl+W closes one tab or terminal, not each one behind it.
      if (input.type !== "keyDown" || !input.isAutoRepeat) return;
      const modifier = environment.platform === "darwin" ? input.meta : input.control;
      if (modifier && !input.alt && !input.shift && input.key.toLowerCase() === "w") {
        event.preventDefault();
      }
    });
    window.webContents.on("input-event", (_event, input) => {
      if (window.isDestroyed()) return;
      if (input.type === "mouseDown" || input.type === "mouseWheel") altMenuTap?.disarm();
      if (input.type === "gestureScrollBegin") {
        window.webContents.send(TRACKPAD_SCROLL_BEGIN_CHANNEL);
      } else if (input.type === "gestureScrollEnd") {
        window.webContents.send(TRACKPAD_SCROLL_END_CHANNEL);
      }
    });
    // Ctrl+wheel bypasses menus; guest contents emit their own zoom-changed event.
    window.webContents.on("zoom-changed", (_event, direction) => {
      if (window.isDestroyed()) return;
      runFork(zoomWindow(window, direction));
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
    window.on("unmaximize", () => {
      restoredMaximizedNormalBounds = null;
      scheduleBoundsPersist();
    });
    window.on("close", () => {
      runFork(flushBoundsPersist);
    });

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

    if (environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    window.on("closed", () => {
      pendingPreloadBoot = null;
      closeThreadPopouts();
      void runPromise(dispatchRevealEvent({ _tag: "WindowClosed" }));
      if (!backendHasStarted) mainClosedDuringStartup = true;
      clearDevelopmentLoadRetry();
      clearBoundsPersist();
      clearSpellCheckerSetup();
      if (remoteRequestHeaderOwner === window) {
        remoteRequestHeaderOwner = null;
        detachRemoteRequestHeaders();
      }
      void runPromise(electronWindow.clearMain(Option.some(window)));
    });

    // Register main window and start loading after all window/popout/webview/closed listeners are attached.
    yield* electronWindow.setMain(window);
    yield* dispatchRevealEvent({ _tag: "NavigationStarted" });
    loadApplication();

    return Option.some(window);
  });

  const awaitRendererSurfaceReady = Effect.gen(function* () {
    if (desktopState.rendererSurfaceReady === undefined) return;
    const ready = yield* Ref.get(desktopState.rendererSurfaceReady);
    if (ready !== null) {
      yield* Deferred.await(ready);
    }
  });

  const createMain = Effect.gen(function* () {
    yield* awaitRendererSurfaceReady;
    if (yield* Ref.get(desktopState.quitting)) return Option.none<Electron.BrowserWindow>();
    const window = yield* createWindow();
    if (Option.isSome(window)) {
      mainClosedDuringStartup = false;
      yield* logWindowInfo("main window created");
    }
    return window;
  }).pipe(Effect.withSpan("desktop.window.createMain"));

  const ensureMain = Effect.gen(function* () {
    yield* awaitRendererSurfaceReady;
    return yield* mainWindowMutex.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Ref.get(desktopState.quitting)) return Option.none<Electron.BrowserWindow>();
        const existingWindow = yield* electronWindow.main;
        if (Option.isSome(existingWindow)) {
          return existingWindow;
        }
        return yield* createMain;
      }),
    );
  }).pipe(Effect.withSpan("desktop.window.ensureMain"));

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
      if (!targetWindow.isDestroyed()) targetWindow.webContents.send(channel, payload);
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

  return DesktopWindow.of({
    createMain: createMain.pipe(Effect.flatMap(requireWindow)),
    ensureMain: ensureMain.pipe(Effect.flatMap(requireWindow)),
    revealOrCreateMain,
    notifyLocalEnvironmentTopologyChanged: dispatchRendererEvent(
      LOCAL_ENVIRONMENT_TOPOLOGY_CHANGED_CHANNEL,
      undefined,
      { reveal: false },
    ).pipe(Effect.ignoreCause),
    revealFromRenderer: Effect.fn("desktop.window.revealFromRenderer")(function* (webContentsId) {
      if (yield* Ref.get(desktopState.quitting)) return;
      const window = yield* electronWindow.main;
      if (
        Option.isNone(window) ||
        window.value.isDestroyed() ||
        window.value.webContents.id !== webContentsId
      ) {
        return;
      }
      const pending = pendingMainReveals.get(window.value);
      if (pending !== undefined) {
        yield* pending;
      } else {
        yield* electronWindow.reveal(window.value);
      }
    }),
    takePreloadBoot: Effect.sync(() => {
      const payload = pendingPreloadBoot;
      pendingPreloadBoot = null;
      return payload;
    }),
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
    flushMainWindowBounds: Effect.suspend(() => flushMainWindowBounds).pipe(
      Effect.withSpan("desktop.window.flushMainWindowBounds"),
    ),
    dispatchMenuAction: Effect.fn("desktop.window.dispatchMenuAction")(function* (action, options) {
      yield* Effect.annotateCurrentSpan({ action });
      yield* dispatchRendererEvent(MENU_ACTION_CHANNEL, action, options);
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
      const window = yield* electronWindow.main;
      if (Option.isNone(window) || window.value.isDestroyed()) {
        return;
      }
      yield* zoomWindow(window.value, direction);
    }),
    allowThreadPopout: Effect.fn("desktop.window.allowThreadPopout")(function* (name) {
      yield* Effect.sync(() => {
        allowedThreadPopoutNames.add(name);
      });
    }),
    revealThreadPopout: Effect.fn("desktop.window.revealThreadPopout")(function* (name) {
      const popout = threadPopouts.get(name);
      if (popout && !popout.isDestroyed()) yield* electronWindow.reveal(popout);
    }),
    runMainContentsCommand: Effect.fn("desktop.window.runMainContentsCommand")(function* (command) {
      yield* Effect.annotateCurrentSpan({ command });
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
      yield* electronWindow.syncAllAppearance((window, { titleBarOverlay }) =>
        syncWindowAppearance(window, titleBarOverlay, shouldUseDarkColors, environment.platform),
      );
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
