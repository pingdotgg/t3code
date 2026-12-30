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

// From macOS 27.3 the privacy lists in System Settings ignore dropped apps.
export function macSettingsAcceptsAppDrop(systemVersion: string): boolean {
  const [major = 0, minor = 0] = systemVersion.split(".").map(Number);
  return major < 27 || (major === 27 && minor < 3);
}

export function settingsHelperBounds(settings: NonNullable<SettingsWindow>): Electron.Rectangle {
  const sidebarWidth = 216;
  const inset = 16;
  const width = Math.min(560, settings.width - sidebarWidth - inset * 2);
  return {
    x: Math.round(settings.x + sidebarWidth + (settings.width - sidebarWidth - width) / 2),
    y: Math.round(settings.y + settings.height - 140 - inset),
    width: Math.round(width),
    height: 140,
  };
}

/** Keeps the helper off the + button, which can be anywhere in the Settings content. */
export function settingsHelperBoundsOutside(
  settings: NonNullable<SettingsWindow>,
  workArea: Electron.Rectangle,
): Electron.Rectangle {
  const height = 140;
  const gap = 12;
  const minWidth = 400;
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;
  const place = (x: number, y: number, width: number) => ({
    x: Math.round(Math.max(workArea.x, Math.min(x, right - width))),
    y: Math.round(Math.max(workArea.y, Math.min(y, bottom - height))),
    width: Math.floor(width),
    height,
  });

  const width = Math.min(560, workArea.width);
  const centeredX = settings.x + (settings.width - width) / 2;
  const below = settings.y + settings.height + gap;
  if (below + height <= bottom) return place(centeredX, below, width);
  const above = settings.y - gap - height;
  if (above >= workArea.y) return place(centeredX, above, width);

  const rightX = settings.x + settings.width + gap;
  const rightWidth = Math.min(width, right - rightX);
  if (rightWidth >= minWidth) return place(rightX, settings.y, rightWidth);
  const leftWidth = Math.min(width, settings.x - gap - workArea.x);
  if (leftWidth >= minWidth) return place(settings.x - gap - leftWidth, settings.y, leftWidth);

  // No room around Settings: cover the top of its content, because + sits below the list.
  const inside = settingsHelperBounds(settings);
  return place(inside.x, settings.y + 56, inside.width);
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
