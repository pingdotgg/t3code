// oxlint-disable-next-line effecttsgo/node-builtin-import -- persistent xdotool stdin pipe for sub-millisecond Linux X11 human input.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeZlib from "node:zlib";
import {
  CommandId,
  type ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ComputerActionItem,
  type ComputerApprovalDecision,
  type ComputerApprovalRequest,
  type ComputerCaptureDiagnostic,
  ComputerControlError,
  type ComputerControlInput,
  type ComputerControlState,
  type ComputerElement,
  type ComputerEvent,
  type ComputerInputEvent,
  type ComputerKeyModifier,
  type ComputerStateSnapshot,
  type ComputerWindow,
  formatCleanAppName,
  looksLikeReverseDnsAppId,
} from "@t3tools/contracts/computer";
import type { CuaApplication } from "@t3tools/contracts/cua";
import type { OrchestrationV2PendingComputerApproval } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type {
  SurfaceAccessTier,
  SurfaceGrant,
  SurfaceJournalEntry,
  SurfacePolicyDecision,
} from "@t3tools/contracts/surface";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CuaSdk from "@trycua/cua-driver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CuaDriver from "../cua/CuaDriver.ts";
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SurfaceMediaHub from "../surface/SurfaceMediaHub.ts";
import * as SurfacePolicy from "../surface/SurfacePolicy.ts";
import {
  isSystemSettingsWindow,
  SYSTEM_SETTINGS_UNVERIFIED,
  systemSettingsDenyReason,
  systemSettingsPaneArgs,
} from "./SystemSettingsPane.ts";
import {
  isUnknownStoreWindow,
  knowsSettings,
  STORE_APP_UNKNOWN,
  STORE_APP_UNVERIFIED,
  type StoreApps,
  storeAppsOf,
  storeWindowArgs,
  storeWindowDenyReason,
  withStoreApp,
} from "./WindowsStoreApps.ts";

export const COMPUTER_MEDIA_STREAM_ID = "computer:local";
const COMPUTER_DISABLED_DETAIL = "Computer Use is disabled. Enable it in Settings → Control.";
const SDK_CALL_TIMEOUT = "8 seconds";
const SDK_SHUTDOWN_TIMEOUT = "2 seconds";
const APPROVAL_TIMEOUT = "5 minutes";
/** On Wayland the desktop itself asks before the first capture or input, and the call waits for it. */
const desktopMayBeAsking = (error: ComputerControlError, platform: NodeJS.Platform): boolean =>
  error.code === "timeout" && platform === "linux" && Boolean(process.env.WAYLAND_DISPLAY?.trim());
const DESKTOP_ASKING =
  "The desktop may be asking for permission to share the screen or control this computer. Answer its dialog to continue.";
/** How long a caller without a thread here, which has no turn end, keeps control between calls. */
const THREADLESS_LEASE_IDLE = "2 minutes";
const WAITING_FOR_CLIENT_APPROVAL = "Waiting for approval.";
const APPS_CACHE_TTL_MS = 4_000;
const WINDOWS_CACHE_TTL_MS = 1_500;
const CAPTURE_HUMAN_FAST_INTERVAL_MS = 50;
const CAPTURE_HUMAN_SETTLE_INTERVAL_MS = 160;
const CAPTURE_ACTIVE_INTERVAL_MS = 350;
const CAPTURE_IDLE_INTERVAL_MS = 1_500;
const CAPTURE_SETTLE_THRESHOLD = 8;
const CAPTURE_IDLE_THRESHOLD = 20;
const MAX_BATCH_ACTIONS = 12;
const MAX_WAIT_MS = 10_000;
const MAX_IDEMPOTENCY_ENTRIES = 64;
const MAX_TREE_MARKDOWN_CHARS = 32_768;
const MAX_PNG_PIXELS = 33_177_600;
const MAX_SOLID_BLACK_PNG_BYTES = 32_768;
const POINTER_MOVE_MIN_INTERVAL_MS = 16;
/** How soon Stop or a takeover ends an agent's wait. */
const WAIT_STEP_MS = 100;
const VIEWER_MAX_IMAGE_DIMENSION = 1440;

const LINUX_DAEMON_RE =
  /^(?:systemd|kthreadd|kworker|ksoftirqd|migration|rcu_|cpuhp|kdevtmpfs|netns|khungtaskd|oom_reaper|writeback|kcompactd|ksmd|khugepaged|kintegrityd|kblockd|blkcg_|tpm_dev|ata_sff|md|edac-|devfreq|watchdogd|irq\/|scsi_|dm_|jbd2|ext4-|dbus-|pipewire|wireplumber|pulseaudio|gvfs|xdg-|at-spi|ibus-|fcitx|gnome-shell-calendar|evolution-|tracker-|goa-|gsd-|dconf-|polkit|gcr-|ssh-agent|gpg-agent|chrome_crashpad|crashpad_handler|chrome-headless|headless_shell|node|bun|python|bash|sh|zsh|fish|tmux|screen|sshd|cron|udevd|journald|logind|resolved|timesyncd|networkd|avahi|cupsd|dockerd|containerd|tailscaled|cloudflared)/i;

const KNOWN_BROWSER_APP_RE =
  /\b(?:chrome|chromium|arc|brave|microsoft[\s-]*edge|msedge|edgemac|vivaldi|opera|dia|firefox|zen\s*browser|safari)\b/i;

export const isLikelyBrowserAppName = (appName: string): boolean =>
  KNOWN_BROWSER_APP_RE.test(appName.trim());

export interface WindowStackMeta {
  readonly zIndex: bigint | null;
  readonly isOnScreen: boolean;
  readonly layer?: number | undefined;
}

// Editing shortcuts stay inside the app's window. Anything else with ⌘ or Ctrl (quit, close,
// switch apps, Spotlight) or Ctrl+arrows (macOS Spaces) can reach past it, so it needs full access.
const EDITING_SHORTCUT_KEYS = new Set(["a", "c", "v", "x", "z", "y", "f", "g", "b", "i", "u"]);
const TEXT_NAVIGATION_KEYS = new Set([
  "left",
  "right",
  "up",
  "down",
  "arrowleft",
  "arrowright",
  "arrowup",
  "arrowdown",
  "backspace",
  "delete",
  "home",
  "end",
]);
const DELETE_KEYS = new Set(["backspace", "delete", "del", "forwarddelete", "fwddelete"]);
// Any other named key (Super, Launchpad, volume, a raw keysym) can act outside the app's window.
const IN_WINDOW_KEYS = new Set([
  ...TEXT_NAVIGATION_KEYS,
  ...DELETE_KEYS,
  "leftarrow",
  "rightarrow",
  "uparrow",
  "downarrow",
  "insert",
  "ins",
  "pageup",
  "pgup",
  "pagedown",
  "pgdn",
  "pgdown",
  "pagedn",
  "return",
  "enter",
  "tab",
  "escape",
  "esc",
  "space",
  "spacebar",
  "shift",
  "ctrl",
  "control",
  "alt",
  "option",
]);
const KEY_MODIFIERS: Readonly<Record<string, ComputerKeyModifier>> = {
  cmd: "cmd",
  command: "cmd",
  super: "cmd",
  meta: "cmd",
  win: "cmd",
  windows: "cmd",
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
};

/**
 * Splits a key such as "cmd+q", which the driver would split itself after the approval, so that the
 * approval sees the same key and modifiers. Null when a part before the key is not a modifier.
 */
export const parseKeyPress = (
  key: string,
  modifiers: ReadonlyArray<ComputerKeyModifier> = [],
): { readonly key: string; readonly modifiers: ReadonlyArray<ComputerKeyModifier> } | null => {
  const parts = key.split("+").map((part) => part.trim());
  const last = parts.pop()!;
  const held = new Set(modifiers);
  for (const part of parts) {
    if (part.length === 0) continue;
    const modifier = KEY_MODIFIERS[part.toLowerCase()];
    if (modifier === undefined) return null;
    held.add(modifier);
  }
  return { key: last.length > 0 ? last : "+", modifiers: [...held] };
};

const FILE_MANAGER_RE =
  /^(?:com\.apple\.finder|finder|(?:windows |file )?explorer(?:\.exe)?|(?:org\.gnome\.)?nautilus|(?:org\.kde\.)?dolphin|thunar|nemo|caja|pcmanfm(?:-qt)?|files)$/i;

const isFileManager = (win: Pick<ComputerWindow, "appName" | "bundleId">): boolean =>
  [win.bundleId, win.appName].some((name) => name !== undefined && FILE_MANAGER_RE.test(name));

export const isFullAccessKey = (
  key: string,
  modifiers: ReadonlyArray<string> = [],
  inFileManager = false,
): boolean => {
  const lower = key.trim().toLowerCase();
  const name = lower.length > 1 ? lower.replace(/[\s_-]/g, "") : lower;
  const held = new Set(modifiers.filter((modifier) => modifier !== "shift"));
  if ([...name].length > 1 && !IN_WINDOW_KEYS.has(name) && !/^f\d{1,2}$/.test(name)) return true;
  // These delete the selected item in many apps, such as a file in Finder or a message in Mail.
  // A plain Backspace stays an edit: a file manager needs it to rename.
  if (DELETE_KEYS.has(name)) {
    if (held.has("cmd")) return true;
    if (inFileManager && (name !== "backspace" || modifiers.length > 0)) return true;
  }
  if (held.size === 0) return false;
  if (held.size === 1 && held.has("alt")) return !TEXT_NAVIGATION_KEYS.has(name);
  if (held.size === 1 && held.has("cmd")) {
    return !(EDITING_SHORTCUT_KEYS.has(name) || TEXT_NAVIGATION_KEYS.has(name));
  }
  if (held.size === 1 && held.has("ctrl")) return !EDITING_SHORTCUT_KEYS.has(name);
  return true;
};

const windowStackMeta = new WeakMap<ComputerWindow, WindowStackMeta>();

export const setWindowStackMeta = (win: ComputerWindow, meta: WindowStackMeta): ComputerWindow => {
  windowStackMeta.set(win, meta);
  return win;
};

const getWindowStackMeta = (win: ComputerWindow): WindowStackMeta | undefined =>
  windowStackMeta.get(win);

const isWindowVisibleOnScreen = (win: ComputerWindow): boolean => {
  if (win.minimized === true) return false;
  const meta = getWindowStackMeta(win);
  return meta !== undefined ? meta.isOnScreen : true;
};

const isNormalWindowLayer = (win: ComputerWindow): boolean => {
  const layer = getWindowStackMeta(win)?.layer;
  return layer === undefined || layer === 0;
};

const boundsContainPoint = (
  bounds: ComputerWindow["bounds"],
  point: { readonly x: number; readonly y: number },
): boolean =>
  bounds !== undefined &&
  point.x >= bounds.x &&
  point.x <= bounds.x + bounds.width &&
  point.y >= bounds.y &&
  point.y <= bounds.y + bounds.height;

const baseHardDenyReasonForWindow = (win: ComputerWindow): string | null =>
  SurfacePolicy.checkHardDeny({
    surface: "computer",
    target: win.bundleId ?? win.appName,
    targetLabel: win.appName,
    windowTitle: win.title,
  });

// System Settings, and a Store app T3 Code cannot name, stay protected wherever the open pane or
// the app has not just been checked.
const hardDenyReasonForWindow = (win: ComputerWindow): string | null =>
  baseHardDenyReasonForWindow(win) ??
  (isSystemSettingsWindow(win)
    ? SYSTEM_SETTINGS_UNVERIFIED
    : isUnknownStoreWindow(win)
      ? STORE_APP_UNVERIFIED
      : null);

/** What a grant for this window covers. Store apps share a process, so its name is not enough. */
const grantTargetOf = (win: ComputerWindow): string =>
  win.bundleId ?? (isUnknownStoreWindow(win) ? `${win.appName}: ${win.title}` : win.appName);

const isHardDeniedWindow = (win: ComputerWindow): boolean => hardDenyReasonForWindow(win) !== null;
const isListedWindow = (win: ComputerWindow): boolean => baseHardDenyReasonForWindow(win) === null;

// Blocks desktop input onto protected windows: normal-layer (layer === 0) for keyboard focus,
// all visible layers for pointer hit-testing, and fail-closed on incomplete stacking order.
export const checkDesktopTargetSafe = (
  liveWindows: ReadonlyArray<ComputerWindow>,
  points: ReadonlyArray<{ readonly x: number; readonly y: number }> = [],
  // Foreground delivery raises this window before it acts, so it is checked as the front one.
  raisedWindowId?: string,
): string | null => {
  const visible = liveWindows.filter(isWindowVisibleOnScreen);
  // The caller has already verified the raised target itself.
  const isProtected = (win: ComputerWindow): boolean =>
    win.windowId !== raisedWindowId && isHardDeniedWindow(win);
  const protectedVisible = visible.filter(isProtected);
  if (protectedVisible.length === 0) return null;

  const allHaveZIndex = visible.every((win) => getWindowStackMeta(win)?.zIndex != null);
  if (allHaveZIndex) {
    const normalVisible = visible.filter(isNormalWindowLayer);
    let raisedZ: bigint | undefined;
    if (raisedWindowId !== undefined) {
      for (const win of normalVisible) {
        const z = getWindowStackMeta(win)!.zIndex!;
        if (raisedZ === undefined || z >= raisedZ) raisedZ = z + 1n;
      }
    }
    const zOf = (win: ComputerWindow): bigint =>
      raisedZ !== undefined && win.windowId === raisedWindowId && isNormalWindowLayer(win)
        ? raisedZ
        : getWindowStackMeta(win)!.zIndex!;
    const frontCandidates = normalVisible.length > 0 ? normalVisible : visible;
    let frontmost: ComputerWindow | undefined;
    let frontmostZ: bigint | undefined;
    for (const win of frontCandidates) {
      const z = zOf(win);
      if (frontmostZ === undefined || z > frontmostZ) {
        frontmostZ = z;
        frontmost = win;
      }
    }
    if (frontmost === undefined) {
      return "Desktop input blocked because frontmost window could not be verified.";
    }
    if (isProtected(frontmost)) {
      return (
        hardDenyReasonForWindow(frontmost) ??
        "Desktop input blocked because a protected window is currently in front."
      );
    }
    const protectedOverlayAbove = protectedVisible.find((win) => {
      const meta = getWindowStackMeta(win);
      return meta !== undefined && !isNormalWindowLayer(win) && zOf(win) > frontmostZ!;
    });
    if (protectedOverlayAbove !== undefined) {
      return (
        hardDenyReasonForWindow(protectedOverlayAbove) ??
        "Desktop input blocked because a protected panel is floating above the active window."
      );
    }
    for (const point of points) {
      if (protectedVisible.some((win) => win.bounds === undefined)) {
        return "Desktop pointer input blocked because a protected window has unknown bounds.";
      }
      let topAtPoint: ComputerWindow | undefined;
      let topAtPointZ: bigint | undefined;
      for (const win of visible) {
        if (!boundsContainPoint(win.bounds, point)) continue;
        const z = zOf(win);
        if (topAtPointZ === undefined || z > topAtPointZ) {
          topAtPointZ = z;
          topAtPoint = win;
        }
      }
      if (topAtPoint !== undefined && isProtected(topAtPoint)) {
        return (
          hardDenyReasonForWindow(topAtPoint) ??
          "Desktop pointer input blocked because the target point is inside a protected window."
        );
      }
    }
    return null;
  }

  // If stacking metadata was attached by the driver but is missing or partial for any visible
  // window (e.g. a protected window without zIndex), fail closed — derived `focused` is not
  // authoritative when stacking order is incomplete.
  const hasDriverStackMetadata = visible.some((win) => getWindowStackMeta(win) !== undefined);
  if (hasDriverStackMetadata) {
    return "Desktop input blocked because window stacking order is incomplete while a protected window is on screen.";
  }

  const focused = visible.find((win) => win.focused === true);
  if (focused === undefined) {
    return "Desktop input blocked because window stacking order is unavailable while a protected window is on screen.";
  }
  if (isProtected(focused)) {
    return (
      hardDenyReasonForWindow(focused) ??
      "Desktop input blocked because a protected window is currently focused."
    );
  }
  for (const point of points) {
    const overlappingProtected = protectedVisible.find(
      (win) => win.bounds === undefined || boundsContainPoint(win.bounds, point),
    );
    if (overlappingProtected !== undefined) {
      return (
        hardDenyReasonForWindow(overlappingProtected) ??
        "Desktop pointer input blocked because the target point overlaps a protected window."
      );
    }
  }
  return null;
};

/** Why a drop at `point` would not reach `dropWindow` once `sourceWindowId` is raised, or null. */
export const dropPointBlockedReason = (
  liveWindows: ReadonlyArray<ComputerWindow>,
  dropWindow: ComputerWindow,
  sourceWindowId: string,
  point: { readonly x: number; readonly y: number },
): string | null => {
  const atPoint = liveWindows.filter(
    (win) => isWindowVisibleOnScreen(win) && boundsContainPoint(win.bounds, point),
  );
  const move = "Drop at a point where the target window shows, or move a window first.";
  if (atPoint.some((win) => win.windowId === sourceWindowId)) {
    return `The dragged item's own window covers the drop point in ${dropWindow.appName}. ${move}`;
  }
  const dropZ = getWindowStackMeta(dropWindow)?.zIndex;
  const cover = atPoint.find((win) => {
    const z = getWindowStackMeta(win)?.zIndex;
    return win.windowId !== dropWindow.windowId && z != null && dropZ != null && z > dropZ;
  });
  return cover === undefined
    ? null
    : `A ${cover.appName} window covers the drop point in ${dropWindow.appName}. ${move}`;
};

const heldModifiers = (modifiers: ReadonlyArray<string> | undefined) =>
  modifiers !== undefined && modifiers.length > 0 ? { modifier: modifiers } : {};

const isHardDeniedApp = (app: CuaApplication): boolean =>
  SurfacePolicy.checkHardDeny({
    surface: "computer",
    target: app.bundleId ?? app.name,
    targetLabel: app.name,
  }) !== null;

/** Filters Linux `/proc` noise so `@App` and `computer_status` only surface real user-facing GUI apps. */
export const filterUserFacingApps = (
  apps: ReadonlyArray<CuaApplication>,
  allWindows: ReadonlyArray<ComputerWindow>,
  platform: NodeJS.Platform,
): ReadonlyArray<CuaApplication> => {
  // macOS helper processes own 0x0 windows nobody can see.
  const windows = allWindows.filter(
    (win) => win.bounds === undefined || (win.bounds.width > 0 && win.bounds.height > 0),
  );
  const windowCounts = new Map<string, number>();
  const windowedPids = new Set<number>();
  for (const win of windows) {
    const key = win.appName.toLowerCase();
    windowCounts.set(key, (windowCounts.get(key) ?? 0) + 1);
    if (win.pid !== undefined) windowedPids.add(win.pid);
  }

  const out: CuaApplication[] = [];
  const seen = new Set<string>();
  const seenPids = new Set<number>();

  for (const app of apps) {
    const trimmed = app.name.trim();
    if (trimmed.length === 0) continue;
    const count = windowCounts.get(trimmed.toLowerCase()) ?? 0;
    const hasWindow = count > 0 || (app.pid !== undefined && windowedPids.has(app.pid));

    if (platform === "linux" && !hasWindow) {
      if (LINUX_DAEMON_RE.test(trimmed)) continue;
      const hasDesktopLauncher =
        app.launchPath !== undefined &&
        // The ID is the app's .desktop file name; its command is often bare, like gnome-text-editor.
        (app.bundleId !== undefined ||
          app.launchPath.endsWith(".desktop") ||
          app.launchPath.includes("/applications/") ||
          app.launchPath.includes("/bin/"));
      if (!hasDesktopLauncher) continue;
    }

    const dedupeKey = (app.bundleId ?? app.launchPath ?? trimmed).toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    seen.add(trimmed.toLowerCase());
    if (app.pid !== undefined) seenPids.add(app.pid);
    out.push({
      ...app,
      // A Store app's window belongs to a shared process, so only the window shows that it runs.
      running: count > 0 || (app.running ?? app.pid !== undefined),
      windowCount: count,
    });
  }

  // Windows rarely carry a bundle id, so the listed app is also matched by name and pid.
  for (const win of windows) {
    const key = (win.bundleId ?? win.appName).toLowerCase();
    if (
      seen.has(key) ||
      seen.has(win.appName.toLowerCase()) ||
      (win.pid !== undefined && seenPids.has(win.pid))
    ) {
      continue;
    }
    seen.add(key);
    seen.add(win.appName.toLowerCase());
    if (win.pid !== undefined) seenPids.add(win.pid);
    out.push({
      name: win.appName,
      ...(win.bundleId !== undefined ? { bundleId: win.bundleId } : {}),
      ...(win.pid !== undefined ? { pid: win.pid } : {}),
      running: true,
      windowCount: windowCounts.get(win.appName.toLowerCase()) ?? 1,
    });
  }

  return out.sort((a, b) => {
    const aWin = (a.windowCount ?? 0) > 0 ? 1 : 0;
    const bWin = (b.windowCount ?? 0) > 0 ? 1 : 0;
    if (aWin !== bWin) return bWin - aWin;
    return a.name.localeCompare(b.name);
  });
};

/** Parses width and height from a PNG IHDR chunk without decompressing image data. */
export const parsePngDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null => {
  if (bytes.byteLength < 24) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
};

/**
 * Exact 100% solid-black PNG detector across all 5 PNG scanline filters (None, Sub, Up, Average,
 * Paeth). By induction, if every prior RGB sample is 0, every filter predictor evaluates to 0, so
 * the first non-black pixel in scanline order must have a non-zero residual byte. Any real UI
 * image exits on the first non-black pixel without allocating a reconstruction buffer.
 */
export const detectSolidBlackPng = (bytes: Uint8Array): boolean => {
  const dims = parsePngDimensions(bytes);
  if (dims === null || bytes.byteLength < 33) return false;
  const { width, height } = dims;
  if (width * height > MAX_PNG_PIXELS) return false;
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlace = bytes[28];
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    return false;
  }
  const channels = colorType === 6 ? 4 : 3;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idatChunks: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.byteLength) break;
    if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (idatChunks.length === 0) return false;
  try {
    const stride = 1 + width * channels;
    const expectedLength = stride * height;
    const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
    const raw = NodeZlib.inflateSync(compressed, { maxOutputLength: expectedLength });
    if (raw.byteLength < expectedLength) return false;
    for (let y = 0; y < height; y++) {
      const rowStart = y * stride;
      const filter = raw[rowStart]!;
      if (filter > 4) return false;
      for (let px = rowStart + 1, rowEnd = rowStart + stride; px < rowEnd; px += channels) {
        if (raw[px] !== 0 || raw[px + 1] !== 0 || raw[px + 2] !== 0) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
};

const mergeKnownComputerApps = (
  apps: ReadonlyArray<CuaApplication>,
  grants: ReadonlyArray<SurfaceGrant>,
  recentJournal: ReadonlyArray<SurfaceJournalEntry>,
  activeApp?: string,
): ReadonlyArray<CuaApplication> => {
  const out: CuaApplication[] = [...apps];
  const seen = new Set<string>();
  for (const app of out) {
    seen.add(app.name.toLowerCase());
    if (app.bundleId) seen.add(app.bundleId.toLowerCase());
  }
  const addKnown = (rawName: string | undefined, rawTarget?: string) => {
    const labelSource = rawName?.trim() || rawTarget?.trim();
    if (!labelSource) return;
    const clean = formatCleanAppName(labelSource);
    if (!clean || clean.toLowerCase() === "desktop") return;
    const bundleId =
      rawTarget && looksLikeReverseDnsAppId(rawTarget) ? rawTarget.trim() : undefined;
    if (seen.has(clean.toLowerCase()) || (bundleId && seen.has(bundleId.toLowerCase()))) return;
    const candidate: CuaApplication = {
      name: clean,
      ...(bundleId ? { bundleId } : {}),
      running: false,
    };
    if (isHardDeniedApp(candidate)) return;
    seen.add(clean.toLowerCase());
    if (bundleId) seen.add(bundleId.toLowerCase());
    out.push(candidate);
  };
  addKnown(activeApp);
  for (const grant of grants) {
    if (grant.surface !== "computer") continue;
    addKnown(grant.targetLabel, grant.target);
  }
  for (const entry of recentJournal) {
    if (entry.surface !== "computer") continue;
    addKnown(entry.targetLabel, entry.target);
  }
  return out;
};

const X11_KEYSYM_MAP: Readonly<Record<string, string>> = {
  " ": "space",
  Space: "space",
  Enter: "Return",
  Return: "Return",
  Backspace: "BackSpace",
  BackSpace: "BackSpace",
  Delete: "Delete",
  Tab: "Tab",
  Escape: "Escape",
  ArrowUp: "Up",
  Up: "Up",
  ArrowDown: "Down",
  Down: "Down",
  ArrowLeft: "Left",
  Left: "Left",
  ArrowRight: "Right",
  Right: "Right",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "-": "minus",
  "=": "equal",
  "+": "plus",
  "[": "bracketleft",
  "]": "bracketright",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  "\\": "backslash",
};

const toX11Keysym = (rawKey: string, hasModifiers: boolean): string | null => {
  const mapped = X11_KEYSYM_MAP[rawKey];
  if (mapped !== undefined) return mapped;
  if (/^[A-Za-z0-9]$/.test(rawKey)) {
    return hasModifiers ? rawKey.toLowerCase() : rawKey;
  }
  if (/^F(?:[1-9]|1[0-2])$/.test(rawKey)) return rawKey;
  return null;
};

const hasLinuxX11Display = (platform: NodeJS.Platform): boolean =>
  platform === "linux" &&
  !process.env.WAYLAND_DISPLAY?.trim() &&
  Boolean(process.env.DISPLAY?.trim());

const createX11FastInput = () => {
  let proc: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  let unavailable = false;
  let lastFocusedWindowId: number | null = null;

  const ensurePipe = (): NodeChildProcess.ChildProcessWithoutNullStreams | null => {
    if (unavailable) return null;
    if (proc !== null && proc.exitCode === null && !proc.killed && proc.stdin.writable) {
      return proc;
    }
    try {
      const child = NodeChildProcess.spawn("xdotool", ["-"], {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdout.resume();
      child.stderr.resume();
      child.on("error", () => {
        unavailable = true;
        if (proc === child) proc = null;
      });
      child.on("exit", () => {
        if (proc === child) proc = null;
      });
      proc = child;
      return child;
    } catch {
      unavailable = true;
      return null;
    }
  };

  const writeCommands = (line: string): boolean => {
    const child = ensurePipe();
    if (child === null) return false;
    try {
      child.stdin.write(`${line}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const focusWindow = (windowId: number): boolean => {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return true;
    if (lastFocusedWindowId === windowId) return true;
    const ok = writeCommands(`windowraise ${windowId} windowfocus ${windowId}`);
    if (ok) lastFocusedWindowId = windowId;
    return ok;
  };

  const typeLines = (text: string): Promise<boolean> =>
    new Promise((resolve) => {
      if (unavailable) {
        resolve(false);
        return;
      }
      const lines = text.split(/\r?\n/);
      const runIndex = (idx: number) => {
        if (idx >= lines.length) {
          resolve(true);
          return;
        }
        const line = lines[idx]!;
        const afterLine = () => {
          if (idx < lines.length - 1) {
            writeCommands("key --clearmodifiers --delay 0 Return");
          }
          runIndex(idx + 1);
        };
        if (line.length === 0) {
          afterLine();
          return;
        }
        NodeChildProcess.execFile(
          "xdotool",
          ["type", "--clearmodifiers", "--delay", "0", "--", line],
          { env: process.env, timeout: 4_000 },
          (err) => {
            if (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                unavailable = true;
              }
              resolve(false);
              return;
            }
            afterLine();
          },
        );
      };
      runIndex(0);
    });

  return {
    focusWindow,
    resetFocusCache: () => {
      lastFocusedWindowId = null;
    },
    dispatch: async (
      event: ComputerInputEvent,
      targetWindow: ComputerWindow | undefined,
    ): Promise<boolean> => {
      if (unavailable) return false;
      const offsetX = targetWindow?.bounds?.x ?? 0;
      const offsetY = targetWindow?.bounds?.y ?? 0;
      const winId =
        targetWindow !== undefined ? Math.trunc(Number(targetWindow.windowId)) : undefined;
      if (targetWindow !== undefined && targetWindow.bounds === undefined) return false;

      const x11Button = (button?: "left" | "right" | "middle"): number =>
        button === "right" ? 3 : button === "middle" ? 2 : 1;

      switch (event.kind) {
        case "pointerDown": {
          const sx = Math.round(offsetX + event.x);
          const sy = Math.round(offsetY + event.y);
          const btn = x11Button(event.button);
          if (winId !== undefined) focusWindow(winId);
          return writeCommands(`mousemove ${sx} ${sy} mousedown ${btn}`);
        }
        case "pointerMove": {
          const sx = Math.round(offsetX + event.x);
          const sy = Math.round(offsetY + event.y);
          return writeCommands(`mousemove ${sx} ${sy}`);
        }
        case "pointerUp": {
          const sx = Math.round(offsetX + event.x);
          const sy = Math.round(offsetY + event.y);
          const btn = x11Button(event.button);
          return writeCommands(`mousemove ${sx} ${sy} mouseup ${btn}`);
        }
        case "drag": {
          const fx = Math.round(offsetX + event.fromX);
          const fy = Math.round(offsetY + event.fromY);
          const tx = Math.round(offsetX + event.toX);
          const ty = Math.round(offsetY + event.toY);
          const btn = x11Button(event.button);
          if (winId !== undefined) focusWindow(winId);
          return writeCommands(
            `mousemove ${fx} ${fy} mousedown ${btn} mousemove ${tx} ${ty} mouseup ${btn}`,
          );
        }
        case "wheel": {
          const sx = Math.round(offsetX + event.x);
          const sy = Math.round(offsetY + event.y);
          const btn = event.deltaY >= 0 ? 5 : 4;
          const steps = Math.max(1, Math.min(8, Math.round(Math.abs(event.deltaY) / 45) || 1));
          const presses = Array.from(
            { length: steps },
            () => `mousedown ${btn} mouseup ${btn}`,
          ).join(" ");
          if (winId !== undefined) focusWindow(winId);
          return writeCommands(`mousemove ${sx} ${sy} ${presses}`);
        }
        case "key": {
          const mods = normalizeHumanModifiers(event.modifiers, "linux");
          const keysym = toX11Keysym(event.key, mods.length > 0);
          if (keysym === null) return false;
          const chord = mods.length > 0 ? `${mods.join("+")}+${keysym}` : keysym;
          if (!/^[A-Za-z0-9_+]+$/.test(chord)) return false;
          if (winId !== undefined) focusWindow(winId);
          return writeCommands(`key --clearmodifiers --delay 0 ${chord}`);
        }
        case "text": {
          if (winId !== undefined) focusWindow(winId);
          return typeLines(event.text);
        }
      }
    },
    dispose: () => {
      unavailable = true;
      lastFocusedWindowId = null;
      if (proc !== null) {
        try {
          proc.stdin.end();
          proc.kill();
        } catch {
          // ignore
        }
        proc = null;
      }
    },
  };
};

// macOS shows a password field's text as one of these per character, which gives its length away.
const MASKED_TEXT_RE = /\uF79A+|[•●]{2,}/g;
const isMaskedText = (value: string | undefined): boolean =>
  value !== undefined && /^[\uF79A•●]+$/.test(value);

// The macOS driver does not mark password fields, so an empty one is known only by its label.
const isPasswordElement = (el: {
  readonly role: string;
  readonly label?: string | undefined;
  readonly value?: string | undefined;
  readonly isPassword?: boolean | undefined;
}): boolean =>
  el.isPassword === true ||
  isMaskedText(el.value) ||
  (/text|edit|entry/i.test(el.role) &&
    !/static/i.test(el.role) &&
    /password|passcode|passphrase/i.test(el.label ?? ""));

/** What an approval says an action does. A lone character could be part of a secret, so it is left out. */
const describeAction = (action: ComputerActionItem, onPassword: boolean): string => {
  if (action.kind === "key" && (action.modifiers?.length || [...action.key].length > 1)) {
    return `press ${[...(action.modifiers ?? []), action.key].join("+")}`;
  }
  return onPassword && action.kind !== "click"
    ? `${action.kind} into a password field`
    : action.kind;
};

const truncateTreeMarkdown = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  const text = raw.replace(MASKED_TEXT_RE, "••••");
  if (text.length <= MAX_TREE_MARKDOWN_CHARS) return text;
  return `${text.slice(0, MAX_TREE_MARKDOWN_CHARS)}\n...[truncated]`;
};

export interface ComputerCallerContext {
  readonly threadId?: ThreadId | undefined;
  readonly runId?: string | undefined;
  readonly projectId?: ProjectId | undefined;
  /** The linked machine's thread that asks, as that machine names it. */
  readonly peerThread?: ComputerApprovalRequest["requester"];
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly refreshInteractionMode?:
    | (() => Effect.Effect<ProviderInteractionMode | undefined>)
    | undefined;
  readonly maxRuntimeMode?: RuntimeMode | undefined;
  readonly provenance: SurfacePolicy.SurfaceProvenance;
}

const CLIENT_APPROVAL_KEY = "computer-approval";
const TIER_RANK: Readonly<Record<SurfaceAccessTier, number>> = { view: 1, act: 2, full: 3 };
const CLIENT_TIER_WORDING: Readonly<Record<SurfaceAccessTier, string>> = {
  view: "see",
  act: "use",
  full: "fully control",
};

export interface ClientApprovalRequest {
  readonly clientSessionId?: string | undefined;
  readonly clientLabel?: string | undefined;
  readonly target: string;
  readonly targetLabel: string;
  readonly tier: SurfaceAccessTier;
  readonly actionSummary: string;
}

/**
 * Settles a policy decision for an outside MCP client: "ask" goes to whoever answers at that
 * client, by elicitation. That is weaker than T3 Code's own signed-in UI, so it only ever sees
 * what hard denies, plan mode and the remote switch let through, and an approval lasts for the
 * client's session in memory, never as a saved grant.
 */
export const makeClientApprovals = () => {
  const approved = new Map<string, SurfaceAccessTier>();
  return Effect.fn("ComputerControlService.settleForClient")(function* (
    decision: SurfacePolicyDecision,
    request: ClientApprovalRequest,
  ) {
    if (decision.decision === "allow") return decision.grantId;
    if (decision.decision === "deny") {
      return yield* new ComputerControlError({ code: "policy-denied", detail: decision.reason });
    }
    const target = request.target.trim().toLowerCase();
    const sessionKey =
      request.clientSessionId === undefined ? undefined : `${request.clientSessionId}\n${target}`;
    const remembered = sessionKey === undefined ? undefined : approved.get(sessionKey);
    if (remembered !== undefined && TIER_RANK[remembered] >= TIER_RANK[request.tier]) {
      return undefined;
    }
    // A sessionless client's retry carries its reply; askApproval reads it for this state only.
    const answer = yield* McpClientInput.askApproval({
      key: CLIENT_APPROVAL_KEY,
      state: `${request.tier} ${target}`,
      message: `Allow ${request.clientLabel ?? "this MCP client"} to ${CLIENT_TIER_WORDING[request.tier]} ${request.targetLabel}? (${request.actionSummary})`,
    }).pipe(
      Effect.timeoutOption(APPROVAL_TIMEOUT),
      Effect.map(Option.getOrElse(() => "declined" as const)),
    );
    switch (answer) {
      case "accepted":
        if (sessionKey !== undefined) approved.set(sessionKey, request.tier);
        return undefined;
      case "asked":
        // Never read: the elicitation request is this call's answer.
        return yield* new ComputerControlError({
          code: "approval-denied",
          detail: WAITING_FOR_CLIENT_APPROVAL,
        });
      case "unavailable":
        return yield* new ComputerControlError({
          code: "approval-denied",
          detail: `${request.targetLabel} needs approval and this MCP client cannot ask for it. Add a per-app override for ${request.targetLabel} in Settings → Control, or raise the default permission profile there.`,
        });
      default:
        return yield* new ComputerControlError({
          code: "approval-denied",
          detail: `${request.tier} access to ${request.targetLabel} was not approved.`,
        });
    }
  });
};

export interface ComputerSnapshotOptions {
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
  readonly query?: string | undefined;
  readonly includeImage?: boolean | undefined;
  readonly includeTree?: boolean | undefined;
  readonly maxElements?: number | undefined;
  readonly maxImageDimension?: number | undefined;
}

export interface ComputerSnapshotOutput {
  readonly target: string;
  readonly appName?: string | undefined;
  readonly windowId?: string | undefined;
  readonly windowTitle?: string | undefined;
  readonly generation: number;
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly elements: ReadonlyArray<ComputerElement>;
  readonly treeMarkdown?: string | undefined;
  readonly captureDiagnostic: ComputerCaptureDiagnostic;
  readonly diagnosticHint?: string | undefined;
  readonly hint?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly imageBase64?: string | undefined;
  readonly capturedAt: string;
}

export interface ComputerActOptions {
  readonly actions: ReadonlyArray<ComputerActionItem>;
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
  readonly dispatch?: "background" | "foreground" | undefined;
  readonly batchId?: string | undefined;
}

export interface ComputerActOutput {
  readonly ok: boolean;
  readonly completedCount: number;
  readonly failedIndex?: number | undefined;
  readonly error?: string | undefined;
  readonly generation: number;
  readonly replayedFromBatchId?: boolean | undefined;
  /** Indexes of actions the driver sent but could not confirm landed. */
  readonly unverified?: ReadonlyArray<number> | undefined;
}

export interface ComputerAppOperation {
  readonly action: "list" | "launch" | "focus" | "quit";
  readonly app?: string | undefined;
  readonly windowId?: string | undefined;
}

export interface ComputerAppOutput {
  readonly ok: boolean;
  readonly detail: string;
  readonly apps?: ReadonlyArray<CuaApplication> | undefined;
  readonly windows?: ReadonlyArray<ComputerWindow> | undefined;
}

export interface ComputerHandoffOptions {
  readonly action: "pause" | "request_resume" | "status";
  readonly reason?: string | undefined;
}

export type CuaSdkModule = typeof CuaSdk;

export interface ComputerDriverClient {
  readonly listApps: () => Promise<ReadonlyArray<CuaApplication>>;
  readonly listWindows: () => Promise<ReadonlyArray<ComputerWindow>>;
  readonly getWindowState: (input: {
    readonly pid: number;
    readonly windowId: bigint;
    readonly query?: string | undefined;
    readonly includeAccessibilityTree: boolean;
    readonly includeScreenshot: boolean;
    readonly maxElements: number;
    readonly maxImageDimension: number;
  }) => Promise<CuaSdk.WindowStateOutput>;
  readonly getDesktopState: (input: {
    readonly maxImageDimension: number;
  }) => Promise<CuaSdk.ToolResult>;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<CuaSdk.ToolResult>;
  readonly close: () => Promise<void>;
}

const requireSdk = NodeModule.createRequire(import.meta.url);
let cachedCuaSdk: CuaSdkModule | null = null;

const loadCuaSdk = Effect.gen(function* () {
  if (cachedCuaSdk !== null) return cachedCuaSdk;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const root of requireSdk.resolve.paths("@trycua/cua-driver") ?? []) {
    const dir = path.join(root, "@trycua", "cua-driver");
    const installed = yield* fs
      .exists(path.join(dir, "package.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (installed) {
      const loaded = yield* Effect.try({
        try: () => requireSdk(path.join(dir, "dist", "index.js")) as CuaSdkModule,
        catch: (cause) =>
          new ComputerControlError({
            code: "unavailable",
            detail: `Failed to load Cua Driver SDK: ${String(cause)}`,
          }),
      });
      cachedCuaSdk = loaded;
      return loaded;
    }
  }
  return yield* new ComputerControlError({
    code: "unavailable",
    detail: "Cua Driver SDK is not installed in this server build.",
  });
});

const connectCuaDriverClient = (
  sdk: CuaSdkModule,
  socketPath: string,
): Effect.Effect<ComputerDriverClient, ComputerControlError> =>
  Effect.try({
    try: () => {
      const native = sdk.CuaDriver.connect(socketPath);
      return {
        listApps: async () => {
          const res = await native.listApps(sdk.ListAppsInput.new({}));
          const apps: CuaApplication[] = [];
          for (const app of res.apps) {
            const rawName = app.name?.trim();
            if (!rawName) continue;
            const bundleId =
              app.bundleId?.trim() || (looksLikeReverseDnsAppId(rawName) ? rawName : undefined);
            apps.push({
              name: formatCleanAppName(rawName),
              ...(bundleId ? { bundleId } : {}),
              ...(app.launchPath ? { launchPath: app.launchPath } : {}),
              ...(app.running && app.pid > 0 ? { pid: app.pid } : {}),
              running: Boolean(app.running),
            });
          }
          return apps;
        },
        listWindows: async () => {
          const res = await native.listWindows(sdk.ListWindowsInput.new({}));
          let maxVisibleNormalZIndex: bigint | undefined;
          let maxVisibleAnyZIndex: bigint | undefined;
          for (const win of res.windows) {
            if (win.kind === "window_sharing_indicator") continue;
            if (!win.isOnScreen || win.minimized === true || win.zIndex === undefined) continue;
            if (maxVisibleAnyZIndex === undefined || win.zIndex > maxVisibleAnyZIndex) {
              maxVisibleAnyZIndex = win.zIndex;
            }
            if (
              (win.layer === undefined || win.layer === 0) &&
              (maxVisibleNormalZIndex === undefined || win.zIndex > maxVisibleNormalZIndex)
            ) {
              maxVisibleNormalZIndex = win.zIndex;
            }
          }
          const focusZIndex = maxVisibleNormalZIndex ?? maxVisibleAnyZIndex;
          const windows: ComputerWindow[] = [];
          for (const win of res.windows) {
            if (win.kind === "window_sharing_indicator") continue;
            const rawAppName = win.appName?.trim();
            if (!rawAppName) continue;
            const explicitBundleId =
              "bundleId" in win && typeof (win as { bundleId?: unknown }).bundleId === "string"
                ? (win as { bundleId: string }).bundleId.trim()
                : undefined;
            const rawBundleId =
              explicitBundleId || (looksLikeReverseDnsAppId(rawAppName) ? rawAppName : undefined);
            const appName = formatCleanAppName(rawAppName);
            const isNormalLayer = win.layer === undefined || win.layer === 0;
            const focused =
              win.isOnScreen &&
              win.minimized !== true &&
              focusZIndex !== undefined &&
              win.zIndex === focusZIndex &&
              (maxVisibleNormalZIndex === undefined || isNormalLayer);
            const mapped: ComputerWindow = {
              windowId: String(win.windowId),
              title: win.title ?? "",
              appName,
              ...(rawBundleId ? { bundleId: rawBundleId } : {}),
              ...(win.pid !== undefined && win.pid > 0 ? { pid: win.pid } : {}),
              bounds: {
                x: win.bounds.x,
                y: win.bounds.y,
                width: win.bounds.width,
                height: win.bounds.height,
              },
              focused,
              ...(win.minimized !== undefined ? { minimized: win.minimized } : {}),
            };
            windows.push(
              setWindowStackMeta(mapped, {
                zIndex: win.zIndex ?? null,
                isOnScreen: win.isOnScreen,
                ...(win.layer !== undefined ? { layer: win.layer } : {}),
              }),
            );
          }
          return windows;
        },
        getWindowState: async (input) =>
          native.getWindowState(
            sdk.GetWindowStateInput.new({
              pid: input.pid,
              windowId: input.windowId,
              ...(input.query ? { query: input.query } : {}),
              includeAccessibilityTree: input.includeAccessibilityTree,
              includeScreenshot: input.includeScreenshot,
              maxElements: input.maxElements,
              maxImageDimension: input.maxImageDimension,
            }),
          ),
        getDesktopState: async (input) =>
          native.getDesktopState(
            sdk.GetDesktopStateInput.new({
              maxImageDimension: input.maxImageDimension,
            }),
          ),
        callTool: async (name, args) => native.callTool(name, JSON.stringify(args)),
        close: async () => {
          try {
            await native.shutdown();
          } finally {
            (native as { uniffiDestroy?: () => void }).uniffiDestroy?.();
          }
        },
      } satisfies ComputerDriverClient;
    },
    catch: (cause) =>
      new ComputerControlError({
        code: "unavailable",
        detail: `Could not connect to Cua Driver daemon: ${String(cause)}`,
      }),
  });

type DriverSession = "agent" | "viewer";

const extractToolResultError = (
  result: Pick<CuaSdk.ToolResult, "isError" | "text">,
): string | null => {
  if (!result.isError) return null;
  const text = result.text?.trim();
  if (!text || text.length === 0) return "Cua Driver action failed.";
  if (/No screenshot of window .*get_window_state/i.test(text)) {
    return "Take a computer_snapshot of this window before clicking coordinates.";
  }
  // The driver's name for what computer_act calls `dispatch`.
  return text.replaceAll("delivery_mode", "dispatch");
};

const isUnverifiedToolResult = (result: object): boolean => {
  if (!("structuredJson" in result) || typeof result.structuredJson !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(result.structuredJson);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "effect" in parsed &&
      parsed.effect === "unverifiable"
    );
  } catch {
    return false;
  }
};

// GTK 3 runs a dialog opened by an accessibility action inside that call: the app then
// answers no read, and a key event deadlocks it.
const UNRESPONSIVE_TREE_HINT =
  "The app isn't answering accessibility reads, so this window's controls are missing. A dialog opened by clicking an element does this: don't type or press keys in it, that can freeze the app. Close it with a click on its Cancel button (dispatch:\"foreground\" if refused), then open it with the app's keyboard shortcut.";

export class ComputerControlService extends Context.Service<
  ComputerControlService,
  {
    readonly snapshotState: Effect.Effect<ComputerStateSnapshot>;
    readonly events: Stream.Stream<ComputerEvent>;
    /** Every pending approval, now and after each change; never touches the driver. */
    readonly pendingApprovalChanges: Stream.Stream<ReadonlyArray<ComputerApprovalRequest>>;
    readonly installDriver: (options?: {
      readonly reinstall?: boolean | undefined;
    }) => Effect.Effect<ComputerStateSnapshot["host"]>;
    readonly listApps: Effect.Effect<ReadonlyArray<CuaApplication>>;
    readonly control: (
      input: ComputerControlInput,
    ) => Effect.Effect<ComputerStateSnapshot, ComputerControlError>;
    readonly resolveApproval: (input: {
      readonly approvalId: string;
      readonly decision: ComputerApprovalDecision;
    }) => Effect.Effect<void, ComputerControlError>;
    readonly takeSnapshot: (
      caller: ComputerCallerContext,
      options: ComputerSnapshotOptions,
    ) => Effect.Effect<ComputerSnapshotOutput, ComputerControlError>;
    readonly act: (
      caller: ComputerCallerContext,
      options: ComputerActOptions,
    ) => Effect.Effect<ComputerActOutput, ComputerControlError>;
    readonly appOperation: (
      caller: ComputerCallerContext,
      options: ComputerAppOperation,
    ) => Effect.Effect<ComputerAppOutput, ComputerControlError>;
    readonly handoff: (
      caller: ComputerCallerContext,
      options: ComputerHandoffOptions,
    ) => Effect.Effect<ComputerControlState, ComputerControlError>;
    readonly authorizeProofRecording: (
      caller: ComputerCallerContext,
      options?: { readonly app?: string | undefined; readonly windowId?: string | undefined },
    ) => Effect.Effect<{ readonly allowFrame: () => Effect.Effect<boolean> }, ComputerControlError>;
    readonly notifyTurnEnded: (threadId: ThreadId) => Effect.Effect<void>;
    readonly clearThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/computer/ComputerControlService") {}

export interface ComputerControlDependencies {
  readonly connectClient?: (
    socketPath: string,
  ) => Effect.Effect<ComputerDriverClient, ComputerControlError>;
  readonly platform?: NodeJS.Platform | undefined;
}

type ResolvedAgentTarget =
  | { readonly kind: "window"; readonly window: ComputerWindow }
  | { readonly kind: "desktop" };

const windowMatchesAppHint = (win: ComputerWindow, app: string): boolean => {
  const lower = app.trim().toLowerCase();
  if (lower.length === 0) return true;
  const cleanLower = formatCleanAppName(app).toLowerCase();
  return (
    win.appName.toLowerCase() === lower ||
    win.appName.toLowerCase() === cleanLower ||
    win.appName.toLowerCase().includes(lower) ||
    win.bundleId?.toLowerCase() === lower ||
    windowTitledAs(win, lower)
  );
};

/** Whether a word of `name` starts with `lower`: "chrome" does in Google Chrome, "code" not in Xcode. */
const startsWord = (name: string, lower: string): boolean => {
  const text = name.toLowerCase();
  for (let at = text.indexOf(lower); at !== -1; at = text.indexOf(lower, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1]!)) return true;
  }
  return false;
};

/** Windows an app name means, the surest match first: "Code" is Code before it is Xcode. */
const windowsNamed = (
  windows: ReadonlyArray<ComputerWindow>,
  app: string,
): ReadonlyArray<ReadonlyArray<ComputerWindow>> => {
  const lower = app.trim().toLowerCase();
  const clean = formatCleanAppName(app).toLowerCase();
  return [
    windows.filter((win) => win.bundleId?.toLowerCase() === lower),
    windows.filter((win) => [lower, clean].includes(win.appName.toLowerCase())),
    windows.filter((win) => startsWord(win.appName, lower)),
    windows.filter((win) => win.appName.toLowerCase().includes(lower)),
    windows.filter((win) => windowTitledAs(win, lower)),
  ];
};

// Windows names a window's app after its executable (Win32calc), or the frame host for a UWP
// app, so the title ("Calculator", "Keyboard - Control Panel") is often the only place the
// name the agent launched it by appears.
const windowTitledAs = (win: ComputerWindow, lowerApp: string): boolean => {
  const title = win.title.trim().toLowerCase();
  return title === lowerApp || title.endsWith(` - ${lowerApp}`);
};

const HUMAN_KEY_NAME_MAP: Readonly<Record<string, string>> = {
  " ": "Space",
  Enter: "Return",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

const normalizeHumanKey = (rawKey: string): string => HUMAN_KEY_NAME_MAP[rawKey] ?? rawKey;

const normalizeHumanModifiers = (
  modifiers: ReadonlyArray<"cmd" | "ctrl" | "alt" | "shift"> | undefined,
  platform: NodeJS.Platform,
): ReadonlyArray<"cmd" | "ctrl" | "alt" | "shift"> => {
  if (!modifiers || modifiers.length === 0) return [];
  const mapped: Array<"cmd" | "ctrl" | "alt" | "shift"> = [];
  for (const mod of modifiers) {
    const next = platform !== "darwin" && mod === "cmd" ? "ctrl" : mod;
    if (!mapped.includes(next)) mapped.push(next);
  }
  return mapped;
};

export const make = Effect.fn("ComputerControlService.make")(function* (
  deps: ComputerControlDependencies = {},
) {
  const driver = yield* CuaDriver.CuaDriver;
  const policy = yield* SurfacePolicy.SurfacePolicyService;
  const mediaHub = yield* SurfaceMediaHub.SurfaceMediaHub;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<never>();
  const runForked = Effect.runPromiseWith(services);
  const scope = yield* Effect.scope;
  const workers = yield* Scope.fork(scope);
  const hostPlatform = yield* HostProcess.Platform;
  const platform = deps.platform ?? hostPlatform;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const eventsPubSub = yield* PubSub.sliding<ComputerEvent>(32);
  const sdkMutex = yield* Semaphore.make(1);
  const captureMutex = yield* Semaphore.make(1);

  let controlState: ComputerControlState = {
    controller: "unclaimed",
    generation: 0,
    pausedByHandoff: false,
    updatedAt: yield* nowIso,
  };

  let elementRefs = new Map<
    string,
    {
      readonly generation: number;
      readonly windowId: string;
      readonly pid?: number | undefined;
      readonly elementIndex: number;
      readonly elementToken?: string | undefined;
      readonly centerX?: number | undefined;
      readonly centerY?: number | undefined;
      readonly password?: ComputerElement["bounds"] | true;
    }
  >();

  // The driver reads click x/y against the session's latest screenshot, so the live viewer's frames
  // (and the user's takeover input on them) get their own connection, apart from the agent's snapshots.
  const pooledDrivers: Record<
    DriverSession,
    { readonly socketPath: string; readonly client: ComputerDriverClient } | null
  > = { agent: null, viewer: null };
  let cachedApps: { readonly at: number; readonly apps: ReadonlyArray<CuaApplication> } | null =
    null;
  let cachedWindows: {
    readonly at: number;
    readonly windows: ReadonlyArray<ComputerWindow>;
  } | null = null;
  // The driver lists windows without bundle IDs; its app list has them, keyed by pid.
  const bundleIdByPid = new Map<number, string>();
  const lookedUpPids = new Set<number>();
  let storeApps: StoreApps = new Map();
  /** Processes that show several Store apps' windows. */
  const storeHostPids = new Set<number>();
  const rememberBundleIds = (apps: ReadonlyArray<CuaApplication>) => {
    if (platform === "win32") {
      const listed = storeAppsOf(apps);
      if (listed.size > 0) storeApps = listed;
    }
    for (const app of apps) {
      if (app.pid !== undefined && app.bundleId !== undefined)
        bundleIdByPid.set(app.pid, app.bundleId);
    }
  };
  const withBundleIds = (windows: ReadonlyArray<ComputerWindow>): ReadonlyArray<ComputerWindow> =>
    windows.map((win) => {
      if (isUnknownStoreWindow(win) && win.pid !== undefined) storeHostPids.add(win.pid);
      const bundleId = win.pid !== undefined ? bundleIdByPid.get(win.pid) : undefined;
      const enriched =
        win.bundleId === undefined && bundleId !== undefined
          ? { ...win, bundleId }
          : withStoreApp(win, storeApps);
      if (enriched === win) return win;
      const meta = getWindowStackMeta(win);
      return meta !== undefined ? setWindowStackMeta(enriched, meta) : enriched;
    });
  const idempotencyCache = new Map<
    string,
    {
      /** The target as asked for: its window may be gone when the batch is retried. */
      readonly request: ReadonlyArray<unknown>;
      readonly output: ComputerActOutput;
    }
  >();
  const windowSnapshotDims = new Map<
    string,
    {
      readonly width: number;
      readonly height: number;
      readonly scaleFactor: number;
      /** The window when the screenshot was taken, in screen points. */
      readonly bounds: ComputerWindow["bounds"];
    }
  >();
  // One batch at a time, so that calls made in parallel do not mix their steps.
  const actMutex = yield* Semaphore.make(1);

  const pendingApprovals = new Map<
    string,
    {
      readonly request: ComputerApprovalRequest;
      readonly deferred: Deferred.Deferred<ComputerApprovalDecision>;
    }
  >();

  const captureWakeup = yield* Queue.sliding<void>(1);
  let captureFiber: Fiber.Fiber<void, never> | null = null;
  let lastFrameBase64: string | null = null;
  let desktopAsking = false;
  // The viewer sends takeover input in its frame's logical points; the driver reads frame pixels.
  let viewerFrameScale = { x: 1, y: 1 };
  let lastAgentSafeFrameOwner: string | null = null;
  let lastPublishedMediaStatusKey: string | null = null;
  let unchangedFrameStreak = 0;
  let lastPointerMoveAtMs = 0;
  let activeLeaseOwner: string | undefined;
  let activeRunId: string | undefined;
  let pausedAtRunId: string | undefined;
  let lastPublishedHostJson: string | null = null;
  let lastPublishedInventoryJson: string | null = null;
  let nextAcquireRetryAtMs = 0;
  let acquireFailureStreak = 0;
  let pendingFallbackPress: {
    readonly x: number;
    readonly y: number;
    readonly button: "left" | "right" | "middle";
    readonly clicks: number;
  } | null = null;
  const x11FastInput =
    deps.connectClient === undefined && hasLinuxX11Display(platform) ? createX11FastInput() : null;
  if (x11FastInput !== null) {
    yield* Effect.addFinalizer(() => Effect.sync(() => x11FastInput.dispose()));
  }
  let cachedRemoteAllowed =
    (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null)))
      ?.allowRemoteComputerControl === true;

  const closePooledDriverUnsafe = Effect.fn("ComputerControlService.closePooledDriver")(function* (
    session: DriverSession,
  ) {
    const existing = pooledDrivers[session];
    pooledDrivers[session] = null;
    if (existing !== null) {
      yield* Effect.tryPromise({
        try: () => existing.client.close(),
        catch: () => undefined,
      }).pipe(Effect.timeoutOption(SDK_SHUTDOWN_TIMEOUT), Effect.ignoreCause);
    }
  });

  const invalidatePooledDriver = sdkMutex.withPermits(1)(
    Effect.all([closePooledDriverUnsafe("agent"), closePooledDriverUnsafe("viewer")], {
      discard: true,
    }),
  );

  yield* Effect.addFinalizer(() => invalidatePooledDriver.pipe(Effect.ignoreCause));

  const withDriverClient = <A>(
    run: (client: ComputerDriverClient, signal: AbortSignal) => Promise<A>,
    beforeDispatch?: () => ComputerControlError | null,
    session: DriverSession = "agent",
  ): Effect.Effect<A, ComputerControlError> =>
    sdkMutex.withPermits(1)(
      Effect.gen(function* () {
        if (beforeDispatch !== undefined) {
          const guardError = beforeDispatch();
          if (guardError !== null) {
            return yield* guardError;
          }
        }
        if (!(yield* driver.enabled)) {
          return yield* new ComputerControlError({
            code: "disabled",
            detail: COMPUTER_DISABLED_DETAIL,
          });
        }
        const config = yield* driver.acquire;
        if (Option.isNone(config) || !config.value.socketPath) {
          const status = yield* driver.status;
          return yield* new ComputerControlError({
            code: "unavailable",
            detail:
              status.failure ??
              "Computer Use is not ready yet. Check Settings → Control for installation status.",
          });
        }

        const socketPath = config.value.socketPath;
        const pooled = pooledDrivers[session];
        if (pooled !== null && pooled.socketPath !== socketPath) {
          yield* closePooledDriverUnsafe(session);
        }
        let activeClient = pooledDrivers[session]?.client;
        if (activeClient === undefined) {
          const client =
            deps.connectClient !== undefined
              ? yield* deps.connectClient(socketPath)
              : yield* loadCuaSdk.pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(Path.Path, path),
                  Effect.flatMap((sdk) => connectCuaDriverClient(sdk, socketPath)),
                );
          pooledDrivers[session] = { socketPath, client };
          activeClient = client;
          // Uncomposited X11 displays render Cua Driver's virtual cursor overlay as an opaque black blob.
          if (deps.connectClient === undefined && platform === "linux") {
            yield* Effect.tryPromise({
              try: () => client.callTool("set_agent_cursor", { enabled: false }),
              catch: () => undefined,
            }).pipe(Effect.timeoutOption("2 seconds"), Effect.ignoreCause);
          }
        }

        if (beforeDispatch !== undefined) {
          const postAcquireError = beforeDispatch();
          if (postAcquireError !== null) {
            return yield* postAcquireError;
          }
        }

        const outcome = yield* Effect.tryPromise({
          try: (signal) => run(activeClient, signal),
          catch: (cause) =>
            new ComputerControlError({
              code: "unavailable",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(
          Effect.timeoutOption(SDK_CALL_TIMEOUT),
          Effect.flatMap((option) =>
            Effect.fromOption(
              option,
              () =>
                new ComputerControlError({
                  code: "timeout",
                  detail: "Cua Driver operation timed out.",
                }),
            ),
          ),
          Effect.result,
        );

        if (outcome._tag === "Failure") {
          yield* closePooledDriverUnsafe(session);
          return yield* outcome.failure;
        }
        return outcome.success;
      }),
    );

  const listLiveWindowsOrFail = Effect.fn("ComputerControlService.listLiveWindowsOrFail")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      const prevSig = cachedWindows
        ? cachedWindows.windows.map((w) => `${w.windowId}:${w.title}:${w.focused}`).join("|")
        : null;
      const listed = yield* withDriverClient((client) => client.listWindows());
      const unseenPids = listed.flatMap((win) =>
        win.pid !== undefined && !lookedUpPids.has(win.pid) ? [win.pid] : [],
      );
      if (
        unseenPids.length > 0 ||
        (!knowsSettings(storeApps) && listed.some((win) => isUnknownStoreWindow(win)))
      ) {
        yield* withDriverClient((client) => client.listApps()).pipe(
          Effect.tap((apps) =>
            Effect.sync(() => {
              rememberBundleIds(apps);
              for (const pid of unseenPids) lookedUpPids.add(pid);
            }),
          ),
          Effect.ignore,
        );
      }
      const windows = withBundleIds(listed);
      cachedWindows = { at: now, windows };
      const nextSig = windows.map((w) => `${w.windowId}:${w.title}:${w.focused}`).join("|");
      if (prevSig !== null && prevSig !== nextSig) {
        cachedApps = null;
        void runForked(publishInventoryIfChanged);
      }
      return windows;
    },
  );

  const listWindowsCached = Effect.fn("ComputerControlService.listWindowsCached")(function* (
    force = false,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedWindows !== null && now - cachedWindows.at < WINDOWS_CACHE_TTL_MS) {
      return cachedWindows.windows;
    }
    const result = yield* listLiveWindowsOrFail().pipe(Effect.result);
    if (result._tag === "Failure") {
      return cachedWindows?.windows ?? [];
    }
    return result.success;
  });

  const listAppsCached = Effect.fn("ComputerControlService.listAppsCached")(function* (
    force = false,
    preloadedWindows?: ReadonlyArray<ComputerWindow>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (!force && cachedApps !== null && now - cachedApps.at < APPS_CACHE_TTL_MS) {
      return cachedApps.apps;
    }
    const rawResult = yield* withDriverClient((client) => client.listApps()).pipe(Effect.result);
    const windows = preloadedWindows ?? (yield* listWindowsCached(force));
    if (rawResult._tag === "Failure") {
      return cachedApps?.apps ?? filterUserFacingApps([], windows, platform);
    }
    rememberBundleIds(rawResult.success);
    const filtered = filterUserFacingApps(rawResult.success, windows, platform);
    cachedApps = { at: now, apps: filtered };
    return filtered;
  });

  const publishApprovals = Effect.suspend(() =>
    PubSub.publish(eventsPubSub, {
      type: "approvalsChanged",
      pendingApprovals: Array.from(pendingApprovals.values(), (entry) => entry.request),
    }),
  );

  const publishGrants = policy.listGrants.pipe(
    Effect.flatMap((grants) =>
      PubSub.publish(eventsPubSub, { type: "grantsChanged", grants: [...grants] }),
    ),
    Effect.ignoreCause,
  );

  const publishHost = Effect.all([driver.enabled, driver.status]).pipe(
    Effect.tap(([enabled, host]) =>
      Effect.gen(function* () {
        if (!host.running) {
          yield* invalidatePooledDriver;
        }
        if (host.running || !enabled) {
          acquireFailureStreak = 0;
          nextAcquireRetryAtMs = 0;
        }
      }),
    ),
    Effect.flatMap(([enabled, host]) => {
      const encoded = JSON.stringify({ enabled, host });
      if (encoded === lastPublishedHostJson) return Effect.void;
      lastPublishedHostJson = encoded;
      if (enabled && host.running) {
        void runForked(publishInventoryIfChanged);
      }
      return PubSub.publish(eventsPubSub, { type: "hostChanged", enabled, host });
    }),
    Effect.ignoreCause,
  );

  const buildSnapshotState = Effect.fn("ComputerControlService.buildSnapshotState")(function* () {
    const [enabled, host, grants, recentJournal] = yield* Effect.all([
      driver.enabled,
      driver.status,
      policy.listGrants,
      policy.recentJournal({ surface: "computer", limit: 15 }),
    ]);
    if (
      enabled &&
      !host.running &&
      host.failure === undefined &&
      host.install?.state !== "error" &&
      host.install?.state !== "unsupported"
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (now >= nextAcquireRetryAtMs) {
        nextAcquireRetryAtMs = now + 5_000;
        void runForked(driver.acquire.pipe(Effect.ignoreCause));
      }
    }
    const windows = enabled && host.running ? yield* listWindowsCached(false) : [];
    const liveApps = enabled && host.running ? yield* listAppsCached(false, windows) : [];
    const apps = mergeKnownComputerApps(liveApps, grants, recentJournal, controlState.activeApp);
    return {
      enabled,
      host,
      control: controlState,
      windows: [...windows],
      apps: [...apps],
      pendingApprovals: Array.from(pendingApprovals.values(), (entry) => entry.request),
      grants: [...grants],
      recentJournal: [...recentJournal],
      updatedAt: yield* nowIso,
    } satisfies ComputerStateSnapshot;
  });

  const publishInventoryIfChanged = Effect.gen(function* () {
    const snapshot = yield* buildSnapshotState();
    const encoded = `${snapshot.windows
      .map((w) => `${w.windowId}:${w.appName}:${w.title}:${w.focused ? 1 : 0}`)
      .join("|")}||${snapshot.apps
      .map((a) => `${a.name}:${a.bundleId ?? ""}:${a.running ? 1 : 0}:${a.windowCount ?? 0}`)
      .join("|")}`;
    if (encoded === lastPublishedInventoryJson) return;
    lastPublishedInventoryJson = encoded;
    yield* PubSub.publish(eventsPubSub, { type: "snapshot", snapshot });
  }).pipe(Effect.ignoreCause);

  const unsubscribeDriverStatus = driver.onStatusChange(() => {
    void runForked(publishHost);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeDriverStatus));

  const unsubscribeGrants = policy.onGrantsChange(() => {
    void runForked(publishGrants);
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeGrants));

  const leaseOwnerOf = (caller: ComputerCallerContext): string =>
    caller.provenance.kind === "peer"
      ? `peer:${caller.provenance.linkOrigin}:${caller.peerThread !== undefined ? `${caller.peerThread.environmentId}:${caller.peerThread.threadId}` : (caller.threadId ?? "")}`
      : (caller.threadId ??
        (caller.provenance.kind === "external-client" &&
        caller.provenance.clientSessionId !== undefined
          ? `client:${caller.provenance.clientSessionId}`
          : caller.provenance.kind));

  // A linked machine names its own threads, so the grant is also tied to the link's session:
  // another link cannot claim it by sending the same thread id.
  const grantThreadOf = (caller: ComputerCallerContext): ThreadId | undefined =>
    caller.threadId ??
    (caller.provenance.kind === "peer" && caller.peerThread !== undefined
      ? ThreadId.make(leaseOwnerOf(caller))
      : undefined);

  const assertRemoteAllowed = Effect.fn("ComputerControlService.assertRemoteAllowed")(function* (
    caller: ComputerCallerContext,
  ) {
    if (caller.provenance.kind !== "peer") return;
    const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const allowed = serverSettings?.allowRemoteComputerControl === true;
    cachedRemoteAllowed = allowed;
    if (!allowed) {
      return yield* new ComputerControlError({
        code: "policy-denied",
        detail:
          "Remote Computer Use is disabled on this machine. Enable Allow linked environments in Settings → Control.",
      });
    }
  });

  // Read on the viewer's driver session: a read on the agent's would stale its element tokens.
  const readSystemSettingsDenyReason = (win: ComputerWindow) =>
    withDriverClient(
      (client) => client.callTool("get_window_state", systemSettingsPaneArgs(win)),
      undefined,
      "viewer",
    ).pipe(
      Effect.map((result) =>
        systemSettingsDenyReason(result.isError ? undefined : result.structuredJson),
      ),
      Effect.orElseSucceed(() => systemSettingsDenyReason(undefined)),
    );

  const readStoreWindowDenyReason = (win: ComputerWindow) =>
    knowsSettings(storeApps)
      ? withDriverClient(
          (client) => client.callTool("get_window_state", storeWindowArgs(win)),
          undefined,
          "viewer",
        ).pipe(
          Effect.map((result) =>
            storeWindowDenyReason(result.isError ? undefined : result.structuredJson),
          ),
          Effect.orElseSucceed(() => STORE_APP_UNKNOWN),
        )
      : Effect.succeed(STORE_APP_UNKNOWN);

  const verifyLiveTargetSafety = Effect.fn("ComputerControlService.verifyLiveTargetSafety")(
    function* (
      win: ComputerWindow | undefined,
      desktopPoints: ReadonlyArray<{ readonly x: number; readonly y: number }> = [],
      options?: {
        readonly checkForegroundStack?: boolean | undefined;
        readonly blockAnyVisibleProtected?: boolean | undefined;
        /** Launching, focusing or quitting System Settings never touches its open pane. */
        readonly skipSettingsPane?: boolean | undefined;
      },
    ): Effect.fn.Return<ComputerWindow | undefined, ComputerControlError> {
      const liveWindows = yield* listLiveWindowsOrFail().pipe(
        Effect.tapError((cause) => Effect.logDebug("Live window verification failed", cause)),
        Effect.mapError(
          () =>
            new ComputerControlError({
              code: "unavailable",
              detail: "Could not verify live window state before dispatch.",
            }),
        ),
      );
      if (win !== undefined) {
        const liveWin = liveWindows.find((candidate) => candidate.windowId === win.windowId);
        if (liveWin === undefined) {
          return yield* new ComputerControlError({
            code: "unavailable",
            detail: `Target window '${win.appName}' is no longer open.`,
          });
        }
        const liveDeny =
          baseHardDenyReasonForWindow(liveWin) ??
          (isSystemSettingsWindow(liveWin) && options?.skipSettingsPane !== true
            ? yield* readSystemSettingsDenyReason(liveWin)
            : isUnknownStoreWindow(liveWin)
              ? yield* readStoreWindowDenyReason(liveWin)
              : null);
        if (liveDeny !== null) {
          return yield* new ComputerControlError({
            code: "policy-denied",
            detail: liveDeny,
          });
        }
        if (options?.checkForegroundStack === true) {
          const stackDeny = checkDesktopTargetSafe(liveWindows, desktopPoints, liveWin.windowId);
          if (stackDeny !== null) {
            return yield* new ComputerControlError({
              code: "policy-denied",
              detail: stackDeny,
            });
          }
        }
        return liveWin;
      }
      if (options?.blockAnyVisibleProtected === true) {
        const visibleProtected = liveWindows
          .filter(isWindowVisibleOnScreen)
          .find(isHardDeniedWindow);
        if (visibleProtected !== undefined) {
          return yield* new ComputerControlError({
            code: "policy-denied",
            detail:
              hardDenyReasonForWindow(visibleProtected) ??
              "Desktop capture blocked while a protected window is visible on screen.",
          });
        }
      }
      const desktopDeny = checkDesktopTargetSafe(liveWindows, desktopPoints);
      if (desktopDeny !== null) {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: desktopDeny,
        });
      }
      return undefined;
    },
  );

  const updateControl = Effect.fn("ComputerControlService.updateControl")(function* (
    patch: {
      readonly controller?: ComputerControlState["controller"];
      readonly pausedByHandoff?: boolean;
      readonly pausedBy?: "agent" | "user" | undefined;
      readonly handoffReason?: string | undefined;
      readonly activeThreadId?: ThreadId | undefined;
      readonly activeLeaseOwner?: string | undefined;
      readonly activeApp?: string | undefined;
      readonly activeWindowId?: string | undefined;
      readonly activeWindowTitle?: string | undefined;
    },
    bumpGeneration = false,
  ) {
    // Compute timestamp BEFORE reading controlState so no yield separates read from write.
    const updatedAt = yield* nowIso;
    if (bumpGeneration) {
      elementRefs = new Map();
    }
    const nextController = patch.controller ?? controlState.controller;
    if ("activeLeaseOwner" in patch) {
      activeLeaseOwner = patch.activeLeaseOwner;
    } else if (nextController === "unclaimed" || nextController === "you") {
      activeLeaseOwner = undefined;
    }
    const nextPausedBy = "pausedBy" in patch ? patch.pausedBy : controlState.pausedBy;
    const nextHandoffReason =
      "handoffReason" in patch ? patch.handoffReason : controlState.handoffReason;
    const nextThreadId =
      "activeThreadId" in patch ? patch.activeThreadId : controlState.activeThreadId;
    const nextApp = "activeApp" in patch ? patch.activeApp : controlState.activeApp;
    const nextWindowId =
      "activeWindowId" in patch ? patch.activeWindowId : controlState.activeWindowId;
    const nextWindowTitle =
      "activeWindowTitle" in patch ? patch.activeWindowTitle : controlState.activeWindowTitle;
    controlState = {
      controller: nextController,
      generation: bumpGeneration ? controlState.generation + 1 : controlState.generation,
      pausedByHandoff: patch.pausedByHandoff ?? controlState.pausedByHandoff,
      ...(nextPausedBy !== undefined ? { pausedBy: nextPausedBy } : {}),
      ...(nextHandoffReason !== undefined ? { handoffReason: nextHandoffReason } : {}),
      ...(nextThreadId !== undefined ? { activeThreadId: nextThreadId } : {}),
      ...(nextApp !== undefined ? { activeApp: nextApp } : {}),
      ...(nextWindowId !== undefined ? { activeWindowId: nextWindowId } : {}),
      ...(nextWindowTitle !== undefined ? { activeWindowTitle: nextWindowTitle } : {}),
      updatedAt,
    };
    if (controlState.controller !== "agent" || controlState.pausedByHandoff) {
      lastAgentSafeFrameOwner = null;
    }
    yield* PubSub.publish(eventsPubSub, { type: "controlChanged", control: controlState });
    return controlState;
  });

  const denyAllPendingApprovals = Effect.gen(function* () {
    if (pendingApprovals.size === 0) return;
    for (const pending of pendingApprovals.values()) {
      yield* Deferred.succeed(pending.deferred, "deny");
    }
    pendingApprovals.clear();
    yield* publishApprovals;
  });

  yield* settings.streamChanges.pipe(
    Stream.runForEach((next) =>
      Effect.gen(function* () {
        if (!next.enableCua) {
          lastFrameBase64 = null;
          lastAgentSafeFrameOwner = null;
          cachedWindows = null;
          cachedApps = null;
          windowSnapshotDims.clear();
          yield* denyAllPendingApprovals;
          yield* mediaHub
            .endStream(COMPUTER_MEDIA_STREAM_ID, "Computer Use was turned off.")
            .pipe(Effect.ignoreCause);
          if (controlState.controller !== "unclaimed") {
            yield* updateControl(
              {
                controller: "unclaimed",
                pausedByHandoff: false,
                pausedBy: undefined,
                handoffReason: undefined,
                activeLeaseOwner: undefined,
                activeThreadId: undefined,
                activeApp: undefined,
                activeWindowId: undefined,
                activeWindowTitle: undefined,
              },
              true,
            );
          }
        }
        const nextAllowed = next.allowRemoteComputerControl === true;
        cachedRemoteAllowed = nextAllowed;
        if (!nextAllowed && activeLeaseOwner?.startsWith("peer:")) {
          yield* updateControl(
            {
              controller: "unclaimed",
              activeLeaseOwner: undefined,
              activeThreadId: undefined,
              activeApp: undefined,
              activeWindowId: undefined,
              activeWindowTitle: undefined,
            },
            true,
          );
        }
      }),
    ),
    Effect.ignoreCause,
    Effect.forkScoped,
  );

  const checkAgentMayOperateSync = (
    caller: ComputerCallerContext,
    expectedGeneration?: number,
  ): ComputerControlError | null => {
    if (caller.provenance.kind === "peer" && !cachedRemoteAllowed) {
      return new ComputerControlError({
        code: "policy-denied",
        detail:
          "Remote Computer Use is disabled on this machine. Enable Allow linked environments in Settings → Control.",
      });
    }
    if (controlState.controller === "you") {
      return new ComputerControlError({
        code: "control-interrupted",
        detail:
          "The user currently has control of the computer. Wait until they hand control back.",
      });
    }
    if (controlState.pausedByHandoff) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail: "Computer control is paused. Wait until the user resumes control.",
      });
    }
    const callerLease = leaseOwnerOf(caller);
    if (
      controlState.controller === "agent" &&
      activeLeaseOwner !== undefined &&
      activeLeaseOwner !== callerLease
    ) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail: "Another agent session currently holds the computer control lease.",
      });
    }
    if (expectedGeneration !== undefined && controlState.generation !== expectedGeneration) {
      return new ComputerControlError({
        code: "control-interrupted",
        detail:
          "Interrupted because control changed mid-batch. Take a fresh snapshot before continuing.",
      });
    }
    return null;
  };

  const assertAgentMayOperate = (
    caller: ComputerCallerContext,
    expectedGeneration?: number,
  ): Effect.Effect<void, ComputerControlError> => {
    const err = checkAgentMayOperateSync(caller, expectedGeneration);
    return err === null ? Effect.void : Effect.fail(err);
  };

  const askUserToResume = Effect.fn("ComputerControlService.askUserToResume")(function* (
    caller: ComputerCallerContext,
    targetLabel?: string,
    customReason?: string,
  ) {
    const approvalId = yield* random.uuidV4();
    const deferred = yield* Deferred.make<ComputerApprovalDecision>();
    const request: ComputerApprovalRequest = {
      approvalId,
      kind: "resume",
      ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
      target: "computer:resume",
      appName: targetLabel ?? "Computer Use",
      tier: "act",
      actionSummary:
        customReason ??
        (targetLabel
          ? `Resume Computer Use to continue with ${targetLabel}`
          : "Resume Computer Use"),
      createdAt: yield* nowIso,
    };
    pendingApprovals.set(approvalId, { request, deferred });
    yield* publishApprovals;

    const answer = yield* Deferred.await(deferred).pipe(
      Effect.timeoutOption(APPROVAL_TIMEOUT),
      Effect.ensuring(
        Effect.sync(() => {
          pendingApprovals.delete(approvalId);
        }).pipe(Effect.andThen(publishApprovals)),
      ),
    );

    if (Option.isNone(answer) || answer.value === "deny") {
      return yield* new ComputerControlError({
        code: "control-interrupted",
        detail: Option.isNone(answer)
          ? "Resume request timed out; Computer Use remains paused."
          : "User kept Computer Use paused.",
      });
    }
  });

  /** An answer counts for the pause it was asked about: later control changes make it stale. */
  const askClientToResume = Effect.fn("ComputerControlService.askClientToResume")(function* (
    clientLabel?: string,
    targetLabel?: string,
    reason?: string,
  ) {
    const { generation } = controlState;
    const summary =
      reason ?? (targetLabel === undefined ? undefined : `continue with ${targetLabel}`);
    const answer = yield* McpClientInput.askApproval({
      key: CLIENT_APPROVAL_KEY,
      state: `resume ${generation}`,
      message: `Let ${clientLabel ?? "this MCP client"} resume Computer Use?${summary === undefined ? "" : ` (${summary})`}`,
    }).pipe(
      Effect.timeoutOption(APPROVAL_TIMEOUT),
      Effect.map(Option.getOrElse(() => "declined" as const)),
    );
    if (answer === "accepted" && controlState.generation === generation) return;
    return yield* new ComputerControlError({
      code: "control-interrupted",
      detail:
        answer === "asked"
          ? WAITING_FOR_CLIENT_APPROVAL
          : answer === "unavailable"
            ? "Computer Use is paused and this MCP client cannot ask to resume it. Ask the user to resume it in T3 Code."
            : answer === "accepted"
              ? "Control changed while the resume request was open. Try again."
              : "The resume request was not approved; Computer Use remains paused.",
    });
  });

  /**
   * When the user paused or stopped Computer Use, lets a fresh local user-started turn ask
   * inline to resume instead of failing silently. Unattended runs and the run that was just
   * stopped still fail closed immediately so Stop is never undone or nagged mid-turn.
   */
  const ensureControlOrRequestResume = Effect.fn(
    "ComputerControlService.ensureControlOrRequestResume",
  )(function* (
    caller: ComputerCallerContext,
    targetLabel?: string,
    customReason?: string,
    resumeRequested = false,
  ) {
    const err = checkAgentMayOperateSync(caller);
    if (err === null) return;

    const pausedByHuman = controlState.controller === "you" || controlState.pausedByHandoff;
    const sameStoppedRun =
      pausedAtRunId !== undefined && caller.runId !== undefined && caller.runId === pausedAtRunId;
    // An outside client has no run to tell a new request from the one just stopped, and can start
    // any number in T3 threads, so after the user stopped it only an explicit request_resume asks.
    const mayAsk =
      caller.provenance.kind === "local-person" ||
      ((caller.provenance.kind === "external-client" ||
        caller.provenance.kind === "client-thread") &&
        (resumeRequested || controlState.pausedBy === "agent"));
    const canPromptResume =
      pausedByHuman && mayAsk && caller.interactionMode !== "plan" && !sameStoppedRun;

    if (!canPromptResume) {
      return yield* err;
    }

    if (caller.provenance.kind === "external-client") {
      yield* askClientToResume(caller.provenance.clientLabel, targetLabel, customReason);
    } else {
      yield* askUserToResume(caller, targetLabel, customReason);
    }

    if (!(yield* driver.enabled)) {
      return yield* new ComputerControlError({
        code: "disabled",
        detail: COMPUTER_DISABLED_DETAIL,
      });
    }
    yield* assertRemoteAllowed(caller);
    if (caller.refreshInteractionMode !== undefined) {
      const liveMode = yield* caller
        .refreshInteractionMode()
        .pipe(Effect.orElseSucceed(() => caller.interactionMode));
      if (liveMode === "plan") {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: "Plan mode is read-only and cannot resume interactive computer control.",
        });
      }
    }

    pausedAtRunId = undefined;
    yield* updateControl(
      {
        controller: "unclaimed",
        pausedByHandoff: false,
        pausedBy: undefined,
        handoffReason: undefined,
      },
      true,
    );
    resetCaptureBackoff();
  });

  const settleForClient = makeClientApprovals();

  const ensurePolicyAndApproval = Effect.fn("ComputerControlService.ensurePolicyAndApproval")(
    function* (
      caller: ComputerCallerContext,
      target: string,
      targetLabel: string,
      tier: SurfaceAccessTier,
      actionSummary: string,
      windowTitle?: string,
    ) {
      const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const provenance: SurfacePolicy.SurfaceProvenance =
        caller.provenance.kind === "peer"
          ? {
              ...caller.provenance,
              remoteAllowed: serverSettings?.allowRemoteComputerControl === true,
            }
          : caller.provenance;

      const defaultPreset = serverSettings?.computerDefaultPreset;
      const defaultTier =
        defaultPreset !== undefined && defaultPreset !== "ask" ? defaultPreset : undefined;

      const grantThread = grantThreadOf(caller);
      const decision = yield* policy.evaluate({
        provenance,
        runtimeMode: caller.runtimeMode,
        interactionMode: caller.interactionMode,
        maxRuntimeMode: caller.maxRuntimeMode,
        surface: "computer",
        target,
        targetLabel,
        windowTitle,
        tier,
        ...(defaultTier !== undefined ? { defaultTier } : {}),
        threadId: grantThread,
        projectId: caller.projectId,
      });

      if (provenance.kind === "external-client") {
        return yield* settleForClient(decision, {
          clientSessionId: provenance.clientSessionId,
          clientLabel: provenance.clientLabel,
          target,
          targetLabel,
          tier,
          actionSummary,
        });
      }
      if (decision.decision === "allow") {
        return decision.grantId;
      }
      if (decision.decision === "deny") {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: decision.reason,
        });
      }

      const approvalId = yield* random.uuidV4();
      const deferred = yield* Deferred.make<ComputerApprovalDecision>();
      const request: ComputerApprovalRequest = {
        approvalId,
        ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
        ...(caller.peerThread !== undefined ? { requester: caller.peerThread } : {}),
        target,
        appName: targetLabel,
        tier,
        actionSummary,
        createdAt: yield* nowIso,
      };
      pendingApprovals.set(approvalId, { request, deferred });
      yield* publishApprovals;

      const answer = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(APPROVAL_TIMEOUT),
        Effect.ensuring(
          Effect.sync(() => {
            pendingApprovals.delete(approvalId);
          }).pipe(Effect.andThen(publishApprovals)),
        ),
      );

      if (Option.isNone(answer) || answer.value === "deny") {
        return yield* new ComputerControlError({
          code: "approval-denied",
          detail: Option.isNone(answer)
            ? `Approval timed out for ${targetLabel}.`
            : `User denied ${tier} access to ${targetLabel}.`,
        });
      }

      if (caller.refreshInteractionMode !== undefined && tier !== "view") {
        const liveMode = yield* caller
          .refreshInteractionMode()
          .pipe(Effect.orElseSucceed(() => caller.interactionMode));
        if (liveMode === "plan") {
          return yield* new ComputerControlError({
            code: "policy-denied",
            detail:
              "Plan mode is read-only and cannot perform interactive desktop or browser actions.",
          });
        }
      }

      if (
        answer.value === "allow-always" ||
        (answer.value === "allow-thread" && grantThread !== undefined)
      ) {
        const created = yield* policy.grant({
          surface: "computer",
          target,
          targetLabel,
          tier,
          scope: answer.value === "allow-always" ? "always" : "thread",
          threadId: grantThread,
          projectId: caller.projectId,
        });
        return created.id;
      }

      return undefined;
    },
  );

  const pickFrontmostWindow = (
    candidates: ReadonlyArray<ComputerWindow>,
  ): ComputerWindow | undefined => {
    const visible = candidates.filter(isWindowVisibleOnScreen);
    const pool = visible.length > 0 ? visible : candidates;
    if (pool.length === 0) return undefined;
    let best = pool[0]!;
    let bestZ = getWindowStackMeta(best)?.zIndex ?? null;
    for (const win of pool.slice(1)) {
      const z = getWindowStackMeta(win)?.zIndex ?? null;
      if (z !== null && (bestZ === null || z > bestZ)) {
        best = win;
        bestZ = z;
      } else if (z === null && bestZ === null && win.focused && !best.focused) {
        best = win;
      }
    }
    return best;
  };

  const resolveViewerWindow = Effect.fn("ComputerControlService.resolveViewerWindow")(function* () {
    // Only stream an explicitly targeted active window; never auto-capture arbitrary background apps while idle.
    if (controlState.activeWindowId === undefined && controlState.activeApp === undefined) {
      return undefined;
    }
    const windows = (yield* listWindowsCached(false)).filter(isListedWindow);
    if (controlState.activeWindowId !== undefined) {
      const active = windows.find((win) => win.windowId === controlState.activeWindowId);
      if (active !== undefined) {
        // Follow child/popup windows (e.g. Settings, dialogs) of the same app when raised above
        // the parent window so X11 capture renders the popup instead of an occluded black box.
        const sameApp = windows.filter(
          (win) =>
            (active.pid !== undefined && win.pid === active.pid) ||
            (active.bundleId !== undefined &&
              win.bundleId?.toLowerCase() === active.bundleId.toLowerCase()) ||
            win.appName.toLowerCase() === active.appName.toLowerCase(),
        );
        const frontmost = pickFrontmostWindow(sameApp);
        if (frontmost !== undefined && frontmost.windowId !== active.windowId) {
          const activeZ = getWindowStackMeta(active)?.zIndex ?? null;
          const frontZ = getWindowStackMeta(frontmost)?.zIndex ?? null;
          if (
            (frontZ !== null && activeZ !== null && frontZ > activeZ) ||
            (frontmost.focused && !active.focused)
          ) {
            return frontmost;
          }
        }
        return active;
      }
    }
    if (controlState.activeApp !== undefined) {
      const matching = windows.filter((win) => windowMatchesAppHint(win, controlState.activeApp!));
      return pickFrontmostWindow(matching);
    }
    return undefined;
  });

  const pickWindowNamed = (windows: ReadonlyArray<ComputerWindow>, app: string) =>
    pickFrontmostWindow(windowsNamed(windows, app).find((named) => named.length > 0) ?? []);

  const resolveTargetForAgent = Effect.fn("ComputerControlService.resolveTargetForAgent")(
    function* (
      app?: string,
      windowId?: string,
    ): Effect.fn.Return<ResolvedAgentTarget, ComputerControlError> {
      const trimmedWindowId = windowId?.trim();
      const trimmedApp = app?.trim();

      if (trimmedWindowId !== undefined && trimmedWindowId.length > 0) {
        const windows = yield* listWindowsCached(true);
        const match = windows.find((win) => win.windowId === trimmedWindowId);
        if (match === undefined) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Window '${trimmedWindowId}' was not found. Call computer_status to list open windows.`,
          });
        }
        if (trimmedApp && !windowMatchesAppHint(match, trimmedApp)) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Window '${trimmedWindowId}' belongs to ${match.appName}, not '${trimmedApp}'.`,
          });
        }
        return { kind: "window", window: match };
      }

      if (trimmedApp !== undefined && trimmedApp.length > 0) {
        if (trimmedApp.toLowerCase() === "desktop") {
          return { kind: "desktop" };
        }
        const windows = yield* listWindowsCached(true);
        const match = pickWindowNamed(windows, trimmedApp);
        if (match === undefined) {
          const denyReason = SurfacePolicy.checkHardDeny({
            surface: "computer",
            target: trimmedApp,
            targetLabel: trimmedApp,
          });
          if (denyReason !== null) {
            return yield* new ComputerControlError({
              code: "policy-denied",
              detail: denyReason,
            });
          }
          const lower = trimmedApp.toLowerCase();
          const running = (yield* listAppsCached(true, windows)).some(
            (candidate) =>
              candidate.running === true &&
              (candidate.name.toLowerCase() === lower ||
                candidate.bundleId?.toLowerCase() === lower),
          );
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: running
              ? `${trimmedApp} is running but has no open window. Open a document or file with it to get one, or target 'desktop' explicitly.`
              : `No open window matched '${trimmedApp}'. Launch it with computer_app or target 'desktop' explicitly.`,
          });
        }
        return { kind: "window", window: match };
      }

      const fallback = yield* resolveViewerWindow();
      if (fallback !== undefined) {
        return { kind: "window", window: fallback };
      }
      const windows = (yield* listWindowsCached(false)).filter(isListedWindow);
      const focusedOrFirst = windows.find((win) => win.focused) ?? windows[0];
      return focusedOrFirst !== undefined
        ? { kind: "window", window: focusedOrFirst }
        : { kind: "desktop" };
    },
  );

  const resetCaptureBackoff = () => {
    lastFrameBase64 = null;
    unchangedFrameStreak = 0;
  };

  const publishMediaStatusIfChanged = (
    status: Parameters<SurfaceMediaHub.SurfaceMediaHub["Service"]["publishStatus"]>[1],
  ) => {
    const key = `${status.state}|${status.detail ?? ""}|${status.activeApp ?? ""}|${status.activeWindowTitle ?? ""}`;
    if (key === lastPublishedMediaStatusKey) return Effect.void;
    lastPublishedMediaStatusKey = key;
    return mediaHub.publishStatus(COMPUTER_MEDIA_STREAM_ID, status);
  };

  const wakeCaptureNow = () => {
    resetCaptureBackoff();
    void runForked(Queue.offer(captureWakeup, undefined).pipe(Effect.asVoid, Effect.ignoreCause));
  };

  // Subscriber-driven background capture loop: ONLY runs while a viewer watches `/api/surface-media/stream`.
  // Keeps streaming during pausedByHandoff so the human can see the live screen they are taking over.
  const captureOneFrame = Effect.gen(function* () {
    if (!(yield* driver.enabled)) {
      lastFrameBase64 = null;
      unchangedFrameStreak += 1;
      yield* publishMediaStatusIfChanged({
        state: "unavailable",
        detail: "Computer Use is turned off. Enable it in Settings → Control.",
      });
      return;
    }
    let host = yield* driver.status;
    if (!host.running) {
      const canAutoAcquire =
        host.failure === undefined &&
        host.install?.state !== "error" &&
        host.install?.state !== "unsupported";
      const now = yield* Clock.currentTimeMillis;
      if (canAutoAcquire && now >= nextAcquireRetryAtMs) {
        yield* driver.acquire.pipe(Effect.ignore);
        host = yield* driver.status;
        if (!host.running) {
          acquireFailureStreak += 1;
          nextAcquireRetryAtMs =
            now + Math.min(30_000, 1_000 * 2 ** Math.min(5, acquireFailureStreak));
        } else {
          acquireFailureStreak = 0;
          nextAcquireRetryAtMs = 0;
        }
      }
    }
    if (!host.running) {
      lastFrameBase64 = null;
      unchangedFrameStreak += 1;
      yield* publishMediaStatusIfChanged({
        state: "unavailable",
        detail: host.failure ?? "Desktop control is starting or not installed yet.",
      });
      return;
    }

    if (controlState.activeApp === undefined && controlState.activeWindowId === undefined) {
      lastFrameBase64 = null;
      unchangedFrameStreak += 1;
      yield* publishMediaStatusIfChanged({
        state: "idle",
        detail: "Standby: no active app session.",
      });
      return;
    }

    const activeWindow = yield* resolveViewerWindow();
    const isExplicitDesktop = controlState.activeApp?.toLowerCase() === "desktop";
    if (activeWindow === undefined && !isExplicitDesktop) {
      lastFrameBase64 = null;
      unchangedFrameStreak += 1;
      yield* publishMediaStatusIfChanged({
        state: "idle",
        detail: "Waiting for the active app window…",
      });
      return;
    }
    const frame = yield* withDriverClient(
      async (client) => {
        if (activeWindow !== undefined && activeWindow.pid !== undefined) {
          const state = await client.getWindowState({
            pid: activeWindow.pid,
            windowId: BigInt(activeWindow.windowId),
            includeAccessibilityTree: false,
            includeScreenshot: true,
            maxElements: 1,
            maxImageDimension: VIEWER_MAX_IMAGE_DIMENSION,
          });
          const img = state.images[0];
          if (!img?.dataBase64) return null;
          return {
            dataBase64: img.dataBase64,
            mimeType: img.mimeType || state.screenshotMimeType || "image/png",
            frameValid: state.screenshotFrameValid,
            width: state.screenshotWidth,
            height: state.screenshotHeight,
            fallbackWidth: Math.max(1, Math.round(activeWindow.bounds?.width ?? 1280)),
            fallbackHeight: Math.max(1, Math.round(activeWindow.bounds?.height ?? 720)),
            logicalWidth:
              activeWindow.bounds?.width !== undefined && activeWindow.bounds.width > 0
                ? Math.round(activeWindow.bounds.width)
                : undefined,
            logicalHeight:
              activeWindow.bounds?.height !== undefined && activeWindow.bounds.height > 0
                ? Math.round(activeWindow.bounds.height)
                : undefined,
            appName:
              state.appName && platform !== "win32"
                ? formatCleanAppName(state.appName)
                : activeWindow.appName,
            windowTitle: state.windowTitle ?? activeWindow.title,
          };
        }
        const desktop = await client.getDesktopState({
          maxImageDimension: VIEWER_MAX_IMAGE_DIMENSION,
        });
        const img = desktop.images[0];
        if (!img?.dataBase64) return null;
        return {
          dataBase64: img.dataBase64,
          mimeType: img.mimeType || "image/png",
          frameValid: undefined as boolean | undefined,
          width: undefined as number | undefined,
          height: undefined as number | undefined,
          fallbackWidth: 1280,
          fallbackHeight: 720,
          logicalWidth: undefined as number | undefined,
          logicalHeight: undefined as number | undefined,
          appName: "Desktop",
          windowTitle: "Primary display",
        };
      },
      undefined,
      "viewer",
    ).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          desktopAsking ||= desktopMayBeAsking(error, platform);
          return null;
        }),
      ),
    );

    if (frame === null) {
      lastFrameBase64 = null;
      unchangedFrameStreak += 1;
      yield* publishMediaStatusIfChanged(
        desktopAsking
          ? { state: "unavailable", detail: DESKTOP_ASKING }
          : { state: "idle", detail: "Waiting for an active window." },
      );
      return;
    }

    if (frame.dataBase64 === lastFrameBase64) {
      unchangedFrameStreak += 1;
      return;
    }
    lastFrameBase64 = frame.dataBase64;
    unchangedFrameStreak = 0;

    const bytes = Buffer.from(frame.dataBase64, "base64");
    const pngDims = frame.mimeType.includes("png") ? parsePngDimensions(bytes) : null;
    const width = Math.max(1, frame.width ?? pngDims?.width ?? frame.fallbackWidth);
    const height = Math.max(1, frame.height ?? pngDims?.height ?? frame.fallbackHeight);

    if (
      frame.frameValid === false ||
      (frame.frameValid === undefined &&
        frame.mimeType.includes("png") &&
        bytes.byteLength < MAX_SOLID_BLACK_PNG_BYTES &&
        detectSolidBlackPng(bytes))
    ) {
      yield* publishMediaStatusIfChanged({
        state: "occluded",
        detail:
          "Window capture returned a solid black frame (occluded under uncomposited X11). Bring the window forward or switch to a composited desktop.",
        activeApp: frame.appName,
        activeWindowTitle: frame.windowTitle,
      });
      return;
    }

    if (!(yield* driver.enabled)) {
      lastFrameBase64 = null;
      lastAgentSafeFrameOwner = null;
      return;
    }

    let frameSafeForAgent =
      controlState.controller === "agent" &&
      !controlState.pausedByHandoff &&
      activeLeaseOwner !== undefined;
    if (frameSafeForAgent) {
      if (activeWindow !== undefined) {
        frameSafeForAgent = !isHardDeniedWindow(activeWindow);
      } else {
        const liveWindows = yield* listWindowsCached(false).pipe(Effect.orElseSucceed(() => null));
        frameSafeForAgent =
          liveWindows !== null &&
          !liveWindows.some((win) => isWindowVisibleOnScreen(win) && isHardDeniedWindow(win));
      }
    }
    lastAgentSafeFrameOwner = frameSafeForAgent ? (activeLeaseOwner ?? null) : null;

    viewerFrameScale = {
      x: width / (frame.logicalWidth ?? width),
      y: height / (frame.logicalHeight ?? height),
    };
    yield* mediaHub.publishImageFrame(
      COMPUTER_MEDIA_STREAM_ID,
      {
        version: 1,
        surface: "computer",
        streamId: COMPUTER_MEDIA_STREAM_ID,
        codec: frame.mimeType.includes("jpeg") ? "jpeg" : "png",
        width,
        height,
        ...(frame.logicalWidth !== undefined ? { logicalWidth: frame.logicalWidth } : {}),
        ...(frame.logicalHeight !== undefined ? { logicalHeight: frame.logicalHeight } : {}),
        maxFps: Math.round(
          1000 /
            (controlState.controller === "you"
              ? CAPTURE_HUMAN_FAST_INTERVAL_MS
              : CAPTURE_ACTIVE_INTERVAL_MS),
        ),
        mimeType: frame.mimeType,
      },
      bytes,
    );
    // Capture can work while the first takeover input still waits for the desktop's dialog.
    const inputWaits = desktopAsking && controlState.controller === "you";
    if (!inputWaits) desktopAsking = false;
    yield* publishMediaStatusIfChanged({
      state: inputWaits ? "unavailable" : controlState.pausedByHandoff ? "paused" : "live",
      ...(inputWaits
        ? { detail: DESKTOP_ASKING }
        : controlState.pausedByHandoff && controlState.handoffReason
          ? { detail: controlState.handoffReason }
          : {}),
      activeApp: frame.appName,
      activeWindowTitle: frame.windowTitle,
    });
  });

  const captureLoop = Effect.forever(
    Effect.gen(function* () {
      yield* captureOneFrame;
      const delayMs =
        unchangedFrameStreak >= CAPTURE_IDLE_THRESHOLD
          ? CAPTURE_IDLE_INTERVAL_MS
          : controlState.controller === "you"
            ? unchangedFrameStreak >= CAPTURE_SETTLE_THRESHOLD
              ? CAPTURE_HUMAN_SETTLE_INTERVAL_MS
              : CAPTURE_HUMAN_FAST_INTERVAL_MS
            : CAPTURE_ACTIVE_INTERVAL_MS;
      yield* Queue.take(captureWakeup).pipe(
        Effect.timeoutOption(`${delayMs} millis`),
        Effect.ignore,
      );
    }),
  );

  const reconcileCaptureLoop = captureMutex.withPermits(1)(
    Effect.gen(function* () {
      const count = yield* mediaHub.subscriberCount(COMPUTER_MEDIA_STREAM_ID);
      if (count > 0 && captureFiber === null) {
        resetCaptureBackoff();
        captureFiber = yield* captureLoop.pipe(
          Effect.asVoid,
          Effect.ignoreCause,
          Effect.forkIn(workers),
        );
      } else if (count === 0 && captureFiber !== null) {
        const running = captureFiber;
        captureFiber = null;
        resetCaptureBackoff();
        yield* Fiber.interrupt(running).pipe(Effect.ignore);
      }
    }),
  );

  const unsubscribeMediaSubs = yield* mediaHub.onSubscribers(COMPUTER_MEDIA_STREAM_ID, () => {
    void runForked(reconcileCaptureLoop);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(unsubscribeMediaSubs).pipe(
      Effect.andThen(
        captureMutex.withPermits(1)(
          Effect.gen(function* () {
            const running = captureFiber;
            captureFiber = null;
            if (running !== null) {
              yield* Fiber.interrupt(running).pipe(Effect.ignore);
            }
          }),
        ),
      ),
    ),
  );

  // Forward human takeover input coming over `/api/surface-media/input` directly to Cua Driver.
  const unsubscribeInput = yield* mediaHub.registerInputHandler(
    COMPUTER_MEDIA_STREAM_ID,
    Effect.fn("ComputerControlService.handleHumanInput")(function* (event: ComputerInputEvent) {
      if (event.kind === "pointerMove") {
        const now = yield* Clock.currentTimeMillis;
        if (now - lastPointerMoveAtMs < POINTER_MOVE_MIN_INTERVAL_MS) {
          return;
        }
        lastPointerMoveAtMs = now;
      }

      if (controlState.controller !== "you") {
        // Human input always wins! Automatically claim takeover and invalidate agent refs.
        pausedAtRunId = activeRunId;
        yield* denyAllPendingApprovals;
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: false,
            pausedBy: "user",
            handoffReason: undefined,
          },
          true,
        );
      }
      resetCaptureBackoff();

      const targetWindow = yield* resolveViewerWindow();

      // On Linux X11, dispatch human takeover input through a persistent xdotool pipe (~0.3ms)
      // instead of Cua Driver's ~840ms agent verification path so capture stays unblocked at ~20fps.
      if (x11FastInput !== null) {
        const handledFast = yield* Effect.tryPromise({
          try: () => x11FastInput.dispatch(event, targetWindow),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => false));
        if (handledFast) {
          if (event.kind === "pointerUp" || event.kind === "drag" || event.kind === "key") {
            cachedWindows = null;
          }
          wakeCaptureNow();
          return;
        }
      }

      const targetPayload =
        targetWindow !== undefined && targetWindow.pid !== undefined
          ? { kind: "window", pid: targetWindow.pid, window_id: Number(targetWindow.windowId) }
          : { kind: "desktop", display_id: "primary" };

      const { x: scaleX, y: scaleY } = viewerFrameScale;
      const toolResult = yield* withDriverClient(
        async (client) => {
          switch (event.kind) {
            case "pointerDown": {
              const button = event.button ?? "left";
              const clicks = Math.max(1, Math.min(3, Math.round(event.clicks ?? 1)));
              if (button === "left") {
                pendingFallbackPress = { x: event.x, y: event.y, button, clicks };
                return undefined;
              }
              pendingFallbackPress = null;
              return client.callTool("click", {
                target: targetPayload,
                x: event.x * scaleX,
                y: event.y * scaleY,
                button,
                count: clicks,
                delivery_mode: "foreground",
              });
            }
            case "pointerUp": {
              const press = pendingFallbackPress;
              pendingFallbackPress = null;
              if (press === null) return undefined;
              if (Math.hypot(event.x - press.x, event.y - press.y) > 8) {
                return client.callTool("drag", {
                  target: targetPayload,
                  from_x: press.x * scaleX,
                  from_y: press.y * scaleY,
                  to_x: event.x * scaleX,
                  to_y: event.y * scaleY,
                  delivery_mode: "foreground",
                });
              }
              return client.callTool("click", {
                target: targetPayload,
                x: press.x * scaleX,
                y: press.y * scaleY,
                button: press.button,
                count: press.clicks,
                delivery_mode: "foreground",
              });
            }
            case "drag":
              pendingFallbackPress = null;
              return client.callTool("drag", {
                target: targetPayload,
                from_x: event.fromX * scaleX,
                from_y: event.fromY * scaleY,
                to_x: event.toX * scaleX,
                to_y: event.toY * scaleY,
                delivery_mode: "foreground",
              });
            case "pointerMove":
              return undefined;
            case "wheel":
              return client.callTool("scroll", {
                target: targetPayload,
                x: event.x * scaleX,
                y: event.y * scaleY,
                direction: event.deltaY >= 0 ? "down" : "up",
                amount: Math.max(1, Math.min(20, Math.round(Math.abs(event.deltaY) / 40) || 1)),
                delivery_mode: "foreground",
              });
            case "key": {
              const key = normalizeHumanKey(event.key);
              const modifiers = normalizeHumanModifiers(event.modifiers, platform);
              if (modifiers.length > 0) {
                return client.callTool("press_key", {
                  target: targetPayload,
                  key,
                  modifiers,
                  delivery_mode: "foreground",
                });
              }
              return client.callTool("press_key", {
                target: targetPayload,
                key,
                delivery_mode: "foreground",
              });
            }
            case "text": {
              const lines = event.text.split(/\r?\n/);
              if (lines.length === 1) {
                return client.callTool("type_text", {
                  target: targetPayload,
                  text: event.text,
                  delivery_mode: "foreground",
                });
              }
              let last: Awaited<ReturnType<typeof client.callTool>> | undefined;
              for (let idx = 0; idx < lines.length; idx += 1) {
                const line = lines[idx]!;
                if (line.length > 0) {
                  last = await client.callTool("type_text", {
                    target: targetPayload,
                    text: line,
                    delivery_mode: "foreground",
                  });
                  if (last.isError) return last;
                }
                if (idx < lines.length - 1) {
                  last = await client.callTool("press_key", {
                    target: targetPayload,
                    key: "Return",
                    delivery_mode: "foreground",
                  });
                  if (last.isError) return last;
                }
              }
              return last;
            }
          }
        },
        undefined,
        "viewer",
      ).pipe(Effect.result);
      if (toolResult._tag === "Failure") {
        desktopAsking = desktopMayBeAsking(toolResult.failure, platform);
      } else if (toolResult.success !== undefined) {
        desktopAsking = false;
      }
      if (toolResult._tag === "Success" && toolResult.success?.isError) {
        yield* Effect.logWarning("Human takeover input failed in Cua driver", {
          kind: event.kind,
          detail: toolResult.success.text,
        });
      }
      if (event.kind === "pointerUp" || event.kind === "drag" || event.kind === "key") {
        cachedWindows = null;
      }
      wakeCaptureNow();
    }),
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribeInput));

  const explainDesktopDialog = Effect.mapError((error: ComputerControlError) =>
    desktopMayBeAsking(error, platform)
      ? new ComputerControlError({
          code: "timeout",
          detail:
            "The screenshot did not arrive in time. The desktop may be showing a permission dialog for it: ask the user to answer it, then take the computer_snapshot again.",
        })
      : error,
  );

  const takeSnapshot: ComputerControlService["Service"]["takeSnapshot"] = Effect.fn(
    "ComputerControlService.takeSnapshot",
  )(function* (caller, options) {
    yield* assertRemoteAllowed(caller);
    yield* ensureControlOrRequestResume(caller, options.app);

    const resolved = yield* resolveTargetForAgent(options.app, options.windowId);
    const win = resolved.kind === "window" ? resolved.window : undefined;
    if (win !== undefined && win.pid === undefined) {
      return yield* new ComputerControlError({
        code: "unavailable",
        detail: `Window '${win.appName}' does not expose a process ID for targeted capture.`,
      });
    }

    const targetName = win !== undefined ? grantTargetOf(win) : "desktop";
    const targetLabel = win !== undefined ? win.appName : "Desktop";

    yield* ensurePolicyAndApproval(
      caller,
      targetName,
      targetLabel,
      "view",
      `Inspect ${targetLabel}`,
      win?.title,
    );
    yield* assertRemoteAllowed(caller);
    yield* assertAgentMayOperate(caller);
    const liveWin = yield* verifyLiveTargetSafety(win, [], {
      blockAnyVisibleProtected: win === undefined,
    });

    activeRunId = caller.runId;
    const updatedControl = yield* updateControl(
      {
        activeThreadId: caller.threadId,
        activeLeaseOwner: leaseOwnerOf(caller),
        activeApp: targetLabel,
        ...(liveWin !== undefined
          ? { activeWindowId: liveWin.windowId, activeWindowTitle: liveWin.title }
          : { activeWindowId: undefined, activeWindowTitle: undefined }),
      },
      true,
    );
    const generation = updatedControl.generation;
    const includeImage = options.includeImage ?? true;
    const includeTree = options.includeTree ?? true;
    const maxElements = Math.min(200, Math.max(10, options.maxElements ?? 80));
    const maxImageDimension = Math.min(1920, Math.max(480, options.maxImageDimension ?? 1280));

    if (win !== undefined && win.pid !== undefined) {
      const state = yield* withDriverClient(
        (client) =>
          client.getWindowState({
            pid: win.pid!,
            windowId: BigInt(win.windowId),
            query: options.query,
            includeAccessibilityTree: includeTree,
            includeScreenshot: includeImage,
            maxElements,
            maxImageDimension,
          }),
        () => checkAgentMayOperateSync(caller, generation),
      ).pipe(explainDesktopDialog);

      const img = includeImage ? state.images[0] : undefined;
      let captureDiagnostic: ComputerCaptureDiagnostic = "ok";
      let diagnosticHint: string | undefined;
      let width = state.screenshotWidth ?? Math.max(1, Math.round(win.bounds?.width ?? 1280));
      let height = state.screenshotHeight ?? Math.max(1, Math.round(win.bounds?.height ?? 720));

      if (includeImage) {
        if (!img?.dataBase64) {
          captureDiagnostic = "unavailable";
          diagnosticHint = "No image returned for this window.";
        } else {
          const bytes = Buffer.from(img.dataBase64, "base64");
          const mime = img.mimeType || state.screenshotMimeType || "image/png";
          const pngDims = mime.includes("png") ? parsePngDimensions(bytes) : null;
          if (state.screenshotWidth === undefined && pngDims !== null) {
            width = pngDims.width;
            height = pngDims.height;
          }
          if (
            state.screenshotFrameValid === false ||
            (state.screenshotFrameValid === undefined &&
              mime.includes("png") &&
              detectSolidBlackPng(bytes))
          ) {
            captureDiagnostic = "occluded_uncomposited";
            diagnosticHint =
              "Captured frame is solid black (occluded window on uncomposited X11). Focus the window first or use a composited desktop.";
          }
        }
      }

      const originX = win.bounds?.x ?? 0;
      const originY = win.bounds?.y ?? 0;
      const pixelsPerPointX =
        win.bounds !== undefined && win.bounds.width > 0 ? width / win.bounds.width : 1;
      const pixelsPerPointY =
        win.bounds !== undefined && win.bounds.height > 0 ? height / win.bounds.height : 1;
      const nextRefs = new Map<
        string,
        typeof elementRefs extends Map<string, infer V> ? V : never
      >();
      const elements: ComputerElement[] = [];
      for (const el of state.elements ?? []) {
        const idx = Number(el.elementIndex);
        const ref = `c-${generation}-${idx}`;
        const elementToken =
          typeof el.elementToken === "string" && el.elementToken.length > 0
            ? el.elementToken
            : undefined;
        // Frames arrive in screen points; report them in the screenshot's pixels, like click x/y.
        const bounds =
          el.frame !== undefined
            ? {
                x: Math.round((el.frame.x - originX) * pixelsPerPointX),
                y: Math.round((el.frame.y - originY) * pixelsPerPointY),
                width: Math.round(el.frame.w * pixelsPerPointX),
                height: Math.round(el.frame.h * pixelsPerPointY),
              }
            : undefined;
        const password = isPasswordElement(el);
        nextRefs.set(ref, {
          generation,
          ...(password ? { password: bounds ?? true } : {}),
          windowId: win.windowId,
          pid: win.pid,
          elementIndex: idx,
          ...(elementToken !== undefined ? { elementToken } : {}),
          ...(bounds !== undefined
            ? {
                centerX: Math.round(bounds.x + bounds.width / 2),
                centerY: Math.round(bounds.y + bounds.height / 2),
              }
            : {}),
        });
        elements.push({
          ref,
          role: el.role,
          ...(el.label ? { label: el.label } : {}),
          ...(el.value && !password ? { value: el.value } : {}),
          ...(el.min !== undefined ? { min: el.min } : {}),
          ...(el.max !== undefined ? { max: el.max } : {}),
          ...(bounds !== undefined ? { bounds } : {}),
          ...(el.enabled !== undefined ? { enabled: el.enabled } : {}),
        });
      }
      if (controlState.generation === generation) {
        elementRefs = nextRefs;
      }

      const scaleFactor =
        state.screenshotScale ??
        (win.bounds !== undefined && win.bounds.width > 0 ? width / win.bounds.width : 1);
      windowSnapshotDims.set(win.windowId, { width, height, scaleFactor, bounds: win.bounds });
      const treeMarkdown = truncateTreeMarkdown(state.treeMarkdown);
      return {
        target: targetName,
        // Windows names a Store app's host process here.
        appName: platform === "win32" ? win.appName : (state.appName ?? win.appName),
        windowId: win.windowId,
        windowTitle: state.windowTitle ?? win.title,
        generation,
        width,
        height,
        scaleFactor,
        elements,
        ...(treeMarkdown !== undefined ? { treeMarkdown } : {}),
        captureDiagnostic,
        ...(diagnosticHint !== undefined ? { diagnosticHint } : {}),
        ...(includeTree && state.degradedReason?.startsWith("atspi_app_unresponsive") === true
          ? { hint: UNRESPONSIVE_TREE_HINT }
          : {}),
        ...(img?.mimeType ? { mimeType: img.mimeType } : {}),
        ...(img?.dataBase64 ? { imageBase64: img.dataBase64 } : {}),
        capturedAt: yield* nowIso,
      };
    }

    const desktop = yield* withDriverClient(
      (client) => client.getDesktopState({ maxImageDimension }),
      () => checkAgentMayOperateSync(caller, generation),
    ).pipe(explainDesktopDialog);
    const img = includeImage ? desktop.images[0] : undefined;
    let width = maxImageDimension;
    let height = Math.round((maxImageDimension * 9) / 16);
    if (img?.dataBase64) {
      const mime = img.mimeType || "image/png";
      if (mime.includes("png")) {
        const pngDims = parsePngDimensions(Buffer.from(img.dataBase64, "base64"));
        if (pngDims !== null) {
          width = pngDims.width;
          height = pngDims.height;
        }
      }
    }
    const treeMarkdown = truncateTreeMarkdown(desktop.text);
    return {
      target: "desktop",
      appName: "Desktop",
      generation,
      width,
      height,
      scaleFactor: 1,
      elements: [],
      ...(treeMarkdown !== undefined ? { treeMarkdown } : {}),
      captureDiagnostic: !includeImage || img?.dataBase64 ? "ok" : "unavailable",
      ...(img?.mimeType ? { mimeType: img.mimeType } : {}),
      ...(img?.dataBase64 ? { imageBase64: img.dataBase64 } : {}),
      capturedAt: yield* nowIso,
    };
  });

  const act: ComputerControlService["Service"]["act"] = Effect.fn("ComputerControlService.act")(
    function* (caller, options) {
      if (options.actions.length === 0 || options.actions.length > MAX_BATCH_ACTIONS) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Provide between 1 and ${MAX_BATCH_ACTIONS} actions per batch.`,
        });
      }
      const actions: Array<ComputerActionItem> = [];
      for (let i = 0; i < options.actions.length; i++) {
        const action = options.actions[i]!;
        if (action.kind === "key") {
          const press = parseKeyPress(action.key, action.modifiers);
          if (press === null) {
            return yield* new ComputerControlError({
              code: "invalid-input",
              detail: `Action ${i} (key) has an unknown modifier in '${action.key}'. Use one key, with modifiers from cmd, ctrl, alt and shift.`,
            });
          }
          actions.push({ ...action, ...press });
        } else {
          actions.push(action);
        }
        if (
          action.kind === "click" &&
          action.ref === undefined &&
          (action.x === undefined || action.y === undefined)
        ) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Action ${i} (click) requires either 'ref' or both 'x' and 'y'.`,
          });
        }
        if (
          action.kind === "wait" &&
          (!Number.isFinite(action.ms) || action.ms < 0 || action.ms > MAX_WAIT_MS)
        ) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `Action ${i} (wait) must specify ms between 0 and ${MAX_WAIT_MS}.`,
          });
        }
      }

      yield* assertRemoteAllowed(caller);
      yield* ensureControlOrRequestResume(caller, options.app);

      const cacheKey =
        options.batchId !== undefined ? `${leaseOwnerOf(caller)}:${options.batchId}` : undefined;
      const request = [
        options.app?.trim().toLowerCase(),
        options.windowId?.trim(),
        options.dispatch,
        options.actions,
      ] as const;
      const replayed = Effect.gen(function* () {
        yield* assertRemoteAllowed(caller);
        yield* assertAgentMayOperate(caller);
        const cached = cacheKey !== undefined ? idempotencyCache.get(cacheKey) : undefined;
        if (cached === undefined) return undefined;
        if (!Equal.equals(cached.request, request)) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `batchId '${options.batchId}' already ran other actions, so nothing was done. Use a new batchId for these.`,
          });
        }
        return { ...cached.output, replayedFromBatchId: true };
      });
      // Before the target, which the batch itself may have closed.
      if (cacheKey !== undefined) {
        const replay = yield* actMutex.withPermits(1)(replayed);
        if (replay !== undefined) return replay;
      }

      const resolved = yield* resolveTargetForAgent(options.app, options.windowId);
      const win = resolved.kind === "window" ? resolved.window : undefined;
      if (win !== undefined && win.pid === undefined) {
        return yield* new ComputerControlError({
          code: "unavailable",
          detail: `Window '${win.appName}' does not expose a process ID for targeted input.`,
        });
      }

      const targetName = win !== undefined ? grantTargetOf(win) : "desktop";
      const targetLabel = win !== undefined ? win.appName : "Desktop";
      const deliveryMode =
        options.dispatch ?? (resolved.kind === "window" ? "background" : "foreground");
      const isPasswordTarget = (action: ComputerActionItem): boolean => {
        if ("ref" in action && action.ref !== undefined) {
          return elementRefs.get(action.ref)?.password !== undefined;
        }
        if (!("x" in action) || action.x === undefined || action.y === undefined) return false;
        const point = { x: action.x, y: action.y };
        return [...elementRefs.values()].some(
          ({ windowId, password }) =>
            windowId === win?.windowId &&
            password !== undefined &&
            password !== true &&
            boundsContainPoint(password, point),
        );
      };
      // Typing without a target goes where the batch last clicked.
      let onPassword = false;
      const steps = actions.map((action) => {
        const targeted =
          ("ref" in action && action.ref !== undefined) ||
          ("x" in action && action.x !== undefined);
        if (targeted) onPassword = isPasswordTarget(action);
        const entersSecret =
          onPassword && (action.kind === "type" || action.kind === "set" || action.kind === "key");
        return { action, entersSecret, text: describeAction(action, entersSecret) };
      });
      const requiresFullTier =
        resolved.kind === "desktop" ||
        deliveryMode === "foreground" ||
        steps.some(
          ({ action, entersSecret }) =>
            entersSecret ||
            (action.kind === "key" &&
              isFullAccessKey(
                action.key,
                action.modifiers,
                win !== undefined && isFileManager(win),
              )),
        );
      const tier: SurfaceAccessTier = requiresFullTier ? "full" : "act";
      const summary = steps.map(({ text }) => text).join(" → ");

      const grantId = yield* ensurePolicyAndApproval(
        caller,
        targetName,
        targetLabel,
        tier,
        `${summary} in ${targetLabel}`,
        win?.title,
      );

      // A drop acts on the target window's app too, so that app needs its own approval.
      const dropWindows = new Map<string, ComputerWindow>();
      for (const action of actions) {
        if (action.kind !== "drag" || action.toWindowId === undefined) continue;
        if (action.toWindowId === win?.windowId || dropWindows.has(action.toWindowId)) continue;
        if (win === undefined || deliveryMode !== "foreground") {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail:
              "A drag into another window only lands with dispatch:\"foreground\" and the dragged item's window as app or windowId. Prefer a background route such as the app's attach, import or paste command.",
          });
        }
        const drop = yield* resolveTargetForAgent(undefined, action.toWindowId);
        if (drop.kind !== "window" || drop.window.pid === undefined) {
          return yield* new ComputerControlError({
            code: "unavailable",
            detail: `Window '${action.toWindowId}' cannot be dropped into.`,
          });
        }
        yield* ensurePolicyAndApproval(
          caller,
          grantTargetOf(drop.window),
          drop.window.appName,
          tier,
          `drop into ${drop.window.appName}`,
          drop.window.title,
        );
        dropWindows.set(action.toWindowId, drop.window);
      }

      return yield* actMutex.withPermits(1)(
        Effect.gen(function* () {
          const replay = yield* replayed;
          if (replay !== undefined) return replay;

          activeRunId = caller.runId;
          yield* updateControl(
            {
              controller: "agent",
              activeThreadId: caller.threadId,
              activeLeaseOwner: leaseOwnerOf(caller),
              activeApp: targetLabel,
              ...(win !== undefined
                ? { activeWindowId: win.windowId, activeWindowTitle: win.title }
                : { activeWindowId: undefined, activeWindowTitle: undefined }),
            },
            false,
          );

          const startGen = controlState.generation;
          const targetPayload =
            win !== undefined && win.pid !== undefined
              ? { kind: "window", pid: win.pid, window_id: Number(win.windowId) }
              : { kind: "desktop", display_id: "primary" };

          const lastSnap = win !== undefined ? windowSnapshotDims.get(win.windowId) : undefined;
          const validateWindowPoint = (
            x: number,
            y: number,
            bounds: ComputerWindow["bounds"],
            snap: typeof lastSnap | null = lastSnap,
            label = targetLabel,
          ): string | null => {
            if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
              return `Invalid coordinates (${x}, ${y}).`;
            }
            if (bounds !== undefined) {
              if (
                snap?.bounds !== undefined &&
                (Math.abs(bounds.width - snap.bounds.width) > 2 ||
                  Math.abs(bounds.height - snap.bounds.height) > 2)
              ) {
                return `${label}'s window changed size since its last snapshot, so these coordinates may point at something else. Take a new computer_snapshot.`;
              }
              const maxWidth = Math.max(bounds.width, snap?.width ?? 0);
              const maxHeight = Math.max(bounds.height, snap?.height ?? 0);
              if (x > maxWidth + 2 || y > maxHeight + 2) {
                return `Coordinates (${x}, ${y}) are outside ${label}'s window bounds (${maxWidth}x${maxHeight}).`;
              }
            }
            return null;
          };

          // x/y are pixels of the last screenshot, which the driver may have scaled up or down.
          const screenScale = (
            bounds: NonNullable<ComputerWindow["bounds"]>,
            snap: typeof lastSnap | null = lastSnap,
          ) => ({
            x: snap != null && snap.width > 0 ? bounds.width / snap.width : 1,
            y: snap != null && snap.height > 0 ? bounds.height / snap.height : 1,
          });
          const toScreenPoint = (
            point: { readonly x: number; readonly y: number },
            bounds: ComputerWindow["bounds"],
            snap: typeof lastSnap | null = lastSnap,
          ): { readonly x: number; readonly y: number } => {
            if (bounds === undefined) return point;
            const scale = screenScale(bounds, snap);
            return { x: bounds.x + point.x * scale.x, y: bounds.y + point.y * scale.y };
          };

          /** Raises the drop window and returns the drop point in the dragged window's pixels. */
          const prepareDrop = Effect.fn("ComputerControlService.prepareDrop")(function* (
            action: Extract<ComputerActionItem, { readonly kind: "drag" }>,
            source: ComputerWindow,
            drop: ComputerWindow,
          ) {
            // Null, not undefined, which would fall back to the dragged window's screenshot.
            const snap = windowSnapshotDims.get(drop.windowId) ?? null;
            yield* verifyLiveTargetSafety(drop, [], { checkForegroundStack: true });
            const raised = yield* withDriverClient(
              (client) =>
                client.callTool("bring_to_front", {
                  pid: drop.pid!,
                  window_id: Number(drop.windowId),
                }),
              () => checkAgentMayOperateSync(caller, startGen),
            );
            if (extractToolResultError(raised) !== null) {
              return yield* new ComputerControlError({
                code: "unavailable",
                detail: `${drop.appName} did not come to the front, so nothing was dragged. Try again, or use a route without a drag, such as the app's attach or import command.`,
              });
            }
            const live = yield* listLiveWindowsOrFail();
            const liveDrop = live.find((candidate) => candidate.windowId === drop.windowId);
            const liveSource = live.find((candidate) => candidate.windowId === source.windowId);
            if (liveDrop?.bounds === undefined || liveSource?.bounds === undefined) {
              return yield* new ComputerControlError({
                code: "unavailable",
                detail: "A window in the drag closed before it started.",
              });
            }
            const point = { x: action.toX, y: action.toY };
            const screen = toScreenPoint(point, liveDrop.bounds, snap);
            const blocked =
              validateWindowPoint(point.x, point.y, liveDrop.bounds, snap, liveDrop.appName) ??
              dropPointBlockedReason(live, liveDrop, source.windowId, screen);
            if (blocked !== null) {
              return yield* new ComputerControlError({ code: "invalid-input", detail: blocked });
            }
            const from = toScreenPoint({ x: action.fromX, y: action.fromY }, liveSource.bounds);
            const denied = checkDesktopTargetSafe(live, [from, screen], source.windowId);
            if (denied !== null) {
              return yield* new ComputerControlError({ code: "policy-denied", detail: denied });
            }
            const scale = screenScale(liveSource.bounds);
            return {
              x: (screen.x - liveSource.bounds.x) / scale.x,
              y: (screen.y - liveSource.bounds.y) / scale.y,
            };
          });

          /** Where a scroll without a ref lands, in the screenshot's pixels. */
          const scrollPoint = (
            action: Extract<ComputerActionItem, { readonly kind: "scroll" }>,
            bounds: ComputerWindow["bounds"],
          ) => ({
            x: action.x ?? Math.round((lastSnap?.width ?? bounds?.width ?? 800) / 2),
            y: action.y ?? Math.round((lastSnap?.height ?? bounds?.height ?? 800) / 2),
          });

          const screenPointsForAction = (
            action: ComputerActionItem,
            bounds: ComputerWindow["bounds"],
          ): ReadonlyArray<{ readonly x: number; readonly y: number }> => {
            if (win !== undefined && deliveryMode !== "foreground") return [];
            const rawPoints: Array<{ readonly x: number; readonly y: number }> = [];
            switch (action.kind) {
              case "click":
                if (action.x !== undefined && action.y !== undefined) {
                  rawPoints.push({ x: action.x, y: action.y });
                }
                break;
              case "type":
                if (action.x !== undefined && action.y !== undefined) {
                  rawPoints.push({ x: action.x, y: action.y });
                }
                break;
              case "move":
                rawPoints.push({ x: action.x, y: action.y });
                break;
              case "drag":
                rawPoints.push({ x: action.fromX, y: action.fromY });
                // prepareDrop checks a drop into another window.
                if (!dropWindows.has(action.toWindowId ?? "")) {
                  rawPoints.push({ x: action.toX, y: action.toY });
                }
                break;
              case "scroll":
                if (action.ref === undefined) rawPoints.push(scrollPoint(action, bounds));
                break;
              default:
                break;
            }
            if (win === undefined) return rawPoints;
            return rawPoints.map((point) => toScreenPoint(point, bounds));
          };

          let completedCount = 0;
          let failedIndex: number | undefined;
          let errorDetail: string | undefined;
          let mayStillLand = false;
          const unverified: Array<number> = [];
          // The window in front before this batch raised another one, to put back afterwards.
          let userWindow: ComputerWindow | undefined;

          for (let i = 0; i < actions.length; i++) {
            const remoteErr = yield* assertRemoteAllowed(caller).pipe(Effect.result);
            if (remoteErr._tag === "Failure") {
              failedIndex = i;
              errorDetail = remoteErr.failure.detail;
              break;
            }
            const preErr = checkAgentMayOperateSync(caller, startGen);
            if (preErr !== null) {
              failedIndex = i;
              errorDetail = preErr.detail;
              break;
            }
            const action = actions[i]!;
            if (action.kind === "wait") {
              let interrupted: ComputerControlError | null = null;
              for (let left = action.ms; left > 0 && interrupted === null; left -= WAIT_STEP_MS) {
                yield* Effect.sleep(`${Math.min(left, WAIT_STEP_MS)} millis`);
                interrupted = checkAgentMayOperateSync(caller, startGen);
              }
              if (interrupted !== null) {
                failedIndex = i;
                errorDetail = interrupted.detail;
                break;
              }
              completedCount += 1;
              continue;
            }

            // Revalidate live window state before every input primitive (fail closed on driver error,
            // protected frontmost window, protected pointer hit, or missing stacking order).
            const liveTargetResult = yield* verifyLiveTargetSafety(
              win,
              screenPointsForAction(action, win?.bounds),
              { checkForegroundStack: deliveryMode === "foreground" },
            ).pipe(Effect.result);
            if (liveTargetResult._tag === "Failure") {
              failedIndex = i;
              errorDetail = liveTargetResult.failure.detail;
              break;
            }
            const liveWin = liveTargetResult.success;
            const activeBounds = liveWin?.bounds ?? win?.bounds;

            let dropPoint: { readonly x: number; readonly y: number } | undefined;
            const actionRef = "ref" in action ? action.ref : undefined;
            let resolvedRefPayload:
              | { readonly element_token: string }
              | { readonly x: number; readonly y: number }
              | undefined;
            if (actionRef !== undefined) {
              const entry = elementRefs.get(actionRef);
              if (entry === undefined || entry.generation !== startGen) {
                failedIndex = i;
                errorDetail = `Element ref ${actionRef} is stale or unknown (current generation ${startGen}). Call computer_snapshot first.`;
                break;
              }
              if (win === undefined || entry.windowId !== win.windowId) {
                failedIndex = i;
                errorDetail = `Element ref ${actionRef} does not belong to the active target window. Call computer_snapshot first.`;
                break;
              }
              if (entry.elementToken !== undefined) {
                resolvedRefPayload = { element_token: entry.elementToken };
              } else if (action.kind === "set") {
                failedIndex = i;
                errorDetail = `Element ref ${actionRef} is not in the accessibility tree, so its value cannot be set. Click or drag it instead.`;
                break;
              } else if (entry.centerX !== undefined && entry.centerY !== undefined) {
                const boundsErr = validateWindowPoint(entry.centerX, entry.centerY, activeBounds);
                if (boundsErr !== null) {
                  failedIndex = i;
                  errorDetail = boundsErr;
                  break;
                }
                resolvedRefPayload = { x: entry.centerX, y: entry.centerY };
              } else {
                failedIndex = i;
                errorDetail = `Element ref ${actionRef} has no element token or frame bounds. Pass x/y coordinates instead.`;
                break;
              }
            } else if (
              action.kind === "click" &&
              action.x !== undefined &&
              action.y !== undefined
            ) {
              const boundsErr = validateWindowPoint(action.x, action.y, activeBounds);
              if (boundsErr !== null) {
                failedIndex = i;
                errorDetail = boundsErr;
                break;
              }
            } else if (action.kind === "type" && action.x !== undefined && action.y !== undefined) {
              const boundsErr = validateWindowPoint(action.x, action.y, activeBounds);
              if (boundsErr !== null) {
                failedIndex = i;
                errorDetail = boundsErr;
                break;
              }
              resolvedRefPayload = { x: action.x, y: action.y };
            } else if (action.kind === "move") {
              const boundsErr = validateWindowPoint(action.x, action.y, activeBounds);
              if (boundsErr !== null) {
                failedIndex = i;
                errorDetail = boundsErr;
                break;
              }
            } else if (action.kind === "drag") {
              const fromErr = validateWindowPoint(action.fromX, action.fromY, activeBounds);
              const dropWindow =
                action.toWindowId !== undefined ? dropWindows.get(action.toWindowId) : undefined;
              const toErr =
                dropWindow === undefined
                  ? validateWindowPoint(action.toX, action.toY, activeBounds)
                  : null;
              if (fromErr !== null || toErr !== null) {
                failedIndex = i;
                errorDetail = fromErr ?? toErr ?? "Invalid drag coordinates.";
                break;
              }
              if (dropWindow !== undefined && win !== undefined) {
                userWindow ??= (yield* listWindowsCached(true)).find(
                  (candidate) => candidate.focused,
                );
                const prepared = yield* prepareDrop(action, win, dropWindow).pipe(Effect.result);
                if (prepared._tag === "Failure") {
                  failedIndex = i;
                  errorDetail = prepared.failure.detail;
                  break;
                }
                dropPoint = prepared.success;
              }
            }

            // Always validate scroll deltaY and coordinates even when a ref was provided.
            if (action.kind === "scroll") {
              if (action.deltaY === 0 && (action.deltaX ?? 0) === 0) {
                failedIndex = i;
                errorDetail = "A scroll needs a deltaX or deltaY other than 0.";
                break;
              }
              if (resolvedRefPayload === undefined) {
                const point = scrollPoint(action, activeBounds);
                // The middle of the window is the middle at any size.
                const boundsErr =
                  action.x === undefined && action.y === undefined
                    ? null
                    : validateWindowPoint(point.x, point.y, activeBounds);
                if (boundsErr !== null) {
                  failedIndex = i;
                  errorDetail = boundsErr;
                  break;
                }
                resolvedRefPayload = point;
              }
            }

            const verifyLiveWithinClient = async (
              client: Pick<ComputerDriverClient, "listWindows">,
              signal: AbortSignal,
            ): Promise<string | null> => {
              if (signal.aborted) return "Cua Driver operation timed out.";
              const authErrBefore = checkAgentMayOperateSync(caller, startGen);
              if (authErrBefore !== null) return authErrBefore.detail;
              try {
                const windowsNow = withBundleIds(await client.listWindows());
                if (signal.aborted) return "Cua Driver operation timed out.";
                // Recheck authority/generation after awaiting listWindows() so takeover or remote
                // disable occurring during enumeration still cancels the pending continuation.
                const authErrAfter = checkAgentMayOperateSync(caller, startGen);
                if (authErrAfter !== null) return authErrAfter.detail;
                if (win !== undefined) {
                  const currentWin = windowsNow.find(
                    (candidate) => candidate.windowId === win.windowId,
                  );
                  if (currentWin === undefined) {
                    return `Target window '${win.appName}' closed mid-action.`;
                  }
                  // verifyLiveTargetSafety checked a System Settings pane just before this.
                  const liveDeny = baseHardDenyReasonForWindow(currentWin);
                  if (liveDeny !== null) return liveDeny;
                  if (deliveryMode === "foreground") {
                    return checkDesktopTargetSafe(windowsNow, [], win.windowId);
                  }
                  return null;
                }
                return checkDesktopTargetSafe(windowsNow);
              } catch {
                return "Could not verify live window state before continuation.";
              }
            };

            // The macOS driver waits up to 300 ms after each input to report new windows; only the
            // batch's last action needs that. Linux and Windows drivers reject the argument.
            const noWait = platform === "darwin" ? { post_action_wait: "none" } : {};
            let typedText = false;
            const settle = i < actions.length - 1 ? noWait : {};
            const stepResult = yield* withDriverClient(
              async (client, signal) => {
                // Return says nothing about whether the text before it arrived.
                const submitted = async (text: CuaSdk.ToolResult) => {
                  typedText = true;
                  const liveErr = await verifyLiveWithinClient(client, signal);
                  if (liveErr !== null) return { isError: true, text: liveErr, images: [] };
                  const pressed = await client.callTool("press_key", {
                    target: targetPayload,
                    key: "Return",
                    delivery_mode: deliveryMode,
                  });
                  return !pressed.isError && isUnverifiedToolResult(text) ? text : pressed;
                };
                switch (action.kind) {
                  case "click":
                    return client.callTool("click", {
                      ...settle,
                      target: targetPayload,
                      ...(resolvedRefPayload !== undefined
                        ? resolvedRefPayload
                        : { x: action.x!, y: action.y! }),
                      button: action.button ?? "left",
                      count: action.clicks ?? 1,
                      ...heldModifiers(action.modifiers),
                      delivery_mode: deliveryMode,
                    });
                  case "move":
                    return client.callTool("hover", {
                      target: targetPayload,
                      x: action.x,
                      y: action.y,
                      // A hover over the whole desktop always moves the real pointer.
                      ...(win !== undefined ? { delivery_mode: deliveryMode } : {}),
                    });
                  case "drag":
                    return client.callTool("drag", {
                      ...settle,
                      target: targetPayload,
                      from_x: action.fromX,
                      from_y: action.fromY,
                      to_x: dropPoint?.x ?? action.toX,
                      to_y: dropPoint?.y ?? action.toY,
                      // Apps need a moment under the pointer to accept another app's item.
                      ...(dropPoint !== undefined ? { duration_ms: 1000 } : {}),
                      ...heldModifiers(action.modifiers),
                      delivery_mode: deliveryMode,
                    });
                  case "type": {
                    const elementToken =
                      resolvedRefPayload !== undefined && "element_token" in resolvedRefPayload
                        ? resolvedRefPayload
                        : undefined;
                    // Linux writes into the element by token over AT-SPI: GTK text fields have no
                    // click action, and a background select-all needs a uinput keyboard.
                    const linuxToken = platform === "linux" ? elementToken : undefined;
                    // Windows refuses a background select-all for most window classes, so a field
                    // that takes a value has its text replaced through UI Automation instead.
                    const replaced =
                      platform === "win32" && elementToken !== undefined && action.clear === true
                        ? await client.callTool("set_value", {
                            ...elementToken,
                            value: action.text,
                          })
                        : undefined;
                    if (replaced !== undefined && !replaced.isError) {
                      return action.submit === true ? submitted(replaced) : replaced;
                    }
                    if (resolvedRefPayload !== undefined && linuxToken === undefined) {
                      const focusClick = await client.callTool("click", {
                        ...noWait,
                        target: targetPayload,
                        ...resolvedRefPayload,
                        delivery_mode: deliveryMode,
                      });
                      if (focusClick.isError) return focusClick;
                      const afterFocusErr = await verifyLiveWithinClient(client, signal);
                      if (afterFocusErr !== null) {
                        return { isError: true, text: afterFocusErr, images: [] };
                      }
                    }
                    if (action.clear === true && linuxToken === undefined) {
                      const selectAll = await client.callTool("press_key", {
                        ...noWait,
                        target: targetPayload,
                        key: "a",
                        modifiers: [platform === "darwin" ? "cmd" : "ctrl"],
                        delivery_mode: deliveryMode,
                      });
                      if (selectAll.isError) return selectAll;
                      const afterSelectErr = await verifyLiveWithinClient(client, signal);
                      if (afterSelectErr !== null) {
                        return { isError: true, text: afterSelectErr, images: [] };
                      }
                    }
                    const typed =
                      linuxToken !== undefined && action.clear === true
                        ? await client.callTool("set_value", { ...linuxToken, value: action.text })
                        : await client.callTool("type_text", {
                            ...(action.submit === true ? noWait : settle),
                            target: targetPayload,
                            ...linuxToken,
                            text: action.text,
                            delivery_mode: deliveryMode,
                          });
                    return !typed.isError && action.submit === true ? submitted(typed) : typed;
                  }
                  case "set":
                    return client.callTool("set_value", {
                      ...settle,
                      ...resolvedRefPayload,
                      value: action.value,
                    });
                  case "key":
                    return client.callTool("press_key", {
                      ...settle,
                      target: targetPayload,
                      key: action.key,
                      ...(action.modifiers?.length ? { modifiers: action.modifiers } : {}),
                      delivery_mode: deliveryMode,
                    });
                  case "scroll": {
                    const wheel = (delta: number, direction: string) =>
                      client.callTool("scroll", {
                        ...settle,
                        target: targetPayload,
                        ...resolvedRefPayload,
                        direction,
                        amount: Math.max(1, Math.min(20, Math.round(Math.abs(delta) / 40))),
                        delivery_mode: deliveryMode,
                      });
                    const deltaX = action.deltaX ?? 0;
                    const across = () => wheel(deltaX, deltaX > 0 ? "right" : "left");
                    if (action.deltaY === 0) return across();
                    const vertical = await wheel(action.deltaY, action.deltaY > 0 ? "down" : "up");
                    if (deltaX === 0 || vertical.isError) return vertical;
                    const betweenErr = await verifyLiveWithinClient(client, signal);
                    return betweenErr === null
                      ? across()
                      : { isError: true, text: betweenErr, images: [] };
                  }
                }
              },
              () => checkAgentMayOperateSync(caller, startGen),
            ).pipe(Effect.result);

            const toolErr =
              stepResult._tag === "Success" ? extractToolResultError(stepResult.success) : null;
            if (typedText && (stepResult._tag === "Failure" || toolErr !== null)) {
              failedIndex = i;
              mayStillLand = true;
              errorDetail = `The text was already typed, but pressing Return after it failed (${toolErr ?? (stepResult._tag === "Failure" ? stepResult.failure.detail : "")}). Don't type it again. Take a computer_snapshot, then press only Return if it is still needed.`;
              break;
            }
            if (stepResult._tag === "Failure") {
              failedIndex = i;
              mayStillLand = stepResult.failure.code === "timeout";
              errorDetail = mayStillLand
                ? "The action took too long to confirm and may still happen, for example once a system prompt is answered. Take a computer_snapshot before you try it again."
                : stepResult.failure.detail;
              break;
            }
            if (toolErr !== null) {
              failedIndex = i;
              errorDetail = toolErr;
              break;
            }
            if (isUnverifiedToolResult(stepResult.success)) unverified.push(i);
            completedCount += 1;
            // A plain click on an already selected item clears the rest of the selection only after the
            // double-click delay (Finder), which would undo a modified click sent before then.
            const next = actions[i + 1];
            if (action.kind === "click" && next?.kind === "click" && !!next.modifiers?.length) {
              if (!action.modifiers?.length) yield* Effect.sleep("500 millis");
            }
          }

          const front =
            userWindow === undefined
              ? undefined
              : (yield* listLiveWindowsOrFail().pipe(Effect.orElseSucceed(() => []))).find(
                  (candidate) => candidate.focused,
                );
          // The user may have gone to another app meanwhile; that one stays in front.
          const agentsPids = [win?.pid, ...[...dropWindows.values()].map((drop) => drop.pid)];
          if (
            userWindow?.pid !== undefined &&
            (front === undefined || agentsPids.includes(front.pid))
          ) {
            const { pid, windowId } = userWindow;
            yield* withDriverClient((client) =>
              client.callTool("bring_to_front", {
                pid,
                window_id: Number(windowId),
              }),
            ).pipe(Effect.ignore);
          }

          resetCaptureBackoff();

          const journalEntry = yield* policy.recordJournal({
            ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
            surface: "computer",
            target: targetName,
            targetLabel,
            tool: "computer_act",
            summary: `${summary} (${completedCount}/${actions.length})`,
            tier,
            ...(grantId !== undefined ? { grantId } : {}),
            ok: failedIndex === undefined,
            ...(errorDetail !== undefined ? { error: errorDetail } : {}),
          });
          yield* PubSub.publish(eventsPubSub, { type: "journalEntry", entry: journalEntry });

          const output: ComputerActOutput = {
            ok: failedIndex === undefined,
            completedCount,
            ...(failedIndex !== undefined ? { failedIndex } : {}),
            ...(errorDetail !== undefined ? { error: errorDetail } : {}),
            generation: controlState.generation,
            ...(unverified.length > 0 ? { unverified } : {}),
          };

          // A batch that got partway must not start over; one that did nothing may be tried again.
          if (cacheKey !== undefined && (output.ok || completedCount > 0 || mayStillLand)) {
            if (idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
              const oldest = idempotencyCache.keys().next().value;
              if (oldest !== undefined) idempotencyCache.delete(oldest);
            }
            idempotencyCache.set(cacheKey, { request, output });
          }

          return output;
        }),
      );
    },
  );

  const appOperation: ComputerControlService["Service"]["appOperation"] = Effect.fn(
    "ComputerControlService.appOperation",
  )(function* (caller, options) {
    yield* assertRemoteAllowed(caller);
    if (!(yield* driver.enabled)) {
      return yield* new ComputerControlError({
        code: "disabled",
        detail: COMPUTER_DISABLED_DETAIL,
      });
    }
    if (options.action === "list") {
      const allWindows = yield* listWindowsCached(true);
      const allApps = yield* listAppsCached(true, allWindows);
      const windows = allWindows.filter(isListedWindow);
      const apps = allApps.filter((app) => !isHardDeniedApp(app));
      return {
        ok: true,
        detail: `Found ${apps.length} apps and ${windows.length} open windows.`,
        apps,
        windows,
      };
    }

    yield* ensureControlOrRequestResume(caller, options.app);

    const trimmedWindowId = options.windowId?.trim();
    const trimmedApp = options.app?.trim();
    if (!trimmedApp && !trimmedWindowId) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: `Specify an app name or windowId for ${options.action}.`,
      });
    }

    let resolvedTarget = trimmedApp ?? "";
    let resolvedLabel = trimmedApp ?? "";
    let resolvedBundleId: string | undefined;
    let resolvedLaunchPath: string | undefined;
    let resolvedPid: number | undefined;
    let resolvedWindowTitle: string | undefined;
    let resolvedWindow: ComputerWindow | undefined;

    if (trimmedWindowId) {
      const windows = yield* listWindowsCached(true);
      const match = windows.find((win) => win.windowId === trimmedWindowId);
      if (match === undefined) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Window '${trimmedWindowId}' was not found. Call computer_status to list open windows.`,
        });
      }
      if (trimmedApp && !windowMatchesAppHint(match, trimmedApp)) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `Window '${trimmedWindowId}' belongs to ${match.appName}, not '${trimmedApp}'.`,
        });
      }
      resolvedWindow = match;
      resolvedTarget = grantTargetOf(match);
      resolvedLabel = match.appName;
      resolvedBundleId = match.bundleId;
      resolvedPid = match.pid;
      resolvedWindowTitle = match.title;
    } else if (trimmedApp) {
      const rawDeny = SurfacePolicy.checkHardDeny({
        surface: "computer",
        target: trimmedApp,
        targetLabel: trimmedApp,
      });
      if (rawDeny !== null) {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: rawDeny,
        });
      }
      const windows = yield* listWindowsCached(true);
      const quitting = options.action === "quit";
      const apps = yield* listAppsCached(quitting, windows);
      const lower = trimmedApp.toLowerCase();
      const named = apps.filter(
        (app) => app.bundleId?.toLowerCase() === lower || app.name.toLowerCase() === lower,
      );
      const exactApp = named.find((app) => app.running) ?? named[0];
      const [byBundle, byName, byWord, byPart, byTitle] = windowsNamed(windows, trimmedApp);
      const sure = [
        byBundle!,
        byName!,
        exactApp === undefined
          ? []
          : windows.filter(
              (win) =>
                (exactApp.pid !== undefined && win.pid === exactApp.pid) ||
                (exactApp.bundleId !== undefined && win.bundleId === exactApp.bundleId),
            ),
      ];
      // An app that is quit loses unsaved work, so a loose name must leave only one it can mean.
      const loose = quitting
        ? exactApp !== undefined
          ? []
          : [byWord!, ...(platform === "win32" ? [byTitle!] : [])]
        : exactApp !== undefined
          ? [byTitle!]
          : [byWord!, byPart!, byTitle!];
      const sureMatch = sure.find((candidates) => candidates.length > 0);
      const candidates = sureMatch ?? loose.find((some) => some.length > 0) ?? [];
      if (quitting && sureMatch === undefined) {
        const names = [...new Set(candidates.map((win) => win.appName))];
        if (names.length > 1) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: `'${trimmedApp}' could be ${names.join(" or ")}. Nothing was quit. Use the full app name.`,
          });
        }
      }
      const matchedWin = pickFrontmostWindow(candidates);
      const matchedApp =
        exactApp ??
        apps.find(
          (app) =>
            matchedWin !== undefined &&
            ((matchedWin.bundleId !== undefined &&
              app.bundleId?.toLowerCase() === matchedWin.bundleId.toLowerCase()) ||
              app.name.toLowerCase() === matchedWin.appName.toLowerCase()),
        );
      if (matchedWin !== undefined) {
        resolvedWindow = matchedWin;
        resolvedTarget = grantTargetOf(matchedWin);
        resolvedLabel = matchedWin.appName;
        resolvedBundleId = matchedWin.bundleId ?? matchedApp?.bundleId;
        resolvedLaunchPath = matchedApp?.launchPath;
        resolvedPid = matchedWin.pid ?? matchedApp?.pid;
        resolvedWindowTitle = matchedWin.title;
      } else if (matchedApp !== undefined) {
        resolvedTarget = matchedApp.bundleId ?? matchedApp.name;
        resolvedLabel = matchedApp.name;
        resolvedBundleId = matchedApp.bundleId;
        resolvedLaunchPath = matchedApp.launchPath;
        resolvedPid = matchedApp.pid;
      }
    }

    if (options.action === "quit" && resolvedPid !== undefined && storeHostPids.has(resolvedPid)) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: `${resolvedLabel} shares its process with other Store apps, so quitting it would close them too. Nothing was quit. Close its window with its Close button instead.`,
      });
    }

    // Launching or focusing a pre-approved app falls under the "view" ("Start & watch only") tier;
    // quitting an app stays gated under "full" control.
    const appTier: SurfaceAccessTier = options.action === "quit" ? "full" : "view";
    const grantId = yield* ensurePolicyAndApproval(
      caller,
      resolvedTarget,
      resolvedLabel,
      appTier,
      `${options.action} ${resolvedLabel}`,
      resolvedWindowTitle,
    );

    yield* assertRemoteAllowed(caller);
    yield* assertAgentMayOperate(caller);
    if (resolvedWindow !== undefined) {
      yield* verifyLiveTargetSafety(resolvedWindow, [], { skipSettingsPane: true });
    }

    let toolName: string;
    let toolArgs: Record<string, unknown>;
    if (options.action === "launch") {
      toolName = "launch_app";
      toolArgs = {
        ...(resolvedLaunchPath && platform === "linux" ? { launch_path: resolvedLaunchPath } : {}),
        ...(resolvedBundleId ? { bundle_id: resolvedBundleId } : {}),
        ...(resolvedLabel ? { name: resolvedLabel } : {}),
      };
    } else if (options.action === "focus") {
      if (resolvedPid === undefined && resolvedWindow === undefined) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `No open window found to focus for '${resolvedLabel}'. Launch it first with action="launch".`,
        });
      }
      toolName = "bring_to_front";
      toolArgs = {
        ...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
        ...(resolvedWindow !== undefined ? { window_id: Number(resolvedWindow.windowId) } : {}),
      };
    } else {
      if (resolvedPid === undefined) {
        return yield* new ComputerControlError({
          code: "invalid-input",
          detail: `No running process ID found to quit '${resolvedLabel}'.`,
        });
      }
      toolName = "kill_app";
      toolArgs = { pid: resolvedPid };
    }

    activeRunId = caller.runId;
    // The Linux driver waits past our timeout for a second window that a running app never opens.
    const alreadyOpen =
      options.action === "launch" &&
      platform === "linux" &&
      resolvedWindow !== undefined &&
      isWindowVisibleOnScreen(resolvedWindow);
    const toolErr = alreadyOpen
      ? null
      : extractToolResultError(
          yield* withDriverClient(
            (client) => client.callTool(toolName, toolArgs),
            () => checkAgentMayOperateSync(caller),
          ),
        );
    const ok = toolErr === null;

    if (ok && (options.action === "launch" || options.action === "focus")) {
      yield* updateControl(
        {
          activeThreadId: caller.threadId,
          activeLeaseOwner: leaseOwnerOf(caller),
          activeApp: resolvedLabel,
          ...(resolvedWindow !== undefined
            ? { activeWindowId: resolvedWindow.windowId, activeWindowTitle: resolvedWindow.title }
            : { activeWindowId: undefined, activeWindowTitle: undefined }),
        },
        false,
      );
    }

    const entry = yield* policy.recordJournal({
      ...(caller.threadId !== undefined ? { threadId: caller.threadId } : {}),
      surface: "computer",
      target: resolvedTarget,
      targetLabel: resolvedLabel,
      tool: "computer_app",
      summary: `${options.action} ${resolvedLabel}`,
      tier: appTier,
      ...(grantId !== undefined ? { grantId } : {}),
      ok,
      ...(toolErr !== null ? { error: toolErr } : {}),
    });
    yield* PubSub.publish(eventsPubSub, { type: "journalEntry", entry });
    cachedWindows = null;
    cachedApps = null;
    x11FastInput?.resetFocusCache();
    wakeCaptureNow();
    void runForked(publishInventoryIfChanged);

    return {
      ok,
      detail:
        toolErr ??
        (alreadyOpen
          ? `${resolvedLabel} is already open.`
          : `${options.action} succeeded for ${resolvedLabel}.`),
    };
  });

  const handoff: ComputerControlService["Service"]["handoff"] = Effect.fn(
    "ComputerControlService.handoff",
  )(function* (caller, options) {
    yield* assertRemoteAllowed(caller);
    if (!(yield* driver.enabled)) {
      return yield* new ComputerControlError({
        code: "disabled",
        detail: COMPUTER_DISABLED_DETAIL,
      });
    }
    if (options.action === "status") {
      return controlState;
    }
    if (options.action === "request_resume") {
      if (caller.interactionMode === "plan") {
        return yield* new ComputerControlError({
          code: "policy-denied",
          detail: "Computer resume requests are blocked in plan mode.",
        });
      }
      yield* ensureControlOrRequestResume(caller, undefined, options.reason, true);
      return controlState;
    }
    if (caller.interactionMode === "plan") {
      return yield* new ComputerControlError({
        code: "policy-denied",
        detail: "Computer handoff pause is blocked in plan mode.",
      });
    }
    yield* assertAgentMayOperate(caller);

    return yield* updateControl(
      {
        controller: "you",
        pausedByHandoff: true,
        pausedBy: "agent",
        handoffReason: options.reason ?? "The agent paused and asked you to take over.",
        activeThreadId: caller.threadId,
        activeLeaseOwner: undefined,
      },
      true,
    );
  });

  const control: ComputerControlService["Service"]["control"] = Effect.fn(
    "ComputerControlService.control",
  )(function* (input) {
    switch (input.action) {
      case "take": {
        pausedAtRunId = activeRunId;
        yield* denyAllPendingApprovals;
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: false,
            pausedBy: "user",
            handoffReason: undefined,
          },
          true,
        );
        resetCaptureBackoff();
        x11FastInput?.resetFocusCache();
        const win = yield* resolveViewerWindow();
        if (win?.pid !== undefined) {
          if (x11FastInput !== null) {
            x11FastInput.focusWindow(Math.trunc(Number(win.windowId)));
          } else {
            yield* withDriverClient((client) =>
              client.callTool("bring_to_front", {
                pid: win.pid!,
                window_id: Number(win.windowId),
              }),
            ).pipe(Effect.ignore);
          }
        }
        break;
      }
      case "release":
      case "resume":
        pausedAtRunId = undefined;
        yield* updateControl(
          {
            controller: "unclaimed",
            pausedByHandoff: false,
            pausedBy: undefined,
            handoffReason: undefined,
            activeThreadId: undefined,
          },
          true,
        );
        break;
      case "pause":
        pausedAtRunId = activeRunId;
        yield* denyAllPendingApprovals;
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            pausedBy: "user",
            handoffReason: input.reason ?? "Paused by user.",
          },
          true,
        );
        break;
      case "stop": {
        pausedAtRunId = activeRunId;
        yield* denyAllPendingApprovals;
        yield* updateControl(
          {
            controller: "you",
            pausedByHandoff: true,
            pausedBy: "user",
            handoffReason: input.reason ?? "Stopped by user.",
            activeThreadId: undefined,
          },
          true,
        );
        break;
      }
      case "dismiss": {
        yield* updateControl(
          {
            ...(controlState.controller === "agent" ? { controller: "unclaimed" as const } : {}),
            activeApp: undefined,
            activeWindowId: undefined,
            activeWindowTitle: undefined,
          },
          false,
        );
        yield* mediaHub.endStream(COMPUTER_MEDIA_STREAM_ID, "Standby.");
        break;
      }
      case "watch": {
        const windows = (yield* listWindowsCached(true)).filter(isListedWindow);
        const matched =
          (input.windowId ? windows.find((win) => win.windowId === input.windowId) : undefined) ??
          (input.app ? pickWindowNamed(windows, input.app) : undefined) ??
          windows.find((win) => win.focused) ??
          windows[0];
        if (matched === undefined) {
          return yield* new ComputerControlError({
            code: "invalid-input",
            detail: "No open non-protected app window is available to watch.",
          });
        }
        yield* updateControl(
          {
            activeApp: matched.appName,
            activeWindowId: matched.windowId,
            activeWindowTitle: matched.title,
          },
          false,
        );
        x11FastInput?.resetFocusCache();
        if (matched.pid !== undefined) {
          if (x11FastInput !== null) {
            x11FastInput.focusWindow(Math.trunc(Number(matched.windowId)));
          } else {
            yield* withDriverClient((client) =>
              client.callTool("bring_to_front", {
                pid: matched.pid!,
                window_id: Number(matched.windowId),
              }),
            ).pipe(Effect.ignore);
          }
          cachedWindows = null;
        }
        break;
      }
    }
    wakeCaptureNow();
    return yield* buildSnapshotState();
  });

  const resolveApproval: ComputerControlService["Service"]["resolveApproval"] = Effect.fn(
    "ComputerControlService.resolveApproval",
  )(function* (input) {
    const entry = pendingApprovals.get(input.approvalId);
    if (entry === undefined) {
      return yield* new ComputerControlError({
        code: "invalid-input",
        detail: "This approval request is no longer active.",
      });
    }
    yield* Deferred.succeed(entry.deferred, input.decision);
  });

  const eventsStream: Stream.Stream<ComputerEvent> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(eventsPubSub);
      const initial = yield* buildSnapshotState();
      return Stream.concat(
        Stream.succeed<ComputerEvent>({ type: "snapshot", snapshot: initial }),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  const pendingApprovalChanges: Stream.Stream<ReadonlyArray<ComputerApprovalRequest>> =
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(eventsPubSub);
        return Stream.concat(
          Stream.sync(() => Array.from(pendingApprovals.values(), (entry) => entry.request)),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (event): event is Extract<ComputerEvent, { readonly type: "approvalsChanged" }> =>
                event.type === "approvalsChanged",
            ),
            Stream.map((event) => event.pendingApprovals),
          ),
        );
      }),
    );

  // Release the agent lease so the user can interact with the app, while keeping the app visible in the panel.
  const releaseLease = Effect.suspend(() => {
    activeRunId = undefined;
    return updateControl(
      { controller: "unclaimed", activeLeaseOwner: undefined, activeThreadId: undefined },
      true,
    );
  });

  const threadlessCalls = new Map<string, { running: number; latest: number }>();
  /** Runs a call, then frees the lease of a caller that no turn end will free once it goes quiet. */
  const releasingWhenIdle =
    <Options, A>(
      call: (
        caller: ComputerCallerContext,
        options: Options,
      ) => Effect.Effect<A, ComputerControlError>,
    ) =>
    (caller: ComputerCallerContext, options: Options): Effect.Effect<A, ComputerControlError> => {
      if (caller.threadId !== undefined) return call(caller, options);
      const owner = leaseOwnerOf(caller);
      return Effect.suspend(() => {
        const calls = threadlessCalls.get(owner) ?? { running: 0, latest: 0 };
        threadlessCalls.set(owner, calls);
        calls.running += 1;
        calls.latest += 1;
        return call(caller, options).pipe(
          Effect.onExit((exit) => {
            calls.running -= 1;
            if (calls.running > 0) return Effect.void;
            const ended = calls.latest;
            const error = Option.getOrUndefined(Exit.findErrorOption(exit));
            return Effect.sleep(
              error?.detail === WAITING_FOR_CLIENT_APPROVAL
                ? APPROVAL_TIMEOUT
                : THREADLESS_LEASE_IDLE,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (calls.running > 0 || calls.latest !== ended) return Effect.void;
                  threadlessCalls.delete(owner);
                  return controlState.controller === "agent" && activeLeaseOwner === owner
                    ? releaseLease
                    : Effect.void;
                }),
              ),
              Effect.forkIn(workers),
            );
          }),
        );
      });
    };

  const releaseThreadLease = Effect.fn("ComputerControlService.releaseThreadLease")(function* (
    threadId: ThreadId,
    cancelPendingApprovals: boolean,
  ) {
    if (cancelPendingApprovals) {
      let changed = false;
      for (const [approvalId, pending] of pendingApprovals) {
        if (pending.request.threadId === threadId) {
          yield* Deferred.succeed(pending.deferred, "deny");
          pendingApprovals.delete(approvalId);
          changed = true;
        }
      }
      if (changed) {
        yield* publishApprovals;
      }
    }
    if (controlState.controller === "agent" && controlState.activeThreadId === threadId) {
      yield* releaseLease;
    }
  });

  const authorizeProofRecording: ComputerControlService["Service"]["authorizeProofRecording"] =
    Effect.fn("ComputerControlService.authorizeProofRecording")(function* (caller, options) {
      yield* assertRemoteAllowed(caller);
      yield* ensureControlOrRequestResume(caller, options?.app ?? controlState.activeApp);

      const resolved = yield* resolveTargetForAgent(
        options?.app ?? controlState.activeApp,
        options?.windowId ?? controlState.activeWindowId,
      );
      const win = resolved.kind === "window" ? resolved.window : undefined;
      const targetName = win !== undefined ? grantTargetOf(win) : "desktop";
      const targetLabel = win !== undefined ? win.appName : "Desktop";

      yield* ensurePolicyAndApproval(
        caller,
        targetName,
        targetLabel,
        "view",
        `Record ${targetLabel}`,
        win?.title,
      );
      yield* assertRemoteAllowed(caller);
      yield* assertAgentMayOperate(caller);
      const liveWin = yield* verifyLiveTargetSafety(win, [], {
        blockAnyVisibleProtected: win === undefined,
      });

      activeRunId = caller.runId;
      yield* updateControl(
        {
          controller: "agent",
          activeThreadId: caller.threadId,
          activeLeaseOwner: leaseOwnerOf(caller),
          activeApp: targetLabel,
          ...(liveWin !== undefined
            ? { activeWindowId: liveWin.windowId, activeWindowTitle: liveWin.title }
            : { activeWindowId: undefined, activeWindowTitle: undefined }),
        },
        true,
      );
      wakeCaptureNow();

      const owner = leaseOwnerOf(caller);
      return {
        allowFrame: () =>
          Effect.sync(
            () =>
              controlState.controller === "agent" &&
              !controlState.pausedByHandoff &&
              activeLeaseOwner === owner &&
              lastAgentSafeFrameOwner === owner,
          ),
      };
    });

  return ComputerControlService.of({
    snapshotState: buildSnapshotState(),
    events: eventsStream,
    pendingApprovalChanges,
    installDriver: Effect.fn("ComputerControlService.installDriver")(function* (options) {
      acquireFailureStreak = 0;
      nextAcquireRetryAtMs = 0;
      if (options?.reinstall === true) {
        yield* invalidatePooledDriver;
      }
      const host = yield* driver.ensureInstalled(options);
      yield* publishHost;
      return host;
    }),
    listApps: Effect.gen(function* () {
      const [liveApps, grants, recentJournal] = yield* Effect.all([
        listAppsCached(false),
        policy.listGrants,
        policy.recentJournal({ surface: "computer", limit: 15 }),
      ]);
      return mergeKnownComputerApps(liveApps, grants, recentJournal, controlState.activeApp);
    }),
    control,
    resolveApproval,
    takeSnapshot: releasingWhenIdle(takeSnapshot),
    act: releasingWhenIdle(act),
    appOperation: releasingWhenIdle(appOperation),
    handoff,
    authorizeProofRecording,
    notifyTurnEnded: Effect.fn("ComputerControlService.notifyTurnEnded")((threadId) =>
      releaseThreadLease(threadId, false),
    ),
    clearThread: Effect.fn("ComputerControlService.clearThread")((threadId) =>
      releaseThreadLease(threadId, true),
    ),
  });
});

export const layer = Layer.effect(ComputerControlService, make());

/** Releases an active computer control lease when the owning thread finishes a turn or is deleted. */
export const layerThreadReactor = Layer.effectDiscard(
  Effect.gen(function* () {
    const computer = yield* ComputerControlService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type === "thread.deleted" || event.type === "thread.archived") {
          return computer.clearThread(event.threadId);
        }
        if (event.type === "run.updated" && event.payload.completedAt !== null) {
          return computer.notifyTurnEnded(event.threadId);
        }
        return Effect.void;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("computer control thread reactor stopped", { cause }),
        ),
      ),
    );
    yield* forkParked(mirrorPendingApprovals(computer, orchestrator));
  }),
);

/**
 * Mirrors each thread's newest waiting approval onto the thread, so thread lists, the inbox and
 * notifications count it like a provider approval. Each event carries every pending approval.
 */
const mirrorPendingApprovals = Effect.fn("ComputerControlService.mirrorPendingApprovals")(
  function* (
    computer: ComputerControlService["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) {
    const random = yield* SecureRandom.SecureRandom;
    const mirrored = new Map<ThreadId, string>();
    const setApproval = Effect.fn("ComputerControlService.setThreadApproval")(function* (
      threadId: ThreadId,
      approval: ComputerApprovalRequest | null,
    ) {
      let pending: OrchestrationV2PendingComputerApproval | null = null;
      if (approval !== null) {
        const runId = (yield* orchestrator.getThreadShell(threadId))?.activeRunId ?? null;
        // Without an active run the marker would never count; the composer card still shows it.
        if (runId === null) return;
        pending = {
          requestId: RuntimeRequestId.make(approval.approvalId),
          runId,
          createdAt: approval.createdAt,
        };
      }
      yield* orchestrator.dispatch({
        type: "thread.computer-approval.set",
        commandId: CommandId.make(`computer-approval:${yield* random.uuidV4()}`),
        threadId,
        approval: pending,
      });
      if (approval === null) mirrored.delete(threadId);
      else mirrored.set(threadId, approval.approvalId);
    });
    yield* Stream.runForEach(computer.pendingApprovalChanges, (approvals) => {
      const newest = new Map<ThreadId, ComputerApprovalRequest>();
      for (const approval of approvals) {
        if (approval.threadId === undefined) continue;
        const current = newest.get(approval.threadId);
        if (current === undefined || current.createdAt < approval.createdAt) {
          newest.set(approval.threadId, approval);
        }
      }
      const changes = [
        ...[...newest].filter(
          ([threadId, approval]) => mirrored.get(threadId) !== approval.approvalId,
        ),
        ...[...mirrored.keys()]
          .filter((threadId) => !newest.has(threadId))
          .map((threadId) => [threadId, null] as const),
      ];
      return Effect.forEach(
        changes,
        ([threadId, approval]) =>
          setApproval(threadId, approval).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("could not mirror a computer approval onto its thread", {
                threadId,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    });
  },
);
