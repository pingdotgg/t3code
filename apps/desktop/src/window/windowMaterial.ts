// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { BrowserWindowConstructorOptions } from "electron";
import { isHyprland, type HyprctlExec } from "./hyprlandWindowControls.ts";
import { runDesktopCommand } from "./linuxDesktopCommand.ts";

export async function resolveDesktopWindowTranslucency(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exec: HyprctlExec = (args) => runDesktopCommand("hyprctl", args, env),
) {
  if (platform === "darwin") return "native";
  if (platform !== "linux" || !isHyprland(env)) return null;
  try {
    const option: unknown = JSON.parse(await exec(["-j", "getoption", "decoration:blur:enabled"]));
    if (!option || typeof option !== "object") return null;
    if ("bool" in option) return option.bool === true ? "compositor" : null;
    if ("int" in option && option.int === 1) return "compositor";
  } catch {
    return null;
  }
  return null;
}

export type WindowTranslucency = Awaited<ReturnType<typeof resolveDesktopWindowTranslucency>>;

export function windowMaterialOptions(
  support: WindowTranslucency,
  enabled: boolean,
  opaqueColor: string,
) {
  // Electron fixes the alpha channel at creation. An opaque background hides it when disabled.
  return {
    backgroundColor: support && enabled ? "#00000000" : opaqueColor,
    ...(support === "compositor" ? { transparent: true } : {}),
    ...(support === "native" && enabled
      ? { vibrancy: "under-window", visualEffectState: "followWindow" }
      : {}),
  } satisfies BrowserWindowConstructorOptions;
}
