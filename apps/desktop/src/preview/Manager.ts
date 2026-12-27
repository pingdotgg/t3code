// oxlint-disable-next-line effecttsgo/node-builtin-import -- FileSystem.copyFile cannot request an exclusive copy.
import * as NodeFSP from "node:fs/promises";
import * as NodeZlib from "node:zlib";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  DesktopPreviewAnnotationVoiceEventSchema,
  DesktopPreviewRecordingInputSchema,
  DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER,
  type DesktopPreviewAnnotationTheme,
  type DesktopPreviewAnnotationVoiceConfig,
  type DesktopPreviewAnnotationVoiceState,
  type DesktopPreviewColorScheme,
  type DesktopPreviewFavicon,
  type DesktopPreviewFindResultEvent,
  type DesktopPreviewOpenLinkEvent,
  type DesktopPreviewPointerEvent,
  type PreviewAnnotationPayload,
  type PreviewAnnotationRect,
  type PreviewAnnotationSubmissionResult,
  type DesktopPreviewRecordingArtifact,
  type DesktopPreviewRecordingFrame,
  type DesktopPreviewRecordingInputEvent,
  type DesktopPreviewScreenshotArtifact,
  type DesktopPreviewTabDefaults,
} from "@t3tools/contracts/ipc";
import type { PreviewForwardedShortcut } from "@t3tools/contracts/keybindings";
import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { matchesKeybindingShortcut, resolveEventKeys } from "@t3tools/shared/keybindings";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { BrowserWindow, app, type Session, nativeImage, shell, webContents } from "electron";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { msg } from "gt-i18n";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { writeClipboardPng } from "../electron/ElectronClipboard.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import {
  MENU_ACTION_CHANNEL,
  PREVIEW_ANNOTATION_VOICE_EVENT_CHANNEL,
  PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopBrowserHost from "./DesktopBrowserHost.ts";
import { flattenBitmapOntoWhite } from "./flattenOntoWhite.ts";
import * as PreviewPasskeys from "./Passkeys.ts";
import * as BrowserSession from "./BrowserSession.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_SEND_ENABLED_CHANNEL,
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  HUMAN_INPUT_CHANNEL,
  KEEPS_PAGE_LOADED_GLOBAL,
  PAGE_UNHANDLED_SHORTCUT_CHANNEL,
  PREPARE_UNLOAD_GLOBAL,
  RECORDING_CURSOR_CHANNEL,
  RECORDING_INPUT_CHANNEL,
  RECORDING_CONTROLLER_CHANNEL,
  RECORDING_POINTER_CHANNEL,
  RESTORE_SESSION_STORAGE_CHANNEL,
  RESTORES_PAGE_ARGUMENT,
  SAVE_SESSION_STORAGE_CHANNEL,
  START_PICK_CHANNEL,
  TEXT_FIELD_SELECTOR,
  THUMB_PRESS_CHANNEL,
  type SavedSessionStorage,
} from "./GuestProtocol.ts";
import { isPreviewAnnotationPayload } from "./PickedElementPayload.ts";
import { captureFavicon, safeHttpOrigin, selectFaviconCandidates } from "./FaviconCapture.ts";
import { DEFAULT_RECORDING_INPUT_OPTIONS, type RecordingInputOptions } from "./RecordingInput.ts";
import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";
import pictureInPictureHtml from "./pictureInPicture.html?raw";

export type PreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export interface PreviewTabState {
  tabId: string;
  webContentsId: number | null;
  navStatus: PreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  audible: boolean;
  controller: "human" | "agent" | "none";
  capturing: boolean;
  viewerSize: { readonly width: number; readonly height: number } | null;
  favicon?: DesktopPreviewFavicon;
  serverTab?: { readonly threadId: string; readonly tabId: string };
  updatedAt: string;
}

const ZOOM_LEVELS: ReadonlyArray<number> = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0,
];

const DEFAULT_ZOOM_FACTOR = 1.0;
const ZOOM_EPSILON = 0.001;
const RECORDING_ARM_GRACE_MS = 10_000;
const PICTURE_IN_PICTURE_FRAME_INTERVAL_MS = Math.ceil(1_000 / 12);
const PICTURE_IN_PICTURE_JPEG_QUALITY = 80;
// Cold guests can reject capturePage with UnknownVizError or stall; bound each attempt.
const CAPTURE_PAGE_RETRY_ATTEMPTS = 3;
const CAPTURE_PAGE_RETRY_DELAY_MS = 120;
const CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS = 1_000;
const BUSY_PAGE_PROBE_MS = 1_000;
const PAGE_UNLOAD_TIMEOUT_MS = 5_000;
/** The `src` of a webview that brings the tab's unloaded page back. */
const unloadedTabSrc = (tabId: string) =>
  `about:blank#t3-unloaded-tab=${encodeURIComponent(tabId)}`;
/** Web components keep their players and editors in shadow roots, which a document query skips. */
const FIND_IN_OPEN_ROOTS = `(selector) => {
  const roots = [document];
  for (const root of roots)
    for (const { shadowRoot } of root.querySelectorAll("*")) if (shadowRoot) roots.push(shadowRoot);
  return roots.flatMap((root) => [...root.querySelectorAll(selector)]);
}`;
/** Audio can fall silent between tracks, when Chromium no longer calls the page audible. */
const FRAME_PLAYS_MEDIA = `(${FIND_IN_OPEN_ROOTS})("video, audio").some(
  (media) => !media.paused && !media.muted,
)`;
/**
 * The preload runs only in the main frame, so an embedded editor is asked directly. Chromium cannot
 * say whether its text is new, so any text in a frame a person used keeps the page.
 */
const FRAME_KEEPS_PAGE_LOADED = `navigator.userActivation.hasBeenActive && ((find) => {
  if (
    find(${JSON.stringify(TEXT_FIELD_SELECTOR)}).some((field) => field.value.trim() !== "") ||
    find("[contenteditable], body").some(
      (editor) => editor.isContentEditable && editor.textContent.trim() !== "",
    )
  )
    return true;
  const event = document.createEvent("BeforeUnloadEvent");
  event.initEvent("beforeunload", false, true);
  window.dispatchEvent(event);
  return event.defaultPrevented || event.returnValue !== "";
})(${FIND_IN_OPEN_ROOTS})`;
/** The world Electron runs an isolated preload in. */
const PRELOAD_WORLD_ID = 999;
interface UnloadedPage {
  readonly history: Electron.RestoreOptions;
  readonly sessionStorage: SavedSessionStorage | null;
}
const PICTURE_IN_PICTURE_INITIAL_WIDTH = 480;
const PICTURE_IN_PICTURE_INITIAL_HEIGHT = 320;
const PICTURE_IN_PICTURE_MIN_WIDTH = 240;
const PICTURE_IN_PICTURE_MIN_HEIGHT = 160;
const PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON = 0.002;
const MAX_ARTIFACT_SITE_SLUG_LENGTH = 80;
const requestRecordingCaptureExpression = (tabId: string): string =>
  `globalThis[${JSON.stringify(DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER)}]?.(${JSON.stringify(tabId)}) === true`;
const DEFAULT_ANNOTATION_THEME: DesktopPreviewAnnotationTheme = {
  colorScheme: "light",
  radius: "0.625rem",
  background: "white",
  foreground: "oklch(0.269 0 0)",
  popover: "white",
  popoverForeground: "oklch(0.269 0 0)",
  primary: "oklch(0.488 0.217 264)",
  primaryForeground: "white",
  muted: "rgb(0 0 0 / 4%)",
  mutedForeground: "oklch(0.556 0 0)",
  accent: "rgb(0 0 0 / 4%)",
  accentForeground: "oklch(0.269 0 0)",
  border: "rgb(0 0 0 / 8%)",
  input: "rgb(0 0 0 / 10%)",
  ring: "oklch(0.488 0.217 264)",
  fontSans: "system-ui, sans-serif",
  fontMono: "ui-monospace, monospace",
};

const pictureInPictureDataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(pictureInPictureHtml)}`;

const fitPictureInPictureContentSize = (
  current: ReadonlyArray<number>,
  aspectRatio: number,
): readonly [width: number, height: number] => {
  const currentWidth = Math.max(1, current[0] ?? PICTURE_IN_PICTURE_INITIAL_WIDTH);
  const currentHeight = Math.max(1, current[1] ?? PICTURE_IN_PICTURE_INITIAL_HEIGHT);
  const currentArea = currentWidth * currentHeight;
  let width = Math.sqrt(currentArea * aspectRatio);
  let height = width / aspectRatio;
  const minimumScale = Math.max(
    1,
    PICTURE_IN_PICTURE_MIN_WIDTH / width,
    PICTURE_IN_PICTURE_MIN_HEIGHT / height,
  );
  width *= minimumScale;
  height *= minimumScale;
  return [Math.round(width), Math.round(height)];
};

const recordingFileExtension = (mimeType: string): string => {
  const subtype = mimeType.split(";", 1)[0]?.trim().toLowerCase().split("/")[1] ?? "";
  const extension = subtype.replace(/^x-/, "").replace(/[^a-z0-9]/g, "");
  return extension || "video";
};

const artifactSiteSlug = (rawUrl: string): string => {
  try {
    const url = new URL(rawUrl);
    const slug = url.hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_ARTIFACT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

interface PreviewOperationContext {
  readonly operation: string;
  readonly tabId?: string;
  readonly webContentsId?: number;
  readonly artifactPath?: string;
}

const normalizeCaptureRect = (value: unknown): PreviewAnnotationRect | null => {
  if (typeof value !== "object" || value === null) return null;
  const rect = value as Record<string, unknown>;
  const x = rect["x"];
  const y = rect["y"];
  const width = rect["width"];
  const height = rect["height"];
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
};

// A webview guest's base is transparent. The white base override does not survive a
// cross-site frame added after load (as chat widgets do) or a debugger reattach, and
// setting it again only reaches the next document, so captures are flattened instead.
const flattenOntoWhite = (image: Electron.NativeImage) => {
  const bitmap = image.toBitmap();
  if (!flattenBitmapOntoWhite(bitmap)) return image;
  return nativeImage.createFromBitmap(bitmap, { ...image.getSize(), scaleFactor: 1 });
};

const flattenScreenshotOntoWhite = (pngBase64: string) => {
  const image = nativeImage.createFromBuffer(Buffer.from(pngBase64, "base64"));
  const flattened = flattenOntoWhite(image);
  return flattened === image ? pngBase64 : flattened.toPNG().toString("base64");
};

// capturePage returns a 1x NativeImage containing device pixels, so crop() uses
// CSS coordinates scaled by the guest's devicePixelRatio (including page zoom).
const cropAnnotationScreenshot = (
  image: Electron.NativeImage,
  cropRect: PreviewAnnotationRect | null,
  devicePixelRatio: number,
  targetRects: ReadonlyArray<PreviewAnnotationRect>,
): PreviewAnnotationPayload["screenshot"] => {
  const full = image.getSize();
  if (full.width <= 0 || full.height <= 0) return null;
  const scale = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  // Padding or a union of offscreen targets can overlap an empty viewport area.
  // A zero-width/height SVG line can still paint at the top or left edge.
  if (
    targetRects.length > 0 &&
    !targetRects.some(
      (rect) =>
        (rect.width > 0 || rect.height > 0) &&
        rect.x * scale < full.width &&
        rect.y * scale < full.height &&
        (rect.width === 0 ? rect.x >= 0 : rect.x + rect.width > 0) &&
        (rect.height === 0 ? rect.y >= 0 : rect.y + rect.height > 0),
    )
  ) {
    return null;
  }
  if (!cropRect) {
    return {
      dataUrl: image.toDataURL(),
      width: full.width,
      height: full.height,
      cropRect: { x: 0, y: 0, width: full.width, height: full.height },
    };
  }
  const x = Math.max(0, Math.floor(cropRect.x * scale));
  const y = Math.max(0, Math.floor(cropRect.y * scale));
  const right = Math.min(full.width, Math.ceil((cropRect.x + cropRect.width) * scale));
  const bottom = Math.min(full.height, Math.ceil((cropRect.y + cropRect.height) * scale));
  // A target scrolled out of view has no pixels in this capture. Clamping its
  // origin onto the edge would attach an unrelated strip as a successful crop.
  if (right <= x || bottom <= y) return null;
  const cropped = image.crop({
    x,
    y,
    width: right - x,
    height: bottom - y,
  });
  const size = cropped.getSize();
  if (size.width <= 0 || size.height <= 0) return null;
  return { dataUrl: cropped.toDataURL(), width: size.width, height: size.height, cropRect };
};

// An invalid color space skips costly P3-to-sRGB conversion; fingerprints need no color accuracy.
const FINGERPRINT_BITMAP_OPTIONS: Electron.ToBitmapOptions = {
  colorSpace: { primaries: "invalid", transfer: "invalid", matrix: "invalid", range: "invalid" },
};

/** Empty readPixels results have no fingerprint and must be treated as changed frames. */
const fingerprintCapturedFrame = (image: Electron.NativeImage, size: Electron.Size) => {
  let bitmap: Buffer;
  try {
    bitmap = image.toBitmap(FINGERPRINT_BITMAP_OPTIONS);
  } catch {
    return null;
  }
  if (bitmap.byteLength === 0) return null;
  return `${size.width}x${size.height}:${NodeZlib.crc32(bitmap)}`;
};

const findZoomStep = (current: number): number => {
  const index = ZOOM_LEVELS.findIndex(
    (level) => Math.abs(level - current) < ZOOM_EPSILON || level > current,
  );
  if (index < 0) return ZOOM_LEVELS.length - 1;
  return Math.abs(ZOOM_LEVELS[index]! - current) < ZOOM_EPSILON ? index : index - 1;
};

const normalizeZoomFactor = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_ZOOM_FACTOR;
  let closest = ZOOM_LEVELS[0]!;
  for (const level of ZOOM_LEVELS) {
    if (Math.abs(level - value) < Math.abs(closest - value)) closest = level;
  }
  return closest;
};

const nextZoomLevel = (current: number, direction: "in" | "out"): number => {
  const step = findZoomStep(current);
  if (direction === "in") {
    return ZOOM_LEVELS[Math.min(step + 1, ZOOM_LEVELS.length - 1)] ?? current;
  }
  return ZOOM_LEVELS[Math.max(step - 1, 0)] ?? current;
};

type Listener = (tabId: string, state: PreviewTabState) => Effect.Effect<void>;

type PreviewInputSignal =
  | { readonly kind: "pointer"; readonly x: number; readonly y: number; readonly button: number }
  | { readonly kind: "key"; readonly key: string; readonly code: string };

interface ManagedListeners {
  readonly attachmentId: symbol;
  readonly cancelFaviconCapture: () => void;
  readonly scope: Scope.Closeable;
  readonly webContents: Electron.WebContents;
}

// Each still-image request owns a separate, short-lived rendering lease.
type FrameCaptureConsumer = "picture-in-picture" | "recording" | symbol;

interface FrameCaptureSession {
  readonly recordingInputOptions?: RecordingInputOptions;
  readonly scope: Scope.Closeable | null;
  readonly consumers: ReadonlySet<FrameCaptureConsumer>;
  readonly unthrottledWebContentsIds: ReadonlySet<number>;
  readonly lastPictureInPictureFingerprint: string | null;
}

interface PictureInPictureSession {
  readonly window: BrowserWindow;
  readonly webContentsId: number;
  readonly ready: Deferred.Deferred<void, PreviewManagerError>;
  readonly initializationScope: Scope.Closeable;
}

interface PendingRecording {
  readonly tabId: string;
  readonly webContents: Electron.WebContents;
  readonly requestingFrameTreeNodeId: number;
  readonly armedAtMillis: number;
}

interface PickSession {
  readonly voiceSessionId?: string | undefined;
  readonly cancel: Effect.Effect<void>;
}

const decodeAnnotationVoiceEvent = Schema.decodeUnknownOption(
  DesktopPreviewAnnotationVoiceEventSchema,
);

interface BrowserControlSession {
  readonly webContentsId: number;
  // Retain the attached Debugger to prevent GC crashes (electron/electron#53376); wc.debugger throws after destruction.
  readonly debugger: Electron.Debugger;
  readonly semaphore: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
  ) => void;
}

const isRecordingInput = Schema.is(DesktopPreviewRecordingInputSchema);

type RecordingInputListener = (event: DesktopPreviewRecordingInputEvent) => Effect.Effect<void>;

type PointerEventListener = (event: DesktopPreviewPointerEvent) => Effect.Effect<void>;

type OpenLinkListener = (event: DesktopPreviewOpenLinkEvent) => Effect.Effect<void>;

type FindResultListener = (event: DesktopPreviewFindResultEvent) => Effect.Effect<void>;

const PAGE_FIRST_FORWARDED_COMMANDS: ReadonlySet<PreviewForwardedShortcut["command"]> = new Set([
  "preview.find",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
]);

const decodePageShortcutKeys = Schema.decodeUnknownOption(
  Schema.Struct({
    key: Schema.String,
    code: Schema.String,
    metaKey: Schema.Boolean,
    ctrlKey: Schema.Boolean,
    shiftKey: Schema.Boolean,
    altKey: Schema.Boolean,
  }),
);

// about:blank inherits relaxed guest preferences; external editor schemes must reach the OS handler.
const POPUP_PROTOCOLS = new Set(["http:", "https:"]);

// Main-process loadURL bypasses Chromium's renderer-side restrictions on local and inline URLs.
const IN_PLACE_DENIED_PROTOCOLS = new Set([
  "about:",
  "chrome:",
  "data:",
  "devtools:",
  "file:",
  "filesystem:",
  "javascript:",
  "view-source:",
]);

/**
 * A detached DevTools window has no menu bar off macOS, so menu shortcuts miss it, and Electron
 * emits no `before-input-event` for it. Only its own page sees the key.
 */
const CLOSE_DEVTOOLS_ON_CTRL_W = `addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "w" || !event.ctrlKey) return;
  if (event.altKey || event.shiftKey || event.metaKey) return;
  event.preventDefault();
  window.close();
}, true)`;

/** Popups bypass will-attach-webview hardening, so they are isolated and sandboxed here. */
const POPUP_WINDOW_OPTIONS = {
  webPreferences: {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
} satisfies Electron.BrowserWindowConstructorOptions;

/**
 * OAuth needs a surviving popup opener. `blob:`, app links (behind the session's `openExternal`
 * prompt) and form POSTs stay in place.
 */
export const previewWindowOpenAction = (details: {
  readonly url: string;
  readonly disposition: Electron.HandlerDetails["disposition"];
  readonly postBody?: Electron.PostBody;
}): "popup" | "new-tab" | "navigate" | "deny" => {
  const protocol = URL.parse(details.url)?.protocol;
  // MSAL redirects on a denied blank popup; navigating the tab would destroy that fallback.
  if (protocol === undefined || IN_PLACE_DENIED_PROTOCOLS.has(protocol)) return "deny";
  if (!POPUP_PROTOCOLS.has(protocol)) return "navigate";
  if (details.disposition === "new-window") return "popup";
  return !details.postBody &&
    (details.disposition === "foreground-tab" || details.disposition === "background-tab")
    ? "new-tab"
    : "navigate";
};

const isPreviewRefreshShortcut = (input: Electron.Input, platform: NodeJS.Platform): boolean =>
  input.type === "keyDown" &&
  (platform === "darwin" ? input.meta && !input.control : input.control && !input.meta) &&
  !input.shift &&
  !input.alt &&
  /^\p{L}$/u.test(input.key) &&
  resolveEventKeys({
    key: input.key,
    code: input.code,
    metaKey: input.meta,
    ctrlKey: input.control,
    shiftKey: input.shift,
    altKey: input.alt,
  }).has("r");

const isPreviewEditingShortcut = (input: Electron.Input, platform: NodeJS.Platform): boolean => {
  const isMac = platform === "darwin";
  if (isMac ? !input.meta || input.control : !input.control || input.meta) return false;

  const key = input.key.toLowerCase();
  // Option changes the DOM key for macOS Paste and Match Style (for example, to ◊).
  if (isMac && input.alt && input.shift && input.code === "KeyV") return true;
  if (key === "v" && input.shift) return input.alt === isMac;
  if (input.alt) return false;
  if (key === "z") return !input.shift || platform !== "win32";
  if (input.shift) return false;
  return (
    key === "a" ||
    key === "c" ||
    key === "v" ||
    key === "x" ||
    (key === "y" && platform === "win32")
  );
};

// The app menu's Settings accelerator ("CmdOrCtrl+,") stays live from a focused page on every layout.
const isPreviewSettingsShortcut = (input: Electron.Input, platform: NodeJS.Platform): boolean =>
  (platform === "darwin" ? input.meta && !input.control : input.control && !input.meta) &&
  !input.shift &&
  !input.alt &&
  input.key === ",";

const isPreviewInputSignal = (value: unknown): value is PreviewInputSignal => {
  if (typeof value !== "object" || value === null || !("kind" in value)) return false;
  if (value.kind === "pointer") {
    return (
      "x" in value &&
      typeof value.x === "number" &&
      "y" in value &&
      typeof value.y === "number" &&
      "button" in value &&
      typeof value.button === "number"
    );
  }
  return (
    value.kind === "key" &&
    "key" in value &&
    typeof value.key === "string" &&
    "code" in value &&
    typeof value.code === "string"
  );
};

const makeNativeOperations = Effect.fn("PreviewManager.makeOperations")(function* (
  artifactDirectory: string,
  pictureInPicturePreloadPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  const hostPlatform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const parentScope = yield* Scope.Scope;
  const browserHost = yield* DesktopBrowserHost.DesktopBrowserHost;
  const browserSession = yield* BrowserSession.BrowserSession;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const resolvedArtifactDirectory = path.resolve(artifactDirectory);
  // Captures this process saved, by id, with the identity of the file it wrote: the only files
  // readArtifact will open.
  const savedArtifacts = new Map<
    string,
    { readonly path: string; readonly dev: bigint; readonly ino: bigint; readonly size: bigint }
  >();
  // Creates the capture exclusively and takes its identity from the writing handle, so a file
  // swapped in after the write is never registered. It registers only once that handle closed.
  const writeSavedArtifact = (
    id: string,
    data: Uint8Array,
    errorContext: PreviewOperationContext & { readonly artifactPath: string },
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(errorContext.artifactPath, { flag: "wx" });
        yield* file.writeAll(data);
        return yield* file.stat;
      }),
    ).pipe(
      Effect.mapError((cause) => new PreviewOperationError({ ...errorContext, cause })),
      // The platform reports a failed close as a defect; the capture may be incomplete.
      Effect.catchDefect((cause) =>
        Effect.fail(new PreviewOperationError({ ...errorContext, cause })),
      ),
      Effect.map((info) => {
        if (info.type === "File" && Option.isSome(info.ino)) {
          savedArtifacts.set(id, {
            path: errorContext.artifactPath,
            dev: info.dev,
            ino: info.ino.value,
            size: info.size,
          });
        }
      }),
    );

  let forwardedShortcuts: ReadonlyArray<PreviewForwardedShortcut> = [];
  const annotationThemeRef = yield* Ref.make(DEFAULT_ANNOTATION_THEME);
  const annotationSendEnabled = new Map<string, boolean>();
  const mainWindowRef = yield* Ref.make<Option.Option<BrowserWindow>>(Option.none());
  const tabsRef = yield* SynchronizedRef.make<ReadonlyMap<string, PreviewTabState>>(new Map());
  const attachedRef = yield* Ref.make<ReadonlyMap<number, ManagedListeners>>(new Map());
  const listenersRef = yield* Ref.make<ReadonlySet<Listener>>(new Set());
  const pointerEventListenersRef = yield* Ref.make<ReadonlySet<PointerEventListener>>(new Set());
  const openLinkListenersRef = yield* Ref.make<ReadonlySet<OpenLinkListener>>(new Set());
  const findResultListenersRef = yield* Ref.make<ReadonlySet<FindResultListener>>(new Set());
  const recordingInputListenersRef = yield* Ref.make<ReadonlySet<RecordingInputListener>>(
    new Set(),
  );
  const pickSessionsRef = yield* Ref.make<ReadonlyMap<string, PickSession>>(new Map());
  const controlSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<number, BrowserControlSession>
  >(new Map());
  const frameCaptureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, FrameCaptureSession>
  >(new Map());
  const pictureInPictureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, PictureInPictureSession>
  >(new Map());
  const pictureInPictureAspectRatiosRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const pictureInPictureMutationSemaphore = yield* Semaphore.make(1);
  const closingTabIdsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Legacy tab capture is unsupported (electron/electron#44618); recording uses setDisplayMediaRequestHandler.
  let pendingRecording: PendingRecording | null = null;
  const displayMediaHandlerSessions = new WeakSet<Session>();
  let frameCaptureWindowOpen = true;
  let currentMainWindow: BrowserWindow | undefined;
  /** Guests this window's toolbar, shortcut or mouse buttons are leaving, until the navigation starts or the page blocks it. */
  const leavingGuests = new Set<number>();
  let mainWindowCleanupFiber: Fiber.Fiber<void, never> | undefined;
  const tabLifecycleLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const tabLifecycleGenerations = new Map<string, number>();
  // A guest can fail its first load before registerWebview installs its tab listeners.
  const guestLoadFailures = new Map<number, PreviewAutomationLoadError>();
  /** By `src`, kept until its next guest registers: one that dies while it restores needs the page again. */
  const unloadedPages = new Map<string, UnloadedPage>();
  const restoringGuests = new WeakMap<Electron.WebContents, UnloadedPage>();
  const shownTabs = new Set<string>();

  const attempt = <A>(errorContext: PreviewOperationContext, evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
    });
  const attemptPromise = <A>(
    errorContext: PreviewOperationContext,
    evaluate: () => PromiseLike<A>,
  ) =>
    Effect.tryPromise({
      try: evaluate,
      catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
    });
  const capturePageWithRetry = Effect.fn("PreviewManager.capturePageWithRetry")(function* (
    errorContext: PreviewOperationContext,
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const requireCurrentGuest = Effect.gen(function* () {
      const tabs = yield* SynchronizedRef.get(tabsRef);
      if (wc.isDestroyed() || tabs.get(tabId)?.webContentsId !== wc.id) {
        return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId: wc.id });
      }
    });
    const capture = Effect.gen(function* () {
      yield* requireCurrentGuest;
      const image = yield* Effect.tryPromise({
        try: (_signal) => browserHost.capturePage(wc),
        catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
      }).pipe(
        Effect.timeout(CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS),
        Effect.catchTags({
          TimeoutError: (cause) =>
            Effect.fail(new PreviewOperationError({ ...errorContext, cause })),
        }),
      );
      yield* requireCurrentGuest;
      return image;
    });
    return yield* capture.pipe(
      Effect.retry({
        times: CAPTURE_PAGE_RETRY_ATTEMPTS - 1,
        schedule: Schedule.spaced(CAPTURE_PAGE_RETRY_DELAY_MS),
        while: isPreviewOperationError,
      }),
    );
  });
  const currentIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const currentMillis = Clock.currentTimeMillis;
  const replaceMap = <K, V>(
    source: ReadonlyMap<K, V>,
    update: (copy: Map<K, V>) => void,
  ): ReadonlyMap<K, V> => {
    const copy = new Map(source);
    update(copy);
    return copy;
  };
  const withTabLifecycleLock = <A, E, R>(
    tabId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lifecycle = tabLifecycleLocks.get(tabId) ?? {
        semaphore: Semaphore.makeUnsafe(1),
        users: 0,
      };
      lifecycle.users += 1;
      tabLifecycleLocks.set(tabId, lifecycle);
      return lifecycle.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lifecycle.users -= 1;
            if (lifecycle.users === 0 && tabLifecycleLocks.get(tabId) === lifecycle) {
              tabLifecycleLocks.delete(tabId);
            }
          }),
        ),
      );
    });
  const setWindowBackgroundThrottling = Effect.fnUntraced(function* (
    window: BrowserWindow,
    enabled: boolean,
  ) {
    if (window.isDestroyed()) return;
    yield* attempt({ operation: "frameCapture.setBackgroundThrottling" }, () =>
      holdBackgroundThrottlingOff(window.webContents, "frame-capture", !enabled),
    );
  });
  const setFrameCaptureBackgroundThrottling = Effect.fnUntraced(function* (enabled: boolean) {
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (Option.isNone(mainWindow)) return;
    yield* setWindowBackgroundThrottling(mainWindow.value, enabled);
  });
  const setFrameCaptureWebContentsBackgroundThrottling = Effect.fnUntraced(function* (
    wc: Electron.WebContents,
    enabled: boolean,
  ) {
    if (wc.isDestroyed()) return;
    yield* attempt(
      {
        operation: "frameCapture.setBackgroundThrottling",
        webContentsId: wc.id,
      },
      () => wc.setBackgroundThrottling(enabled),
    );
  });
  const restoreFrameCaptureWebContentsBackgroundThrottling = Effect.fnUntraced(function* (
    webContentsIds: ReadonlySet<number>,
  ) {
    yield* Effect.forEach(
      webContentsIds,
      (webContentsId) => {
        const wc = webContents.fromId(webContentsId);
        if (!wc || wc.isDestroyed()) return Effect.void;
        return setFrameCaptureWebContentsBackgroundThrottling(wc, true).pipe(
          Effect.retry({ times: 2 }),
          Effect.catch((error) =>
            Effect.logWarning("Failed to restore preview webview frame capture throttling.", {
              webContentsId,
              error,
            }),
          ),
        );
      },
      { concurrency: "unbounded", discard: true },
    );
  });
  const keepFrameCaptureWebContentsUnthrottled = Effect.fnUntraced(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    yield* SynchronizedRef.modifyEffect(frameCaptureSessionsRef, (sessions) => {
      const current = sessions.get(tabId);
      if (!current || current.unthrottledWebContentsIds.has(wc.id)) {
        return Effect.succeed([undefined, sessions] as const);
      }
      return setFrameCaptureWebContentsBackgroundThrottling(wc, false).pipe(
        Effect.tap(() =>
          Effect.gen(function* () {
            if (!current.consumers.has("recording")) return;
            const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
            yield* attempt({ operation: "recording.cursor", tabId, webContentsId: wc.id }, () =>
              wc.send(
                RECORDING_CURSOR_CHANNEL,
                true,
                current.recordingInputOptions,
                tab?.controller,
              ),
            );
          }),
        ),
        Effect.map(
          () =>
            [
              undefined,
              replaceMap(sessions, (copy) => {
                copy.set(tabId, {
                  ...current,
                  unthrottledWebContentsIds: new Set([...current.unthrottledWebContentsIds, wc.id]),
                });
              }),
            ] as const,
        ),
      );
    });
  });
  const stopFrameCapture = Effect.fn("PreviewManager.stopFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    yield* SynchronizedRef.modifyEffect(frameCaptureSessionsRef, (sessions) =>
      Effect.gen(function* () {
        const current = sessions.get(tabId);
        if (!current || !current.consumers.has(consumer)) {
          return [undefined, sessions] as const;
        }
        if (consumer === "recording") {
          const serverTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.serverTab;
          if (serverTab) browserHost.setRecording(serverTab, false);
          yield* Effect.forEach(current.unthrottledWebContentsIds, (id) =>
            attempt({ operation: "recording.cursor", tabId, webContentsId: id }, () => {
              const contents = webContents.fromId(id);
              if (contents && !contents.isDestroyed())
                contents.send(RECORDING_CURSOR_CHANNEL, false);
            }).pipe(Effect.ignore),
          );
        }
        const consumers = new Set(current.consumers);
        consumers.delete(consumer);
        if (consumers.size > 0) {
          return [
            consumer === "picture-in-picture" ? current.scope : undefined,
            replaceMap(sessions, (copy) => {
              copy.set(tabId, {
                ...current,
                scope: consumer === "picture-in-picture" ? null : current.scope,
                consumers,
                lastPictureInPictureFingerprint:
                  consumer === "picture-in-picture"
                    ? null
                    : current.lastPictureInPictureFingerprint,
              });
            }),
          ] as const;
        }
        const remainingSessions = replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        });
        yield* restoreFrameCaptureWebContentsBackgroundThrottling(
          current.unthrottledWebContentsIds,
        );
        if (remainingSessions.size === 0) {
          yield* setFrameCaptureBackgroundThrottling(true).pipe(
            Effect.retry({ times: 2 }),
            Effect.catch((error) =>
              Effect.logWarning("Failed to restore preview frame capture throttling.", { error }),
            ),
          );
        }
        return [current.scope, remainingSessions] as const;
      }),
    ).pipe(
      Effect.flatMap((captureScope) =>
        captureScope ? Scope.close(captureScope, Exit.void).pipe(Effect.ignore) : Effect.void,
      ),
      Effect.uninterruptible,
    );
  });

  const stopAllRecordings = Effect.fn("PreviewManager.stopAllRecordings")(function* () {
    pendingRecording = null;
    const sessions = yield* SynchronizedRef.get(frameCaptureSessionsRef);
    yield* Effect.forEach(sessions.keys(), (tabId) => stopFrameCapture(tabId, "recording"), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const deliverEvent = (
    eventKind: "state-change" | "recording-input" | "pointer-event" | "open-link" | "find-result",
    tabId: string,
    delivery: () => Effect.Effect<void>,
  ) =>
    Effect.suspend(delivery).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning("Desktop preview event listener failed.", {
            eventKind,
            tabId,
            cause,
          }),
      ),
    );

  const emit = Effect.fn("PreviewManager.emit")(function* (tabId: string, state: PreviewTabState) {
    const listeners = yield* Ref.get(listenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("state-change", tabId, () => listener(tabId, state)),
      { discard: true },
    );
  });

  const emitIfCurrent = Effect.fn("PreviewManager.emitIfCurrent")(function* (
    tabId: string,
    state: PreviewTabState,
  ) {
    if ((yield* SynchronizedRef.get(tabsRef)).get(tabId) === state) {
      yield* emit(tabId, state);
    }
  });

  const update = Effect.fn("PreviewManager.update")(function* (
    tabId: string,
    patch: Partial<PreviewTabState>,
  ) {
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      const state: PreviewTabState = { ...current, ...patch, updatedAt };
      return [
        Option.some(state),
        replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    // syncTabAudible can commit after this update; emitIfCurrent prevents publishing a stale snapshot.
    if (Option.isSome(next)) {
      yield* emitIfCurrent(tabId, next.value);
    }
  });

  /** Read zoom after awaits so concurrent zoom actions cannot be rolled back by an older snapshot. */
  const assertTabZoom = Effect.fn("PreviewManager.assertTabZoom")(function* (tabId: string) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId == null) return;
    const wc = webContents.fromId(tab.webContentsId);
    if (!wc || wc.isDestroyed()) return;
    yield* attempt({ operation: "assertTabZoom", tabId, webContentsId: wc.id }, () =>
      wc.setZoomFactor(tab.zoomFactor),
    ).pipe(Effect.ignore);
  });

  const isTabAudioMuted = (tab: PreviewTabState) =>
    tab.audioMuted || (tab.serverTab !== undefined && !browserHost.isShown(tab.serverTab));

  /** Read committed mute and current guest at call time so stale snapshots cannot roll back newer actions. */
  const assertTabAudioMuted = Effect.fn("PreviewManager.assertTabAudioMuted")(function* (
    tabId: string,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId == null) return;
    const wc = webContents.fromId(tab.webContentsId);
    if (!wc || wc.isDestroyed()) return;
    yield* attempt({ operation: "assertTabAudioMuted", tabId, webContentsId: wc.id }, () =>
      wc.setAudioMuted(isTabAudioMuted(tab)),
    );
  });

  const syncTabAudible = Effect.fn("PreviewManager.syncTabAudible")(function* (
    tabId: string,
    wc: Electron.WebContents,
    audible: boolean,
  ) {
    if (wc.isDestroyed()) return;
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (
        !current ||
        current.webContentsId !== wc.id ||
        webContents.fromId(wc.id) !== wc ||
        current.audible === audible
      ) {
        return [Option.none<PreviewTabState>(), tabs] as const;
      }
      const state: PreviewTabState = { ...current, audible, updatedAt };
      return [
        Option.some(state),
        replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    if (Option.isSome(next)) yield* emitIfCurrent(tabId, next.value);
  });

  const requireWebContents = Effect.fn("PreviewManager.requireWebContents")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const tab = tabs.get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.webContentsId == null) {
      return yield* new PreviewWebviewNotInitializedError({ tabId });
    }
    const wc = webContents.fromId(tab.webContentsId);
    if (!wc) {
      return yield* new PreviewWebContentsNotFoundError({
        tabId,
        webContentsId: tab.webContentsId,
      });
    }
    return wc;
  });

  const resolveArtifactPath = (artifactPath: string) =>
    attempt({ operation: "resolveArtifactPath", artifactPath }, () => {
      const resolvedPath = path.resolve(artifactPath);
      const relativePath = path.relative(resolvedArtifactDirectory, resolvedPath);
      if (
        relativePath.length === 0 ||
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
      ) {
        return null;
      }
      return resolvedPath;
    }).pipe(
      Effect.filterOrFail(
        (resolvedPath) => resolvedPath !== null,
        () =>
          new PreviewArtifactPathOutsideDirectoryError({
            artifactPath,
            artifactDirectory: resolvedArtifactDirectory,
          }),
      ),
    );

  const tabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const detachControlSession = Effect.fn("PreviewManager.detachControlSession")(function* (
    webContentsId: number,
    closedServerTab?: PreviewTabState["serverTab"],
  ) {
    const control = yield* SynchronizedRef.modify(controlSessionsRef, (sessions) => [
      sessions.get(webContentsId),
      replaceMap(sessions, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (control) yield* releaseControlSession(control, closedServerTab);
  });

  // Closes a session already removed from `controlSessionsRef`. The server can
  // only drive a tab while the desktop holds its debugger.
  const releaseControlSession = Effect.fnUntraced(function* (
    control: BrowserControlSession,
    closedServerTab?: PreviewTabState["serverTab"],
  ) {
    if (closedServerTab) browserHost.detach(closedServerTab);
    for (const tab of (yield* SynchronizedRef.get(tabsRef)).values()) {
      if (tab.webContentsId === control.webContentsId && tab.serverTab) {
        browserHost.detach(tab.serverTab);
      }
    }
    yield* Scope.close(control.scope, Exit.void).pipe(Effect.ignore);
  });

  const ensureControlSession = Effect.fn("PreviewManager.ensureControlSession")(function* (
    wc: Electron.WebContents,
  ) {
    return yield* SynchronizedRef.modifyEffect(
      controlSessionsRef,
      (
        sessions,
      ): Effect.Effect<
        readonly [BrowserControlSession, ReadonlyMap<number, BrowserControlSession>],
        PreviewManagerError
      > => {
        const existing = sessions.get(wc.id);
        if (existing) return Effect.succeed([existing, sessions] as const);
        if (wc.isDestroyed()) {
          return Effect.fail(
            new PreviewOperationError({
              operation: "ensureControlSession",
              webContentsId: wc.id,
              cause: new Error("WebContents was destroyed"),
            }),
          );
        }
        if (wc.isDevToolsOpened()) {
          return Effect.fail(
            new PreviewAutomationDevToolsOpenError({
              webContentsId: wc.id,
            }),
          );
        }
        if (wc.debugger.isAttached()) {
          return Effect.fail(
            new PreviewAutomationDebuggerAttachedError({
              webContentsId: wc.id,
            }),
          );
        }
        const createControlSession = Effect.fn("PreviewManager.createControlSession")(function* () {
          const semaphore = yield* Semaphore.make(1);
          const scope = yield* Scope.fork(parentScope, "sequential");
          const wcDebugger = wc.debugger;
          const consoleReleases = yield* Queue.sliding<void>(1);
          // Console eviction leaves strong debugger handles; release the group because we keep only text.
          yield* Effect.forkIn(
            Effect.forever(
              Queue.take(consoleReleases).pipe(
                Effect.andThen(
                  attemptPromise({ operation: "releaseConsoleObjects", webContentsId: wc.id }, () =>
                    wcDebugger.sendCommand("Runtime.releaseObjectGroup", {
                      objectGroup: "console",
                    }),
                  ).pipe(Effect.ignore),
                ),
              ),
            ),
            scope,
          );
          const handleDebuggerMessage = Effect.fnUntraced(function* (method: string) {
            if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown") {
              yield* Queue.offer(consoleReleases, undefined);
            }
          });
          const onMessage: BrowserControlSession["onMessage"] = (_event, method) => {
            runFork(handleDebuggerMessage(method));
          };
          const control: BrowserControlSession = {
            webContentsId: wc.id,
            debugger: wcDebugger,
            semaphore,
            scope,
            onMessage,
          };
          // Electron emits `detach` ("target closed") when Chromium closes the debugger target,
          // before `destroyed` flips `wc.isDestroyed()`. Drop the dead session without reattaching.
          let dropped = false;
          const onDetach = () => {
            dropped = true;
            runFork(dropDetachedControlSession(wc.id, control));
          };
          // The listener comes off before detach() so a detach this manager requested
          // never looks like a dropped one. A dropped session has nothing left to
          // detach: `wc.debugger` is shared, so detaching here would hit a successor.
          yield* Scope.addFinalizer(
            scope,
            attempt({ operation: "detachControlSession", webContentsId: wc.id }, () => {
              wcDebugger.off("message", onMessage);
              wcDebugger.off("detach", onDetach);
              if (!dropped && wcDebugger.isAttached()) wcDebugger.detach();
            }).pipe(Effect.ignore),
          );
          const initialize = Effect.fn("PreviewManager.initializeControlSession")(function* () {
            yield* attempt({ operation: "attachDebuggerListeners", webContentsId: wc.id }, () => {
              wcDebugger.on("message", onMessage);
              wcDebugger.on("detach", onDetach);
              wcDebugger.attach("1.3");
            });
            // Set an opaque base before first paint or background-less dark pages retain white-on-white text.
            yield* attemptPromise(
              { operation: "initializeDebugger.defaultBackground", webContentsId: wc.id },
              () =>
                wcDebugger.sendCommand("Emulation.setDefaultBackgroundColorOverride", {
                  color: { r: 255, g: 255, b: 255, a: 1 },
                }),
            );
            return [
              control,
              replaceMap(sessions, (copy) => {
                copy.set(wc.id, control);
              }),
            ] as const;
          });
          return yield* initialize().pipe(
            Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
          );
        });
        return createControlSession();
      },
    );
  });

  const cancelPickElement = Effect.fn("PreviewManager.cancelPickElement")(function* (
    tabId: string,
  ) {
    const session = (yield* Ref.get(pickSessionsRef)).get(tabId);
    if (session) yield* session.cancel;
  });

  const detachListeners = Effect.fn("PreviewManager.detachListeners")(function* (
    webContentsId: number,
  ) {
    const managed = yield* Ref.modify(attachedRef, (attached) => [
      attached.get(webContentsId),
      replaceMap(attached, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (managed) {
      managed.cancelFaviconCapture();
      yield* Scope.close(managed.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  // A new tab's webview starts on about:blank; going back there shows a blank page under the old URL.
  const canGoBack = (wc: Electron.WebContents) => {
    const history = wc.navigationHistory;
    return (
      history.canGoBack() &&
      !(history.getActiveIndex() === 1 && history.getEntryAtIndex(0)?.url === "about:blank")
    );
  };

  const computeNavStatus = (wc: Electron.WebContents): PreviewNavStatus => {
    const url = wc.getURL();
    const title = wc.getTitle();
    if (url === "" || url === "about:blank") return { kind: "Idle" };
    // isLoading() includes late iframes whose completion may never clear the tab's loading bar.
    if (wc.isLoadingMainFrame()) return { kind: "Loading", url, title };
    return { kind: "Success", url, title };
  };

  const attachListeners = Effect.fn("PreviewManager.attachListeners")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const scope = yield* Scope.fork(parentScope, "sequential");
    const attachmentId = Symbol();
    let detachPasskeys = () => {};
    let documentId = 0;
    let nextRequestId = 0;
    let activeCapture: {
      readonly controller: AbortController;
      readonly documentId: number;
      readonly eventKey: string;
      readonly requestId: number;
    } | null = null;
    const cancelFaviconCapture = () => {
      documentId += 1;
      activeCapture?.controller.abort();
      activeCapture = null;
    };
    const syncState = Effect.fn("PreviewManager.syncWebContentsState")(function* (
      preserveLoadFailure: boolean,
      confirmedNavigation = false,
    ) {
      if (wc.isDestroyed()) return;
      const computedNavStatus = computeNavStatus(wc);
      const canGoBackNow = canGoBack(wc);
      const canGoForward = wc.navigationHistory.canGoForward();
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== wc.id || webContents.fromId(wc.id) !== wc) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        // did-stop-loading follows did-fail-load without proving successful navigation.
        const navStatus =
          preserveLoadFailure &&
          current.navStatus.kind === "LoadFailed" &&
          computedNavStatus.kind === "Success"
            ? current.navStatus
            : computedNavStatus;
        const clearFavicon =
          confirmedNavigation &&
          current.favicon !== undefined &&
          safeHttpOrigin(current.favicon.pageUrl) !==
            safeHttpOrigin(navStatus.kind === "Idle" ? wc.getURL() : navStatus.url);
        const { favicon: _favicon, ...currentWithoutFavicon } = current;
        const state: PreviewTabState = {
          ...(clearFavicon ? currentWithoutFavicon : current),
          navStatus,
          canGoBack: canGoBackNow,
          canGoForward,
          // Guest zoom inherits app zoom; mirroring it would overwrite the tab's own setting.
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) yield* emitIfCurrent(tabId, next.value);
    });
    const sync = () => runFork(syncState(true));
    const syncNavigation = () => runFork(syncState(false, true));
    const syncInPageNavigation = () => runFork(syncState(false));
    const restoreRecordingCursor = () =>
      runFork(
        Effect.gen(function* () {
          const session = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
          if (!wc.isDestroyed()) {
            const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
            wc.send(
              RECORDING_CURSOR_CHANNEL,
              session?.consumers.has("recording") ?? false,
              session?.recordingInputOptions,
              tab?.controller,
            );
          }
        }),
      );
    const navigationStarted = (
      event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (event.isMainFrame) leavingGuests.delete(wc.id);
      if (event.isMainFrame && !event.isSameDocument) cancelFaviconCapture();
    };
    // Electron drops a blocked unload unless this prevents the default before it returns, so the
    // box is synchronous. Only for this window's own toolbar: a viewer or agent is asked by the server.
    const unloadBlocked = (event: Electron.Event): void => {
      if (!leavingGuests.delete(wc.id)) return;
      const leave = Effect.runSyncWith(context)(
        electronDialog
          .showMessageBoxSync(
            {
              type: "question",
              buttons: [
                m(msg({ context: "button, leaves a page with unsaved changes" })`Leave`),
                m(msg({ context: "button, stays on a page with unsaved changes" })`Stay`),
              ],
              defaultId: 0,
              cancelId: 1,
              message: m(msg("Leave this page?")),
              detail: m(msg("Changes you made may not be saved.")),
            },
            // A box owned by the host window took no mouse input on Windows.
            hostPlatform === "win32" ? undefined : currentMainWindow,
          )
          .pipe(
            Effect.map((response) => response === 0),
            Effect.orElseSucceed(() => false),
          ),
      );
      if (leave) event.preventDefault();
    };
    const audioStateChanged = (
      event: Electron.Event<Electron.WebContentsAudioStateChangedEventParams>,
    ) => runFork(syncTabAudible(tabId, wc, event.audible));
    const publishFavicon = Effect.fn("PreviewManager.publishFavicon")(function* (input: {
      readonly captureDocumentId: number;
      readonly dataUrl: string;
      readonly pageUrl: string;
      readonly requestId: number;
    }) {
      const pageOrigin = safeHttpOrigin(input.pageUrl);
      const managed = (yield* Ref.get(attachedRef)).get(wc.id);
      if (
        !pageOrigin ||
        wc.isDestroyed() ||
        webContents.fromId(wc.id) !== wc ||
        managed?.attachmentId !== attachmentId ||
        activeCapture?.documentId !== input.captureDocumentId ||
        activeCapture.requestId !== input.requestId ||
        safeHttpOrigin(wc.getURL()) !== pageOrigin
      ) {
        return;
      }
      const capturedAt = yield* currentMillis;
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (
          !current ||
          current.webContentsId !== wc.id ||
          webContents.fromId(wc.id) !== wc ||
          activeCapture?.documentId !== input.captureDocumentId ||
          activeCapture.requestId !== input.requestId
        ) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = {
          ...current,
          favicon: { dataUrl: input.dataUrl, pageUrl: pageOrigin, capturedAt },
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) yield* emitIfCurrent(tabId, next.value);
    });
    const faviconUpdated = (_event: Event, rawCandidates: ReadonlyArray<string>): void => {
      const pageUrl = wc.getURL();
      if (!safeHttpOrigin(pageUrl)) return;
      const candidates = selectFaviconCandidates(rawCandidates);
      if (candidates.length === 0) return;
      const eventKey = JSON.stringify([pageUrl, ...candidates]);
      if (activeCapture?.eventKey === eventKey) return;
      activeCapture?.controller.abort();
      const captureDocumentId = documentId;
      const requestId = ++nextRequestId;
      const controller = new AbortController();
      activeCapture = { controller, documentId: captureDocumentId, eventKey, requestId };
      runFork(
        Effect.tryPromise({
          try: () =>
            captureFavicon({ webContents: wc, pageUrl, candidates, signal: controller.signal }),
          catch: (cause) =>
            new PreviewOperationError({
              operation: "captureFavicon",
              tabId,
              webContentsId: wc.id,
              cause,
            }),
        }).pipe(
          Effect.flatMap((result) =>
            result.kind === "captured"
              ? publishFavicon({
                  captureDocumentId,
                  dataUrl: result.dataUrl,
                  pageUrl,
                  requestId,
                })
              : Effect.void,
          ),
          Effect.catch((error) =>
            controller.signal.aborted
              ? Effect.void
              : Effect.logDebug("Favicon capture failed.", { error, tabId, webContentsId: wc.id }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (activeCapture?.requestId === requestId) activeCapture = null;
            }),
          ),
        ),
      );
    };
    const failed = (
      _event: Event,
      code: number,
      description: string,
      validatedUrl: string,
      isMainFrame: boolean,
    ): void => {
      if (code === -3 || !isMainFrame || wc.isDestroyed()) return;
      const url = validatedUrl || wc.getURL();
      runFork(
        Effect.gen(function* () {
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const current = tabs.get(tabId);
            if (
              !current ||
              current.webContentsId !== wc.id ||
              wc.isDestroyed() ||
              webContents.fromId(wc.id) !== wc
            ) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = {
              ...current,
              navStatus: { kind: "LoadFailed", url, title: wc.getTitle(), code, description },
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => copy.set(tabId, state)),
            ] as const;
          });
          if (Option.isNone(next)) return;
          const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          if (current?.webContentsId !== wc.id || current.navStatus !== next.value.navStatus)
            return;
          if (current.serverTab) {
            browserHost.loadFailed(current.serverTab, { url, code, description });
          }
          yield* emitIfCurrent(tabId, next.value);
        }),
      );
    };
    let humanInputWorker = false;
    let humanInputDeadline = 0;
    let listening = true;
    const publishHumanController = Effect.fn("PreviewManager.publishHumanController")(function* (
      controller: "human" | "none",
      humanPoint?: { readonly x: number; readonly y: number },
    ) {
      const now = yield* currentMillis;
      const updatedAt = yield* currentIso;
      const result = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (
          !current ||
          current.webContentsId !== wc.id ||
          (controller === "human"
            ? !listening || webContents.fromId(wc.id) !== wc
            : current.controller !== "human" || humanInputDeadline > now)
        )
          return [undefined, tabs] as const;
        const changed = current.controller !== controller;
        const state = changed ? { ...current, controller, updatedAt } : current;
        return [
          { state, changed },
          changed
            ? replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              })
            : tabs,
        ] as const;
      });
      if (!result) return;
      const capture = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
      if (capture?.consumers.has("recording")) {
        yield* attempt({ operation: "recording.controller", tabId }, () => {
          if (!wc.isDestroyed()) wc.send(RECORDING_CONTROLLER_CHANNEL, controller, humanPoint);
        }).pipe(Effect.ignore);
      }
      if (result.changed) yield* emitIfCurrent(tabId, result.state);
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        listening = false;
        humanInputDeadline = 0;
        yield* publishHumanController("none");
      }),
    );
    const handleHumanInput = Effect.fn("PreviewManager.handleHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!listening) return;
      humanInputDeadline = (yield* currentMillis) + 750;
      if (!humanInputWorker) {
        humanInputWorker = true;
        yield* Effect.gen(function* () {
          let remaining: number;
          while ((remaining = humanInputDeadline - (yield* currentMillis)) > 0) {
            yield* Effect.sleep(remaining);
          }
          humanInputWorker = false;
          yield* publishHumanController("none");
        }).pipe(Effect.forkIn(scope));
      }
      yield* publishHumanController(
        "human",
        isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer"
          ? { x: rawSignal.x, y: rawSignal.y }
          : undefined,
      );
    });
    const recordingInput = (_event: unknown, input: unknown) => {
      if (!isRecordingInput(input)) return;
      return runFork(
        Effect.gen(function* () {
          const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          const capture = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
          if (tab?.webContentsId !== wc.id || !capture?.consumers.has("recording")) return;
          if (input.type === "key" && !capture.recordingInputOptions?.showKeyPresses) return;
          if (input.type === "pointer" && !capture.recordingInputOptions?.showMousePresses) return;
          const listeners = yield* Ref.get(recordingInputListenersRef);
          yield* Effect.forEach(
            listeners,
            (listener) => deliverEvent("recording-input", tabId, () => listener({ tabId, input })),
            { discard: true },
          );
        }),
      );
    };
    // Chromium splits one search across several updates (the ordinal and the
    // final count can land separately), so every update is forwarded.
    const foundInPage = (_event: unknown, result: Electron.Result): void => {
      runFork(
        emitFindResult({
          tabId,
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
        }),
      );
    };
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      runFork(handleHumanInput(rawSignal));
    };
    // Chromium navigates the outermost WebContents (the host app) on thumb buttons, even from guest iframes.
    const beforeMouse = (event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
      // Electron reports thumb buttons as "back" and "forward", which its typings omit.
      const button: string | undefined = mouse.button;
      if (button !== "back" && button !== "forward") return;
      if (mouse.type !== "mouseDown" && mouse.type !== "mouseUp") return;
      event.preventDefault();
      // The page never sees the press, so the guest replays it; these coordinates are DIPs, not CSS px.
      const zoom = wc.getZoomFactor();
      const phase = mouse.type === "mouseDown" ? "down" : "up";
      wc.send(
        THUMB_PRESS_CHANNEL,
        phase,
        mouse.x / zoom,
        mouse.y / zoom,
        button === "back" ? 3 : 4,
      );
      if (phase !== "up") return;
      runFork(
        attempt({ operation: "mouseNavigate", tabId, webContentsId: wc.id }, () => {
          const history = wc.navigationHistory;
          if (!(button === "back" ? canGoBack(wc) : history.canGoForward())) return;
          leavingGuests.add(wc.id);
          if (button === "back") history.goBack();
          else history.goForward();
        }).pipe(Effect.ignore),
      );
    };
    // Every guest of a focused window reports focus; GuestInput handles guests without a focused frame.
    const holdsKeyboardFocus = (contents: Electron.WebContents) =>
      contents.isFocused() && contents.focusedFrame !== null;
    const syncMenuShortcuts = (contents: Electron.WebContents, input: Electron.Input): void => {
      if (input.type !== "keyDown") return;
      contents.setIgnoreMenuShortcuts(
        !(
          isPreviewEditingShortcut(input, hostPlatform) ||
          isPreviewSettingsShortcut(input, hostPlatform)
        ) || !holdsKeyboardFocus(contents),
      );
    };
    // Popups inherit Electron's unrestricted window handler; block nested popups to bound the chain.
    const windowCreated = (window: Electron.BrowserWindow): void => {
      window.webContents.setIgnoreMenuShortcuts(true);
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("before-input-event", (_event, input) => {
        syncMenuShortcuts(window.webContents, input);
      });
    };
    const matchForwardedShortcut = (
      keys: Parameters<typeof matchesKeybindingShortcut>[0],
      allowDottedIFallback: boolean,
    ) =>
      !(
        hostPlatform !== "darwin" &&
        keys.ctrlKey &&
        keys.altKey &&
        /^(?:[^a-zA-Z0-9]|Dead)$/u.test(keys.key)
      ) &&
      forwardedShortcuts.find(({ shortcut }) =>
        matchesKeybindingShortcut(
          keys,
          shortcut,
          hostPlatform === "darwin" ? "MacIntel" : hostPlatform,
          undefined,
          allowDottedIFallback,
        ),
      );
    const findForwardedShortcut = (keys: Parameters<typeof matchesKeybindingShortcut>[0]) =>
      matchForwardedShortcut(keys, false) ??
      (keys.key.toLowerCase() === "i\u0307" ? matchForwardedShortcut(keys, true) : undefined);
    const beforeInput = (event: Electron.Event, input: Electron.Input): void => {
      syncMenuShortcuts(wc, input);
      const host = wc.hostWebContents;
      const forwarded =
        input.type === "keyDown" &&
        !input.isComposing &&
        host &&
        !host.isDestroyed() &&
        holdsKeyboardFocus(wc) &&
        findForwardedShortcut({
          key: input.key,
          code: input.code,
          metaKey: input.meta,
          ctrlKey: input.control,
          shiftKey: input.shift,
          altKey: input.alt,
        });
      if (
        hostPlatform !== "darwin" &&
        input.type === "keyDown" &&
        input.key === "F11" &&
        !input.control &&
        !input.meta &&
        !input.shift &&
        !input.alt &&
        currentMainWindow &&
        host === currentMainWindow.webContents &&
        holdsKeyboardFocus(wc) &&
        (input.isAutoRepeat || !forwarded || currentMainWindow.isFullScreen())
      ) {
        event.preventDefault();
        if (!input.isAutoRepeat) currentMainWindow.setFullScreen(!currentMainWindow.isFullScreen());
        return;
      }
      if (forwarded && host) {
        // The page keeps these keys. Only the main-frame preload can report one it
        // left unhandled, so a focused iframe (e.g. Google Docs' input) keeps its own find or zoom.
        if (PAGE_FIRST_FORWARDED_COMMANDS.has(forwarded.command)) return;
        event.preventDefault();
        if (!input.isAutoRepeat) {
          if (
            forwarded.command === "workspace.focusNext" ||
            forwarded.command === "workspace.focusPrevious" ||
            forwarded.command === "preview.focusUrl" ||
            forwarded.command === "rightPanel.toggle" ||
            forwarded.command === "thread.copyReference"
          ) {
            // DOM focus in the renderer cannot by itself release the guest's native keyboard focus.
            host.focus();
          }
          host.send(MENU_ACTION_CHANNEL, forwarded.command);
        }
        return;
      }
      if (isPreviewRefreshShortcut(input, hostPlatform)) {
        event.preventDefault();
        runFork(
          leaveBusyPage(wc).pipe(
            Effect.andThen(
              attempt({ operation: "shortcut.refresh", tabId, webContentsId: wc.id }, () => {
                leavingGuests.add(wc.id);
                wc.reload();
              }),
            ),
            Effect.ignore,
          ),
        );
        return;
      }
    };
    const pageUnhandledShortcut = (_event: unknown, rawKeys?: unknown): void => {
      const host = wc.hostWebContents;
      if (!host || host.isDestroyed() || !holdsKeyboardFocus(wc)) return;
      const keys = decodePageShortcutKeys(rawKeys);
      if (Option.isNone(keys)) return;
      const forwarded = findForwardedShortcut(keys.value);
      if (!forwarded || !PAGE_FIRST_FORWARDED_COMMANDS.has(forwarded.command)) return;
      host.send(MENU_ACTION_CHANNEL, forwarded.command);
    };
    yield* Scope.addFinalizer(
      scope,
      attempt({ operation: "detachListeners", tabId, webContentsId: wc.id }, () => {
        cancelFaviconCapture();
        leavingGuests.delete(wc.id);
        wc.off("did-start-navigation", navigationStarted);
        wc.off("will-prevent-unload", unloadBlocked);
        wc.off("did-navigate", syncNavigation);
        wc.off("did-navigate-in-page", syncInPageNavigation);
        wc.off("page-title-updated", sync);
        wc.off("page-favicon-updated", faviconUpdated as never);
        wc.off("did-start-loading", sync);
        wc.off("did-stop-loading", sync);
        wc.off("dom-ready", restoreRecordingCursor);
        wc.off("did-fail-load", failed as never);
        wc.off("audio-state-changed", audioStateChanged);
        wc.off("found-in-page", foundInPage as never);
        wc.off("did-create-window", windowCreated);
        wc.off("before-input-event", beforeInput);
        wc.off("before-mouse-event", beforeMouse);
        wc.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.off(RECORDING_INPUT_CHANNEL, recordingInput);
        wc.ipc.off(PAGE_UNHANDLED_SHORTCUT_CHANNEL, pageUnhandledShortcut);
        detachPasskeys();
      }).pipe(Effect.ignore),
    );
    const install = Effect.fn("PreviewManager.installWebContentsListeners")(function* () {
      yield* attempt({ operation: "attachListeners", tabId, webContentsId: wc.id }, () => {
        wc.setIgnoreMenuShortcuts(true);
        wc.on("did-start-navigation", navigationStarted);
        wc.on("will-prevent-unload", unloadBlocked);
        wc.on("did-navigate", syncNavigation);
        wc.on("did-navigate-in-page", syncInPageNavigation);
        wc.on("page-title-updated", sync);
        wc.on("page-favicon-updated", faviconUpdated as never);
        wc.on("did-start-loading", sync);
        wc.on("did-stop-loading", sync);
        wc.on("dom-ready", restoreRecordingCursor);
        wc.on("did-fail-load", failed as never);
        wc.on("audio-state-changed", audioStateChanged);
        wc.on("found-in-page", foundInPage as never);
        wc.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.on(RECORDING_INPUT_CHANNEL, recordingInput);
        wc.ipc.on(PAGE_UNHANDLED_SHORTCUT_CHANNEL, pageUnhandledShortcut);
        detachPasskeys = passkeys.attachGuest(wc);
        wc.setWindowOpenHandler((details) => {
          const action = previewWindowOpenAction(details);
          if (action === "popup") {
            return { action: "allow", overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS };
          }
          if (action === "deny") return { action: "deny" };
          if (action === "new-tab") {
            runFork(
              emitOpenLink({
                tabId,
                url: details.url,
                // A person's own click or key leaves the guest a focused frame; GuestInput hands
                // focus back after the agent's press, so a foreground tab would take it again.
                background:
                  details.disposition === "background-tab" ||
                  (wc.focusedFrame === null && browserHost.agentLedPage(wc)),
              }),
            );
            return { action: "deny" };
          }
          const { postBody } = details;
          runFork(
            attemptPromise({ operation: "openPreviewWindow", tabId, webContentsId: wc.id }, () =>
              postBody
                ? wc.loadURL(details.url, {
                    postData: postBody.data,
                    extraHeaders: postBody.boundary
                      ? `content-type: ${postBody.contentType}; boundary=${postBody.boundary}`
                      : `content-type: ${postBody.contentType}`,
                  })
                : wc.loadURL(details.url),
            ).pipe(Effect.ignore),
          );
          return { action: "deny" };
        });
        wc.on("did-create-window", windowCreated);
        wc.on("before-input-event", beforeInput);
        wc.on("before-mouse-event", beforeMouse);
      });
      yield* Ref.update(attachedRef, (attached) =>
        replaceMap(attached, (copy) => {
          copy.set(wc.id, { attachmentId, cancelFaviconCapture, scope, webContents: wc });
        }),
      );
    });
    yield* install().pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  const setMainWindow = Effect.fn("PreviewManager.setMainWindow")(function* (
    window: BrowserWindow,
  ) {
    if (mainWindowCleanupFiber) {
      yield* Fiber.join(mainWindowCleanupFiber);
      mainWindowCleanupFiber = undefined;
    }
    yield* SynchronizedRef.modifyEffect(frameCaptureSessionsRef, (sessions) =>
      Effect.gen(function* () {
        // Cleanup or lock acquisition can outlive the replacement window.
        if (window.isDestroyed()) return [undefined, sessions] as const;
        if (sessions.size > 0) {
          yield* setWindowBackgroundThrottling(window, false);
        }
        yield* Ref.set(mainWindowRef, Option.some(window));
        currentMainWindow = window;
        frameCaptureWindowOpen = true;
        window.once("closed", () => {
          if (currentMainWindow !== window) return;
          currentMainWindow = undefined;
          frameCaptureWindowOpen = false;
          mainWindowCleanupFiber = runFork(
            Effect.all([closeAllPictureInPicture(), stopAllRecordings()], {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.ignore),
          );
        });
        return [undefined, sessions] as const;
      }),
    ).pipe(Effect.uninterruptible);
  });

  const createTabUnlocked = Effect.fn("PreviewManager.createTabUnlocked")(function* (
    tabId: string,
    defaults?: DesktopPreviewTabDefaults,
  ) {
    const updatedAt = yield* currentIso;
    const result = yield* SynchronizedRef.modify(
      tabsRef,
      (
        tabs,
      ): readonly [
        { readonly state: PreviewTabState; readonly created: boolean },
        ReadonlyMap<string, PreviewTabState>,
      ] => {
        const existing = tabs.get(tabId);
        if (existing) return [{ state: existing, created: false }, tabs] as const;
        const initial: PreviewTabState = {
          tabId,
          webContentsId: null,
          navStatus: { kind: "Idle" },
          canGoBack: false,
          canGoForward: false,
          zoomFactor: normalizeZoomFactor(defaults?.zoomFactor),
          pictureInPicture: false,
          colorScheme: defaults?.colorScheme ?? "system",
          ...(defaults?.serverTab === undefined ? {} : { serverTab: defaults.serverTab }),
          audioMuted: false,
          audible: false,
          controller: "none",
          capturing: false,
          viewerSize: null,
          updatedAt,
        };
        return [
          { state: initial, created: true },
          replaceMap(tabs, (copy) => {
            copy.set(tabId, initial);
          }),
        ] as const;
      },
    );
    if (result.created) {
      tabLifecycleGenerations.set(tabId, (tabLifecycleGenerations.get(tabId) ?? 0) + 1);
    }
    yield* emit(tabId, result.state);
    return result.state;
  });

  const createTab = Effect.fn("PreviewManager.createTab")(function* (
    tabId: string,
    defaults?: DesktopPreviewTabDefaults,
  ) {
    return yield* withTabLifecycleLock(tabId, createTabUnlocked(tabId, defaults));
  });

  const closeTabUnlocked = Effect.fn("PreviewManager.closeTabUnlocked")(function* (tabId: string) {
    if (!(yield* SynchronizedRef.get(tabsRef)).has(tabId)) return;
    clearPendingRecording(tabId);
    annotationSendEnabled.delete(tabId);
    unloadedPages.delete(unloadedTabSrc(tabId));
    shownTabs.delete(tabId);
    yield* Effect.all(
      [
        cancelPickElement(tabId),
        closePictureInPicture(tabId),
        stopFrameCapture(tabId, "recording"),
      ],
      {
        concurrency: 3,
        discard: true,
      },
    );
    const tab = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      return [
        Option.some(current),
        replaceMap(tabs, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (Option.isNone(tab)) return;
    const closedTab = tab.value;
    if (closedTab.serverTab) {
      browserHost.setShown(closedTab.serverTab, undefined);
      browserHost.setCaptureDrawn(closedTab.serverTab, undefined);
    }
    if (closedTab.webContentsId != null) {
      yield* Effect.all(
        [
          detachControlSession(closedTab.webContentsId, closedTab.serverTab),
          detachListeners(closedTab.webContentsId),
        ],
        { concurrency: 2, discard: true },
      );
    }
    const updatedAt = yield* currentIso;
    const closed: PreviewTabState = {
      ...closedTab,
      webContentsId: null,
      navStatus: { kind: "Idle" },
      canGoBack: false,
      canGoForward: false,
      zoomFactor: DEFAULT_ZOOM_FACTOR,
      pictureInPicture: false,
      colorScheme: "system",
      audioMuted: false,
      audible: false,
      controller: "none",
      capturing: false,
      viewerSize: null,
      updatedAt,
    };
    yield* emit(tabId, closed);
  });

  const closeTab = Effect.fn("PreviewManager.closeTab")(function* (tabId: string) {
    const claimed = yield* Ref.modify(closingTabIdsRef, (closingTabIds) => {
      if (closingTabIds.has(tabId)) return [false, closingTabIds] as const;
      return [true, new Set([...closingTabIds, tabId])] as const;
    });
    if (!claimed) return;
    return yield* withTabLifecycleLock(tabId, closeTabUnlocked(tabId)).pipe(
      Effect.ensuring(
        Ref.update(closingTabIdsRef, (closingTabIds) => {
          if (!closingTabIds.has(tabId)) return closingTabIds;
          const next = new Set(closingTabIds);
          next.delete(tabId);
          return next;
        }),
      ),
    );
  });

  const registerWebviewUnlocked = Effect.fn("PreviewManager.registerWebviewUnlocked")(function* (
    tabId: string,
    webContentsId: number,
    expectedGeneration: number | undefined,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const wc = webContents.fromId(webContentsId);
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (
      !wc ||
      wc.isDestroyed() ||
      wc.getType() !== "webview" ||
      (Option.isSome(mainWindow) && wc.hostWebContents !== mainWindow.value.webContents)
    ) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    yield* rendererHistory.register(wc, { surface: "preview", tabId });
    const attached = yield* Ref.get(attachedRef);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    const currentAttachment = attached.get(webContentsId);
    yield* keepFrameCaptureWebContentsUnthrottled(tabId, wc);
    if (tab.webContentsId === webContentsId && currentAttachment?.webContents === wc) {
      yield* assertTabZoom(tabId);
      yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () => {
        wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme);
        wc.send(ANNOTATION_SEND_ENABLED_CHANNEL, annotationSendEnabled.get(tabId) === true);
      });
      return;
    }
    const replacedWebContentsId =
      tab.webContentsId != null &&
      (tab.webContentsId !== webContentsId || currentAttachment?.webContents !== wc)
        ? tab.webContentsId
        : null;
    if (replacedWebContentsId !== null) {
      clearPendingRecording(tabId);
      yield* Effect.all(
        [
          detachControlSession(replacedWebContentsId),
          detachListeners(replacedWebContentsId),
          cancelPickElement(tabId),
        ],
        { concurrency: 3, discard: true },
      );
    }
    const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !currentTab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    // Restore the tab's zoom before publishing the guest so it never paints at inherited app zoom.
    yield* attempt({ operation: "registerWebview.restoreZoomFactor", tabId, webContentsId }, () =>
      wc.setZoomFactor(currentTab.zoomFactor),
    );
    // Restore the effective mute before publishing the guest.
    yield* attempt({ operation: "registerWebview.restoreAudioMuted", tabId, webContentsId }, () =>
      wc.setAudioMuted(isTabAudioMuted(currentTab)),
    );
    yield* attachListeners(tabId, wc);
    const readAudible = attempt(
      { operation: "registerWebview.readAudible", tabId, webContentsId },
      () => wc.isCurrentlyAudible(),
    ).pipe(Effect.orElseSucceed(() => false));
    const attachedAudible = yield* readAudible;
    const registeredAt = yield* currentIso;
    const registration = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (
          !current ||
          tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
          (yield* Ref.get(closingTabIdsRef)).has(tabId)
        ) {
          return [
            Option.none<{ readonly state: PreviewTabState; readonly pendingUrl: string | null }>(),
            tabs,
          ] as const;
        }
        const pendingUrl = current.navStatus.kind === "Loading" ? current.navStatus.url : null;
        const failure = guestLoadFailures.get(webContentsId);
        const { favicon: _favicon, ...currentWithoutFavicon } = current;
        const next: PreviewTabState = {
          ...currentWithoutFavicon,
          webContentsId,
          navStatus:
            failure && (pendingUrl === null || pendingUrl === failure.url)
              ? { kind: "LoadFailed", title: wc.getTitle(), ...failure }
              : pendingUrl === null
                ? computeNavStatus(wc)
                : current.navStatus,
          canGoBack: canGoBack(wc),
          canGoForward: wc.navigationHistory.canGoForward(),
          audible: attachedAudible,
          updatedAt: registeredAt,
        };
        return [
          Option.some({
            state: next,
            pendingUrl,
          }),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, next);
          }),
        ] as const;
      }),
    );
    if (Option.isNone(registration)) {
      yield* Effect.all([detachControlSession(webContentsId), detachListeners(webContentsId)], {
        concurrency: 2,
        discard: true,
      });
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const { state: registered, pendingUrl } = registration.value;
    // Concurrent actions targeted the previous guest; reconcile this one with committed zoom and mute.
    yield* assertTabZoom(tabId);
    yield* assertTabAudioMuted(tabId).pipe(Effect.ignore);
    runFork(restoreControlSession(tabId, wc));
    yield* emitIfCurrent(tabId, registered);
    unloadedPages.delete(unloadedTabSrc(tabId));
    // Ownership checks dropped pre-attach audibility events; reconcile through the event path.
    yield* syncTabAudible(tabId, wc, yield* readAudible);
    yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () => {
      wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme);
      wc.send(ANNOTATION_SEND_ENABLED_CHANNEL, annotationSendEnabled.get(tabId) === true);
    });
    const latestNavStatus = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.navStatus;
    if (
      pendingUrl &&
      latestNavStatus?.kind === "Loading" &&
      latestNavStatus.url === pendingUrl &&
      wc.getURL() !== pendingUrl
    ) {
      runFork(
        attemptPromise({ operation: "registerWebview.loadPendingUrl", tabId, webContentsId }, () =>
          wc.loadURL(pendingUrl),
        ).pipe(Effect.ignore),
      );
    }
  });

  const registerWebview = Effect.fn("PreviewManager.registerWebview")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const expectedGeneration = tabLifecycleGenerations.get(tabId);
    return yield* withTabLifecycleLock(
      tabId,
      registerWebviewUnlocked(tabId, webContentsId, expectedGeneration),
    );
  });

  /** Runs in `will-attach-webview`. A guest takes a history only before its first load, so it attaches empty. */
  const attachUnloadedTab = (
    params: Record<string, string>,
    webPreferences: Electron.WebPreferences,
  ) => {
    const page = unloadedPages.get(params["src"] ?? "");
    if (!page) return;
    params["src"] = "";
    if (page.sessionStorage !== null)
      webPreferences.additionalArguments = [
        ...(webPreferences.additionalArguments ?? []),
        RESTORES_PAGE_ARGUMENT,
      ];
    // Electron creates the guest as soon as this event returns.
    app.once("web-contents-created", (_event, guest) => restoringGuests.set(guest, page));
  };

  /** Destroys a tab's guest to free its renderer, unless something would be lost or interrupted. */
  const unloadTab = Effect.fn("PreviewManager.unloadTab")(function* (tabId: string) {
    return yield* withTabLifecycleLock(
      tabId,
      Effect.gen(function* () {
        const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        const wc = tab?.webContentsId == null ? undefined : webContents.fromId(tab.webContentsId);
        if (!tab || !wc) return null;
        const inUse = () =>
          wc.isDestroyed() ||
          wc.isCurrentlyAudible() ||
          wc.isDevToolsOpened() ||
          // The history does not hold the page it is about to show.
          wc.isWaitingForResponse() ||
          // Its creator may have revoked the address, and then nothing can load it again.
          wc.getURL().startsWith("blob:") ||
          browserSession.usesCaptureDevice(wc) ||
          Ref.getUnsafe(pickSessionsRef).has(tabId) ||
          shownTabs.has(tabId) ||
          // A sign-in popup answers the page that opened it.
          webContents
            .getAllWebContents()
            .some(({ opener }) => opener && webContents.fromFrame(opener) === wc) ||
          browserHost.isBusy(wc);
        if (inUse()) return null;
        const context = { operation: "unloadTab", tabId, webContentsId: wc.id };
        const askPage = (code: string): Promise<unknown> =>
          wc.executeJavaScriptInIsolatedWorld(PRELOAD_WORLD_ID, [{ code }]);
        const saved: { sessionStorage: SavedSessionStorage | null } = { sessionStorage: null };
        wc.ipc.removeAllListeners(SAVE_SESSION_STORAGE_CHANNEL);
        wc.ipc.on(SAVE_SESSION_STORAGE_CHANNEL, (event, sessionStorage: SavedSessionStorage) => {
          saved.sessionStorage = sessionStorage;
          event.returnValue = null;
        });
        const keepsPage = yield* attemptPromise(context, async () => {
          const frames = wc.mainFrame.framesInSubtree;
          const playing = await Promise.all(
            // A frame that blocks scripts is judged by its sound alone.
            frames.map((frame) => frame.executeJavaScript(FRAME_PLAYS_MEDIA).catch(() => false)),
          );
          if (playing.includes(true)) return true;
          // Using an embedded frame also counts as using the page around it.
          if (await askPage("navigator.userActivation.hasBeenActive")) {
            const embedded = frames.filter((frame) => frame !== wc.mainFrame);
            const held = await Promise.all(
              embedded.map((frame) => frame.executeJavaScript(FRAME_KEEPS_PAGE_LOADED)),
            );
            // Asked last: the page may react to its unsaved-changes guard as if it were leaving.
            if (held.includes(true) || (await askPage(`globalThis.${KEEPS_PAGE_LOADED_GLOBAL}()`)))
              return true;
          }
          await askPage(`globalThis.${PREPARE_UNLOAD_GLOBAL}()`);
          return false;
        }).pipe(
          Effect.timeoutOption(BUSY_PAGE_PROBE_MS),
          Effect.map(Option.getOrElse(() => true)),
          // A frame that cannot run scripts may still hold an edited draft, so no answer keeps the page.
          Effect.orElseSucceed(() => true),
        );
        if (keepsPage || inUse()) return null;
        const history = yield* attempt(context, () => ({
          entries: wc.navigationHistory.getAllEntries(),
          index: wc.navigationHistory.getActiveIndex(),
        }));
        if (history.entries.length === 0) return null;
        // Removing the webview would skip the page's `pagehide`, where sites save drafts.
        const destroyed = yield* Effect.callback<void>((resume) => {
          const onDestroyed = () => resume(Effect.void);
          wc.once("destroyed", onDestroyed);
          wc.close({ waitForBeforeUnload: true });
          return Effect.sync(() => wc.off("destroyed", onDestroyed));
        }).pipe(Effect.timeoutOption(PAGE_UNLOAD_TIMEOUT_MS));
        if (Option.isNone(destroyed)) return null;
        const src = unloadedTabSrc(tabId);
        unloadedPages.set(src, { history, ...saved });
        return src;
      }),
    );
  });

  // Clears a tab's dead guest so callers see "no webview" until the renderer registers a new one.
  const detachDestroyedWebContents = Effect.fn("PreviewManager.detachDestroyedWebContents")(
    function* (tabId: string, webContentsId: number) {
      const expectedAttachment = (yield* Ref.get(attachedRef)).get(webContentsId);
      yield* withTabLifecycleLock(
        tabId,
        Effect.gen(function* () {
          const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          const currentAttachment = (yield* Ref.get(attachedRef)).get(webContentsId);
          const currentWebContents = webContents.fromId(webContentsId);
          if (
            currentTab?.webContentsId !== webContentsId ||
            currentAttachment !== expectedAttachment ||
            (currentWebContents && !currentWebContents.isDestroyed())
          ) {
            return;
          }
          yield* Effect.all(
            [
              detachControlSession(webContentsId),
              detachListeners(webContentsId),
              cancelPickElement(tabId),
            ],
            { concurrency: 3, discard: true },
          );
          const detached = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const current = tabs.get(tabId);
            if (current?.webContentsId !== webContentsId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const { favicon: _favicon, ...currentWithoutFavicon } = current;
            const next: PreviewTabState = {
              ...currentWithoutFavicon,
              webContentsId: null,
              // Nothing is left to finish the load, so the toolbar must offer refresh instead of stop.
              navStatus:
                current.navStatus.kind === "Loading"
                  ? { ...current.navStatus, kind: "Success" }
                  : current.navStatus,
            };
            return [
              Option.some(next),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, next);
              }),
            ] as const;
          });
          if (Option.isSome(detached)) yield* emitIfCurrent(tabId, detached.value);
        }),
      );
    },
  );

  const prepareWebview = Effect.fn("PreviewManager.prepareWebview")(function* (
    wc: Electron.WebContents,
  ) {
    const webContentsId = wc.id;
    const unloaded = restoringGuests.get(wc);
    if (unloaded) {
      restoringGuests.delete(wc);
      let { sessionStorage } = unloaded;
      wc.ipc.on(RESTORE_SESSION_STORAGE_CHANNEL, (event) => {
        const [origin, entries] = sessionStorage ?? [];
        event.returnValue = event.senderFrame?.origin === origin ? entries : null;
        // Later documents ask too, when the page may have cleared it, as signing out does.
        sessionStorage = null;
      });
      yield* attempt({ operation: "prepareWebview.restoreHistory", webContentsId }, () => {
        // A page that fails to load reports it through did-fail-load.
        void wc.navigationHistory.restore(unloaded.history).catch(() => undefined);
      }).pipe(Effect.ignore);
    }
    // A guest can start playing before registration associates it with a visible tab.
    yield* attempt({ operation: "prepareWebview.muteAudio", webContentsId }, () =>
      wc.setAudioMuted(true),
    ).pipe(Effect.ignore);
    yield* rendererHistory.register(wc, { surface: "preview" });
    wc.on("did-start-navigation", (event) => {
      if (event.isMainFrame && !event.isSameDocument) guestLoadFailures.delete(webContentsId);
    });
    wc.on("did-fail-load", (_event, code, description, validatedUrl, isMainFrame) => {
      if (code === -3 || !isMainFrame) return;
      guestLoadFailures.set(webContentsId, {
        url: validatedUrl || wc.getURL(),
        code,
        description,
      });
    });
    wc.once("destroyed", () => {
      guestLoadFailures.delete(webContentsId);
      runFork(
        Effect.gen(function* () {
          yield* hideDestroyedGuest(webContentsId);
          const tabId = yield* tabIdForWebContents(webContentsId);
          if (tabId) yield* detachDestroyedWebContents(tabId, webContentsId);
        }),
      );
      runFork(detachControlSession(webContentsId));
    });
    yield* ensureControlSession(wc).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("Preview webview control session was not opened on attach.", {
          webContentsId,
          cause,
        }),
      ),
    );
  });

  /**
   * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
   * Runs before the navigation starts: Chromium does not deliver a terminate once one is pending.
   */
  const leaveBusyPage = Effect.fn("PreviewManager.leaveBusyPage")(function* (
    wc: Electron.WebContents,
  ) {
    const control = (yield* SynchronizedRef.get(controlSessionsRef)).get(wc.id);
    if (!control) return;
    const answered = yield* Effect.promise(() =>
      control.debugger.sendCommand("Runtime.evaluate", { expression: "0" }).then(
        () => undefined,
        () => undefined,
      ),
    ).pipe(Effect.timeoutOption(BUSY_PAGE_PROBE_MS));
    if (Option.isSome(answered)) return;
    // Not awaited: a renderer blocked on something other than script may never acknowledge it.
    yield* Effect.sync(() => {
      void control.debugger.sendCommand("Runtime.terminateExecution").catch(() => undefined);
    });
  });

  const navigate = Effect.fn("PreviewManager.navigate")(function* (tabId: string, rawUrl: string) {
    const url = yield* attempt({ operation: "navigate.normalizeUrl", tabId }, () =>
      normalizePreviewUrl(rawUrl),
    );
    const updatedAt = yield* currentIso;
    const pending = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      const next: PreviewTabState = {
        tabId,
        webContentsId: current?.webContentsId ?? null,
        navStatus: {
          kind: "Loading",
          url,
          title: current?.navStatus.kind === "Idle" || !current ? "" : current.navStatus.title,
        },
        canGoBack: current?.canGoBack ?? false,
        canGoForward: current?.canGoForward ?? false,
        zoomFactor: current?.zoomFactor ?? DEFAULT_ZOOM_FACTOR,
        pictureInPicture: current?.pictureInPicture ?? false,
        colorScheme: current?.colorScheme ?? "system",
        // Keep audibility until Chromium replaces the document; clearing it here can lose the final transition.
        audioMuted: current?.audioMuted ?? false,
        audible: current?.audible ?? false,
        controller: current?.controller ?? "none",
        capturing: current?.capturing ?? false,
        viewerSize: current?.viewerSize ?? null,
        ...(current?.favicon ? { favicon: current.favicon } : {}),
        ...(current?.serverTab ? { serverTab: current.serverTab } : {}),
        updatedAt,
      };
      return [
        next,
        replaceMap(tabs, (copy) => {
          copy.set(tabId, next);
        }),
      ] as const;
    });
    yield* emitIfCurrent(tabId, pending);
    if (pending.webContentsId == null) return;
    const webContentsId = pending.webContentsId;
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) {
      yield* detachDestroyedWebContents(tabId, webContentsId);
      return;
    }
    yield* leaveBusyPage(wc);
    leavingGuests.add(wc.id);
    browserHost.personTookPage(wc);
    if (wc.getURL() === url) {
      yield* attempt({ operation: "navigate.reload", tabId, webContentsId: wc.id }, () =>
        wc.reload(),
      );
      return;
    }
    yield* attemptPromise({ operation: "navigate.loadURL", tabId, webContentsId: wc.id }, () =>
      wc.loadURL(url),
    ).pipe(
      // Choosing to stay and superseding navigations both reject with ERR_ABORTED.
      Effect.catchIf(
        (error) => Predicate.hasProperty(error.cause, "errno") && error.cause.errno === -3,
        () => Effect.void,
      ),
    );
  });

  const withWebContents = Effect.fn("PreviewManager.withWebContents")(function* (
    operation: string,
    tabId: string,
    use: (wc: Electron.WebContents) => void,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* attempt({ operation, tabId, webContentsId: wc.id }, () => use(wc));
  });

  const leavePage = Effect.fn("PreviewManager.leavePage")(function* (
    operation: string,
    tabId: string,
    use: (wc: Electron.WebContents) => void,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* leaveBusyPage(wc);
    yield* attempt({ operation, tabId, webContentsId: wc.id }, () => {
      leavingGuests.add(wc.id);
      browserHost.personTookPage(wc);
      use(wc);
    });
  });

  const goBack = (tabId: string) =>
    leavePage("goBack", tabId, (wc) => {
      if (canGoBack(wc)) wc.navigationHistory.goBack();
      else leavingGuests.delete(wc.id);
    });
  const goForward = (tabId: string) =>
    leavePage("goForward", tabId, (wc) => {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      else leavingGuests.delete(wc.id);
    });
  const refresh = (tabId: string) => leavePage("refresh", tabId, (wc) => wc.reload());
  const stopLoading = (tabId: string) => withWebContents("stopLoading", tabId, (wc) => wc.stop());
  const hardReload = (tabId: string) =>
    leavePage("hardReload", tabId, (wc) => wc.reloadIgnoringCache());
  const findInPage = (
    tabId: string,
    text: string,
    options: { readonly forward: boolean; readonly newSession: boolean },
  ) =>
    withWebContents("findInPage", tabId, (wc) => {
      // Electron's `findNext` means "begin a new session", not "go to the next match".
      wc.findInPage(text, { forward: options.forward, findNext: options.newSession });
    });
  const stopFindInPage = (tabId: string) =>
    withWebContents("stopFindInPage", tabId, (wc) => wc.stopFindInPage("clearSelection")).pipe(
      Effect.catchTags({
        PreviewTabNotFoundError: () => Effect.void,
        PreviewWebContentsNotFoundError: () => Effect.void,
        PreviewWebviewNotInitializedError: () => Effect.void,
      }),
    );

  const closeDevTools = Effect.fn("PreviewManager.closeDevTools")(function* (tabId: string) {
    const webContentsId = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.webContentsId;
    if (webContentsId == null) return;
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) return;
    // No isDevToolsOpened() check: it is false while DevTools is opening, and this cancels that.
    yield* attempt({ operation: "closeDevTools", tabId, webContentsId }, () => wc.closeDevTools());
  });

  const openDevTools = Effect.fn("PreviewManager.openDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    if (wc.isDevToolsOpened()) {
      yield* closeDevTools(tabId);
      return;
    }
    yield* detachControlSession(wc.id);
    yield* attempt({ operation: "openDevTools", tabId, webContentsId: wc.id }, () => {
      wc.once("devtools-closed", () => {
        if (!wc.isDestroyed()) runFork(restoreControlSession(tabId, wc));
      });
      if (hostPlatform !== "darwin") {
        wc.once("devtools-opened", () => {
          void wc.devToolsWebContents
            ?.executeJavaScript(CLOSE_DEVTOOLS_ON_CTRL_W)
            .catch(() => undefined);
        });
      }
      wc.openDevTools({ mode: "detach" });
    });
  });

  const setAnnotationTheme = Effect.fn("PreviewManager.setAnnotationTheme")(function* (
    theme: DesktopPreviewAnnotationTheme,
  ) {
    yield* Ref.set(annotationThemeRef, theme);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        if (tab.webContentsId == null) return Effect.void;
        const wc = webContents.fromId(tab.webContentsId);
        return !wc || wc.isDestroyed()
          ? Effect.void
          : attempt(
              {
                operation: "setAnnotationTheme",
                tabId: tab.tabId,
                webContentsId: tab.webContentsId,
              },
              () => wc.send(ANNOTATION_THEME_CHANNEL, theme),
            ).pipe(Effect.ignore);
      },
      { discard: true },
    );
  });

  const setAnnotationSendEnabled = Effect.fn("PreviewManager.setAnnotationSendEnabled")(function* (
    tabId: string,
    enabled: boolean,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* attempt({ operation: "setAnnotationSendEnabled", tabId, webContentsId: wc.id }, () => {
      annotationSendEnabled.set(tabId, enabled);
      wc.send(ANNOTATION_SEND_ENABLED_CHANNEL, enabled);
    });
  });

  // Voice state reaches a guest only while its pick session, by id, still owns the tab.
  const updateAnnotationVoice = Effect.fn("PreviewManager.updateAnnotationVoice")(function* (
    state: DesktopPreviewAnnotationVoiceState,
  ) {
    const sessions = yield* Ref.get(pickSessionsRef);
    if (sessions.get(state.tabId)?.voiceSessionId !== state.sessionId) return;
    const wc = yield* requireWebContents(state.tabId);
    yield* attempt({ operation: "annotationVoice.update", tabId: state.tabId }, () =>
      wc.send(ANNOTATION_VOICE_STATE_CHANNEL, state),
    );
  });

  const pickElement = Effect.fn("PreviewManager.pickElement")(function* (
    tabId: string,
    voice?: DesktopPreviewAnnotationVoiceConfig,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* cancelPickElement(tabId);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    return yield* Effect.callback<PreviewAnnotationSubmissionResult | null, PreviewManagerError>(
      (resume) => {
        const session: PickSession = {
          voiceSessionId: voice?.sessionId,
          cancel: Effect.suspend(() => cancelPickSession()),
        };
        const cleanup = Effect.fn("PreviewManager.cleanupPickElement")(function* () {
          yield* attempt({ operation: "pickElement.cleanup", tabId, webContentsId: wc.id }, () => {
            wc.ipc.removeListener(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.ipc.removeListener(ANNOTATION_VOICE_EVENT_CHANNEL, onVoiceEvent);
            wc.off("destroyed", onDestroyed);
            wc.off("did-start-navigation", onNavigated);
          }).pipe(Effect.ignore);
          // A newer session may already own the slot when this one is cancelled.
          yield* Ref.update(pickSessionsRef, (sessions) =>
            sessions.get(tabId) === session
              ? replaceMap(sessions, (copy) => {
                  copy.delete(tabId);
                })
              : sessions,
          );
        });
        let settled = false;
        const claimSettle = (): boolean => {
          if (settled) return false;
          settled = true;
          return true;
        };
        const finishPick = Effect.fn("PreviewManager.finishPickElement")(function* (
          payload: PreviewAnnotationSubmissionResult | null,
        ) {
          yield* cleanup();
          resume(Effect.succeed(payload));
        });
        const settlePick = Effect.fn("PreviewManager.settlePickElement")(function* (
          payload: PreviewAnnotationSubmissionResult | null,
        ) {
          if (!claimSettle()) return;
          yield* finishPick(payload);
        });
        const settle = (payload: PreviewAnnotationSubmissionResult | null) => {
          runFork(settlePick(payload));
        };
        const cancelPickSession = Effect.fn("PreviewManager.cancelPickSession")(function* () {
          if (!claimSettle()) return;
          yield* cleanup();
          const tabs = yield* SynchronizedRef.get(tabsRef);
          const activeTab = tabs.get(tabId);
          if (activeTab?.webContentsId != null) {
            const activeWc = webContents.fromId(activeTab.webContentsId);
            if (activeWc && !activeWc.isDestroyed()) {
              yield* attempt(
                {
                  operation: "cancelPickElement",
                  tabId,
                  webContentsId: activeWc.id,
                },
                () => activeWc.send(CANCEL_PICK_CHANNEL),
              ).pipe(Effect.ignore);
            }
          }
          resume(Effect.succeed(null));
        });
        const onMessage = (_event: Electron.IpcMainEvent, ...args: unknown[]): void => {
          const payload = args[0];
          if (!isPreviewAnnotationPayload(payload)) {
            settle(null);
            return;
          }
          const cropRect = normalizeCaptureRect(args[1]);
          const submission =
            args[2] === "send" && annotationSendEnabled.get(tabId) === true ? "send" : "attach";
          const devicePixelRatio = typeof args[3] === "number" ? args[3] : 1;
          const targetRects = [
            ...payload.elements.map((target) => target.rect),
            ...payload.regions.map((target) => target.rect),
            ...payload.strokes.map((target) => target.bounds),
          ];
          runFork(
            capturePageWithRetry(
              { operation: "captureAnnotationScreenshot", tabId, webContentsId: wc.id },
              tabId,
              wc,
            ).pipe(
              Effect.map((image) =>
                cropAnnotationScreenshot(
                  flattenOntoWhite(image),
                  cropRect,
                  devicePixelRatio,
                  targetRects,
                ),
              ),
              Effect.tapError((error) =>
                Effect.logWarning("preview annotation screenshot failed").pipe(
                  Effect.annotateLogs({ tabId, webContentsId: wc.id, error: error.message }),
                ),
              ),
              Effect.withSpan("PreviewManager.captureAnnotationScreenshot"),
              Effect.match({
                onFailure: (): PreviewAnnotationSubmissionResult => ({
                  annotation: payload,
                  submission,
                  screenshotFailed: true,
                }),
                onSuccess: (screenshot): PreviewAnnotationSubmissionResult =>
                  screenshot === null
                    ? { annotation: payload, submission, screenshotFailed: true }
                    : { annotation: { ...payload, screenshot }, submission },
              }),
              Effect.flatMap((result) => {
                // Late captures must not signal an overlay that may now belong to a newer pick.
                if (!claimSettle()) return Effect.void;
                return attempt(
                  { operation: "pickElement.captureComplete", tabId, webContentsId: wc.id },
                  () => {
                    if (!wc.isDestroyed()) wc.send(ANNOTATION_CAPTURED_CHANNEL);
                  },
                ).pipe(Effect.ignore, Effect.andThen(finishPick(result)));
              }),
            ),
          );
        };
        // Only this guest's listener sees these; the renderer still checks the session id.
        const onVoiceEvent = (_event: Electron.IpcMainEvent, value: unknown) => {
          const decoded = decodeAnnotationVoiceEvent(value);
          if (settled || !voice || Option.isNone(decoded)) return;
          if (decoded.value.sessionId !== voice.sessionId) return;
          runFork(
            Effect.gen(function* () {
              const window = yield* Ref.get(mainWindowRef);
              if (Option.isNone(window) || window.value.isDestroyed()) return;
              yield* attempt({ operation: "annotationVoice.forward", tabId }, () =>
                window.value.webContents.send(
                  PREVIEW_ANNOTATION_VOICE_EVENT_CHANNEL,
                  tabId,
                  decoded.value,
                ),
              ).pipe(Effect.ignore);
            }),
          );
        };
        const onDestroyed = () => settle(null);
        const onNavigated = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame && !event.isSameDocument) settle(null);
        };
        const registerPickElement = Effect.fn("PreviewManager.registerPickElement")(function* () {
          // Atomically swap/cancel overlapping picks so another pick cannot claim a transient empty slot.
          const replaced = yield* Ref.modify(pickSessionsRef, (sessions) => [
            sessions.get(tabId) ?? null,
            replaceMap(sessions, (copy) => {
              copy.set(tabId, session);
            }),
          ]);
          if (replaced) yield* replaced.cancel;
          // A newer pick may cancel during teardown; do not leak listeners or start an abandoned overlay.
          if (settled) return;
          yield* attempt({ operation: "pickElement.register", tabId, webContentsId: wc.id }, () => {
            wc.ipc.on(ELEMENT_PICKED_CHANNEL, onMessage);
            if (voice) wc.ipc.on(ANNOTATION_VOICE_EVENT_CHANNEL, onVoiceEvent);
            wc.once("destroyed", onDestroyed);
            wc.on("did-start-navigation", onNavigated);
            if (!wc.isFocused()) wc.focus();
            wc.send(
              START_PICK_CHANNEL,
              annotationTheme,
              annotationSendEnabled.get(tabId) === true,
              voice,
            );
          });
        });
        runFork(
          registerPickElement().pipe(
            Effect.catch((error: PreviewManagerError) => {
              if (!claimSettle()) return Effect.void;
              resume(Effect.fail(error));
              return cleanup();
            }),
          ),
        );
        return session.cancel;
      },
    );
  });

  const reapplyZoom = Effect.fn("PreviewManager.reapplyZoom")(function* () {
    const tabIds = Array.from((yield* SynchronizedRef.get(tabsRef)).keys());
    yield* Effect.forEach(tabIds, assertTabZoom, { discard: true });
  });

  const applyZoom = Effect.fn("PreviewManager.applyZoom")(function* (
    tabId: string,
    transform: (current: number) => number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) return;
    const next = transform(tab.zoomFactor);
    if (Math.abs(next - tab.zoomFactor) < ZOOM_EPSILON) return;
    if (tab.webContentsId != null) {
      const wc = webContents.fromId(tab.webContentsId);
      if (wc && !wc.isDestroyed()) {
        yield* attempt({ operation: "applyZoom", tabId, webContentsId: wc.id }, () =>
          wc.setZoomFactor(next),
        );
      }
    }
    yield* update(tabId, { zoomFactor: next });
  });

  // Media emulation belongs to the debugger session and must be restored after every reattach.
  const applyColorScheme = Effect.fn("PreviewManager.applyColorScheme")(function* (
    tabId: string,
    wc: Electron.WebContents,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    const control = yield* ensureControlSession(wc);
    yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
      control.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [
          {
            name: "prefers-color-scheme",
            value: colorScheme === "system" ? "" : colorScheme,
          },
        ],
      }),
    );
  });

  // The scheme is read after the session attaches so a concurrent setColorScheme is not
  // overwritten with a stale snapshot.
  const restoreControlSession = Effect.fn("PreviewManager.restoreControlSession")(
    function* (tabId: string, wc: Electron.WebContents) {
      const beforeAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (beforeAttach?.webContentsId !== wc.id) return;
      const control = yield* ensureControlSession(wc);
      if (beforeAttach.serverTab) yield* listenToBrowserHost;
      const afterAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (afterAttach?.webContentsId !== wc.id) {
        yield* detachControlSession(wc.id);
        return;
      }
      if (afterAttach.serverTab) {
        browserHost.attach(afterAttach.serverTab, {
          webContents: wc,
          debugger: control.debugger,
          cookiesCleared: () => runPromise(browserSession.cookiesCleared(wc.session)),
          annotating: () => Ref.getUnsafe(pickSessionsRef).has(tabId),
          flattenScreenshot: flattenScreenshotOntoWhite,
        });
        // CDP cannot recover a failure that happened before it attached.
        const { navStatus } = afterAttach;
        if (navStatus.kind === "LoadFailed") {
          browserHost.loadFailed(afterAttach.serverTab, {
            url: navStatus.url,
            code: navStatus.code,
            description: navStatus.description,
          });
        }
      }
      if (afterAttach.colorScheme !== "system") {
        yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
          control.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [
              {
                name: "prefers-color-scheme",
                value: afterAttach.colorScheme,
              },
            ],
          }),
        );
      }
    },
    (effect, _tabId, _wc) => effect.pipe(Effect.ignore),
  );

  // Only the session that saw the detach is removed: by the time the event is
  // handled the guest may already hold a newer one, which must stay.
  const dropDetachedControlSession = Effect.fn("PreviewManager.dropDetachedControlSession")(
    function* (webContentsId: number, detached: BrowserControlSession) {
      const removed = yield* SynchronizedRef.modify(controlSessionsRef, (sessions) =>
        sessions.get(webContentsId) === detached
          ? ([
              true,
              replaceMap(sessions, (copy) => {
                copy.delete(webContentsId);
              }),
            ] as const)
          : ([false, sessions] as const),
      );
      if (!removed) return;
      yield* releaseControlSession(detached);
    },
    (drop) => Effect.ignore(drop),
  );

  const setColorScheme = Effect.fn("PreviewManager.setColorScheme")(function* (
    tabId: string,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.colorScheme !== colorScheme) {
      yield* update(tabId, { colorScheme });
    }
    // registerWebview may swap guests during the update; apply to the current one.
    const webContentsId = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.webContentsId;
    if (webContentsId == null) return;
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) return;
    yield* applyColorScheme(tabId, wc, colorScheme);
  });

  const setShown = Effect.fn("PreviewManager.setShown")(function* (tabId: string, shown: boolean) {
    if (shown) shownTabs.add(tabId);
    else shownTabs.delete(tabId);
    const serverTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.serverTab;
    if (!serverTab) return;
    browserHost.setShown(serverTab, shown);
    yield* assertTabAudioMuted(tabId).pipe(Effect.ignore);
  });

  const setCaptureDrawn = Effect.fn("PreviewManager.setCaptureDrawn")(function* (
    tabId: string,
    drawn: boolean,
  ) {
    const serverTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.serverTab;
    if (serverTab) browserHost.setCaptureDrawn(serverTab, drawn);
  });

  // A window reload or guest crash destroys the guest without the renderer reporting it hidden.
  // The renderer reports again once a new guest registers.
  const hideDestroyedGuest = Effect.fnUntraced(function* (webContentsId: number) {
    for (const tab of (yield* SynchronizedRef.get(tabsRef)).values()) {
      if (tab.webContentsId !== webContentsId) continue;
      shownTabs.delete(tab.tabId);
      if (tab.serverTab) {
        browserHost.setShown(tab.serverTab, false);
        browserHost.setCaptureDrawn(tab.serverTab, false);
      }
    }
  });

  const setAudioMuted = Effect.fn("PreviewManager.setAudioMuted")(function* (
    tabId: string,
    audioMuted: boolean,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    // Serialize commit/apply, then read committed mute so concurrent toggles cannot reach Chromium out of order.
    yield* withTabLifecycleLock(
      tabId,
      Effect.gen(function* () {
        const previous = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.audioMuted;
        const committed = previous !== undefined && previous !== audioMuted;
        if (committed) {
          yield* update(tabId, { audioMuted });
        }
        // Roll back rejected mute commits so the UI reflects actual playback.
        yield* assertTabAudioMuted(tabId).pipe(
          Effect.tapError(() =>
            committed ? update(tabId, { audioMuted: previous }) : Effect.void,
          ),
        );
      }),
    );
  });

  const captureScreenshot = Effect.fn("PreviewManager.captureScreenshot")(function* (
    tabId: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const [createdAt, millis, image] = yield* Effect.all([
      currentIso,
      currentMillis,
      captureStillImage(
        {
          operation: "captureScreenshot.capturePage",
          tabId,
          webContentsId: wc.id,
        },
        tabId,
        wc,
      ),
    ]);
    const uuid = yield* random.uuidV4();
    const id = `browser-screenshot-${artifactSiteSlug(wc.getURL())}-${millis.toString(36)}-${uuid.slice(0, 8)}`;
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.png`);
    const data = flattenOntoWhite(image).toPNG();
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "captureScreenshot.makeDirectory",
            tabId,
            webContentsId: wc.id,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* writeSavedArtifact(id, data, {
      operation: "captureScreenshot.writeFile",
      tabId,
      webContentsId: wc.id,
      artifactPath,
    });
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType: "image/png" as const,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  const captureStillImage = Effect.fn("PreviewManager.captureStillImage")(function* (
    errorContext: PreviewOperationContext,
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const consumer = Symbol("still-image");
    return yield* Effect.acquireUseRelease(
      startFrameCapture(tabId, consumer),
      () =>
        Effect.gen(function* () {
          // A DOM mutation can precede its compositor frame even in a shown
          // window. Keep the original guest rendering through the next paint;
          // a hidden guest otherwise returns old pixels or never completes.
          const probe = Effect.fn("PreviewManager.probeStillImagePaint")(function* (
            send: (
              method: string,
              params?: Record<string, unknown>,
            ) => Effect.Effect<unknown, PreviewOperationError>,
          ) {
            // CDP executes against the current document without Electron's
            // did-stop-loading gate. Isolate scheduling globals from page code.
            const tree = (yield* send("Page.getFrameTree")) as
              | { frameTree?: { frame?: { id?: string } } }
              | undefined;
            const frameId = tree?.frameTree?.frame?.id;
            if (typeof frameId !== "string")
              return yield* new PreviewOperationError({
                ...errorContext,
                cause: new Error("The preview paint frame is unavailable."),
              });
            const world = (yield* send("Page.createIsolatedWorld", {
              frameId,
              worldName: "t3-preview-still-image",
            })) as { executionContextId?: number } | undefined;
            if (typeof world?.executionContextId !== "number")
              return yield* new PreviewOperationError({
                ...errorContext,
                cause: new Error("The preview paint context is unavailable."),
              });
            const response = (yield* send("Runtime.evaluate", {
              // Settle and release scheduled work when only timers keep running.
              // The outer deadline still bounds a frozen renderer.
              expression: `new Promise(resolve => { let frame; const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(false); }, ${CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS}); frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { clearTimeout(timer); resolve(true); }); }); })`,
              contextId: world.executionContextId,
              awaitPromise: true,
              returnByValue: true,
            })) as { result?: { value?: unknown }; exceptionDetails?: unknown } | undefined;
            if (response?.exceptionDetails || response?.result?.value !== true)
              return yield* new PreviewOperationError({
                ...errorContext,
                cause: new Error("The preview paint boundary was not confirmed."),
              });
          });
          const paintReady = Effect.gen(function* () {
            // Only use an existing owned session; never attach or displace
            // another debugger to obtain a screenshot.
            const control = (yield* SynchronizedRef.get(controlSessionsRef)).get(wc.id);
            if (!control)
              return yield* new PreviewOperationError({
                ...errorContext,
                cause: new Error("The preview paint session is unavailable."),
              });
            return yield* probe((method, params) =>
              attemptPromise(errorContext, () => control.debugger.sendCommand(method, params)),
            );
          }).pipe(
            Effect.timeout(CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS),
            Effect.catch((error) =>
              Effect.logWarning(
                "Preview paint readiness was not confirmed; capturing available pixels with mutation freshness unconfirmed.",
                { tabId, webContentsId: wc.id, error },
              ),
            ),
          );
          // Minimized guests can suspend frames even with throttling disabled.
          // A native capture can resume them; discard its pixels and read again
          // after the bounded paint probe.
          const warmup = capturePageWithRetry(errorContext, tabId, wc).pipe(
            Effect.catchTags({
              PreviewOperationError: (error) =>
                Effect.logWarning("Preview warmup capture failed; continuing with final capture.", {
                  tabId,
                  webContentsId: wc.id,
                  error,
                }),
            }),
          );
          yield* Effect.all([paintReady, warmup], { concurrency: 2, discard: true });
          return yield* capturePageWithRetry(errorContext, tabId, wc);
        }),
      () => stopFrameCapture(tabId, consumer),
    );
  });

  const capturePreviewFrame = Effect.fn("PreviewManager.capturePreviewFrame")(function* (
    tabId: string,
  ) {
    const captureSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
    if (!captureSession?.consumers.has("picture-in-picture") || captureSession.scope === null)
      return;
    const wc = yield* requireWebContents(tabId);
    const captureContext = { operation: "frameCapture.capturePage", tabId, webContentsId: wc.id };
    const image = yield* attemptPromise(captureContext, () => browserHost.capturePage(wc)).pipe(
      Effect.timeout(CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS),
      Effect.catchTags({
        TimeoutError: (cause) =>
          Effect.fail(new PreviewOperationError({ ...captureContext, cause })),
      }),
    );
    const currentCaptureSession = yield* Effect.all(
      [SynchronizedRef.get(frameCaptureSessionsRef), SynchronizedRef.get(tabsRef)],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([captureSessions, tabs]) => {
        const current = captureSessions.get(tabId);
        return current?.scope === captureSession.scope &&
          tabs.get(tabId)?.webContentsId === wc.id &&
          !wc.isDestroyed()
          ? current
          : undefined;
      }),
    );
    if (!currentCaptureSession) return;
    const size = yield* attempt(
      {
        operation: "frameCapture.measureFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.getSize(),
    );
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      return;
    }
    const frameSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
    if (frameSession?.scope !== captureSession.scope) return;
    // Fingerprint before encoding so unchanged frames skip JPEG, base64, and IPC; unreadable frames must still be sent.
    const fingerprint = fingerprintCapturedFrame(image, size);
    const pictureInPicture =
      frameSession.consumers.has("picture-in-picture") &&
      (fingerprint === null || frameSession.lastPictureInPictureFingerprint !== fingerprint);
    if (!pictureInPicture) return;
    const encoded = yield* attempt(
      {
        operation: "frameCapture.encodeFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.toJPEG(PICTURE_IN_PICTURE_JPEG_QUALITY),
    );
    const receivedAt = yield* currentIso;
    const frame: DesktopPreviewRecordingFrame = {
      tabId,
      data: encoded.toString("base64"),
      width: size.width,
      height: size.height,
      receivedAt,
    };
    const pictureInPictureWindow = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
      tabId,
    )?.window;
    if (!pictureInPictureWindow || pictureInPictureWindow.isDestroyed()) return;
    yield* Effect.gen(function* () {
      const previousAspectRatio = (yield* Ref.get(pictureInPictureAspectRatiosRef)).get(tabId);
      const aspectRatio = frame.width / frame.height;
      if (
        previousAspectRatio === undefined ||
        Math.abs(previousAspectRatio - aspectRatio) > PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON
      ) {
        yield* attempt(
          {
            operation: "pictureInPicture.setAspectRatio",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            const contentSize = fitPictureInPictureContentSize(
              pictureInPictureWindow.getContentSize(),
              aspectRatio,
            );
            pictureInPictureWindow.setAspectRatio(0);
            pictureInPictureWindow.setContentSize(contentSize[0], contentSize[1], false);
            pictureInPictureWindow.setAspectRatio(aspectRatio);
          },
        );
        yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
          replaceMap(aspectRatios, (copy) => {
            copy.set(tabId, aspectRatio);
          }),
        );
      }
      yield* attempt(
        {
          operation: "pictureInPicture.deliverFrame",
          tabId,
          webContentsId: wc.id,
        },
        () => {
          pictureInPictureWindow.webContents.send(PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL, frame);
        },
      );
      yield* SynchronizedRef.update(frameCaptureSessionsRef, (sessions) => {
        if (sessions.get(tabId) !== frameSession) return sessions;
        return replaceMap(sessions, (copy) => {
          copy.set(tabId, {
            ...frameSession,
            lastPictureInPictureFingerprint: fingerprint,
          });
        });
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Picture-in-picture frame delivery failed.", {
          tabId,
          error,
        }),
      ),
    );
  });

  const startFrameCapture = Effect.fn("PreviewManager.startFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    const captureNextFrame = Effect.sleep(PICTURE_IN_PICTURE_FRAME_INTERVAL_MS).pipe(
      Effect.andThen(capturePreviewFrame(tabId)),
      Effect.catch((error) =>
        Effect.logWarning("Background preview frame capture failed.", {
          tabId,
          error,
        }),
      ),
    );
    const captureInitialFrame = yield* SynchronizedRef.modifyEffect(
      frameCaptureSessionsRef,
      (sessions) => {
        return Effect.gen(function* () {
          if (!frameCaptureWindowOpen) {
            return yield* new PreviewMainWindowClosedError({ tabId });
          }
          const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
            return yield* new PreviewTabNotFoundError({ tabId });
          }
          const wc = yield* requireWebContents(tabId);
          const current = sessions.get(tabId);
          if (current) {
            if (current.consumers.has(consumer)) {
              return [false, sessions] as const;
            }
            if (!current.unthrottledWebContentsIds.has(wc.id)) {
              yield* setFrameCaptureWebContentsBackgroundThrottling(wc, false);
            }
            let scope = current.scope;
            if (consumer === "picture-in-picture" && scope === null) {
              scope = yield* Scope.fork(parentScope, "sequential");
              yield* Effect.forkIn(Effect.forever(captureNextFrame), scope);
            }
            return [
              consumer === "picture-in-picture",
              replaceMap(sessions, (copy) => {
                copy.set(tabId, {
                  ...current,
                  scope,
                  consumers: new Set([...current.consumers, consumer]),
                  unthrottledWebContentsIds: new Set([...current.unthrottledWebContentsIds, wc.id]),
                });
              }),
            ] as const;
          }
          if (sessions.size === 0) {
            yield* setFrameCaptureBackgroundThrottling(false);
          }
          yield* setFrameCaptureWebContentsBackgroundThrottling(wc, false).pipe(
            Effect.onError(() =>
              sessions.size === 0
                ? setFrameCaptureBackgroundThrottling(true).pipe(Effect.ignore)
                : Effect.void,
            ),
          );
          const scope =
            consumer === "picture-in-picture" ? yield* Scope.fork(parentScope, "sequential") : null;
          if (scope !== null) {
            yield* Effect.forkIn(Effect.forever(captureNextFrame), scope);
          }
          return [
            consumer === "picture-in-picture",
            replaceMap(sessions, (copy) => {
              copy.set(tabId, {
                scope,
                consumers: new Set([consumer]),
                unthrottledWebContentsIds: new Set([wc.id]),
                lastPictureInPictureFingerprint: null,
              });
            }),
          ] as const;
        });
      },
    ).pipe(Effect.uninterruptible);
    if (!captureInitialFrame) return;
    yield* capturePreviewFrame(tabId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Initial background preview frame was not ready; capture will retry.", {
          tabId,
          consumer,
          error,
        }),
      ),
    );
  });

  const releasePictureInPicture = Effect.fn("PreviewManager.releasePictureInPicture")(function* (
    tabId: string,
    expectedSession: PictureInPictureSession,
    closeWindow: boolean,
  ) {
    const removed = yield* SynchronizedRef.modify(pictureInPictureSessionsRef, (sessions) => {
      if (sessions.get(tabId) !== expectedSession) {
        return [false, sessions] as const;
      }
      return [
        true,
        replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (!removed) return;
    yield* Deferred.interrupt(expectedSession.ready);
    yield* Scope.close(expectedSession.initializationScope, Exit.void).pipe(Effect.ignore);
    yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
      replaceMap(aspectRatios, (copy) => {
        copy.delete(tabId);
      }),
    );
    yield* stopFrameCapture(tabId, "picture-in-picture");
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.has(tabId)) {
      yield* update(tabId, { pictureInPicture: false });
    }
    if (closeWindow && !expectedSession.window.isDestroyed()) {
      yield* attempt({ operation: "pictureInPicture.close", tabId }, () =>
        expectedSession.window.close(),
      ).pipe(Effect.ignore);
    }
  });

  const closePictureInPictureUnlocked = Effect.fn("PreviewManager.closePictureInPictureUnlocked")(
    function* (tabId: string) {
      const pictureInPictureSession = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
        tabId,
      );
      if (!pictureInPictureSession) {
        yield* stopFrameCapture(tabId, "picture-in-picture");
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (tabs.has(tabId)) {
          yield* update(tabId, { pictureInPicture: false });
        }
        return;
      }
      yield* releasePictureInPicture(tabId, pictureInPictureSession, true);
    },
  );

  const closePictureInPicture = Effect.fn("PreviewManager.closePictureInPicture")(function* (
    tabId: string,
  ) {
    yield* pictureInPictureMutationSemaphore.withPermit(closePictureInPictureUnlocked(tabId));
  });

  const closeAllPictureInPicture = Effect.fn("PreviewManager.closeAllPictureInPicture")(
    function* () {
      const sessions = yield* SynchronizedRef.get(pictureInPictureSessionsRef);
      yield* Effect.forEach(sessions.keys(), closePictureInPicture, {
        concurrency: "unbounded",
        discard: true,
      });
    },
  );

  const openPictureInPicture = Effect.fn("PreviewManager.openPictureInPicture")(function* (
    tabId: string,
  ) {
    const claim = yield* pictureInPictureMutationSemaphore.withPermit(
      Effect.gen(function* () {
        const existing = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
        if (existing && !existing.window.isDestroyed()) {
          return { kind: "existing" as const, session: existing };
        }
        if (existing) {
          yield* releasePictureInPicture(tabId, existing, false);
        }
        const wc = yield* requireWebContents(tabId);
        const title = yield* attempt(
          {
            operation: "pictureInPicture.readTitle",
            tabId,
            webContentsId: wc.id,
          },
          () => wc.getTitle().trim(),
        );
        const pictureInPictureWindow = yield* attempt(
          {
            operation: "pictureInPicture.create",
            tabId,
            webContentsId: wc.id,
          },
          () =>
            new BrowserWindow({
              width: PICTURE_IN_PICTURE_INITIAL_WIDTH,
              height: PICTURE_IN_PICTURE_INITIAL_HEIGHT,
              minWidth: PICTURE_IN_PICTURE_MIN_WIDTH,
              minHeight: PICTURE_IN_PICTURE_MIN_HEIGHT,
              title: title.length > 0 ? m(msg`Preview · ${{ title }}`) : m(msg("Browser preview")),
              show: false,
              alwaysOnTop: true,
              autoHideMenuBar: true,
              fullscreenable: false,
              maximizable: false,
              minimizable: false,
              resizable: true,
              skipTaskbar: true,
              backgroundColor: "#111111",
              ...(hostPlatform === "darwin" ? { type: "panel" as const } : {}),
              webPreferences: {
                preload: pictureInPicturePreloadPath,
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            }),
        );
        yield* rendererHistory.register(pictureInPictureWindow.webContents, {
          surface: "picture-in-picture",
          tabId,
        });
        const initializationScope = yield* Scope.fork(parentScope, "sequential");
        const ready = yield* Deferred.make<void, PreviewManagerError>();
        const session: PictureInPictureSession = {
          window: pictureInPictureWindow,
          webContentsId: wc.id,
          ready,
          initializationScope,
        };
        const onClosed = () => {
          runFork(
            pictureInPictureMutationSemaphore.withPermit(
              releasePictureInPicture(tabId, session, false),
            ),
          );
        };
        const onDidFinishLoad = () => {
          runFork(
            SynchronizedRef.update(frameCaptureSessionsRef, (sessions) => {
              const current = sessions.get(tabId);
              if (!current?.consumers.has("picture-in-picture")) return sessions;
              return replaceMap(sessions, (copy) => {
                copy.set(tabId, { ...current, lastPictureInPictureFingerprint: null });
              });
            }),
          );
        };
        const pipWebContents = pictureInPictureWindow.webContents;
        yield* attempt(
          {
            operation: "pictureInPicture.configure",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            pictureInPictureWindow.once("closed", onClosed);
            pictureInPictureWindow.setAlwaysOnTop(
              true,
              hostPlatform === "darwin" ? "floating" : "normal",
            );
            if (hostPlatform === "darwin") {
              pictureInPictureWindow.setVisibleOnAllWorkspaces(true, {
                visibleOnFullScreen: true,
                // Electron's temporary UIElement transformation would remove the app from the Dock.
                skipTransformProcessType: true,
              });
            }
            pipWebContents.on("did-finish-load", onDidFinishLoad);
          },
        ).pipe(
          Effect.onError(() =>
            Effect.all(
              [
                Scope.close(initializationScope, Exit.void).pipe(Effect.ignore),
                attempt({ operation: "pictureInPicture.close", tabId }, () =>
                  pictureInPictureWindow.close(),
                ).pipe(Effect.ignore),
              ],
              { discard: true },
            ),
          ),
        );
        yield* Scope.addFinalizer(
          initializationScope,
          Effect.sync(() => {
            pipWebContents.off("did-finish-load", onDidFinishLoad);
          }).pipe(Effect.ignore),
        );
        yield* SynchronizedRef.update(pictureInPictureSessionsRef, (sessions) =>
          replaceMap(sessions, (copy) => {
            copy.set(tabId, session);
          }),
        );
        return { kind: "created" as const, session };
      }),
    );
    const pictureInPictureSession = claim.session;
    if (claim.kind === "existing") {
      yield* Deferred.await(pictureInPictureSession.ready);
      return yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            return yield* new PreviewOperationError({
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
              cause: new Error("Picture-in-picture session closed before it became visible."),
            });
          }
          yield* attempt(
            {
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
            },
            () => pictureInPictureSession.window.showInactive(),
          );
        }),
      );
    }

    const initialize = Effect.gen(function* () {
      yield* attemptPromise(
        {
          operation: "pictureInPicture.load",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.loadURL(pictureInPictureDataUrl),
      );
      const currentWebContents = yield* requireWebContents(tabId);
      if (
        currentWebContents.id !== pictureInPictureSession.webContentsId ||
        currentWebContents.isDestroyed()
      ) {
        return yield* new PreviewOperationError({
          operation: "pictureInPicture.validateWebContents",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
          cause: new Error("Preview webview changed while picture-in-picture was opening."),
        });
      }
      yield* startFrameCapture(tabId, "picture-in-picture");
      yield* attempt(
        {
          operation: "pictureInPicture.show",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.showInactive(),
      );
    });
    const initializationExit = yield* Effect.gen(function* () {
      const initializationFiber = yield* Effect.forkIn(
        initialize,
        pictureInPictureSession.initializationScope,
      );
      return yield* Fiber.await(initializationFiber);
    }).pipe(
      Effect.onInterrupt(() =>
        pictureInPictureMutationSemaphore.withPermit(
          releasePictureInPicture(tabId, pictureInPictureSession, true),
        ),
      ),
    );
    if (Exit.isSuccess(initializationExit)) {
      const published = yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            if (current === pictureInPictureSession) {
              yield* releasePictureInPicture(tabId, pictureInPictureSession, false);
            }
            return false;
          }
          yield* update(tabId, { pictureInPicture: true });
          yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
          return true;
        }),
      );
      if (published) return;
      return yield* Deferred.await(pictureInPictureSession.ready);
    }
    yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
    const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
    if (current === pictureInPictureSession) {
      yield* pictureInPictureMutationSemaphore.withPermit(
        releasePictureInPicture(tabId, pictureInPictureSession, true),
      );
    }
    return yield* Effect.failCause(initializationExit.cause);
  });

  const clearPendingRecording = (tabId: string) => {
    if (pendingRecording?.tabId === tabId) pendingRecording = null;
  };

  /** Display-media requests lack tab identity; only one tab may arm a recording to prevent stream redirection. */
  const armPendingRecording = Effect.fn("PreviewManager.armPendingRecording")(function* (
    tabId: string,
    wc: Electron.WebContents,
    requestingFrameTreeNodeId: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const previous = pendingRecording;
    if (
      previous !== null &&
      previous.tabId !== tabId &&
      !previous.webContents.isDestroyed() &&
      now - previous.armedAtMillis < RECORDING_ARM_GRACE_MS
    ) {
      return yield* new PreviewRecordingArmConflictError({
        tabId,
        webContentsId: wc.id,
        armedTabId: previous.tabId,
      });
    }
    const armed: PendingRecording = {
      tabId,
      webContents: wc,
      requestingFrameTreeNodeId,
      armedAtMillis: now,
    };
    pendingRecording = armed;
    // The synchronous callback cannot read a clock. Compare identity so expiry cannot clobber a re-arm.
    yield* Effect.forkIn(
      Effect.sleep(RECORDING_ARM_GRACE_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (pendingRecording === armed) pendingRecording = null;
          }),
        ),
      ),
      parentScope,
    );
  });

  // Only serve the tab armed by startRecording; pages must not capture independently.
  const installDisplayMediaRequestHandler = (session: Session) => {
    if (displayMediaHandlerSessions.has(session)) return;
    displayMediaHandlerSessions.add(session);
    session.setDisplayMediaRequestHandler((request, callback) => {
      const armed = pendingRecording;
      if (!armed) {
        callback({});
        return;
      }
      if (armed.webContents.isDestroyed()) {
        pendingRecording = null;
        callback({});
        return;
      }
      if (request.frame?.frameTreeNodeId !== armed.requestingFrameTreeNodeId) {
        callback({});
        return;
      }
      pendingRecording = null;
      callback({ video: armed.webContents.mainFrame });
    });
  };

  const startRecording = Effect.fn("PreviewManager.startRecording")(function* (
    tabId: string,
    options: RecordingInputOptions = DEFAULT_RECORDING_INPUT_OPTIONS,
  ) {
    if ((yield* Ref.get(closingTabIdsRef)).has(tabId)) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    return yield* withTabLifecycleLock(
      tabId,
      Effect.gen(function* () {
        yield* startFrameCapture(tabId, "recording");
        yield* SynchronizedRef.update(frameCaptureSessionsRef, (sessions) =>
          replaceMap(sessions, (copy) => {
            const current = copy.get(tabId);
            if (current) copy.set(tabId, { ...current, recordingInputOptions: options });
          }),
        );
        const wc = yield* requireWebContents(tabId);
        const requestWebContents = wc.hostWebContents;
        if (requestWebContents === null) {
          return yield* new PreviewMainWindowClosedError({ tabId });
        }
        const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (tab?.serverTab) browserHost.setRecording(tab.serverTab, true);
        yield* attempt({ operation: "recording.cursor", tabId, webContentsId: wc.id }, () =>
          wc.send(RECORDING_CURSOR_CHANNEL, true, options, tab?.controller),
        );
        const warmupContext = { operation: "recording.warmSource", tabId, webContentsId: wc.id };
        yield* Effect.tryPromise({
          // Electron cannot cancel capturePage, but a stalled warmup must release the tab lock.
          try: (_signal) => browserHost.capturePage(wc),
          catch: (cause) => new PreviewOperationError({ ...warmupContext, cause }),
        }).pipe(
          Effect.timeout(CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS),
          Effect.catchTags({
            TimeoutError: (cause) =>
              Effect.fail(new PreviewOperationError({ ...warmupContext, cause })),
          }),
          Effect.retry({ times: 1 }),
          Effect.ignore,
        );
        const currentWebContents = yield* requireWebContents(tabId);
        if (currentWebContents !== wc || wc.isDestroyed()) {
          return yield* new PreviewWebContentsNotFoundError({
            tabId,
            webContentsId: wc.id,
          });
        }
        if (!frameCaptureWindowOpen || requestWebContents.isDestroyed()) {
          return yield* new PreviewMainWindowClosedError({ tabId });
        }
        installDisplayMediaRequestHandler(requestWebContents.session);
        yield* armPendingRecording(tabId, wc, requestWebContents.mainFrame.frameTreeNodeId);
        const captureRequested = yield* attemptPromise(
          {
            operation: "recording.requestCapture",
            tabId,
            webContentsId: requestWebContents.id,
          },
          () =>
            requestWebContents.executeJavaScript(requestRecordingCaptureExpression(tabId), true),
        );
        if (captureRequested !== true) {
          return yield* new PreviewRecordingCaptureUnavailableError({
            tabId,
            webContentsId: requestWebContents.id,
          });
        }
      }).pipe(
        Effect.onError(() => {
          clearPendingRecording(tabId);
          return stopFrameCapture(tabId, "recording").pipe(Effect.ignore);
        }),
      ),
    );
  });

  const stopRecording = Effect.fn("PreviewManager.stopRecording")(function* (tabId: string) {
    // Clearing runs under the tab lock so it cannot land before an in-flight start arms.
    yield* withTabLifecycleLock(
      tabId,
      Effect.suspend(() => {
        clearPendingRecording(tabId);
        return stopFrameCapture(tabId, "recording");
      }),
    );
  });

  const saveRecording = Effect.fn("PreviewManager.saveRecording")(function* (
    tabId: string,
    mimeType: string,
    data: Uint8Array,
  ) {
    const [createdAt, millis] = yield* Effect.all([currentIso, currentMillis]);
    const uuid = yield* random.uuidV4();
    const id = `browser-recording-${millis.toString(36)}-${uuid.slice(0, 8)}`;
    const extension = recordingFileExtension(mimeType);
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.${extension}`);
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "saveRecording.makeDirectory",
            tabId,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* writeSavedArtifact(id, data, {
      operation: "saveRecording.writeFile",
      tabId,
      artifactPath,
    });
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  const revealArtifact = Effect.fn("PreviewManager.revealArtifact")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    yield* attempt({ operation: "revealArtifact", artifactPath: resolvedPath }, () =>
      shell.showItemInFolder(resolvedPath),
    );
  });

  const copyArtifactToClipboard = Effect.fn("PreviewManager.copyArtifactToClipboard")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    const image = yield* attempt(
      { operation: "copyArtifactToClipboard.load", artifactPath: resolvedPath },
      () => nativeImage.createFromPath(resolvedPath),
    );
    if (image.isEmpty()) {
      return yield* new PreviewArtifactImageLoadError({ artifactPath: resolvedPath });
    }
    yield* writeClipboardPng(image.toPNG()).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "copyArtifactToClipboard.write",
            artifactPath: resolvedPath,
            cause,
          }),
      ),
    );
  });

  const readArtifact = Effect.fn("PreviewManager.readArtifact")(function* (
    artifactId: string,
    maxBytes: number,
  ) {
    const saved = savedArtifacts.get(artifactId);
    if (saved === undefined) return yield* new PreviewArtifactUnavailableError({ artifactId });
    const maxReadBytes = Math.min(maxBytes, PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    const errorContext = { operation: "readArtifact", artifactPath: saved.path };
    // Windows has no no-follow open, so a symlink at the path is refused here; it can still be
    // swapped in before the open, where the identity check below keeps the read to the saved file.
    const linkStat = yield* attemptPromise(errorContext, () => NodeFSP.lstat(saved.path));
    if (linkStat.isSymbolicLink()) {
      return yield* new PreviewArtifactUnavailableError({ artifactId });
    }
    return yield* Effect.acquireUseRelease(
      attemptPromise(errorContext, () =>
        NodeFSP.open(
          saved.path,
          // Non-blocking so a FIFO swapped in for the capture opens at once and fails the check below.
          NodeFSP.constants.O_RDONLY |
            (NodeFSP.constants.O_NOFOLLOW ?? 0) |
            (NodeFSP.constants.O_NONBLOCK ?? 0),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          const stat = yield* attemptPromise(errorContext, () => handle.stat({ bigint: true }));
          // A file swapped in since the save, directly or through a symlinked directory, is another inode.
          // Normalized like Effect's FileSystem info, which registered the saved file.
          const sameFile =
            BigInt.asUintN(64, stat.dev) === saved.dev &&
            BigInt.asUintN(64, stat.ino) === saved.ino;
          if (!stat.isFile() || !sameFile) {
            return yield* new PreviewArtifactUnavailableError({ artifactId });
          }
          const size = Number(stat.size);
          if (size > maxReadBytes) {
            return yield* new PreviewArtifactTooLargeError({
              artifactId,
              sizeBytes: size,
              maxBytes: maxReadBytes,
            });
          }
          // A capture changed since it was saved is not the capture any more.
          if (stat.size !== saved.size) {
            return yield* new PreviewArtifactUnavailableError({ artifactId });
          }
          const bytes = new Uint8Array(size);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = yield* attemptPromise(errorContext, () =>
              handle.read(bytes, offset, bytes.length - offset, offset),
            );
            if (bytesRead === 0) return yield* new PreviewArtifactUnavailableError({ artifactId });
            offset += bytesRead;
          }
          return bytes;
        }),
      (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
    );
  });

  let pointerSequence = 0;
  const emitAgentPointer = Effect.fn("PreviewManager.emitAgentPointer")(function* (pointer: {
    readonly key: { readonly threadId: string; readonly tabId: string };
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
  }) {
    const tab = [...(yield* SynchronizedRef.get(tabsRef)).values()].find(
      (candidate) =>
        candidate.serverTab?.threadId === pointer.key.threadId &&
        candidate.serverTab.tabId === pointer.key.tabId,
    );
    if (!tab) return;
    const event: DesktopPreviewPointerEvent = {
      tabId: tab.tabId,
      phase: pointer.phase,
      x: pointer.x,
      y: pointer.y,
      sequence: ++pointerSequence,
      createdAt: yield* currentIso,
    };
    const recording = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tab.tabId);
    const webContentsId = tab.webContentsId;
    if (recording?.consumers.has("recording") && webContentsId != null) {
      yield* attempt({ operation: "recording.pointer", tabId: tab.tabId }, () => {
        const contents = webContents.fromId(webContentsId);
        if (contents && !contents.isDestroyed()) contents.send(RECORDING_POINTER_CHANNEL, event);
      }).pipe(Effect.ignore);
    }
    const listeners = yield* Ref.get(pointerEventListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("pointer-event", tab.tabId, () => listener(event)),
      { discard: true },
    );
  });
  // A hidden or locked window draws no frames, so a guest it hid stays unpainted until unthrottled.
  const serverCaptureLeases = new Map<string, { readonly tabId: string; readonly lease: symbol }>();
  const updateServerTabCapturing = Effect.fn("PreviewManager.updateServerTabCapturing")(
    function* (painting: {
      readonly key: { readonly threadId: string; readonly tabId: string };
      readonly active: boolean;
    }) {
      const tab = [...(yield* SynchronizedRef.get(tabsRef)).values()].find(
        (candidate) =>
          candidate.serverTab?.threadId === painting.key.threadId &&
          candidate.serverTab.tabId === painting.key.tabId,
      );
      const key = `${painting.key.threadId}\u0000${painting.key.tabId}`;
      const held = serverCaptureLeases.get(key);
      if (!painting.active && held) {
        serverCaptureLeases.delete(key);
        yield* stopFrameCapture(held.tabId, held.lease);
      } else if (painting.active && !held && tab) {
        const lease = Symbol("server-capture");
        yield* startFrameCapture(tab.tabId, lease).pipe(
          Effect.andThen(
            Effect.sync(() => serverCaptureLeases.set(key, { tabId: tab.tabId, lease })),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Failed to unthrottle a server tab for its capture.", {
              tabId: tab.tabId,
              error,
            }),
          ),
        );
      }
      if (tab && tab.capturing !== painting.active) {
        yield* update(tab.tabId, { capturing: painting.active });
      }
    },
  );
  const updateServerTabViewerSize = Effect.fn("PreviewManager.updateServerTabViewerSize")(
    function* (viewer: {
      readonly key: { readonly threadId: string; readonly tabId: string };
      readonly size: { readonly width: number; readonly height: number } | null;
    }) {
      const tab = [...(yield* SynchronizedRef.get(tabsRef)).values()].find(
        (candidate) =>
          candidate.serverTab?.threadId === viewer.key.threadId &&
          candidate.serverTab.tabId === viewer.key.tabId,
      );
      if (tab) yield* update(tab.tabId, { viewerSize: viewer.size });
    },
  );
  let browserHostStarted = false;
  // Subscribes before the attach that follows, so no event falls between the two.
  const listenToBrowserHost = Effect.suspend(() => {
    if (browserHostStarted) return Effect.void;
    browserHostStarted = true;
    const listen = Effect.forkIn(parentScope, { startImmediately: true });
    return Effect.all(
      [
        browserHost.pointers.pipe(Stream.runForEach(emitAgentPointer), listen),
        browserHost.painting.pipe(Stream.runForEach(updateServerTabCapturing), listen),
        browserHost.viewerSizes.pipe(Stream.runForEach(updateServerTabViewerSize), listen),
      ],
      { discard: true },
    );
  });

  const emitOpenLink = Effect.fn("PreviewManager.emitOpenLink")(function* (
    event: DesktopPreviewOpenLinkEvent,
  ) {
    const listeners = yield* Ref.get(openLinkListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("open-link", event.tabId, () => listener(event)),
      { discard: true },
    );
  });
  const emitFindResult = Effect.fn("PreviewManager.emitFindResult")(function* (
    event: DesktopPreviewFindResultEvent,
  ) {
    const listeners = yield* Ref.get(findResultListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("find-result", event.tabId, () => listener(event)),
      { discard: true },
    );
  });
  const subscribe = <A>(
    ref: Ref.Ref<ReadonlySet<A>>,
    listener: A,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Ref.update(ref, (listeners) => new Set([...listeners, listener])),
      () =>
        Ref.update(ref, (listeners) => {
          const next = new Set(listeners);
          next.delete(listener);
          return next;
        }),
    ).pipe(Effect.asVoid);

  const destroy = Effect.fn("PreviewManager.destroy")(function* () {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(tabs.keys(), closeTab, { discard: true });
    yield* Effect.all(
      [
        Ref.set(listenersRef, new Set()),
        Ref.set(pointerEventListenersRef, new Set()),
        Ref.set(openLinkListenersRef, new Set()),
        Ref.set(findResultListenersRef, new Set()),
        Ref.set(recordingInputListenersRef, new Set()),
      ],
      { discard: true },
    );
  });

  yield* Effect.addFinalizer(() => destroy().pipe(Effect.ignore));

  return {
    cancelPickElement,
    captureScreenshot,
    closeTab,
    copyArtifactToClipboard,
    createTab,
    findInPage,
    goBack,
    goForward,
    hardReload,
    navigate,
    openPictureInPicture,
    openDevTools,
    closeDevTools,
    pickElement,
    readArtifact,
    updateAnnotationVoice,
    prepareWebview,
    reapplyZoom,
    refresh,
    stopLoading,
    registerWebview,
    unloadTab,
    attachUnloadedTab,
    resetZoom: (tabId: string) => applyZoom(tabId, () => DEFAULT_ZOOM_FACTOR),
    setZoomFactor: (tabId: string, zoomFactor: number) =>
      applyZoom(tabId, () => normalizeZoomFactor(zoomFactor)),
    revealArtifact,
    saveRecording,
    setAnnotationTheme,
    setAnnotationSendEnabled,
    setAudioMuted,
    setShown,
    setCaptureDrawn,
    setColorScheme,
    setMainWindow,
    setForwardedShortcuts: (shortcuts: ReadonlyArray<PreviewForwardedShortcut>) =>
      Effect.sync(() => {
        forwardedShortcuts = shortcuts;
      }),
    startRecording,
    closePictureInPicture,
    stopFindInPage,
    stopRecording,
    subscribePointerEvents: (listener: PointerEventListener) =>
      subscribe(pointerEventListenersRef, listener),
    subscribeOpenLinks: (listener: OpenLinkListener) => subscribe(openLinkListenersRef, listener),
    subscribeFindResults: (listener: FindResultListener) =>
      subscribe(findResultListenersRef, listener),
    subscribeRecordingInputs: (listener: RecordingInputListener) =>
      subscribe(recordingInputListenersRef, listener),
    subscribeStateChanges: (listener: Listener) => subscribe(listenersRef, listener),
    zoomIn: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "in")),
    zoomOut: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "out")),
  };
});

export class PreviewTabNotFoundError extends Schema.TaggedError<PreviewTabNotFoundError>()(
  "PreviewTabNotFoundError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Preview tab not found: ${this.tabId}`;
  }
}

export class PreviewWebContentsNotFoundError extends Schema.TaggedError<PreviewWebContentsNotFoundError>()(
  "PreviewWebContentsNotFoundError",
  { tabId: Schema.String, webContentsId: Schema.Number },
) {
  override get message(): string {
    return `WebContents ${this.webContentsId} not found for preview tab ${this.tabId}`;
  }
}

export class PreviewWebviewNotInitializedError extends Schema.TaggedError<PreviewWebviewNotInitializedError>()(
  "PreviewWebviewNotInitializedError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Preview tab "${this.tabId}" has no webview registered`;
  }
}

export class PreviewMainWindowClosedError extends Schema.TaggedError<PreviewMainWindowClosedError>()(
  "PreviewMainWindowClosedError",
  { tabId: Schema.String },
) {
  override get message(): string {
    return `Cannot start preview frame capture while the main window is closed: ${this.tabId}`;
  }
}

export class PreviewRecordingArmConflictError extends Schema.TaggedError<PreviewRecordingArmConflictError>()(
  "PreviewRecordingArmConflictError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
    armedTabId: Schema.String,
  },
) {
  override get message(): string {
    return `Preview tab ${this.armedTabId} is still claiming the capture stream, so recording could not start for tab ${this.tabId}`;
  }
}

export class PreviewRecordingCaptureUnavailableError extends Schema.TaggedError<PreviewRecordingCaptureUnavailableError>()(
  "PreviewRecordingCaptureUnavailableError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
  },
) {
  override get message(): string {
    return `Preview recording capture is unavailable for tab ${this.tabId} in WebContents ${this.webContentsId}`;
  }
}

export class PreviewOperationError extends Schema.TaggedError<PreviewOperationError>()(
  "PreviewOperationError",
  {
    operation: Schema.String,
    tabId: Schema.optional(Schema.String),
    webContentsId: Schema.optional(Schema.Number),
    artifactPath: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const context = [
      this.tabId === undefined ? undefined : `tab ${this.tabId}`,
      this.webContentsId === undefined ? undefined : `WebContents ${this.webContentsId}`,
      this.artifactPath === undefined ? undefined : `artifact ${this.artifactPath}`,
    ].filter((value): value is string => value !== undefined);
    return `Desktop preview operation failed: ${this.operation}${context.length === 0 ? "" : ` (${context.join(", ")})`}`;
  }
}

const isPreviewOperationError = Schema.is(PreviewOperationError);

export class PreviewArtifactPathOutsideDirectoryError extends Schema.TaggedError<PreviewArtifactPathOutsideDirectoryError>()(
  "PreviewArtifactPathOutsideDirectoryError",
  {
    artifactPath: Schema.String,
    artifactDirectory: Schema.String,
  },
) {
  override get message(): string {
    return `Preview artifact path ${this.artifactPath} is outside ${this.artifactDirectory}`;
  }
}

export class PreviewArtifactUnavailableError extends Schema.TaggedError<PreviewArtifactUnavailableError>()(
  "PreviewArtifactUnavailableError",
  { artifactId: Schema.String },
) {
  override get message(): string {
    return `Preview capture ${this.artifactId} is not a saved capture file`;
  }
}

export class PreviewArtifactTooLargeError extends Schema.TaggedError<PreviewArtifactTooLargeError>()(
  "PreviewArtifactTooLargeError",
  { artifactId: Schema.String, sizeBytes: Schema.Number, maxBytes: Schema.Number },
) {
  override get message(): string {
    return `Preview capture ${this.artifactId} is ${this.sizeBytes} bytes; the limit is ${this.maxBytes}`;
  }
}

export class PreviewArtifactImageLoadError extends Schema.TaggedError<PreviewArtifactImageLoadError>()(
  "PreviewArtifactImageLoadError",
  { artifactPath: Schema.String },
) {
  override get message(): string {
    return `Preview artifact could not be loaded as an image: ${this.artifactPath}`;
  }
}

export class PreviewAutomationDevToolsOpenError extends Schema.TaggedError<PreviewAutomationDevToolsOpenError>()(
  "PreviewAutomationDevToolsOpenError",
  { webContentsId: Schema.Number },
) {
  override get message(): string {
    return `Close preview DevTools before using agent browser control for WebContents ${this.webContentsId}`;
  }
}

export class PreviewAutomationDebuggerAttachedError extends Schema.TaggedError<PreviewAutomationDebuggerAttachedError>()(
  "PreviewAutomationDebuggerAttachedError",
  { webContentsId: Schema.Number },
) {
  override get message(): string {
    return `Preview control cannot attach to WebContents ${this.webContentsId} because another debugger owns it`;
  }
}

export const PreviewManagerError = Schema.Union([
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  PreviewMainWindowClosedError,
  PreviewRecordingArmConflictError,
  PreviewRecordingCaptureUnavailableError,
  PreviewOperationError,
  PreviewArtifactPathOutsideDirectoryError,
  PreviewArtifactImageLoadError,
  PreviewArtifactUnavailableError,
  PreviewArtifactTooLargeError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
]);
export type PreviewManagerError = typeof PreviewManagerError.Type;

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly setMainWindow: (window: BrowserWindow) => Effect.Effect<void, PreviewManagerError>;
    readonly setForwardedShortcuts: (
      shortcuts: ReadonlyArray<PreviewForwardedShortcut>,
    ) => Effect.Effect<void>;
    readonly getBrowserSession: (
      scope?: string,
      persistent?: boolean,
      namespace?: BrowserSession.BrowserSessionPartitionNamespace,
    ) => Effect.Effect<Session, PreviewManagerError>;
    readonly isBrowserPartition: (partition: string) => boolean;
    readonly createTab: (
      tabId: string,
      defaults?: DesktopPreviewTabDefaults,
    ) => Effect.Effect<PreviewTabState, PreviewManagerError>;
    readonly closeTab: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly registerWebview: (
      tabId: string,
      webContentsId: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    /** Succeeds with null when the tab's page is in use or holds unsaved work, so it stays loaded. */
    readonly unloadTab: (tabId: string) => Effect.Effect<string | null, PreviewManagerError>;
    readonly attachUnloadedTab: (
      params: Record<string, string>,
      webPreferences: Electron.WebPreferences,
    ) => void;
    readonly prepareWebview: (webContents: Electron.WebContents) => Effect.Effect<void>;
    readonly navigate: (tabId: string, url: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goBack: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goForward: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refresh: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly stopLoading: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomIn: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomOut: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly resetZoom: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly reapplyZoom: () => Effect.Effect<void>;
    readonly hardReload: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly findInPage: (
      tabId: string,
      text: string,
      options: { readonly forward: boolean; readonly newSession: boolean },
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopFindInPage: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly setColorScheme: (
      tabId: string,
      colorScheme: DesktopPreviewColorScheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setZoomFactor: (
      tabId: string,
      zoomFactor: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAudioMuted: (
      tabId: string,
      audioMuted: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setShown: (tabId: string, shown: boolean) => Effect.Effect<void>;
    readonly setCaptureDrawn: (tabId: string, drawn: boolean) => Effect.Effect<void>;
    /** Closes DevTools when they are already open. */
    readonly openDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closeDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCookies: (
      partitions?: ReadonlyArray<string>,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCache: (
      partitions?: ReadonlyArray<string>,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly getBrowserPartition: (
      scope?: string,
      persistent?: boolean,
      namespace?: BrowserSession.BrowserSessionPartitionNamespace,
    ) => Effect.Effect<string, PreviewManagerError>;
    readonly setAnnotationTheme: (
      theme: DesktopPreviewAnnotationTheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAnnotationSendEnabled: (
      tabId: string,
      enabled: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly pickElement: (
      tabId: string,
      voice?: DesktopPreviewAnnotationVoiceConfig,
    ) => Effect.Effect<PreviewAnnotationSubmissionResult | null, PreviewManagerError>;
    readonly updateAnnotationVoice: (
      state: DesktopPreviewAnnotationVoiceState,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly cancelPickElement: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly captureScreenshot: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewScreenshotArtifact, PreviewManagerError>;
    readonly revealArtifact: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly copyArtifactToClipboard: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly readArtifact: (
      artifactId: string,
      maxBytes: number,
    ) => Effect.Effect<Uint8Array, PreviewManagerError>;
    readonly openPictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closePictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly startRecording: (
      tabId: string,
      options?: RecordingInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly saveRecording: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Effect.Effect<DesktopPreviewRecordingArtifact, PreviewManagerError>;
    readonly subscribeStateChanges: (listener: Listener) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribePointerEvents: (
      listener: PointerEventListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeOpenLinks: (
      listener: OpenLinkListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeFindResults: (
      listener: FindResultListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRecordingInputs: (
      listener: RecordingInputListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/Manager/PreviewManager") {}

/** @public */
export const make = Effect.gen(function* PreviewManagerMake() {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const browserHost = yield* DesktopBrowserHost.DesktopBrowserHost;
  const passkeys = yield* PreviewPasskeys.PreviewPasskeys;
  const downloadSessions = new WeakSet<Electron.Session>();
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const copyToDownloads = Effect.fn("PreviewManager.copyToDownloads")(function* (
    source: string,
    fileName: string,
  ) {
    const directory = app.getPath("downloads");
    const extension = path.extname(fileName);
    const stem = path.basename(fileName, extension) || "download";
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const target = path.join(
        directory,
        attempt === 0 ? `${stem}${extension}` : `${stem} (${attempt})${extension}`,
      );
      if (yield* fileSystem.exists(target)) continue;
      const copied = yield* Effect.tryPromise({
        try: () => NodeFSP.copyFile(source, target, NodeFSP.constants.COPYFILE_EXCL),
        catch: (cause) => new PreviewOperationError({ operation: "copyToDownloads", cause }),
      }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) =>
            error.cause instanceof Error && "code" in error.cause && error.cause.code === "EEXIST",
          () => Effect.succeed(false),
        ),
      );
      if (!copied) continue;
      shell.showItemInFolder(target);
      return;
    }
  });
  const placeServerDownloads = (session: Electron.Session) => {
    if (downloadSessions.has(session)) return;
    downloadSessions.add(session);
    session.on("will-download", (_event, item, source) => {
      browserHost.placeDownload(
        source,
        item,
        browserHost.humanStartedDownload(source)
          ? (savePath, fileName) =>
              copyToDownloads(savePath, fileName).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("preview download copy failed", { cause: error }),
                ),
              )
          : undefined,
      );
    });
  };

  const operations = yield* makeNativeOperations(
    environment.browserArtifactsDir,
    environment.path.join(environment.dirname, "preview-pip-preload.cjs"),
  );

  return PreviewManager.of({
    setMainWindow: operations.setMainWindow,
    setForwardedShortcuts: operations.setForwardedShortcuts,
    getBrowserSession: Effect.fn("PreviewManager.getBrowserSession")(
      function* (scope, persistent, namespace) {
        const session = yield* browserSession
          .getSession(scope, persistent, namespace)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "getBrowserSession", cause }),
            ),
          );
        placeServerDownloads(session);
        passkeys.installSessionHandlers(session);
        return session;
      },
    ),
    isBrowserPartition: browserSession.isPartition,
    createTab: operations.createTab,
    closeTab: operations.closeTab,
    registerWebview: operations.registerWebview,
    unloadTab: operations.unloadTab,
    attachUnloadedTab: operations.attachUnloadedTab,
    prepareWebview: operations.prepareWebview,
    navigate: operations.navigate,
    goBack: operations.goBack,
    goForward: operations.goForward,
    refresh: operations.refresh,
    stopLoading: operations.stopLoading,
    zoomIn: operations.zoomIn,
    zoomOut: operations.zoomOut,
    resetZoom: operations.resetZoom,
    reapplyZoom: operations.reapplyZoom,
    hardReload: operations.hardReload,
    findInPage: operations.findInPage,
    stopFindInPage: operations.stopFindInPage,
    setColorScheme: operations.setColorScheme,
    setZoomFactor: operations.setZoomFactor,
    setAudioMuted: operations.setAudioMuted,
    setShown: operations.setShown,
    setCaptureDrawn: operations.setCaptureDrawn,
    openDevTools: operations.openDevTools,
    closeDevTools: operations.closeDevTools,
    clearCookies: Effect.fn("PreviewManager.clearCookies")(function* (partitions) {
      yield* browserSession
        .clearCookies(partitions)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "clearCookies", cause }),
          ),
        );
    }),
    clearCache: Effect.fn("PreviewManager.clearCache")(function* (partitions) {
      yield* browserSession
        .clearCache(partitions)
        .pipe(
          Effect.mapError((cause) => new PreviewOperationError({ operation: "clearCache", cause })),
        );
    }),
    getBrowserPartition: Effect.fn("PreviewManager.getBrowserPartition")(
      function* (scope, persistent, namespace) {
        return yield* browserSession
          .getPartition(scope, persistent, namespace)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "getBrowserPartition", cause }),
            ),
          );
      },
    ),
    setAnnotationTheme: operations.setAnnotationTheme,
    setAnnotationSendEnabled: operations.setAnnotationSendEnabled,
    pickElement: operations.pickElement,
    updateAnnotationVoice: operations.updateAnnotationVoice,
    cancelPickElement: operations.cancelPickElement,
    captureScreenshot: operations.captureScreenshot,
    revealArtifact: operations.revealArtifact,
    copyArtifactToClipboard: operations.copyArtifactToClipboard,
    readArtifact: operations.readArtifact,
    openPictureInPicture: operations.openPictureInPicture,
    closePictureInPicture: operations.closePictureInPicture,
    startRecording: operations.startRecording,
    stopRecording: operations.stopRecording,
    saveRecording: operations.saveRecording,
    subscribeStateChanges: operations.subscribeStateChanges,
    subscribePointerEvents: operations.subscribePointerEvents,
    subscribeOpenLinks: operations.subscribeOpenLinks,
    subscribeFindResults: operations.subscribeFindResults,
    subscribeRecordingInputs: operations.subscribeRecordingInputs,
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
