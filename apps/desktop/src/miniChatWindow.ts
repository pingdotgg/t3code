// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from "electron";

export const MINI_CHAT_WINDOW_SIZE = { width: 440, height: 640 } as const;
const MINI_CHAT_WINDOW_MIN_SIZE = { width: 360, height: 420 } as const;
export const MINI_CHAT_COMPACT_SIZE = { width: 620, height: 268 } as const;

/**
 * The mini chat's frame at `size`, over the frame it has now: the same top edge and
 * centre, kept inside the display's work area.
 */
export function miniChatBoundsOver(
  source: Rectangle,
  workArea: Rectangle,
  size: { readonly width: number; readonly height: number } = MINI_CHAT_WINDOW_SIZE,
): Rectangle {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  const x = source.x + Math.round((source.width - width) / 2);
  return {
    x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width)),
    y: Math.max(workArea.y, Math.min(source.y, workArea.y + workArea.height - height)),
    width,
    height,
  };
}

export function miniChatWindowOptions(
  workArea: Rectangle,
  mac: boolean,
): BrowserWindowConstructorOptions {
  return {
    ...quickChatWindowBounds(workArea, MINI_CHAT_COMPACT_SIZE),
    ...(mac ? { type: "panel" as const } : {}),
    minWidth: 380,
    minHeight: 220,
    alwaysOnTop: true,
    fullscreenable: false,
    maximizable: false,
    skipTaskbar: true,
  };
}

export function expandMiniChat(child: BrowserWindow, workArea: Rectangle): void {
  child.setBounds(miniChatBoundsOver(child.getBounds(), workArea));
  child.setMinimumSize(MINI_CHAT_WINDOW_MIN_SIZE.width, MINI_CHAT_WINDOW_MIN_SIZE.height);
}

/** Centered on the display, a little under a fifth of the way down, like Spotlight. */
export function quickChatWindowBounds(
  workArea: Rectangle,
  size: { readonly width: number; readonly height: number },
): Rectangle {
  const width = Math.min(size.width, workArea.width);
  const height = Math.min(size.height, workArea.height);
  const preferredY = workArea.y + Math.round(workArea.height * 0.18);
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: Math.min(preferredY, workArea.y + workArea.height - height),
    width,
    height,
  };
}
