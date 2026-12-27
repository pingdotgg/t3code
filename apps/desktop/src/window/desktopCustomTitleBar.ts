// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { DesktopWindowButtonLayout, DesktopWindowControl } from "@t3tools/contracts/ipc";
import type { BrowserWindow } from "electron";
import { isHyprland, resolveHyprlandWindowControls } from "./hyprlandWindowControls.ts";
import { readLinuxWindowButtonLayout } from "./linuxWindowButtonLayout.ts";

export async function resolveDesktopCustomTitleBar(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<DesktopWindowButtonLayout | null> {
  if (platform !== "linux") return null;
  const layout = await readLinuxWindowButtonLayout({ platform, env });
  if (layout && (layout.left.length || layout.right.length)) return layout;
  return isHyprland(env) ? { left: [], right: ["minimize", "maximize", "close"] } : null;
}

export async function runWindowControl(
  window: BrowserWindow,
  action: DesktopWindowControl,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) {
  const isFocused = () => !window.isDestroyed() && window.isFocused();
  if (!isFocused()) return null;
  const hyprland = resolveHyprlandWindowControls({ platform, env, pid: process.pid, isFocused });
  if (action === "isMaximized") {
    return hyprland ? hyprland.readIsMaximized() : window.isMaximized();
  }
  if (action === "close") {
    window.close();
    return null;
  }
  const handled =
    action === "minimize" ? await hyprland?.minimize() : await hyprland?.toggleMaximize();
  if (!handled && isFocused()) {
    if (action === "minimize") window.minimize();
    else if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  }
  return null;
}
