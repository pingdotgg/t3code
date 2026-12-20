import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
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
  type BotShortcutTarget,
  type DatabaseMigrationProgress,
  type DesktopSnapShotEvent,
  type FloatingBotContentSize,
  type FloatingBotGesture,
  type FloatingBotGlassFrame,
  type FloatingBotNativeGlassKind,
  DEFAULT_CLIENT_SETTINGS,
  FLOATING_BOT_DEFAULT_CONTENT_SIZE,
  FloatingBotGesture as FloatingBotGestureSchema,
} from "@t3tools/contracts";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopClerk from "../app/DesktopClerk.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { getDesktopOrigin, getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  BOT_SHORTCUT_CHANNEL,
  FLOATING_BOT_COMPOSER_ONLY_CHANNEL,
  FLOATING_BOT_HEADROOM_CHANNEL,
  FLOATING_BOT_STASH_CHANNEL,
  MENU_ACTION_CHANNEL,
  QUIT_SHORTCUT_CHANNEL,
  SET_FLOATING_BOT_FRAME_CHANNEL,
  SET_FLOATING_BOT_GESTURE_CHANNEL,
  SET_FLOATING_BOT_IGNORE_MOUSE_CHANNEL,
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
import {
  attachFloatingBotNativeGlass,
  computeFloatingBotDraggedPosition,
  computeFloatingBotEdgeResizedBounds,
  computeFloatingBotPanelBounds,
  computeFloatingBotReleaseVelocity,
  computeFloatingBotResizedBounds,
  DEFAULT_FLOATING_BOT_ACCELERATOR,
  floatingBotBoxForHeadroom,
  floatingBotBoxWithMinimumHeight,
  floatingBotCollapsedRestoreBox,
  floatingBotContentSize,
  floatingBotFitHeadroom,
  floatingBotFrameFitsWindow,
  floatingBotGestureResizesHeight,
  floatingBotGestureStartBox,
  floatingBotPanelSize,
  floatingBotPlacementArea,
  floatingBotThrowBoxAt,
  isCursorOnScreenEdge,
  isPointInsideFloatingBotFrame,
  isPointOverFloatingBotMargin,
  parseFloatingBotGlassFrame,
  planFloatingBotThrow,
  recoverFloatingBotBoundsForDisplays,
  type FloatingBotCursorSample,
  type FloatingBotNativeGlass,
  type FloatingBotPoint,
  type FloatingBotRect,
  type FloatingBotThrow,
} from "./FloatingBotGlass.ts";

const WINDOWS_TITLEBAR_HEIGHT = 40;
// A moved floating bot window shows again this long after the page drew its new geometry, so the
// frame has reached the screen; and at the latest after FLOATING_BOT_MASK_TIMEOUT.
const FLOATING_BOT_REVEAL_DELAY = "17 millis";
const FLOATING_BOT_MASK_TIMEOUT = "300 millis";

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
// Wide enough for the right panel to sit beside the chat instead of opening as a sheet.
const THREAD_POPOUT_SIZE = { width: 1080, height: 800 } as const;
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
    /** Lets the app's next `window.open("about:blank", name)` become a thread pop-out window. */
    readonly allowThreadPopout: (name: string) => Effect.Effect<void>;
    readonly revealThreadPopout: (name: string) => Effect.Effect<void>;
    /** The open thread pop-out window that was admitted under `name`. */
    readonly threadPopout: (name: string) => Effect.Effect<Option.Option<Electron.BrowserWindow>>;
    readonly allowFloatingBot: (name: string) => Effect.Effect<void>;
    readonly showFloatingBot: Effect.Effect<FloatingBotNativeGlassKind>;
    readonly hideFloatingBot: Effect.Effect<void>;
    readonly resizeFloatingBot: (size: FloatingBotContentSize) => Effect.Effect<void>;
    readonly floatingBotContentSize: Effect.Effect<Option.Option<FloatingBotContentSize>>;
    readonly setFloatingBotShortcut: (accelerator: string | null) => Effect.Effect<boolean>;
    readonly runMainContentsCommand: (command: MainWindowContentsCommand) => Effect.Effect<void>;
    readonly syncAppearance: Effect.Effect<void>;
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
    ? `Finishing update · step ${progress.current} of ${progress.total}<br><span${progress.long ? "" : ' style="visibility:hidden"'}>This step can take a while.</span>`
    : "Connecting to WSL…";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;height:100%}body{background:${background};color:${label};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.spinner{width:26px;height:26px;border:3px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px;text-align:center;line-height:1.5}@keyframes spin{to{transform:rotate(360deg)}}</style></head><body><div class="spinner"></div><div class="label">${message}</div></body></html>`;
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
  const mainWindowMutex = yield* Semaphore.make(1);
  const pendingMainReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  const revealMain = Effect.fn("desktop.window.revealMain")((window: Electron.BrowserWindow) =>
    Effect.suspend(() => pendingMainReveals.get(window) ?? electronWindow.reveal(window)),
  );
  let flushMainWindowBounds: Effect.Effect<void> = Effect.void;
  let remoteRequestHeaderOwner: Electron.BrowserWindow | null = null;
  // A thread pop-out is an empty window the main renderer draws into, so it shares that page's
  // process and state. One IPC call from the app's top frame buys one window with that name.
  const allowedThreadPopoutNames = new Set<string>();
  const threadPopouts = new Map<string, Electron.BrowserWindow>();
  let allowedFloatingBotName: string | null = null;
  let floatingBotWindow: Electron.BrowserWindow | null = null;
  // The page that draws the panel.
  let floatingBotOwner: Electron.WebContents | null = null;
  // The islands' box with its margin, in screen points; during a top-edge drag the window also
  // reaches `floatingBotHeadroom` above it, and with a negative headroom it shows only the box's
  // bottom (see `placeFloatingBot`).
  let floatingBotBox: FloatingBotRect | null = null;
  let floatingBotHeadroom = 0;
  // The box height, from its bottom, the page last asked the window to show. A thrown panel keeps
  // the whole box, where its stash button lands, until the page asks for that itself.
  let floatingBotFitHeight: number | null = null;
  let floatingBotFitHeldForStash = false;
  let floatingBotComposerOnlyHeight: number | null = null;
  let floatingBotComposerOnly = false;
  // Ignores stale pre-ack frames right after a height drag ends in or out of composer-only.
  let pendingFloatingBotComposerOnly: boolean | null = null;
  // While a moved window waits, transparent, for the page to draw it: the headrooms it has had.
  let floatingBotMaskHeadrooms: Set<number> | null = null;
  let floatingBotMaskGeneration = 0;
  let floatingBotGlass: FloatingBotNativeGlass | null = null;
  let floatingBotGlassReady: Promise<FloatingBotNativeGlass> | null = null;
  const floatingBotOffsetByDisplay = new Map<number, FloatingBotPoint>();
  const floatingBotCollapsedYByDisplay = new Map<number, number>();
  let floatingBotTargetSize: FloatingBotContentSize = FLOATING_BOT_DEFAULT_CONTENT_SIZE;
  let lastFloatingBotFrame: FloatingBotGlassFrame | null = null;
  let floatingBotIgnoreMouse = false;
  let floatingBotVisibilityGeneration = 0;
  let floatingBotGestureFiber: Fiber.Fiber<void, never> | null = null;
  let floatingBotHoverWatchFiber: Fiber.Fiber<void, never> | null = null;
  let floatingBotGesture: {
    readonly kind: FloatingBotGesture;
    readonly startCursor: FloatingBotPoint;
    readonly startBox: FloatingBotRect;
    readonly restoreHeight: number;
    readonly collapsedContentHeight: number | null;
    readonly startedCollapsed: boolean;
    collapsed: boolean;
    moved: boolean;
    last: FloatingBotRect;
    /** The cursor's recent path, for how fast a move was released. */
    readonly samples: FloatingBotCursorSample[];
  } | null = null;
  // A thrown panel flies in the gesture's fiber slot. Interrupting that fiber takes effect later,
  // so a flight's tick checks this to stop at once when a new gesture or a close stops it.
  let floatingBotFlightGeneration = 0;
  const revealFloatingBot = () => {
    if (floatingBotMaskHeadrooms === null) return;
    floatingBotMaskHeadrooms = null;
    if (floatingBotWindow && !floatingBotWindow.isDestroyed()) floatingBotWindow.setOpacity(1);
  };
  // A later top-edge move takes a new generation, so an earlier wait cannot reveal it.
  const revealFloatingBotAfter = (delay: Duration.Input) => {
    const generation = floatingBotMaskGeneration;
    runFork(
      Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (generation === floatingBotMaskGeneration) revealFloatingBot();
          }),
        ),
      ),
    );
  };
  const finishFloatingBotGesture = () => {
    const gesture = floatingBotGesture;
    floatingBotGesture = null;
    const panel = floatingBotWindow;
    const dragged = floatingBotBox;
    if (gesture === null || gesture.kind === "move" || !panel || panel.isDestroyed() || !dragged) {
      return;
    }
    if (!gesture.moved) {
      panel.setResizable(false);
      return;
    }
    const resizesHeight = floatingBotGestureResizesHeight(gesture.kind);
    let box: FloatingBotRect;
    if (gesture.collapsed) {
      box = floatingBotCollapsedRestoreBox(dragged, gesture.restoreHeight);
      floatingBotComposerOnly = true;
      if (gesture.collapsedContentHeight !== null) {
        floatingBotFitHeight = gesture.collapsedContentHeight;
      }
    } else {
      box = floatingBotBoxWithMinimumHeight(dragged);
      if (resizesHeight && (floatingBotComposerOnly || gesture.startedCollapsed)) {
        floatingBotFitHeight = null;
      }
      floatingBotComposerOnly = false;
    }
    // The size the user dragged to is the one the next show and resize start from.
    floatingBotTargetSize = floatingBotContentSize(box);
    // One placement gives back the room the drag took and fits the conversation again.
    const headroom = fitFloatingBotHeadroom(box);
    const display = Electron.screen.getDisplayMatching(panel.getBounds());
    const area = floatingBotPlacementArea(display.workArea);
    const fittedBox = floatingBotBoxForHeadroom(
      box,
      headroom,
      area,
      dragged.y - floatingBotHeadroom,
    );
    if (fittedBox !== dragged || headroom !== floatingBotHeadroom) {
      const landed = placeFloatingBot(panel, fittedBox, headroom);
      rememberFloatingBotOffset(display, landed);
    }
    if (resizesHeight) {
      pendingFloatingBotComposerOnly = gesture.collapsed;
      const owner = floatingBotOwner;
      if (owner && !owner.isDestroyed()) {
        owner.send(FLOATING_BOT_COMPOSER_ONLY_CHANNEL, gesture.collapsed);
      }
    }
    panel.setResizable(false);
  };
  // Off macOS nothing hides the stale frame a moved top edge shows, so only composer-only fits there.
  const fitFloatingBotHeadroom = (box: FloatingBotRect) =>
    environment.platform === "darwin" || floatingBotComposerOnly
      ? floatingBotFitHeadroom(box, floatingBotFitHeight)
      : 0;
  const fitShownFloatingBot = () => {
    const panel = floatingBotWindow;
    const box = floatingBotBox;
    if (!panel || panel.isDestroyed() || !panel.isVisible() || !box) return;
    // A gesture or a throw places the window itself.
    if (floatingBotGestureFiber !== null) return;
    const headroom = fitFloatingBotHeadroom(box);
    if (headroom === floatingBotHeadroom) return;
    const display = Electron.screen.getDisplayMatching(panel.getBounds());
    const area = floatingBotPlacementArea(display.workArea);
    const fittedBox = floatingBotBoxForHeadroom(box, headroom, area, box.y - floatingBotHeadroom);
    const landed = placeFloatingBot(panel, fittedBox, headroom);
    if (fittedBox !== box) rememberFloatingBotOffset(display, landed);
  };
  /**
   * Puts the panel's box at `box`, the window reaching `headroom` above it, and returns where the
   * box landed. Chromium shows a resized window's previous frame pinned to its top-left, so a shown
   * window whose top edge moves stays transparent until the page draws the box where it now is.
   */
  const placeFloatingBot = (
    panel: Electron.BrowserWindow,
    box: FloatingBotRect,
    headroom: number,
  ): FloatingBotRect => {
    const next = { x: box.x, y: box.y - headroom, width: box.width, height: box.height + headroom };
    const current = panel.getBounds();
    if (current.width !== next.width || current.height !== next.height) {
      if (environment.platform === "darwin" && current.y !== next.y && panel.isVisible()) {
        if (floatingBotMaskHeadrooms === null) panel.setOpacity(0);
        floatingBotMaskHeadrooms = new Set();
        floatingBotMaskGeneration += 1;
        revealFloatingBotAfter(FLOATING_BOT_MASK_TIMEOUT);
      }
      const resizable = panel.isResizable();
      if (!resizable) panel.setResizable(true);
      panel.setBounds(next, false);
      if (!resizable) panel.setResizable(false);
    } else if (current.x !== next.x || current.y !== next.y) {
      panel.setPosition(next.x, next.y, false);
    }
    floatingBotMaskHeadrooms?.add(headroom);
    if (headroom !== floatingBotHeadroom) {
      floatingBotHeadroom = headroom;
      const owner = floatingBotOwner;
      if (owner && !owner.isDestroyed()) owner.send(FLOATING_BOT_HEADROOM_CHANNEL, headroom);
    }
    // The window server has the last word on where the window went.
    const placed = panel.getBounds();
    const landed = {
      x: placed.x,
      y: placed.y + headroom,
      width: placed.width,
      height: placed.height - headroom,
    };
    floatingBotBox = landed;
    return landed;
  };
  // An edge drag keeps the window's top, so a moved top edge only moves the box the page draws; a
  // box that grows past that top takes the room up to the area's top at once.
  const draggedFloatingBotHeadroom = (
    from: FloatingBotRect,
    to: FloatingBotRect,
    area: FloatingBotRect,
  ) => {
    if (environment.platform !== "darwin") return 0;
    const windowTop = from.y - floatingBotHeadroom;
    return to.y >= windowTop ? to.y - windowTop : Math.max(0, to.y - area.y);
  };
  const stopFloatingBotGesture = () => {
    floatingBotFlightGeneration += 1;
    if (floatingBotGestureFiber !== null) {
      const fiber = floatingBotGestureFiber;
      floatingBotGestureFiber = null;
      runFork(Fiber.interrupt(fiber));
    }
    finishFloatingBotGesture();
  };
  const stopFloatingBotHoverWatch = () => {
    if (floatingBotHoverWatchFiber !== null) {
      const fiber = floatingBotHoverWatchFiber;
      floatingBotHoverWatchFiber = null;
      runFork(Fiber.interrupt(fiber));
    }
  };
  const startFloatingBotHoverWatch = () => {
    if (floatingBotHoverWatchFiber !== null) return;
    // Un-ignore directly in the main process when the cursor approaches the card or leaves the
    // panel bounds, avoiding a 2-hop async IPC click-drop race on transparent areas.
    let selfFiber: Fiber.Fiber<void, never> | null = null;
    const fiber = runFork(
      Effect.sync(() => {
        const panel = floatingBotWindow;
        if (!panel || panel.isDestroyed() || !floatingBotIgnoreMouse || !panel.isVisible()) {
          return false;
        }
        const cursor = Electron.screen.getCursorScreenPoint();
        const bounds = panel.getBounds();
        const outsidePanel =
          cursor.x < bounds.x ||
          cursor.x > bounds.x + bounds.width ||
          cursor.y < bounds.y ||
          cursor.y > bounds.y + bounds.height;
        const nearCard =
          lastFloatingBotFrame !== null &&
          isPointInsideFloatingBotFrame(cursor, bounds, lastFloatingBotFrame, 16);
        if (outsidePanel || nearCard) {
          floatingBotIgnoreMouse = false;
          panel.setIgnoreMouseEvents(false);
          return false;
        }
        return true;
      }).pipe(
        Effect.repeat({
          while: (keepWatching) => keepWatching,
          schedule: Schedule.spaced("16 millis"),
        }),
        Effect.asVoid,
        Effect.ensuring(
          Effect.sync(() => {
            if (selfFiber !== null && floatingBotHoverWatchFiber === selfFiber) {
              floatingBotHoverWatchFiber = null;
            }
          }),
        ),
      ),
    );
    selfFiber = fiber;
    if (floatingBotIgnoreMouse) floatingBotHoverWatchFiber = fiber;
  };
  const rememberFloatingBotOffset = (display: Electron.Display, bounds: FloatingBotRect) => {
    const area = floatingBotPlacementArea(display.workArea);
    floatingBotOffsetByDisplay.set(display.id, { x: bounds.x - area.x, y: bounds.y - area.y });
  };
  const syncFloatingBotGesture = () => {
    const panel = floatingBotWindow;
    const gesture = floatingBotGesture;
    const box = floatingBotBox;
    if (!panel || panel.isDestroyed() || gesture === null || box === null) return;
    const cursor = Electron.screen.getCursorScreenPoint();
    // A move follows the cursor across displays; a resize stays on the display the panel is on.
    const display =
      gesture.kind === "move"
        ? Electron.screen.getDisplayNearestPoint(cursor)
        : Electron.screen.getDisplayMatching(gesture.startBox);
    const area = floatingBotPlacementArea(display.workArea);
    let next: FloatingBotRect;
    if (gesture.kind === "move") {
      const moveShown = gesture.startedCollapsed && floatingBotHeadroom < 0;
      const position = computeFloatingBotDraggedPosition(
        gesture.startCursor,
        cursor,
        gesture.startBox,
        area,
        Electron.screen.getAllDisplays().map((item) => floatingBotPlacementArea(item.workArea)),
        moveShown ? 0 : floatingBotHeadroom,
      );
      next = moveShown
        ? { ...box, x: position.x, y: position.y + floatingBotHeadroom }
        : { ...gesture.startBox, ...position };
    } else {
      const resized = computeFloatingBotEdgeResizedBounds({
        edge: gesture.kind,
        startCursor: gesture.startCursor,
        currentCursor: cursor,
        startBounds: gesture.startBox,
        area,
        collapsedContentHeight: gesture.collapsedContentHeight,
        startedCollapsed: gesture.startedCollapsed,
        wasCollapsed: gesture.collapsed,
      });
      next = resized.bounds;
      if (resized.collapsed !== gesture.collapsed) {
        gesture.collapsed = resized.collapsed;
        gesture.moved = true;
        const owner = floatingBotOwner;
        if (owner && !owner.isDestroyed()) {
          owner.send(FLOATING_BOT_COMPOSER_ONLY_CHANNEL, resized.collapsed);
        }
      }
    }
    const last = gesture.last;
    let landed = box;
    if (
      next.x !== last.x ||
      next.y !== last.y ||
      next.width !== last.width ||
      next.height !== last.height
    ) {
      gesture.moved = true;
      gesture.last = next;
      // The panel left the place it was expanded at, so there is no top to collapse back to.
      floatingBotCollapsedYByDisplay.clear();
      landed = placeFloatingBot(
        panel,
        next,
        floatingBotGestureResizesHeight(gesture.kind)
          ? draggedFloatingBotHeadroom(box, next, area)
          : floatingBotHeadroom,
      );
    }
    rememberFloatingBotOffset(display, landed);
  };
  const startFloatingBotFlight = (flight: FloatingBotThrow) => {
    const generation = ++floatingBotFlightGeneration;
    floatingBotCollapsedYByDisplay.clear();
    floatingBotFitHeldForStash = true;
    const startedAt = performance.now();
    const reducedMotion = Electron.systemPreferences.getAnimationSettings().prefersReducedMotion;
    let selfFiber: Fiber.Fiber<void, never> | null = null;
    let flying = true;
    const fiber = runFork(
      Effect.sync(() => {
        const panel = floatingBotWindow;
        if (generation !== floatingBotFlightGeneration || !panel || panel.isDestroyed()) {
          return false;
        }
        const elapsed = reducedMotion ? flight.seconds : (performance.now() - startedAt) / 1000;
        // The whole box flies: the stash button lands against the edge of it.
        const landed = placeFloatingBot(panel, floatingBotThrowBoxAt(flight, elapsed), 0);
        if (elapsed < flight.seconds) return true;
        rememberFloatingBotOffset(Electron.screen.getDisplayMatching(landed), landed);
        const owner = floatingBotOwner;
        if (owner && !owner.isDestroyed()) owner.send(FLOATING_BOT_STASH_CHANNEL, flight.stash);
        return false;
      }).pipe(
        Effect.repeat({
          while: (keepFlying) => keepFlying,
          schedule: Schedule.spaced("8 millis"),
        }),
        Effect.asVoid,
        Effect.ensuring(
          Effect.sync(() => {
            flying = false;
            if (selfFiber !== null && floatingBotGestureFiber === selfFiber) {
              floatingBotGestureFiber = null;
            }
          }),
        ),
      ),
    );
    selfFiber = fiber;
    if (flying) floatingBotGestureFiber = fiber;
  };
  // A press ends through the page's pointerup or through the main process seeing the button up,
  // and both land here. Every other stop cancels the gesture and throws nothing.
  const releaseFloatingBotGesture = () => {
    const gesture = floatingBotGesture;
    if (gesture === null) return;
    syncFloatingBotGesture();
    const box = floatingBotBox;
    finishFloatingBotGesture();
    if (gesture.kind !== "move" || box === null) return;
    const cursor = Electron.screen.getCursorScreenPoint();
    const displays = Electron.screen.getAllDisplays();
    const activeArea = floatingBotPlacementArea(
      Electron.screen.getDisplayNearestPoint(cursor).workArea,
    );
    const flight = planFloatingBotThrow({
      box,
      velocity: computeFloatingBotReleaseVelocity(
        gesture.samples,
        performance.now(),
        isCursorOnScreenEdge(
          cursor,
          displays.map((display) => display.bounds),
        ),
      ),
      activeArea,
      allAreas: displays.map((display) => floatingBotPlacementArea(display.workArea)),
    });
    if (flight !== null) startFloatingBotFlight(flight);
  };
  const decodeFloatingBotGesture = Schema.decodeUnknownOption(FloatingBotGestureSchema);
  const floatingBotViewSize = (panel: Electron.BrowserWindow) => {
    const [width = 0, height = 0] = panel.getContentSize();
    return { width, height };
  };
  let registeredFloatingBotAccelerator: string | null = null;
  let floatingBotShortcutConfigured = false;
  let pendingFloatingBotToggle = false;
  // The theme as of the last sync, for the title bar of a pop-out opened after it.
  let shouldUseDarkColors = false;

  const readElectronGlobalShortcut = (): Electron.GlobalShortcut | null => {
    try {
      return Object.prototype.hasOwnProperty.call(Electron, "globalShortcut")
        ? Electron.globalShortcut
        : null;
    } catch {
      return null;
    }
  };
  const readElectronIpcMain = (): Electron.IpcMain | null => {
    try {
      return Object.prototype.hasOwnProperty.call(Electron, "ipcMain") ? Electron.ipcMain : null;
    } catch {
      return null;
    }
  };
  const readElectronApp = (): Electron.App | null => {
    try {
      return Object.prototype.hasOwnProperty.call(Electron, "app") ? Electron.app : null;
    } catch {
      return null;
    }
  };
  const readElectronScreen = (): Electron.Screen | null => {
    try {
      return Object.prototype.hasOwnProperty.call(Electron, "screen") ? Electron.screen : null;
    } catch {
      return null;
    }
  };
  const recoverFloatingBotForDisplays = (displayRemoved: boolean) => {
    const panel = floatingBotWindow;
    const box = floatingBotBox;
    if (!panel || panel.isDestroyed() || !panel.isVisible() || box === null) return;
    if (floatingBotGesture !== null) return;
    let interruptedFlight = false;
    if (floatingBotGestureFiber !== null) {
      if (!displayRemoved) return;
      floatingBotFitHeldForStash = false;
      stopFloatingBotGesture();
      interruptedFlight = true;
    }
    const screen = readElectronScreen();
    if (!screen) return;
    const displays = screen.getAllDisplays();
    if (displays.length === 0) return;
    const nearest = screen.getDisplayMatching(box);
    const nearestArea = floatingBotPlacementArea(nearest.workArea);
    const recovered = interruptedFlight
      ? computeFloatingBotPanelBounds(
          nearestArea,
          { x: box.x - nearestArea.x, y: box.y - nearestArea.y },
          floatingBotContentSize(box),
        )
      : recoverFloatingBotBoundsForDisplays({
          box,
          content: floatingBotContentSize(box),
          nearestArea,
          allAreas: displays.map((item) => floatingBotPlacementArea(item.workArea)),
          headroom: floatingBotHeadroom,
        });
    if (recovered === null) return;
    floatingBotCollapsedYByDisplay.clear();
    rememberFloatingBotOffset(
      nearest,
      placeFloatingBot(panel, recovered, fitFloatingBotHeadroom(recovered)),
    );
  };

  const unregisterFloatingBotShortcut = () => {
    const globalShortcut = readElectronGlobalShortcut();
    if (
      registeredFloatingBotAccelerator !== null &&
      typeof globalShortcut?.unregister === "function"
    ) {
      try {
        globalShortcut.unregister(registeredFloatingBotAccelerator);
      } catch {
        // Ignore teardown races when the app is exiting.
      }
      registeredFloatingBotAccelerator = null;
    }
  };
  readElectronApp()?.once?.("will-quit", unregisterFloatingBotShortcut);

  const registerFloatingBotShortcut = (accelerator: string | null): boolean => {
    unregisterFloatingBotShortcut();
    const trimmed = accelerator?.trim() ?? "";
    if (trimmed === "") return true;
    const globalShortcut = readElectronGlobalShortcut();
    if (typeof globalShortcut?.register !== "function") return false;
    try {
      const registered = globalShortcut.register(trimmed, () => {
        void runFork(
          Effect.gen(function* () {
            const main = yield* electronWindow.main;
            if (Option.isSome(main) && !main.value.isDestroyed()) {
              // The shortcut is global, so it also fires while this app has focus. There it
              // belongs to the main window's bot pane; the floating panel is for other apps.
              const focused = Electron.BrowserWindow.getFocusedWindow();
              // The panel can keep the focus on a Space the user left; the page brings it here
              // instead of closing it.
              const target: BotShortcutTarget =
                focused !== null && focused !== floatingBotWindow
                  ? "pane"
                  : focused !== null && floatingBotGlass?.isOnActiveSpace() === false
                    ? "floating-elsewhere"
                    : "floating";
              main.value.webContents.send(BOT_SHORTCUT_CHANNEL, target);
              return;
            }
            pendingFloatingBotToggle = true;
            yield* ensureMain;
          }),
        );
      });
      if (registered) registeredFloatingBotAccelerator = trimmed;
      return registered;
    } catch {
      return false;
    }
  };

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
      if (environment.platform === "darwin") syncMacosWindowButtons(popout);
    }
    // Chromium propagates host zoom across same-origin popups; keep the fixed HUD panel at 100%.
    if (floatingBotWindow && !floatingBotWindow.isDestroyed()) {
      floatingBotWindow.webContents.setZoomLevel(0);
    }
    // App zoom propagates to guests; restore each preview's own zoom.
    yield* previewManager.reapplyZoom();
  });

  const createWindow = Effect.fn("desktop.window.createWindow")(function* (): Effect.fn.Return<
    Option.Option<Electron.BrowserWindow>,
    DesktopWindowError
  > {
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    yield* previewManager.getBrowserSession();
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths, environment.platform);
    shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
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

    pendingMainReveals.set(window, Effect.void);
    yield* rendererHistory.register(window.webContents, { surface: "main" });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }
    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    let lastPersistableState: {
      readonly bounds: DesktopAppSettings.DesktopWindowBounds;
      readonly isMaximized: boolean;
    } | null = null;
    const readPersistableState = () => {
      if (window.isDestroyed()) {
        return null;
      }
      // Minimized windows report stale state on some platforms (macOS: not maximized, the
      // pre-move normal frame; Windows: -32000), so they keep the state seen before minimizing.
      if (window.isMinimized()) {
        return lastPersistableState;
      }
      const isMaximized = window.isMaximized();
      const bounds =
        window.isFullScreen() || isMaximized
          ? normalBoundsOnWindowDisplay(
              window.getNormalBounds(),
              window.getBounds(),
              readDisplayBoundsOrEmpty(),
            )
          : window.getBounds();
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

    // Popups from every frame in this window arrive here without a caller, so only web links
    // pass. The app opens editors and other applications over IPC.
    const openWebLink = ({ url }: { readonly url: string }) => {
      if (Option.isSome(ElectronShell.parseWebExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" } as const;
    };
    window.webContents.setWindowOpenHandler((details) => {
      if (details.url === "about:blank" && details.frameName === allowedFloatingBotName) {
        allowedFloatingBotName = null;
        const display = Electron.screen.getDisplayNearestPoint(
          Electron.screen.getCursorScreenPoint(),
        );
        const bounds = computeFloatingBotPanelBounds(
          floatingBotPlacementArea(display.workArea),
          floatingBotOffsetByDisplay.get(display.id),
          floatingBotTargetSize,
        );
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            ...bounds,
            show: false,
            frame: false,
            transparent: true,
            hasShadow: false,
            resizable: false,
            // The transparent margin around the islands may hang over the menu bar and the
            // screen edges, which AppKit refuses unless the window may leave the screen.
            enableLargerThanScreen: true,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            backgroundColor: "#00000000",
            ...(environment.platform === "darwin" ? { type: "panel" as const } : {}),
            ...(environment.platform === "win32" ? { backgroundMaterial: "acrylic" as const } : {}),
          },
        };
      }
      if (details.url !== "about:blank" || !allowedThreadPopoutNames.delete(details.frameName)) {
        return openWebLink(details);
      }
      const { workAreaSize } = Electron.screen.getDisplayMatching(window.getBounds());
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: Math.min(THREAD_POPOUT_SIZE.width, workAreaSize.width),
          height: Math.min(THREAD_POPOUT_SIZE.height, workAreaSize.height),
          minWidth: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.width,
          minHeight: DesktopAppSettings.MIN_MAIN_WINDOW_SIZE.height,
          autoHideMenuBar: true,
          backgroundColor: window.getBackgroundColor(),
          ...iconOption,
          // The chat draws its own header, like the main window.
          ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
        },
      };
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
      concealWindow: () => {
        concealPendingQuitWindow(window);
        for (const popout of threadPopouts.values()) {
          concealPendingQuitWindow(popout);
        }
        if (floatingBotWindow && !floatingBotWindow.isDestroyed()) {
          floatingBotMaskHeadrooms = null;
          concealPendingQuitWindow(floatingBotWindow);
        }
      },
      quit: () => {
        void runPromise(electronApp.quit);
      },
    });
    window.webContents.on("did-create-window", (popout, { frameName }) => {
      if (frameName.startsWith("t3-floating-bot:")) {
        stopFloatingBotGesture();
        stopFloatingBotHoverWatch();
        floatingBotIgnoreMouse = false;
        lastFloatingBotFrame = null;
        if (floatingBotWindow && !floatingBotWindow.isDestroyed() && floatingBotWindow !== popout) {
          floatingBotWindow.destroy();
        }
        floatingBotWindow = popout;
        floatingBotOwner = window.webContents;
        floatingBotBox = popout.getBounds();
        floatingBotHeadroom = 0;
        floatingBotFitHeight = null;
        floatingBotFitHeldForStash = false;
        floatingBotComposerOnlyHeight = null;
        floatingBotComposerOnly = false;
        pendingFloatingBotComposerOnly = null;
        floatingBotMaskHeadrooms = null;
        floatingBotGlass?.dispose();
        floatingBotGlass = null;
        floatingBotCollapsedYByDisplay.clear();
        // Fixed HUD panel stays at 100% zoom so CSS geometry matches DIP native glass & hit-testing.
        popout.webContents.setZoomLevel(0);
        void popout.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
        popout.webContents.on("zoom-changed", () => {
          if (!popout.isDestroyed()) popout.webContents.setZoomLevel(0);
        });
        popout.setAlwaysOnTop(true, "floating");
        const glassPromise = attachFloatingBotNativeGlass(popout, environment.platform).then(
          (glass) => {
            if (floatingBotWindow === popout && !popout.isDestroyed()) {
              floatingBotGlass = glass;
              if (lastFloatingBotFrame !== null) {
                glass.updateFrame(lastFloatingBotFrame, floatingBotViewSize(popout));
              }
            } else {
              glass.dispose();
            }
            return glass;
          },
        );
        floatingBotGlassReady = glassPromise;
        popout.on("blur", () => {
          if (
            floatingBotGesture !== null &&
            floatingBotGlass?.isPrimaryMouseButtonDown() !== true
          ) {
            stopFloatingBotGesture();
          }
        });
        popout.webContents.setWindowOpenHandler(openWebLink);
        popout.webContents.on("before-input-event", quitShortcutHandler);
        popout.webContents.on("will-navigate", (event, url) => {
          event.preventDefault();
          if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
            void runPromise(electronShell.openExternal(url));
          }
        });
        popout.once("closed", () => {
          if (floatingBotWindow === popout) {
            stopFloatingBotGesture();
            stopFloatingBotHoverWatch();
            floatingBotIgnoreMouse = false;
            floatingBotCollapsedYByDisplay.clear();
            lastFloatingBotFrame = null;
            floatingBotWindow = null;
            revealFloatingBot();
            floatingBotOwner = null;
            floatingBotBox = null;
            floatingBotHeadroom = 0;
            floatingBotComposerOnlyHeight = null;
            floatingBotComposerOnly = false;
            pendingFloatingBotComposerOnly = null;
            floatingBotGlass?.dispose();
            floatingBotGlass = null;
            floatingBotGlassReady = null;
            if (!window.isDestroyed()) {
              holdBackgroundThrottlingOff(window.webContents, "floating-bot", false);
            }
          }
        });
        return;
      }
      threadPopouts.set(frameName, popout);
      // The app runs in this window's page. A covered or minimized page stops its frames,
      // timers and resize observers, which would freeze every pop-out it draws.
      holdBackgroundThrottlingOff(window.webContents, "thread-popouts", true);
      popout.webContents.setZoomLevel(window.webContents.getZoomLevel());
      if (environment.platform === "darwin") {
        syncMacosWindowButtons(popout);
        // The page that draws the pop-out runs in this window, so it hears the pop-out's state here.
        // A pop-out opened from a full screen window starts full screen without an enter event.
        // The page subscribes in the same task as `window.open`, so this message cannot beat it.
        if (popout.isFullScreen()) {
          window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true, frameName);
        }
        popout.on("enter-full-screen", () => {
          if (!window.isDestroyed()) {
            window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true, frameName);
          }
        });
        popout.on("leave-full-screen", () => {
          syncMacosWindowButtons(popout);
          if (!window.isDestroyed()) {
            window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, false, frameName);
          }
        });
      }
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
    // A pop-out is empty once the page that draws it reloads, crashes or closes.
    const closeThreadPopouts = () => {
      for (const popout of threadPopouts.values()) popout.destroy();
      if (floatingBotWindow && !floatingBotWindow.isDestroyed()) {
        floatingBotWindow.destroy();
      }
    };
    const onFloatingBotFrame = (event: Electron.IpcMainEvent, raw: unknown) => {
      if (event.sender.id !== window.webContents.id) return;
      if (!floatingBotWindow || floatingBotWindow.isDestroyed()) return;
      const frame = parseFloatingBotGlassFrame(raw);
      if (frame === null) return;
      lastFloatingBotFrame = frame;
      const viewSize = floatingBotViewSize(floatingBotWindow);
      if (floatingBotGlass) {
        floatingBotGlass.updateFrame(frame, viewSize);
      }
      if (
        floatingBotMaskHeadrooms !== null &&
        floatingBotFrameFitsWindow(frame, viewSize.height, floatingBotMaskHeadrooms)
      ) {
        revealFloatingBotAfter(FLOATING_BOT_REVEAL_DELAY);
      }
      // A closing panel's empty frames keep the height its next show starts from.
      if (frame.interactiveRect !== null) {
        if (frame.fitHeight === null) floatingBotFitHeldForStash = false;
        floatingBotComposerOnlyHeight = frame.composerOnlyHeight;
        const staleComposerOnly =
          pendingFloatingBotComposerOnly !== null &&
          frame.composerOnly !== pendingFloatingBotComposerOnly;
        if (pendingFloatingBotComposerOnly === frame.composerOnly) {
          pendingFloatingBotComposerOnly = null;
        }
        if (!staleComposerOnly) {
          floatingBotComposerOnly = frame.composerOnly;
          if (!floatingBotFitHeldForStash) {
            floatingBotFitHeight = frame.fitHeight;
            fitShownFloatingBot();
          }
        }
      }
      if (floatingBotIgnoreMouse && floatingBotGestureFiber === null) {
        const cursor = Electron.screen.getCursorScreenPoint();
        if (isPointInsideFloatingBotFrame(cursor, floatingBotWindow.getBounds(), frame, 16)) {
          floatingBotIgnoreMouse = false;
          floatingBotWindow.setIgnoreMouseEvents(false);
          stopFloatingBotHoverWatch();
        }
      }
    };
    const onFloatingBotIgnoreMouse = (event: Electron.IpcMainEvent, ignore: unknown) => {
      if (event.sender.id !== window.webContents.id || typeof ignore !== "boolean") return;
      if (!floatingBotWindow || floatingBotWindow.isDestroyed()) return;
      let nextIgnore = ignore;
      if (nextIgnore && floatingBotGestureFiber !== null) return;
      if (nextIgnore && lastFloatingBotFrame !== null) {
        const cursor = Electron.screen.getCursorScreenPoint();
        if (
          isPointInsideFloatingBotFrame(
            cursor,
            floatingBotWindow.getBounds(),
            lastFloatingBotFrame,
            16,
          )
        ) {
          nextIgnore = false;
        }
      }
      if (nextIgnore === floatingBotIgnoreMouse) return;
      floatingBotIgnoreMouse = nextIgnore;
      if (nextIgnore) {
        floatingBotWindow.setIgnoreMouseEvents(true, { forward: true });
        startFloatingBotHoverWatch();
      } else {
        stopFloatingBotHoverWatch();
        floatingBotWindow.setIgnoreMouseEvents(false);
      }
    };
    const onFloatingBotGesture = (event: Electron.IpcMainEvent, raw: unknown) => {
      if (event.sender.id !== window.webContents.id) return;
      if (raw === null) {
        // The main process may have seen the button up first and thrown the panel already.
        if (floatingBotGesture === null) return;
        // The page also ends a move it cancels, such as on a close, while the button is still down.
        if (floatingBotGlass?.isPrimaryMouseButtonDown() === true) {
          syncFloatingBotGesture();
          stopFloatingBotGesture();
          return;
        }
        const fiber = floatingBotGestureFiber;
        floatingBotGestureFiber = null;
        if (fiber !== null) runFork(Fiber.interrupt(fiber));
        releaseFloatingBotGesture();
        return;
      }
      const kind = decodeFloatingBotGesture(raw);
      const panel = floatingBotWindow;
      const box = floatingBotBox;
      if (Option.isNone(kind) || !panel || panel.isDestroyed() || box === null) return;
      const moveShown = kind.value === "move" && floatingBotComposerOnly && floatingBotHeadroom < 0;
      const startBox = floatingBotGestureStartBox(kind.value, box, floatingBotHeadroom, moveShown);
      // A press that catches a thrown panel in flight leaves no stash to wait for.
      floatingBotFitHeldForStash = false;
      pendingFloatingBotComposerOnly = null;
      stopFloatingBotGesture();
      stopFloatingBotHoverWatch();
      floatingBotIgnoreMouse = false;
      panel.setIgnoreMouseEvents(false);
      if (kind.value !== "move") panel.setResizable(true);
      floatingBotGesture = {
        kind: kind.value,
        startCursor: Electron.screen.getCursorScreenPoint(),
        startBox,
        restoreHeight: box.height,
        collapsedContentHeight: floatingBotComposerOnlyHeight,
        startedCollapsed: floatingBotComposerOnly,
        collapsed: floatingBotComposerOnly,
        moved: false,
        last: moveShown ? box : startBox,
        samples: [],
      };
      // Main-process 120Hz absolute OS cursor tracking eliminates Chromium event.screenX drag lag.
      let selfFiber: Fiber.Fiber<void, never> | null = null;
      const fiber = runFork(
        Effect.sync(() => {
          if (
            !floatingBotWindow ||
            floatingBotWindow.isDestroyed() ||
            floatingBotGesture === null
          ) {
            return false;
          }
          if (floatingBotGlass?.isPrimaryMouseButtonDown() === false) {
            releaseFloatingBotGesture();
            return false;
          }
          // Only a held button's cursor counts toward the release speed.
          const gesture = floatingBotGesture;
          if (gesture.kind === "move") {
            const t = performance.now();
            const cursor = Electron.screen.getCursorScreenPoint();
            gesture.samples.push({ t, x: cursor.x, y: cursor.y });
            while (t - gesture.samples[0]!.t > 250) gesture.samples.shift();
          }
          syncFloatingBotGesture();
          return true;
        }).pipe(
          Effect.repeat({
            while: (keepTracking) => keepTracking,
            schedule: Schedule.spaced("8 millis"),
          }),
          Effect.asVoid,
          Effect.ensuring(
            Effect.sync(() => {
              if (selfFiber !== null && floatingBotGestureFiber === selfFiber) {
                floatingBotGestureFiber = null;
              }
            }),
          ),
        ),
      );
      selfFiber = fiber;
      if (floatingBotGesture !== null) floatingBotGestureFiber = fiber;
    };
    const onFloatingBotDisplayRemoved = () => recoverFloatingBotForDisplays(true);
    const onFloatingBotDisplayMetricsChanged = (
      _event: Electron.Event,
      _display: Electron.Display,
      changedMetrics: string[],
    ) => {
      if (changedMetrics.includes("bounds") || changedMetrics.includes("workArea")) {
        recoverFloatingBotForDisplays(false);
      }
    };
    const screen = readElectronScreen();
    screen?.on?.("display-removed", onFloatingBotDisplayRemoved);
    screen?.on?.("display-metrics-changed", onFloatingBotDisplayMetricsChanged);
    const ipcMain = readElectronIpcMain();
    ipcMain?.on?.(SET_FLOATING_BOT_FRAME_CHANNEL, onFloatingBotFrame);
    ipcMain?.on?.(SET_FLOATING_BOT_IGNORE_MOUSE_CHANNEL, onFloatingBotIgnoreMouse);
    ipcMain?.on?.(SET_FLOATING_BOT_GESTURE_CHANNEL, onFloatingBotGesture);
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
    }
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
    window.on("unmaximize", scheduleBoundsPersist);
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
      closeThreadPopouts();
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
      if (pendingFloatingBotToggle && !window.isDestroyed()) {
        pendingFloatingBotToggle = false;
        window.webContents.send(BOT_SHORTCUT_CHANNEL, "floating" satisfies BotShortcutTarget);
      }
    });
    if (!floatingBotShortcutConfigured) {
      floatingBotShortcutConfigured = true;
      registerFloatingBotShortcut(DEFAULT_FLOATING_BOT_ACCELERATOR);
    }

    // Desktop IPC only answers the main window, so register it before its renderer can call in.
    yield* electronWindow.setMain(window);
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
    loadApplication();
    if (environment.isDevelopment) {
      window.webContents.openDevTools({ mode: "detach" });
    }

    window.on("closed", () => {
      stopFloatingBotGesture();
      stopFloatingBotHoverWatch();
      closeThreadPopouts();
      ipcMain?.removeListener?.(SET_FLOATING_BOT_FRAME_CHANNEL, onFloatingBotFrame);
      ipcMain?.removeListener?.(SET_FLOATING_BOT_IGNORE_MOUSE_CHANNEL, onFloatingBotIgnoreMouse);
      ipcMain?.removeListener?.(SET_FLOATING_BOT_GESTURE_CHANNEL, onFloatingBotGesture);
      screen?.removeListener?.("display-removed", onFloatingBotDisplayRemoved);
      screen?.removeListener?.("display-metrics-changed", onFloatingBotDisplayMetricsChanged);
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
    threadPopout: Effect.fn("desktop.window.threadPopout")(function* (name) {
      const popout = yield* Effect.sync(() => threadPopouts.get(name));
      return Option.filter(Option.fromNullishOr(popout), (open) => !open.isDestroyed());
    }),
    allowFloatingBot: Effect.fn("desktop.window.allowFloatingBot")(function* (name) {
      yield* Effect.sync(() => {
        allowedFloatingBotName = name;
      });
    }),
    showFloatingBot: Effect.gen(function* () {
      const panel = floatingBotWindow;
      if (!panel || panel.isDestroyed()) return "none" as FloatingBotNativeGlassKind;
      const generation = ++floatingBotVisibilityGeneration;
      const ready = floatingBotGlassReady;
      const glass = floatingBotGlass ?? (ready ? yield* Effect.promise(() => ready) : null);
      if (
        panel.isDestroyed() ||
        floatingBotWindow !== panel ||
        floatingBotVisibilityGeneration !== generation
      ) {
        return "none" as FloatingBotNativeGlassKind;
      }
      const main = yield* electronWindow.main;
      yield* Effect.sync(() => {
        if (Option.isSome(main) && !main.value.isDestroyed()) {
          holdBackgroundThrottlingOff(main.value.webContents, "floating-bot", true);
        }
        const cursor = Electron.screen.getCursorScreenPoint();
        const display = Electron.screen.getDisplayNearestPoint(cursor);
        const area = floatingBotPlacementArea(display.workArea);
        const headroom = fitFloatingBotHeadroom({
          x: area.x,
          y: area.y,
          ...floatingBotPanelSize(floatingBotTargetSize, area),
        });
        const box = computeFloatingBotPanelBounds(
          area,
          floatingBotOffsetByDisplay.get(display.id),
          floatingBotTargetSize,
          headroom,
        );
        // A shown panel keeps its window: placing it again would resize it while visible.
        if (!panel.isVisible() || floatingBotBox === null) {
          placeFloatingBot(panel, box, headroom);
        }
        stopFloatingBotHoverWatch();
        // A click on the transparent margin must reach the app below before the pointer has moved.
        const overMargin = isPointOverFloatingBotMargin(cursor, panel.getBounds());
        floatingBotIgnoreMouse = overMargin;
        if (overMargin) panel.setIgnoreMouseEvents(true, { forward: true });
        else panel.setIgnoreMouseEvents(false);
        panel.show();
        panel.focus();
        if (overMargin) startFloatingBotHoverWatch();
      });
      return glass?.kind ?? "none";
    }).pipe(Effect.withSpan("desktop.window.showFloatingBot")),
    hideFloatingBot: Effect.gen(function* () {
      const main = yield* electronWindow.main;
      yield* Effect.sync(() => {
        floatingBotVisibilityGeneration += 1;
        stopFloatingBotGesture();
        stopFloatingBotHoverWatch();
        floatingBotIgnoreMouse = false;
        if (Option.isSome(main) && !main.value.isDestroyed()) {
          holdBackgroundThrottlingOff(main.value.webContents, "floating-bot", false);
        }
        floatingBotFitHeldForStash = false;
        pendingFloatingBotComposerOnly = null;
        const panel = floatingBotWindow;
        if (!panel || panel.isDestroyed()) return;
        panel.hide();
        revealFloatingBot();
      });
    }).pipe(Effect.withSpan("desktop.window.hideFloatingBot")),
    resizeFloatingBot: Effect.fn("desktop.window.resizeFloatingBot")(function* (size) {
      yield* Effect.sync(() => {
        if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return;
        floatingBotTargetSize = size;
        const panel = floatingBotWindow;
        const box = floatingBotBox;
        if (!panel || panel.isDestroyed() || !panel.isVisible() || box === null) return;
        const display = Electron.screen.getDisplayMatching(box);
        const resized = computeFloatingBotResizedBounds(
          box,
          size,
          floatingBotPlacementArea(display.workArea),
          floatingBotCollapsedYByDisplay.get(display.id) ?? null,
        );
        if (resized.height > box.height) {
          floatingBotCollapsedYByDisplay.set(display.id, box.y);
        } else if (resized.height < box.height) {
          floatingBotCollapsedYByDisplay.delete(display.id);
        }
        if (
          box.x === resized.x &&
          box.y === resized.y &&
          box.width === resized.width &&
          box.height === resized.height
        ) {
          return;
        }
        rememberFloatingBotOffset(
          display,
          placeFloatingBot(panel, resized, fitFloatingBotHeadroom(resized)),
        );
      });
    }),
    floatingBotContentSize: Effect.sync(() => {
      const panel = floatingBotWindow;
      const box = floatingBotBox;
      return panel && !panel.isDestroyed() && box !== null
        ? Option.some(floatingBotContentSize(box))
        : Option.none();
    }),
    setFloatingBotShortcut: Effect.fn("desktop.window.setFloatingBotShortcut")(
      function* (accelerator) {
        return yield* Effect.sync(() => {
          floatingBotShortcutConfigured = true;
          return registerFloatingBotShortcut(accelerator);
        });
      },
    ),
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
      shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
      yield* electronWindow.syncAllAppearance((window, { titleBarOverlay }) =>
        // The floating bot panel is transparent; the theme's background color would fill it.
        window === floatingBotWindow
          ? Effect.void
          : syncWindowAppearance(
              window,
              titleBarOverlay,
              shouldUseDarkColors,
              environment.platform,
            ),
      );
      // Chromium makes a pop-out's window, so ElectronWindow does not know it has an overlay.
      for (const popout of threadPopouts.values()) {
        yield* syncWindowAppearance(popout, true, shouldUseDarkColors, environment.platform);
      }
    }).pipe(Effect.withSpan("desktop.window.syncAppearance")),
  });
});

export const layer = Layer.effect(DesktopWindow, make);
