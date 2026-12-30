// oxlint-disable effecttsgo/global-timers -- Capture timeouts and Electron overlay animation timers run at native callback boundaries outside Effect fibers.

import * as Function from "effect/Function";
import {
  DesktopPendingSnapShot,
  DesktopSnapShotSetupAction,
  type DesktopSnapShot as DesktopSnapShotValue,
  type DesktopSnapShotShortcutAvailability,
  type DesktopSnapShotState,
  type DesktopCaptureConfigRequest,
  type DesktopCaptureConfigPreview,
  type DesktopCaptureConfigApplied,
  type DesktopSnapShotEvent,
  type DesktopSnapShotId,
} from "@t3tools/contracts/ipc";
import {
  DEFAULT_CLIENT_SETTINGS,
  isModifierPairShortcut,
  snapShotModifierPairLabel,
  snapShotShortcutModifierPair,
  type ClientSettings,
  type SnapShotModifier,
  type SnapShotModifierPairShortcut,
  type SnapShotShortcut,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { startGlobalShiftShortcutProcess } from "./GlobalShiftShortcutProcess.ts";
import { startMacModifierPairShortcutProcess } from "./MacModifierPairShortcutProcess.ts";
import { activeWindow, type ActiveWindow } from "./ActiveWindow.ts";
import { captureMacWindowSnapshot, type MacSnapShotSource } from "./MacSnapShot.ts";
import type { LinuxCaptureFeedback, LinuxWindowMetadata } from "./LinuxSnapShot.ts";
import { niriSocketPath } from "./NiriSnapShot.ts";
import { CaptureShortcutConfig, niriCaptureConfigPath } from "./CaptureShortcutConfig.ts";
import type { PortalCaptureShortcut } from "./PortalCaptureShortcut.ts";
import {
  CaptureSetupRequiredError,
  isGnomeCaptureSession,
  niriCaptureBinding,
  portalShortcutTrigger,
} from "./linuxCaptureSession.ts";
import {
  HyprlandCaptureSetup,
  HYPRLAND_CAPTURE_EXECUTABLE,
  isHyprlandCaptureSession,
  hyprlandCaptureShortcut,
  type HyprlandCapturePaths,
} from "./HyprlandSnapShot.ts";
import {
  KdeCaptureSetup,
  KDE_CAPTURE_EXECUTABLE,
  isKdeCaptureSession,
  type KdeCapturePaths,
} from "./KdeSnapShot.ts";
import {
  captureRegionWindowSnapshot,
  makeRegionSnapShotPool,
  type RegionSnapShotPool,
  type RegionSnapShotSource,
} from "./RegionSnapShot.ts";
import {
  type SnapShotAnimationDestination,
  SnapShotTransition,
  watchWindowGone,
} from "./SnapShotTransition.ts";
import {
  type AccessibilityProcessPool,
  makeSnapShotAccessibilityProcessPool,
} from "./SnapShotAccessibilityProcess.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import { MAC_PERMISSION_SETTINGS_URLS } from "../permissions/MacPermission.ts";
import { showWindowsCaptureOverlay } from "./WindowsCaptureFeedback.ts";

import {
  boundedSnapShotString,
  isWaylandSession,
  sameSnapShotShortcut,
  toElectronAccelerator,
  snapShotShortcutRegistrationFailureMessage,
  snapShotShortcutSystemConflict,
} from "./snapShot.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";

const isCaptureSetupRequiredError = Schema.is(CaptureSetupRequiredError);

const MAX_CAPTURE_WIDTH = 2_560;
const MAX_CAPTURE_HEIGHT = 1_600;
const SHORTCUT_COOLDOWN_NS = 200_000_000n;
const WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE =
  "Modifier-pair shortcuts aren't available in this Wayland session. Choose another shortcut or use Take snapshot from the command palette.";
const FLASH_ANIMATION_DURATION_MS = 180;
const FLASH_STATIC_DURATION_MS = 60;
const FLASH_FRAME_INTERVAL_MS = 16;
const FLASH_PEAK_OPACITY = 0.08;
const MAC_SCREEN_CAPTURE_SETTINGS_URL = MAC_PERMISSION_SETTINGS_URLS["screen-recording"];
const MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE =
  "Allow Screen Recording in System Settings, then restart T3 Code.";
const MAC_ACCESSIBILITY_PERMISSION_MESSAGE =
  "Allow Accessibility in System Settings, then restart T3 Code.";
const MAC_BOTH_PERMISSIONS_MESSAGE =
  "Allow Accessibility and Screen Recording in System Settings, then restart T3 Code.";
const MAC_PERMISSION_MESSAGES = new Set([
  MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE,
  MAC_ACCESSIBILITY_PERMISSION_MESSAGE,
  MAC_BOTH_PERMISSIONS_MESSAGE,
]);

const decodePendingCapture = Schema.decodeUnknownEffect(DesktopPendingSnapShot);

const PendingCaptureJson = Schema.fromJsonString(DesktopPendingSnapShot);
const decodePendingCaptureJson = Schema.decodeEffect(PendingCaptureJson);
const encodePendingCaptureJson = Schema.encodeEffect(PendingCaptureJson);
const DesktopSnapShotOperation = Schema.Literals([
  "list-pending",
  "read",
  "acknowledge",
  "unsupported",
  "disabled",
  "no-window-selected",
  "window-unavailable",
  "setup-required",
  "capture",
]);

export class DesktopSnapShotError extends Schema.TaggedError<DesktopSnapShotError>()(
  "DesktopSnapShotError",
  {
    operation: DesktopSnapShotOperation,
    captureId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "list-pending":
        return "Could not list pending snapshots.";
      case "read":
        return "Could not read the snapshot.";
      case "acknowledge":
        return "Could not remove the snapshot.";
      case "unsupported":
        return "SnapShots are not supported here.";
      case "disabled":
        return "Enable SnapShots in Settings first.";
      case "no-window-selected":
        return "No window was selected.";
      case "window-unavailable":
        return "The active window is not available for capture.";
      case "setup-required":
        return "Finish SnapShot setup in Settings → SnapShots.";
      case "capture":
        return "Could not capture the active window.";
    }
  }
}

const isDesktopSnapShotError = Schema.is(DesktopSnapShotError);

class SnapShotShortcutError extends Schema.TaggedError<SnapShotShortcutError>()(
  "SnapShotShortcutError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not register the SnapShot shortcut.";
  }
}

const shortcutFailure = (cause: unknown) => new SnapShotShortcutError({ cause });

function captureFailure(cause: unknown, captureId?: string): DesktopSnapShotError {
  if (isDesktopSnapShotError(cause)) return cause;
  const operation = isCaptureSetupRequiredError(cause) ? "setup-required" : "capture";
  return new DesktopSnapShotError({ operation, captureId, cause });
}

export class DesktopSnapShot extends Context.Service<
  DesktopSnapShot,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (settings: ClientSettings) => Effect.Effect<void>;
    readonly requestPermissions: (includeAccessibility: boolean) => Effect.Effect<void>;
    readonly state: Effect.Effect<DesktopSnapShotState>;
    readonly setup: (
      action: DesktopSnapShotSetupAction,
    ) => Effect.Effect<void, DesktopSnapShotSetupError>;
    readonly previewConfig: (
      request: DesktopCaptureConfigRequest,
      selectedPath?: string,
    ) => Effect.Effect<DesktopCaptureConfigPreview, DesktopSnapShotSetupError>;
    readonly applyConfig: (
      previewId: string,
    ) => Effect.Effect<DesktopCaptureConfigApplied, DesktopSnapShotSetupError>;
    readonly checkShortcut: (
      shortcut: SnapShotShortcut,
    ) => Effect.Effect<DesktopSnapShotShortcutAvailability>;
    readonly setShortcutSuppressed: (suppressed: boolean) => Effect.Effect<void>;
    readonly capture: Effect.Effect<void, DesktopSnapShotError>;
    readonly listPending: Effect.Effect<
      ReadonlyArray<DesktopPendingSnapShot>,
      DesktopSnapShotError
    >;
    readonly read: (id: string) => Effect.Effect<DesktopSnapShotValue, DesktopSnapShotError>;
    /** The pop-out whose thread receives capture `id`. Without one, the main window does. */
    readonly setReceivingPopout: (id: string, threadPopoutName: string) => Effect.Effect<void>;
    readonly setAnimationDestination: (
      id: string,
      destination: SnapShotAnimationDestination & {
        readonly targetWindow?: Electron.BrowserWindow;
      },
    ) => Effect.Effect<void>;
    readonly dismissAnimation: (id: string) => Effect.Effect<void>;
    readonly acknowledge: (id: string) => Effect.Effect<void, DesktopSnapShotError>;
  }
>()("@t3tools/desktop/snapShot/DesktopSnapShot") {}

export class DesktopSnapShotSetupError extends Schema.TaggedError<DesktopSnapShotSetupError>()(
  "DesktopSnapShotSetupError",
  {
    action: Schema.Union([
      DesktopSnapShotSetupAction,
      Schema.Literals(["preview-config", "apply-config"]),
    ]),
    reason: Schema.Literals(["unsupported-session", "setup-failed", "shortcut-permissions"]),
    step: Schema.optional(Schema.Literals(["find-window", "capture-window"])),
    status: Schema.optional(Schema.Literals(["missing", "timed-out", "exited", "failed"])),
    exitCode: Schema.optional(Schema.Number),
    /** The running app, as macOS lists it under Privacy & Security. */
    appName: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.action === "test-mac-capture") {
      if (this.reason === "unsupported-session") return "Test capture requires macOS.";
      const summary = "Could not capture a test snapshot.";
      if (this.step === undefined) return summary;
      if (this.status === "missing") return `${summary} No window is available to capture.`;
      const [task, command] =
        this.step === "find-window"
          ? ["Finding the front window", "osascript"]
          : ["Capturing the window", "screencapture"];
      const failure =
        this.status === "timed-out"
          ? `${task} timed out.`
          : this.status === "exited" && this.exitCode !== undefined
            ? `${task} failed: ${command} exited with code ${this.exitCode}.`
            : `${task} failed.`;
      // macOS can report both permissions as allowed while they belong to another install.
      return this.appName === undefined
        ? `${summary} ${failure}`
        : `${summary} ${failure} macOS grants Screen Recording and Accessibility to each app separately. In System Settings, open Privacy & Security and check that "${this.appName}" is allowed for both.`;
    }
    if (this.action === "preview-config" || this.action === "apply-config") {
      if (this.reason === "unsupported-session")
        return "Config setup requires a Niri or Hyprland session.";
      const summary =
        this.action === "preview-config"
          ? "Couldn't prepare your capture shortcut changes."
          : "Couldn't save your capture shortcut.";
      // Only the message crosses IPC, and the config steps throw the reason the user needs.
      return this.cause instanceof Error && this.cause.message
        ? `${summary} ${this.cause.message}`
        : summary;
    }
    const kde = this.action === "install-kde-helper" || this.action === "remove-kde-helper";
    const hyprland =
      this.action === "install-hyprland-helper" || this.action === "remove-hyprland-helper";
    if (this.reason === "unsupported-session")
      return hyprland
        ? "Helper setup requires a Hyprland Wayland session outside a sandbox."
        : kde
          ? "Helper setup requires a KDE Plasma Wayland session outside a sandbox."
          : "Extension setup requires a GNOME Wayland session outside a sandbox.";
    if (this.reason === "shortcut-permissions") return "Could not open shortcut permissions.";
    return hyprland
      ? "Could not set up Hyprland capture."
      : kde
        ? "Could not set up KDE capture."
        : "Could not set up the GNOME extension.";
  }
}

function macCommandFailure(cause: unknown) {
  const failure = Predicate.isObject(cause) ? cause : {};
  if (
    ("killed" in failure && failure.killed === true) ||
    ("code" in failure && failure.code === "ABORT_ERR")
  )
    return { status: "timed-out" } as const;
  return "code" in failure && typeof failure.code === "number"
    ? ({ status: "exited", exitCode: failure.code } as const)
    : ({ status: "failed" } as const);
}

type SnapShotSystemAnimationSettings = Pick<
  ReturnType<typeof Electron.systemPreferences.getAnimationSettings>,
  "prefersReducedMotion" | "shouldRenderRichAnimation"
>;

function captureMode(platform: NodeJS.Platform): DesktopSnapShotState["mode"] {
  if (platform === "linux")
    return isWaylandSession(platform, process.env) ? "portal" : "unavailable";
  return platform === "darwin" || platform === "win32" ? "direct" : "unavailable";
}

function shouldAnimateSnapShot(settings: SnapShotSystemAnimationSettings): boolean {
  return settings.shouldRenderRichAnimation && !settings.prefersReducedMotion;
}

function snapShotThumbnailSize(active: ActiveWindow | undefined): Electron.Size {
  if (!active) return { width: 2_560, height: 1_600 };
  return {
    width: Math.min(Math.max(active.bounds.width, 1), MAX_CAPTURE_WIDTH),
    height: Math.min(Math.max(active.bounds.height, 1), MAX_CAPTURE_HEIGHT),
  };
}

function snapShotIconDataUrl(
  ...icons: ReadonlyArray<Electron.NativeImage | null | undefined>
): string | undefined {
  const icon = icons.find((candidate): candidate is Electron.NativeImage =>
    Boolean(candidate && !candidate.isEmpty()),
  );
  if (!icon) return undefined;
  return icon.resize({ width: 64, height: 64, quality: "best" }).toDataURL({ scaleFactor: 2 });
}

async function appFileIcon(
  path: string,
  platform: NodeJS.Platform,
): Promise<Electron.NativeImage | undefined> {
  if (platform === "darwin") {
    const thumbnail = await Electron.nativeImage
      .createThumbnailFromPath(path, { width: 64, height: 64 })
      .catch(() => undefined);
    if (thumbnail && !thumbnail.isEmpty()) return thumbnail;
  }
  return Electron.app.getFileIcon(path, { size: "normal" }).catch(() => undefined);
}

async function iconDataUrl(
  source: { readonly appIcon?: Electron.NativeImage | null },
  active: ActiveWindow | undefined,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  try {
    const fileIcon = active?.owner.path
      ? await appFileIcon(active.owner.path, platform)
      : undefined;
    return snapShotIconDataUrl(fileIcon, source.appIcon);
  } catch {
    return undefined;
  }
}

function snapShotAppName(
  active: ActiveWindow | undefined,
  linuxWindow: LinuxWindowMetadata | undefined,
  sourceName: string,
): string {
  const appName =
    active?.owner.name.trim() || linuxWindow?.appName.trim() || sourceName.trim() || "Window";
  if (active?.platform !== "windows") return appName;
  return appName.replace(/\.exe$/i, "").trim() || appName;
}

async function requestMacScreenCapturePermission(): Promise<string | null> {
  let status: ReturnType<typeof Electron.systemPreferences.getMediaAccessStatus>;
  try {
    status = Electron.systemPreferences.getMediaAccessStatus("screen");
    if (status === "granted") return null;
    if (status === "not-determined") {
      try {
        await Electron.desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: 1, height: 1 },
        });
      } catch {}
      status = Electron.systemPreferences.getMediaAccessStatus("screen");
      if (status === "granted") return null;
    }
  } catch {}
  await Electron.shell.openExternal(MAC_SCREEN_CAPTURE_SETTINGS_URL).catch(() => undefined);
  return MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE;
}

function currentMacPermissions(): NonNullable<DesktopSnapShotState["macPermissions"]> {
  return {
    screenRecording: Electron.systemPreferences.getMediaAccessStatus("screen") === "granted",
    accessibility: Electron.systemPreferences.isTrustedAccessibilityClient(false),
  };
}

function macPermissionMessage(
  permissions: NonNullable<DesktopSnapShotState["macPermissions"]>,
  includeAccessibility: boolean,
): string | null {
  const accessibilityGranted = !includeAccessibility || permissions.accessibility;
  if (!accessibilityGranted && !permissions.screenRecording) {
    return MAC_BOTH_PERMISSIONS_MESSAGE;
  }
  if (!accessibilityGranted) {
    return MAC_ACCESSIBILITY_PERMISSION_MESSAGE;
  }
  return permissions.screenRecording ? null : MAC_SCREEN_CAPTURE_PERMISSION_MESSAGE;
}

function currentMacSnapShotPermissionMessage(includeAccessibility: boolean): string | null {
  return macPermissionMessage(
    {
      screenRecording: Electron.systemPreferences.getMediaAccessStatus("screen") === "granted",
      accessibility:
        !includeAccessibility || Electron.systemPreferences.isTrustedAccessibilityClient(false),
    },
    includeAccessibility,
  );
}

async function requestMacSnapShotPermissions(
  includeAccessibility: boolean,
): Promise<string | null> {
  const accessibilityGranted =
    !includeAccessibility || Electron.systemPreferences.isTrustedAccessibilityClient(true);
  const screenMessage = await requestMacScreenCapturePermission();
  if (!accessibilityGranted && screenMessage) {
    return MAC_BOTH_PERMISSIONS_MESSAGE;
  }
  if (!accessibilityGranted) {
    return MAC_ACCESSIBILITY_PERMISSION_MESSAGE;
  }
  return screenMessage;
}

function snapShotImageSize(png: Buffer, fallback: Electron.Rectangle): Electron.Size {
  // Capture backends already validate or encode the PNG. Reading its header
  // avoids decoding every pixel again just to size accessibility coordinates.
  const size = readImageDimensions(png);
  if (size) return size;
  return {
    width: Math.max(1, Math.round(fallback.width)),
    height: Math.max(1, Math.round(fallback.height)),
  };
}

async function captureSource({
  mode,
  captureId,
  platform,
  settings,
  flash,
  transition,
  imageTempPath,
  linuxAppId,
  kdeCapturePaths,
  hyprlandCapturePaths,
  accessibilityProcessPool,
  regionSnapShotPool,
  resolveDestinationWindow,
  prepareReveal,
  onLinuxFeedback,
}: {
  mode: DesktopSnapShotState["mode"];
  captureId: string;
  platform: NodeJS.Platform;
  settings: ClientSettings;
  flash: SnapShotFlash;
  transition: SnapShotTransition;
  imageTempPath: string;
  linuxAppId: string;
  kdeCapturePaths: KdeCapturePaths;
  hyprlandCapturePaths: HyprlandCapturePaths;
  accessibilityProcessPool: AccessibilityProcessPool;
  regionSnapShotPool: RegionSnapShotPool;
  resolveDestinationWindow: () => Promise<Electron.BrowserWindow | undefined>;
  prepareReveal: () => Promise<void>;
  onLinuxFeedback: (feedback: LinuxCaptureFeedback) => void;
}) {
  let active: ActiveWindow | undefined;
  let linuxWindow: LinuxWindowMetadata | undefined;
  let linuxFeedback: LinuxCaptureFeedback | undefined;
  let linuxActivationFailure: { readonly cause: unknown } | undefined;
  {
    const revealPreparation =
      platform === "win32" ? prepareReveal().catch(() => undefined) : Promise.resolve();
    if (mode === "direct") {
      active = await activeWindow(platform);
    }

    let source: MacSnapShotSource | RegionSnapShotSource | Electron.DesktopCapturerSource;
    let png: Buffer;
    let imageTempReady = false;
    if (platform === "darwin") {
      if (!active) {
        throw new DesktopSnapShotError({ operation: "window-unavailable", captureId });
      }
      ({ active, source, png } = await captureMacWindowSnapshot(active, imageTempPath, {
        width: MAX_CAPTURE_WIDTH,
        height: MAX_CAPTURE_HEIGHT,
      }));
      imageTempReady = true;
    } else if (mode === "direct") {
      if (!active) {
        throw new DesktopSnapShotError({ operation: "window-unavailable", captureId });
      }
      ({ source, png } = await captureRegionWindowSnapshot(
        regionSnapShotPool,
        active,
        snapShotThumbnailSize(active),
      ));
    } else {
      const { captureLinuxWindow } = await import("./LinuxSnapShot.ts");
      const snapshot = await captureLinuxWindow(
        linuxAppId,
        {
          flash: settings.snapShotFlash,
          animate:
            settings.snapShotAnimations &&
            shouldAnimateSnapShot(Electron.systemPreferences.getAnimationSettings()),
        },
        kdeCapturePaths,
        hyprlandCapturePaths,
      );
      if (snapshot) {
        linuxFeedback = snapshot.feedback;
        if (linuxFeedback) onLinuxFeedback(linuxFeedback);
        linuxWindow = snapshot.window;
        source = { name: linuxWindow?.title || "Active window" };
        png = snapshot.png;
      } else {
        const [selected] = await Electron.desktopCapturer.getSources({
          types: ["window", "screen"],
          thumbnailSize: snapShotThumbnailSize(active),
          fetchWindowIcons: true,
        });
        if (!selected || selected.thumbnail.isEmpty()) {
          throw new DesktopSnapShotError({
            operation: "no-window-selected",
            captureId,
          });
        }
        source = selected;
        png = selected.thumbnail.toPNG();
      }
    }
    const accessibleIdentity = active
      ? active
      : linuxWindow?.processId
        ? {
            title: linuxWindow.title,
            bounds: linuxWindow.bounds,
            ...(linuxWindow.clientBounds ? { clientBounds: linuxWindow.clientBounds } : {}),
            owner: { processId: linuxWindow.processId },
            ...(linuxWindow.accessibilityBoundsReliable === false
              ? { accessibilityBoundsReliable: false }
              : {}),
          }
        : undefined;
    const accessibilityRead =
      accessibleIdentity && settings.snapShotIncludeAccessibility
        ? accessibilityProcessPool.read({
            active: accessibleIdentity,
            platform,
            sourceTitle: source.name,
            imageSize: snapShotImageSize(png, active?.bounds ?? accessibleIdentity.bounds),
          })
        : undefined;
    if (accessibilityRead) {
      await accessibilityRead.started;
    }
    const contextPromise = accessibilityRead?.result ?? Promise.resolve(undefined);
    await revealPreparation;
    const destinationWindow = await resolveDestinationWindow();
    if (linuxFeedback && destinationWindow && !destinationWindow.isDestroyed()) {
      if (destinationWindow.isMinimized()) destinationWindow.restore();
      if (!destinationWindow.isVisible()) destinationWindow.show();
      await linuxFeedback.activate(destinationWindow.getTitle()).catch((cause: unknown) => {
        linuxActivationFailure = { cause };
      });
    }
    const animationStarted =
      linuxFeedback?.animationStarted ??
      (await showCaptureFeedback(
        transition,
        flash,
        captureId,
        `data:image/png;base64,${png.toString("base64")}`,
        settings,
        active,
        platform,
        destinationWindow?.getBounds(),
      ));
    return {
      source,
      active,
      linuxWindow,
      linuxActivationFailure,
      destinationWindow,
      contextPromise,
      animationStarted,
      png,
      imageTempReady,
    };
  }
}

function createSnapShotFlashWindow(bounds: Electron.Rectangle): Electron.BaseWindow {
  const window = new Electron.BaseWindow({
    ...bounds,
    alwaysOnTop: true,
    focusable: false,
    frame: false,
    hasShadow: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    backgroundColor: "#ffffff",
    opacity: FLASH_PEAK_OPACITY,
    transparent: false,
  });
  window.setIgnoreMouseEvents(true);
  return window;
}

class SnapShotFlash {
  private flashWindow: Electron.BaseWindow | undefined;
  private animationTimer: ReturnType<typeof setInterval> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly showWindow: (window: Electron.BaseWindow) => void;

  constructor(
    showWindow: (window: Electron.BaseWindow) => void = (window) => window.showInactive(),
  ) {
    this.showWindow = showWindow;
  }

  showAnimated(bounds: Electron.Rectangle): Promise<void> {
    return this.show(bounds, true, FLASH_ANIMATION_DURATION_MS);
  }

  showStatic(bounds: Electron.Rectangle): Promise<void> {
    return this.show(bounds, false, FLASH_STATIC_DURATION_MS);
  }

  dispose(): void {
    if (this.animationTimer) clearInterval(this.animationTimer);
    if (this.closeTimer) clearTimeout(this.closeTimer);
    this.animationTimer = undefined;
    this.closeTimer = undefined;
    if (this.flashWindow && !this.flashWindow.isDestroyed()) this.flashWindow.destroy();
    this.flashWindow = undefined;
  }

  private async show(
    bounds: Electron.Rectangle,
    animated: boolean,
    durationMs: number,
  ): Promise<void> {
    this.dispose();
    const window = createSnapShotFlashWindow(bounds);
    this.flashWindow = window;
    if (window.isDestroyed()) return;
    this.showWindow(window);
    if (animated) {
      let opacity = FLASH_PEAK_OPACITY;
      this.animationTimer = setInterval(() => {
        if (window.isDestroyed()) return this.dispose();
        opacity = Math.max(
          0,
          opacity - (FLASH_PEAK_OPACITY * FLASH_FRAME_INTERVAL_MS) / durationMs,
        );
        window.setOpacity(opacity);
      }, FLASH_FRAME_INTERVAL_MS);
    }
    this.closeTimer = setTimeout(() => {
      if (this.flashWindow === window) this.dispose();
    }, durationMs);
  }
}

function snapShotFlashBounds(
  active: ActiveWindow | undefined,
  platform: NodeJS.Platform,
): Electron.Rectangle {
  if (!active) return Electron.screen.getPrimaryDisplay().bounds;
  return platform === "win32"
    ? Electron.screen.screenToDipRect(null, active.bounds)
    : active.bounds;
}

async function showCaptureFeedback(
  transition: SnapShotTransition,
  flash: SnapShotFlash,
  captureId: string,
  snapshotDataUrl: string,
  settings: ClientSettings,
  active: ActiveWindow | undefined,
  platform: NodeJS.Platform,
  destinationWindowBounds?: Electron.Rectangle,
): Promise<boolean> {
  // Wayland does not let this client position overlays on another app's window.
  if (platform === "linux") return false;
  const bounds = snapShotFlashBounds(active, platform);
  const animationsEnabled =
    settings.snapShotAnimations &&
    shouldAnimateSnapShot(Electron.systemPreferences.getAnimationSettings());
  if (animationsEnabled) {
    try {
      await transition.begin(
        captureId,
        bounds,
        snapshotDataUrl,
        settings.snapShotFlash,
        destinationWindowBounds,
      );
      return true;
    } catch {
      transition.dispose();
    }
  }
  if (!settings.snapShotFlash) return false;
  const playback = animationsEnabled ? flash.showAnimated(bounds) : flash.showStatic(bounds);
  await playback.catch(() => undefined);
  return false;
}

function observedPairMessage(
  shortcut: SnapShotModifierPairShortcut,
  platform: NodeJS.Platform,
): string {
  const modifier = snapShotShortcutModifierPair(shortcut);
  const label = snapShotModifierPairLabel(modifier, platform === "darwin");
  const base = `${label} is observed and cannot be reserved exclusively.`;
  if (modifier === "meta" && platform !== "darwin") {
    return `${base} This key can also open the system's own menu.`;
  }
  if (modifier === "alt" && platform === "win32") {
    return `${base} This key can also activate app menu bars.`;
  }
  return base;
}

function probeGlobalShortcut(accelerator: string): DesktopSnapShotShortcutAvailability {
  try {
    if (!Electron.globalShortcut.register(accelerator, () => undefined)) {
      return {
        available: false,
        message: "This shortcut is already used by the system or another app.",
      };
    }
    Electron.globalShortcut.unregister(accelerator);
    return { available: true, message: null };
  } catch {
    return { available: false, message: "The system could not register this shortcut." };
  }
}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const permissions = yield* MacPermissions.MacPermissions;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settingsRef = yield* Ref.make(DEFAULT_CLIENT_SETTINGS);
  const stateRef = yield* Ref.make<DesktopSnapShotState>({
    mode: captureMode(environment.platform),
    shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
    shortcutRegistered: false,
    shortcutMessage: null,
    message: null,
  });
  const snapshotMutex = yield* Semaphore.make(1);
  const configurationMutex = yield* Semaphore.make(1);
  // Early IPC reads wait for saved shortcut state; later permission dialogs must not block them.
  const startupReady = yield* Latch.make(true);
  const context = yield* Effect.context<
    DesktopEnvironment.DesktopEnvironment | DesktopWindow.DesktopWindow
  >();
  const runPromise = Effect.runPromiseWith(context);
  const captureDirectory = path.join(environment.stateDir, "snap-shots");
  const linuxAppId = environment.linuxDesktopEntryName.replace(/\.desktop$/, "");
  const home = yield* HostProcess.HomeDirectory;
  // Shell discovery can replace XDG_CURRENT_DESKTOP after startup, so read the live env per state.
  const hostEnv = yield* HostProcess.Environment;
  let shortcutVerified = false;
  const gnomeSetupPaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "gnome-extension")
      : path.join(environment.appRoot, "apps/desktop/gnome-extension"),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const kdeCapturePaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "kde-capture", KDE_CAPTURE_EXECUTABLE)
      : path.join(
          environment.appRoot,
          "native/kde-snap-shot/target/release",
          KDE_CAPTURE_EXECUTABLE,
        ),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const hasGnomeSetup = () =>
    captureMode(environment.platform) === "portal" && isGnomeCaptureSession(process.env);
  const hyprlandCapturePaths = {
    bundle: environment.isPackaged
      ? path.join(environment.resourcesPath, "hyprland-capture", HYPRLAND_CAPTURE_EXECUTABLE)
      : path.join(
          environment.appRoot,
          "native/hyprland-snap-shot/target/release",
          HYPRLAND_CAPTURE_EXECUTABLE,
        ),
    dataHome: path.dirname(environment.linuxApplicationsDir),
  };
  const shiftShortcutWorkerPath = path.join(__dirname, "snapShot", "GlobalShiftShortcutWorker.cjs");
  const shortcutConfig = new CaptureShortcutConfig(home);
  const accessibilityWorkerPath = path.join(
    __dirname,
    "snapShot",
    "SnapShotAccessibilityWorker.cjs",
  );
  const accessibilityProcessPool = makeSnapShotAccessibilityProcessPool(accessibilityWorkerPath);
  const regionSnapShotPool = makeRegionSnapShotPool(
    path.join(__dirname, "snapShot", "RegionSnapShotWorker.cjs"),
  );
  let registeredAccelerator: string | undefined;
  let initialized = false;
  let portalShortcut: PortalCaptureShortcut | undefined;
  let shortcutGeneration = 0;
  let shortcutSuppressed = false;
  let lastShortcutAt: bigint | undefined;
  let stopShiftShortcut: (() => void) | undefined;
  const showCaptureWindow =
    environment.platform === "win32" ? showWindowsCaptureOverlay : undefined;
  const flash = new SnapShotFlash(showCaptureWindow);
  const transition = new SnapShotTransition({
    showWindow: showCaptureWindow,
    waitForCompositorFrame: environment.platform === "win32",
    // Transparent Windows surfaces must not resize while their compositor animation is running.
    boundOverlayToCaptureDisplays: environment.platform !== "linux",
    alwaysOnTopLevel: environment.platform === "linux" ? undefined : "pop-up-menu",
  });
  let linuxFeedback:
    | {
        id: string;
        feedback: LinuxCaptureFeedback;
        window?: Electron.BrowserWindow | undefined;
        stopWatchingWindow?: () => void;
      }
    | undefined;
  let receivingPopout: { readonly id: string; readonly name: string } | undefined;
  const closeLinuxFeedback = (id?: string) => {
    if (!linuxFeedback || (id !== undefined && linuxFeedback.id !== id)) return;
    linuxFeedback.stopWatchingWindow?.();
    linuxFeedback.feedback.close();
    linuxFeedback = undefined;
  };
  const completeLinuxFeedback = async (id: string) => {
    if (linuxFeedback?.id !== id) return;
    const pending = linuxFeedback;
    await pending.feedback.complete().catch(() => undefined);
    pending.stopWatchingWindow?.();
    if (linuxFeedback === pending) linuxFeedback = undefined;
  };

  const startPairShortcutProcess = (
    modifier: SnapShotModifier,
    onTrigger: () => void,
    onFailure: (error: Error) => void,
  ) =>
    environment.platform === "darwin"
      ? startMacModifierPairShortcutProcess(modifier, onTrigger, onFailure)
      : startGlobalShiftShortcutProcess(shiftShortcutWorkerPath, modifier, onTrigger, onFailure);

  const releaseShortcut = () => {
    shortcutGeneration++;
    portalShortcut?.close();
    portalShortcut = undefined;
    if (registeredAccelerator) {
      Electron.globalShortcut.unregister(registeredAccelerator);
      registeredAccelerator = undefined;
    }
    stopShiftShortcut?.();
    stopShiftShortcut = undefined;
  };

  const emit = (event: DesktopSnapShotEvent, options?: { readonly reveal?: boolean }) =>
    desktopWindow.dispatchSnapShotEvent(event, options).pipe(Effect.ignoreCause);
  const setFailure = (message: string, captureId?: string) =>
    Ref.update(stateRef, (state) => ({ ...state, message })).pipe(
      Effect.andThen(
        emit(
          captureId ? { type: "failed", id: captureId as DesktopSnapShotId } : { type: "failed" },
        ),
      ),
    );
  const setShortcutFailure = (shortcutMessage: string) =>
    Effect.sync(() => {
      shortcutVerified = false;
    }).pipe(
      Effect.andThen(
        Ref.update(stateRef, (state) => ({
          ...state,
          shortcutRegistered: false,
          shortcutMessage,
        })),
      ),
      Effect.andThen(emit({ type: "failed" })),
    );

  const discardCapture = Effect.fn("desktop.snapShot.discardCapture")(function* (id: string) {
    closeLinuxFeedback(id);
    transition.dismiss(id);
    yield* Effect.forEach(
      [`${id}.png`, `${id}.tmp.png`, `${id}.json`, `${id}.json.tmp`],
      (name) => fileSystem.remove(path.join(captureDirectory, name), { force: true }),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.ignore);
  });

  const prepareCapture = Effect.fn("desktop.snapShot.prepareCapture")(function* (
    settings: ClientSettings,
  ) {
    const id = yield* random.uuidV4().pipe(Effect.mapError((cause) => captureFailure(cause)));
    const mode = captureMode(environment.platform);
    if (mode === "unavailable") {
      return yield* new DesktopSnapShotError({ operation: "unsupported", captureId: id });
    }
    const imageTempPath = path.join(captureDirectory, `${id}.tmp.png`);

    return yield* Effect.gen(function* () {
      // Retire feedback before capture so rapid captures cannot photograph the previous overlay.
      closeLinuxFeedback();
      flash.dispose();
      transition.dispose();
      yield* fileSystem.makeDirectory(captureDirectory, { recursive: true });
      yield* emit({ type: "requested", id: id as DesktopSnapShotId });
      const receivingPopoutName = () =>
        receivingPopout?.id === id ? receivingPopout.name : undefined;
      const snapshot = yield* Effect.tryPromise({
        try: () =>
          captureSource({
            mode,
            captureId: id,
            platform: environment.platform,
            settings,
            flash,
            transition,
            imageTempPath,
            linuxAppId,
            kdeCapturePaths,
            hyprlandCapturePaths,
            accessibilityProcessPool,
            regionSnapShotPool,
            resolveDestinationWindow: () =>
              runPromise(
                Effect.suspend(() => desktopWindow.threadWindow(receivingPopoutName())),
              ).then(Option.getOrUndefined),
            prepareReveal: () => runPromise(desktopWindow.prepareCaptureReveal()),
            onLinuxFeedback: (feedback) => {
              linuxFeedback = { id, feedback };
            },
          }),
        catch: (cause) => captureFailure(cause, id),
      });
      const capturedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      if (linuxFeedback?.id === id) linuxFeedback.window = snapshot.destinationWindow;
      if (snapshot.linuxActivationFailure) {
        yield* Effect.logWarning(
          "The compositor could not activate T3 Code after the snapshot",
          snapshot.linuxActivationFailure.cause,
        );
      }
      const popoutName = receivingPopoutName();
      const revealPopout =
        popoutName !== undefined && Option.isSome(yield* desktopWindow.threadPopout(popoutName));
      // Before "started": the main window's blur dismisses every landing that has begun.
      if (revealPopout) {
        yield* desktopWindow.revealThreadPopout(popoutName).pipe(Effect.ignoreCause);
      }
      if (snapshot.animationStarted) {
        yield* emit({ type: "started", id: id as DesktopSnapShotId }, { reveal: !revealPopout });
      } else if (!revealPopout) {
        yield* desktopWindow.activate.pipe(Effect.ignoreCause);
      }
      return { id, capturedAt, ...snapshot };
    }).pipe(Effect.mapError((cause) => captureFailure(cause, id)));
  });

  const persistCapture = Effect.fn("desktop.snapShot.persistCapture")(function* (
    capture: Effect.Success<ReturnType<typeof prepareCapture>>,
  ) {
    const { id, capturedAt, source, active, linuxWindow, contextPromise, png, imageTempReady } =
      capture;
    const imagePath = path.join(captureDirectory, `${id}.png`);
    const imageTempPath = path.join(captureDirectory, `${id}.tmp.png`);
    const metadataPath = path.join(captureDirectory, `${id}.json`);

    yield* Effect.gen(function* () {
      const accessibilityContext = yield* Effect.promise(() => contextPromise);
      const appIconDataUrl = yield* Effect.promise(() =>
        iconDataUrl(source, active, environment.platform),
      );
      const appIdentifier = boundedSnapShotString(
        active?.platform === "macos" ? active.owner.bundleId : linuxWindow?.appIdentifier,
        255,
      );
      const pending = yield* decodePendingCapture({
        id,
        name: `window-${capturedAt.replaceAll(":", "-")}.png`,
        mimeType: "image/png",
        sizeBytes: png.byteLength,
        source: {
          kind: "snap-shot",
          capturedAt,
          appName:
            boundedSnapShotString(snapShotAppName(active, linuxWindow, source.name), 255) ??
            "Window",
          windowTitle:
            boundedSnapShotString(
              active?.title.trim() || linuxWindow?.title.trim() || source.name,
              1_000,
            ) ?? "",
          ...(accessibilityContext?.accessibleText
            ? { accessibleText: accessibilityContext.accessibleText }
            : {}),
          ...(accessibilityContext?.accessibility
            ? { accessibility: accessibilityContext.accessibility }
            : {}),
          ...(appIdentifier ? { appIdentifier } : {}),
          ...(appIconDataUrl ? { appIconDataUrl } : {}),
        },
      });
      if (!imageTempReady) yield* fileSystem.writeFile(imageTempPath, png);
      yield* fileSystem.rename(imageTempPath, imagePath);
      yield* fileSystem.writeFileString(
        metadataPath + ".tmp",
        yield* encodePendingCaptureJson(pending),
      );
      yield* fileSystem.rename(metadataPath + ".tmp", metadataPath);
    }).pipe(Effect.mapError((cause) => captureFailure(cause, id)));
  });

  const capture = Effect.gen(function* () {
    const settings = yield* Ref.get(settingsRef);
    if (!settings.snapShotEnabled) {
      return yield* new DesktopSnapShotError({ operation: "disabled" });
    }
    const prepared = yield* prepareCapture(settings).pipe(
      Effect.tapError((error) =>
        (error.captureId ? discardCapture(error.captureId) : Effect.void).pipe(
          Effect.andThen(setFailure(error.message, error.captureId)),
        ),
      ),
      snapshotMutex.withPermitsIfAvailable(1),
    );
    if (Option.isNone(prepared)) return;
    const capture = prepared.value;
    yield* persistCapture(capture).pipe(
      Effect.tap(() =>
        Ref.update(stateRef, (state) => ({ ...state, message: null })).pipe(
          Effect.andThen(emit({ type: "ready", id: capture.id as DesktopSnapShotId })),
        ),
      ),
      Effect.tapError((error) =>
        discardCapture(capture.id).pipe(
          Effect.andThen(Ref.update(stateRef, (state) => ({ ...state, message: error.message }))),
          Effect.andThen(emit({ type: "failed", id: capture.id as DesktopSnapShotId })),
        ),
      ),
    );
  }).pipe(Effect.withSpan("desktop.snapShot.capture"));

  const captureFromShortcut = Effect.gen(function* () {
    // Repeated shortcuts must not replace a capture during its flight.
    if (shortcutSuppressed || transition.isAnimating) return;
    shortcutVerified = true;
    const now = yield* Clock.currentTimeNanos;
    if (lastShortcutAt !== undefined && now - lastShortcutAt < SHORTCUT_COOLDOWN_NS) return;
    lastShortcutAt = now;
    yield* capture;
  }).pipe(Effect.withSpan("desktop.snapShot.shortcutActivated"));
  const onShortcut = () => runPromise(captureFromShortcut).catch(() => undefined);

  const checkShortcut = Effect.fn("desktop.snapShot.checkShortcut")(function* (
    shortcut: SnapShotShortcut,
  ) {
    yield* startupReady.await;
    const mode = captureMode(environment.platform);
    if (mode === "unavailable") {
      return { available: false, message: "SnapShots are not supported on this platform." };
    }
    if (mode === "portal" && niriSocketPath()) {
      return {
        available: false,
        message: "Configure the capture shortcut in your Niri config, not in T3 Code.",
      };
    }
    if (mode === "portal" && isHyprlandCaptureSession()) {
      return {
        available: false,
        message: "Change the capture binding in your Hyprland config, then save it.",
      };
    }
    if (isModifierPairShortcut(shortcut)) {
      if (mode === "portal") {
        return { available: false, message: WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE };
      }
      const available = yield* Effect.tryPromise({
        try: () =>
          startPairShortcutProcess(
            snapShotShortcutModifierPair(shortcut),
            () => undefined,
            () => undefined,
          ),
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) => Effect.sync(stop)),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      return {
        available,
        message: available
          ? observedPairMessage(shortcut, environment.platform)
          : snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
      };
    }
    const systemConflict = snapShotShortcutSystemConflict(shortcut);
    if (systemConflict) return { available: false, message: systemConflict };
    if (mode === "portal") {
      return yield* Effect.try({
        try: () => portalShortcutTrigger(shortcut),
        catch: shortcutFailure,
      }).pipe(
        Effect.match({
          onSuccess: () => ({
            available: true,
            message: "Your desktop will confirm this shortcut when you save it.",
          }),
          onFailure: (error) => ({
            available: false,
            message: error.cause instanceof Error ? error.cause.message : "Unsupported shortcut.",
          }),
        }),
      );
    }
    const accelerator = toElectronAccelerator(shortcut);
    const available =
      registeredAccelerator === accelerator
        ? { available: true, message: null }
        : probeGlobalShortcut(accelerator);
    return available;
  });

  const applySettings = Effect.fn("desktop.snapShot.applySettings")(function* (
    settings: ClientSettings,
    requestedPermissionMessage: string | null,
    forceShortcut = false,
  ) {
    const previousSettings = yield* Ref.get(settingsRef);
    yield* Ref.set(settingsRef, settings);

    const mode = captureMode(environment.platform);
    const shortcut = settings.snapShotShortcut;
    if (
      settings.snapShotEnabled &&
      settings.snapShotIncludeAccessibility &&
      mode !== "unavailable"
    ) {
      accessibilityProcessPool.warm();
    } else {
      accessibilityProcessPool.cool();
    }
    if (settings.snapShotEnabled && environment.platform === "win32") {
      regionSnapShotPool.warm();
    } else {
      regionSnapShotPool.cool();
    }
    if (!settings.snapShotEnabled || !settings.snapShotFlash || mode === "unavailable") {
      flash.dispose();
    }
    if (!settings.snapShotEnabled || !settings.snapShotAnimations || mode === "unavailable") {
      transition.dispose();
      closeLinuxFeedback();
    }
    // Unrelated settings saves must not uninstall the keyboard hook or drop an approved portal session.
    const shortcutInputsChanged =
      settings.snapShotEnabled !== previousSettings.snapShotEnabled ||
      settings.snapShotIncludeAccessibility !== previousSettings.snapShotIncludeAccessibility ||
      !sameSnapShotShortcut(shortcut, previousSettings.snapShotShortcut);
    const portalShortcutUnchanged =
      portalShortcut !== undefined &&
      settings.snapShotEnabled &&
      previousSettings.snapShotEnabled &&
      (isHyprlandCaptureSession() ||
        (!isModifierPairShortcut(shortcut) &&
          !isModifierPairShortcut(previousSettings.snapShotShortcut) &&
          toElectronAccelerator(shortcut) ===
            toElectronAccelerator(previousSettings.snapShotShortcut)));
    if (!forceShortcut && (portalShortcutUnchanged || (initialized && !shortcutInputsChanged))) {
      yield* Ref.update(stateRef, (state) => ({ ...state, shortcut }));
      return;
    }
    initialized = true;
    releaseShortcut();
    shortcutVerified = false;
    const generation = shortcutGeneration;
    const onCurrentShortcut = () => {
      if (generation === shortcutGeneration) return onShortcut();
      return Promise.resolve();
    };
    if (!settings.snapShotEnabled || mode === "unavailable") {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: null,
        message:
          mode === "unavailable"
            ? environment.platform === "linux"
              ? "SnapShots require a Wayland session. X11 capture is not supported."
              : "SnapShots are not supported on this platform."
            : null,
      });
      return;
    }

    const permissionMessage =
      requestedPermissionMessage ??
      (environment.platform === "darwin"
        ? currentMacSnapShotPermissionMessage(settings.snapShotIncludeAccessibility)
        : null);
    if (permissionMessage) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: null,
        message: permissionMessage,
      });
      return;
    }
    if (mode === "portal" && niriSocketPath()) {
      const registered = yield* Effect.tryPromise({
        try: async () => {
          const { startNiriCaptureShortcut } = await import("./NiriCaptureShortcut.ts");
          return startNiriCaptureShortcut(linuxAppId, onCurrentShortcut, () => {
            void runPromise(
              setShortcutFailure("The Niri capture endpoint disconnected. Restart T3 Code."),
            ).catch(() => undefined);
          });
        },
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) =>
          Effect.sync(() => {
            stopShiftShortcut = stop;
          }),
        ),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      yield* Ref.set(stateRef, {
        mode,
        linuxBackend: "niri",
        shortcut,
        shortcutRegistered: false,
        shortcutBinding: niriCaptureBinding(linuxAppId),
        shortcutConfigPath: niriCaptureConfigPath(home),
        shortcutActionRegistered: registered,
        shortcutMessage: registered
          ? "Set up the shortcut to add it to your Niri config."
          : "Could not start the Niri capture endpoint. Another T3 Code instance may be using it.",
        message: null,
      });
      return;
    }
    const hyprland = mode === "portal" && isHyprlandCaptureSession();
    if (mode === "portal" && isModifierPairShortcut(shortcut) && !hyprland) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: WAYLAND_MODIFIER_PAIR_UNAVAILABLE_MESSAGE,
        message: null,
      });
      return;
    }
    if (mode === "portal" && (!isModifierPairShortcut(shortcut) || hyprland)) {
      yield* Ref.set(stateRef, {
        mode,
        shortcut,
        shortcutRegistered: false,
        shortcutMessage: null,
        message: null,
      });
      yield* Effect.tryPromise({
        try: async () => {
          const { PortalCaptureShortcut } = await import("./PortalCaptureShortcut.ts");
          return new PortalCaptureShortcut(
            linuxAppId,
            isModifierPairShortcut(shortcut)
              ? {
                  key: "2",
                  ctrlKey: true,
                  modKey: false,
                  altKey: false,
                  shiftKey: true,
                  metaKey: false,
                }
              : shortcut,
            onCurrentShortcut,
            () => {
              if (generation !== shortcutGeneration) return;
              shortcutVerified = false;
              void runPromise(emit({ type: "shortcut-changed" })).catch(() => undefined);
            },
            undefined,
            hyprland,
          );
        },
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((registration) =>
          Effect.sync(() => {
            portalShortcut = registration;
          }),
        ),
        Effect.catch((error) =>
          Ref.update(stateRef, (state) => ({
            ...state,
            shortcutMessage:
              error.cause instanceof Error
                ? error.cause.message
                : "Could not connect to your desktop's shortcut service.",
          })),
        ),
      );
      return;
    }

    let registered = false;
    if (isModifierPairShortcut(shortcut)) {
      registered = yield* Effect.tryPromise({
        try: () =>
          startPairShortcutProcess(
            snapShotShortcutModifierPair(shortcut),
            onCurrentShortcut,
            () => {
              void Function.pipe(
                snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
                setShortcutFailure,
                runPromise,
              ).catch(() => undefined);
            },
          ),
        catch: shortcutFailure,
      }).pipe(
        Effect.tap((stop) =>
          Effect.sync(() => {
            stopShiftShortcut = stop;
          }),
        ),
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    } else {
      const accelerator = toElectronAccelerator(shortcut);
      registered = Electron.globalShortcut.register(accelerator, onCurrentShortcut);
      if (registered) registeredAccelerator = accelerator;
    }

    yield* Ref.set(stateRef, {
      mode,
      shortcut,
      shortcutRegistered: registered,
      message: null,
      shortcutMessage: registered
        ? isModifierPairShortcut(shortcut)
          ? observedPairMessage(shortcut, environment.platform)
          : null
        : snapShotShortcutRegistrationFailureMessage(shortcut, environment.platform),
    });
  });

  const setShortcutSuppressed = (suppressed: boolean) =>
    Effect.sync(() => {
      shortcutSuppressed = suppressed;
    });

  const configure = Effect.fn("desktop.snapShot.configure")(function* (settings: ClientSettings) {
    yield* configurationMutex.withPermits(1)(applySettings(settings, null));
  });

  const requestPermissions = Effect.fn("desktop.snapShot.requestPermissions")(function* (
    includeAccessibility: boolean,
  ) {
    if (environment.platform !== "darwin") return;
    const owner = Electron.BrowserWindow.getFocusedWindow();
    yield* Effect.promise(() => requestMacSnapShotPermissions(includeAccessibility));
    if (Electron.systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      yield* permissions.showHelper("screen-recording", owner);
    } else if (
      includeAccessibility &&
      !Electron.systemPreferences.isTrustedAccessibilityClient(false)
    ) {
      yield* Effect.promise(() =>
        Electron.shell
          .openExternal(MAC_PERMISSION_SETTINGS_URLS.accessibility)
          .catch(() => undefined),
      );
      yield* permissions.showHelper("accessibility", owner);
    }
  }, configurationMutex.withPermits(1));

  const setup = Effect.fn("desktop.snapShot.setup")(function* (action: DesktopSnapShotSetupAction) {
    if (action === "test-mac-capture") {
      if (environment.platform !== "darwin")
        return yield* new DesktopSnapShotSetupError({ action, reason: "unsupported-session" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fileSystem
            .makeTempDirectoryScoped({ prefix: "t3-snapshot-test-" })
            .pipe(
              Effect.mapError(
                (cause) => new DesktopSnapShotSetupError({ action, reason: "setup-failed", cause }),
              ),
            );
          const active = yield* Effect.tryPromise({
            try: () => activeWindow("darwin"),
            catch: (cause) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "setup-failed",
                step: "find-window",
                ...macCommandFailure(cause),
                appName: environment.displayName,
                cause,
              }),
          });
          if (!active)
            return yield* new DesktopSnapShotSetupError({
              action,
              reason: "setup-failed",
              step: "find-window",
              status: "missing",
            });
          yield* Effect.tryPromise({
            try: () =>
              captureMacWindowSnapshot(active, path.join(directory, "test.png"), {
                width: MAX_CAPTURE_WIDTH,
                height: MAX_CAPTURE_HEIGHT,
              }),
            catch: (cause) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "setup-failed",
                step: "capture-window",
                ...macCommandFailure(cause),
                appName: environment.displayName,
                cause,
              }),
          });
        }),
      );
      return;
    } else if (action === "install-kde-helper" || action === "remove-kde-helper") {
      if (captureMode(environment.platform) !== "portal" || !isKdeCaptureSession())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: () => new KdeCaptureSetup(kdeCapturePaths).perform(action),
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    } else if (action === "install-hyprland-helper" || action === "remove-hyprland-helper") {
      if (captureMode(environment.platform) !== "portal" || !isHyprlandCaptureSession())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: () => new HyprlandCaptureSetup(hyprlandCapturePaths).perform(action),
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    } else if (action === "allow-screen-recording" || action === "allow-accessibility") {
      if (environment.platform !== "darwin")
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      const owner = Electron.BrowserWindow.getFocusedWindow();
      if (action === "allow-accessibility") {
        const granted = Electron.systemPreferences.isTrustedAccessibilityClient(true);
        if (!granted && environment.isPackaged) {
          yield* Effect.promise(() =>
            Electron.shell
              .openExternal(MAC_PERMISSION_SETTINGS_URLS.accessibility)
              .catch(() => undefined),
          );
        }
      } else yield* Effect.promise(requestMacScreenCapturePermission);
      yield* permissions.showHelper(
        action === "allow-accessibility" ? "accessibility" : "screen-recording",
        owner,
      );
    } else if (action !== "retry-shortcut") {
      if (!hasGnomeSetup())
        return yield* new DesktopSnapShotSetupError({
          action,
          reason: "unsupported-session",
        });
      yield* Effect.tryPromise({
        try: async () => {
          const { GnomeCaptureSetup } = await import("./GnomeCaptureSetup.ts");
          const setup = new GnomeCaptureSetup(gnomeSetupPaths);
          try {
            await setup.perform(action);
          } finally {
            setup.close();
          }
        },
        catch: (error) =>
          new DesktopSnapShotSetupError({
            action,
            reason: "setup-failed",
            cause: error,
          }),
      });
    }
    if (action === "retry-shortcut") {
      const currentPortal = portalShortcut;
      if (currentPortal?.hasSession && !currentPortal.state.shortcutPending) {
        yield* Effect.tryPromise({
          try: () => currentPortal.configure(),
          catch: shortcutFailure,
        }).pipe(
          Effect.mapError(
            (error) =>
              new DesktopSnapShotSetupError({
                action,
                reason: "shortcut-permissions",
                cause: error.cause,
              }),
          ),
        );
      } else yield* applySettings(yield* Ref.get(settingsRef), null, true);
    }
  }, configurationMutex.withPermits(1));

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      releaseShortcut();
      flash.dispose();
      transition.dispose();
      closeLinuxFeedback();
      accessibilityProcessPool.close();
      regionSnapShotPool.close();
    }),
  );

  const configDesktop = Effect.fn("desktop.snapShot.configDesktop")(function* (
    action: "preview-config" | "apply-config",
  ) {
    if (captureMode(environment.platform) === "portal") {
      if (niriSocketPath()) return "niri" as const;
      if (isHyprlandCaptureSession()) return "hyprland" as const;
    }
    return yield* new DesktopSnapShotSetupError({
      action,
      reason: "unsupported-session",
    });
  });
  const previewConfig = Effect.fn("desktop.snapShot.previewConfig")(function* (
    request: DesktopCaptureConfigRequest,
    selectedPath?: string,
  ) {
    const desktop = yield* configDesktop("preview-config");
    return yield* Effect.tryPromise({
      try: async () => {
        const configPath =
          selectedPath ??
          (desktop === "niri"
            ? niriCaptureConfigPath(home)
            : (await hyprlandCaptureShortcut(linuxAppId, home)).shortcutConfigPath);
        return shortcutConfig.preview({ desktop, path: configPath, appId: linuxAppId }, request);
      },
      catch: (cause) =>
        new DesktopSnapShotSetupError({
          action: "preview-config",
          reason: "setup-failed",
          cause,
        }),
    });
  });
  const applyConfig = Effect.fn("desktop.snapShot.applyConfig")(function* (previewId: string) {
    const desktop = yield* configDesktop("apply-config");
    const result = yield* Effect.tryPromise({
      try: () => shortcutConfig.apply(previewId, desktop),
      catch: (cause) =>
        new DesktopSnapShotSetupError({
          action: "apply-config",
          reason: "setup-failed",
          cause,
        }),
    });
    if (result.backupPath) shortcutVerified = false;
    return result;
  });

  return DesktopSnapShot.of({
    initialize: configurationMutex.withPermits(1)(
      startupReady.close.pipe(
        Effect.andThen(clientSettings.get),
        Effect.flatMap((stored) =>
          applySettings(
            Option.getOrElse(stored, () => DEFAULT_CLIENT_SETTINGS),
            null,
          ),
        ),
        Effect.ignore,
        Effect.ensuring(startupReady.open),
      ),
    ),
    configure,
    requestPermissions,
    setup,
    previewConfig,
    applyConfig,
    state: startupReady.whenOpen(Ref.get(stateRef)).pipe(
      Effect.flatMap((state) =>
        state.mode === "portal"
          ? Effect.tryPromise({
              try: async () => {
                const { getLinuxCaptureSupport } = await import("./LinuxSnapShot.ts");
                return getLinuxCaptureSupport(linuxAppId);
              },
              catch: (cause) => new DesktopSnapShotError({ operation: "unsupported", cause }),
            }).pipe(
              Effect.map((support) => ({ ...state, ...support })),
              Effect.catch((error) =>
                Effect.succeed({
                  ...state,
                  message:
                    error.cause instanceof Error
                      ? error.cause.message
                      : "Could not check desktop capture support. Check your desktop session and try again.",
                }),
              ),
            )
          : environment.platform === "darwin"
            ? Effect.gen(function* () {
                const settings = yield* Ref.get(settingsRef);
                const macPermissions = currentMacPermissions();
                const message = settings.snapShotEnabled
                  ? macPermissionMessage(macPermissions, settings.snapShotIncludeAccessibility)
                  : null;
                const recovered =
                  message === null &&
                  state.message !== null &&
                  MAC_PERMISSION_MESSAGES.has(state.message)
                    ? yield* configurationMutex
                        .withPermits(1)(applySettings(settings, null, true))
                        .pipe(Effect.andThen(Ref.get(stateRef)))
                    : state;
                return { ...recovered, macPermissions, ...(message ? { message } : {}) };
              })
            : Effect.succeed(
                environment.platform === "win32" ? { ...state, windows: true } : state,
              ),
      ),
      Effect.flatMap((state) =>
        Effect.gen(function* () {
          const linuxDesktop =
            state.mode === "portal"
              ? (hostEnv.XDG_CURRENT_DESKTOP ?? "")
                  .toLowerCase()
                  .split(":")
                  .find(
                    (name) =>
                      name === "gnome" || name === "kde" || name === "niri" || name === "hyprland",
                  )
              : undefined;
          const gnomeExtension = hasGnomeSetup()
            ? yield* Effect.promise(async () => {
                const { GnomeCaptureSetup } = await import("./GnomeCaptureSetup.ts");
                const setup = new GnomeCaptureSetup(gnomeSetupPaths);
                try {
                  return await setup.state();
                } finally {
                  setup.close();
                }
              })
            : undefined;
          const kdeHelper =
            state.linuxBackend === "kde"
              ? yield* Effect.promise(() => new KdeCaptureSetup(kdeCapturePaths).state())
              : undefined;
          const hyprlandHelper =
            state.linuxBackend === "hyprland"
              ? yield* Effect.promise(() => new HyprlandCaptureSetup(hyprlandCapturePaths).state())
              : undefined;
          const hyprlandShortcut =
            state.linuxBackend === "hyprland"
              ? yield* Effect.promise(() => hyprlandCaptureShortcut(linuxAppId, home))
              : undefined;
          return {
            ...state,
            ...portalShortcut?.state,
            ...(linuxDesktop ? { linuxDesktop } : {}),
            ...(gnomeExtension ? { gnomeExtension } : {}),
            ...(hyprlandHelper
              ? {
                  hyprlandHelper,
                  linuxFeedbackAvailable:
                    hyprlandHelper.status === "ready" && hyprlandHelper.feedbackAvailable === true,
                }
              : {}),
            ...hyprlandShortcut,
            ...(state.linuxBackend === "niri"
              ? { shortcutConfigPath: niriCaptureConfigPath(home) }
              : {}),
            ...(kdeHelper
              ? {
                  kdeHelper,
                  linuxFeedbackAvailable:
                    kdeHelper.status === "ready" && kdeHelper.feedbackAvailable === true,
                }
              : {}),
            shortcutVerified,
          };
        }),
      ),
    ),
    checkShortcut,
    setShortcutSuppressed,
    capture: startupReady.whenOpen(capture),
    listPending: fileSystem.readDirectory(captureDirectory).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(cause),
      }),
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((name) => name.endsWith(".json") && !name.endsWith(".json.tmp")),
          (name) =>
            fileSystem.readFileString(path.join(captureDirectory, name)).pipe(
              Effect.flatMap(decodePendingCaptureJson),
              Effect.orElseSucceed(() => undefined),
            ),
          { concurrency: "unbounded" },
        ),
      ),
      Effect.map((captures) =>
        captures
          .filter((capture) => capture !== undefined)
          .sort((left, right) => left.source.capturedAt.localeCompare(right.source.capturedAt)),
      ),
      Effect.mapError((cause) => new DesktopSnapShotError({ operation: "list-pending", cause })),
    ),
    read: Effect.fn("DesktopSnapShot.read")(
      function* (id) {
        const metadata = yield* fileSystem
          .readFileString(path.join(captureDirectory, `${id}.json`))
          .pipe(Effect.flatMap(decodePendingCaptureJson));
        const png = yield* fileSystem.readFile(path.join(captureDirectory, `${id}.png`));
        return {
          ...metadata,
          dataUrl: `data:image/png;base64,${Base64.encode(png)}`,
        };
      },
      (effect, id) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new DesktopSnapShotError({ operation: "read", captureId: id, cause }),
          ),
        ),
    ),
    setReceivingPopout: Effect.fn("DesktopSnapShot.setReceivingPopout")(function (id, name) {
      return Effect.suspend(() => {
        receivingPopout = { id, name };
        return desktopWindow.prepareCaptureReveal(name);
      });
    }),
    setAnimationDestination: Effect.fn("DesktopSnapShot.setAnimationDestination")(
      function (id, destination) {
        return Effect.promise(async () => {
          const { targetWindow, ...frame } = destination;
          if (linuxFeedback?.id === id) {
            if (frame.relativeFrame && targetWindow && linuxFeedback.window === targetWindow) {
              linuxFeedback.stopWatchingWindow ??= watchWindowGone(targetWindow, () =>
                closeLinuxFeedback(id),
              );
              await linuxFeedback.feedback
                .animateTo(frame.relativeFrame)
                .catch(() => closeLinuxFeedback(id));
            } else {
              closeLinuxFeedback(id);
            }
            return;
          }
          transition.animateTo(id, frame, targetWindow);
          await transition.waitForLanding(id);
        });
      },
    ),
    dismissAnimation: Effect.fn("DesktopSnapShot.dismissAnimation")(function (id) {
      return Effect.sync(() => {
        closeLinuxFeedback(id);
        transition.dismiss(id);
      });
    }),
    acknowledge: Effect.fn("DesktopSnapShot.acknowledge")(function (id) {
      return Effect.promise(async () => {
        await completeLinuxFeedback(id);
        await transition.complete(id);
      }).pipe(
        Effect.andThen(
          Effect.all(
            [
              fileSystem.remove(path.join(captureDirectory, `${id}.json`), { force: true }),
              fileSystem.remove(path.join(captureDirectory, `${id}.png`), { force: true }),
            ],
            { concurrency: "unbounded", discard: true },
          ),
        ),
        Effect.mapError(
          (cause) => new DesktopSnapShotError({ operation: "acknowledge", captureId: id, cause }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(DesktopSnapShot, make);
