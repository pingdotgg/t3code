// oxlint-disable effecttsgo/node-builtin-import -- This native boundary keeps one JXA process open while the permission helper tracks System Settings.
import * as NodeChildProcess from "node:child_process";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { JXA_STDIN_ARGS, sendJxaScript } from "../electron/MacJxa.ts";
import settingsWindowScript from "./settingsWindow.jxa.js?raw";

const SettingsWindow = Schema.NullOr(
  Schema.Struct({
    x: Schema.Finite,
    y: Schema.Finite,
    width: Schema.Finite,
    height: Schema.Finite,
    frontmost: Schema.Boolean,
  }),
);
export type SettingsWindow = typeof SettingsWindow.Type;
const decodeSettingsWindow = Schema.decodeUnknownSync(Schema.fromJsonString(SettingsWindow));

const HELPER_WIDTH = 560;
const HELPER_HEIGHT = 140;
const SIDEBAR_WIDTH = 216;
const INSET = 16;
const OUTSIDE_GAP = 12;
const MIN_OUTSIDE_WIDTH = 340;
const MAX_SIDE_WIDTH = 420;
const TOP_CLEARANCE = 56;
// macOS 27 (Darwin 26/27) removed drag-and-drop into System Settings privacy lists.
const MACOS_DROP_REMOVED_MAJOR = 27;
const DARWIN_DROP_REMOVED_MAJOR = 26;

export type MacPermissionHelperPlacement = "inside-bottom" | "outside";

export interface SettingsHelperBoundsOptions {
  readonly placement?: MacPermissionHelperPlacement;
  readonly workArea?: Electron.Rectangle;
}

export function macSettingsSupportsAppDrop(
  systemVersion?: string,
  kernelRelease?: string,
): boolean {
  if (systemVersion) {
    const major = Number.parseInt(systemVersion, 10);
    if (Number.isFinite(major)) return major < MACOS_DROP_REMOVED_MAJOR;
  }
  if (kernelRelease) {
    const darwinMajor = Number.parseInt(kernelRelease, 10);
    if (Number.isFinite(darwinMajor)) return darwinMajor < DARWIN_DROP_REMOVED_MAJOR;
  }
  return true;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

export function settingsHelperBounds(
  settings: NonNullable<SettingsWindow>,
  options?: SettingsHelperBoundsOptions,
): Electron.Rectangle {
  if (options?.placement !== "outside") {
    const width = Math.min(HELPER_WIDTH, settings.width - SIDEBAR_WIDTH - INSET * 2);
    return {
      x: Math.round(settings.x + SIDEBAR_WIDTH + (settings.width - SIDEBAR_WIDTH - width) / 2),
      y: Math.round(settings.y + settings.height - HELPER_HEIGHT - INSET),
      width: Math.round(width),
      height: HELPER_HEIGHT,
    };
  }

  const workArea = options.workArea;
  const preferredWidth = Math.min(
    HELPER_WIDTH,
    Math.max(MIN_OUTSIDE_WIDTH, settings.width - INSET * 2),
  );
  const horizontalWidth = workArea ? Math.min(preferredWidth, workArea.width) : preferredWidth;
  const centeredX = settings.x + (settings.width - horizontalWidth) / 2;
  const horizontalX = workArea
    ? clamp(centeredX, workArea.x, workArea.x + workArea.width - horizontalWidth)
    : centeredX;

  const belowY = settings.y + settings.height + OUTSIDE_GAP;
  if (!workArea || belowY + HELPER_HEIGHT <= workArea.y + workArea.height) {
    const y = workArea ? Math.max(workArea.y, belowY) : belowY;
    return {
      x: Math.round(horizontalX),
      y: Math.round(y),
      width: Math.round(horizontalWidth),
      height: HELPER_HEIGHT,
    };
  }

  const workAreaRight = workArea.x + workArea.width;
  const workAreaBottom = workArea.y + workArea.height;
  const aboveY = settings.y - HELPER_HEIGHT - OUTSIDE_GAP;
  if (aboveY >= workArea.y && aboveY + HELPER_HEIGHT <= workAreaBottom) {
    return {
      x: Math.round(horizontalX),
      y: Math.round(aboveY),
      width: Math.round(horizontalWidth),
      height: HELPER_HEIGHT,
    };
  }

  const rightX = settings.x + settings.width + OUTSIDE_GAP;
  const rightSpace = workAreaRight - rightX;
  if (rightX >= workArea.x && rightSpace >= MIN_OUTSIDE_WIDTH) {
    const width = Math.min(MAX_SIDE_WIDTH, rightSpace);
    return {
      x: Math.round(rightX),
      y: Math.round(clamp(settings.y + INSET, workArea.y, workAreaBottom - HELPER_HEIGHT)),
      width: Math.round(width),
      height: HELPER_HEIGHT,
    };
  }

  const leftEdge = settings.x - OUTSIDE_GAP;
  const leftSpace = leftEdge - workArea.x;
  if (leftEdge <= workAreaRight && leftSpace >= MIN_OUTSIDE_WIDTH) {
    const width = Math.min(MAX_SIDE_WIDTH, leftSpace);
    return {
      x: Math.round(leftEdge - width),
      y: Math.round(clamp(settings.y + INSET, workArea.y, workAreaBottom - HELPER_HEIGHT)),
      width: Math.round(width),
      height: HELPER_HEIGHT,
    };
  }

  // Settings fills the work area in every direction; stay near the top so the bottom + button stays clear.
  const fallbackWidth = Math.min(
    HELPER_WIDTH,
    Math.max(200, settings.width - SIDEBAR_WIDTH - INSET * 2),
    workArea.width,
  );
  const fallbackX = clamp(
    settings.x + SIDEBAR_WIDTH + (settings.width - SIDEBAR_WIDTH - fallbackWidth) / 2,
    workArea.x,
    workAreaRight - fallbackWidth,
  );
  return {
    x: Math.round(fallbackX),
    y: Math.round(clamp(settings.y + TOP_CLEARANCE, workArea.y, workAreaBottom - HELPER_HEIGHT)),
    width: Math.round(fallbackWidth),
    height: HELPER_HEIGHT,
  };
}

export function watchMacSettingsWindow(
  onChange: (window: SettingsWindow) => void,
  onUnavailable: () => void,
): () => void {
  const child = NodeChildProcess.spawn("/usr/bin/osascript", JXA_STDIN_ARGS, {
    stdio: ["pipe", "pipe", "ignore"],
  });
  sendJxaScript(child.stdin, settingsWindowScript);
  let pending = "";
  let closed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    let end: number;
    while ((end = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (closed) return;
      let settings: SettingsWindow;
      try {
        settings = decodeSettingsWindow(line);
      } catch {
        onUnavailable();
        continue;
      }
      onChange(settings);
    }
  });
  const onExit = () => {
    if (!closed) onUnavailable();
  };
  child.on("error", onExit);
  child.on("exit", onExit);
  return () => {
    closed = true;
    child.stdout.removeAllListeners("data");
    child.kill();
  };
}
