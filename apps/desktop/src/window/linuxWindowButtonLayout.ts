// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import type { DesktopWindowButton, DesktopWindowButtonLayout } from "@t3tools/contracts/ipc";
import { runDesktopCommand } from "./linuxDesktopCommand.ts";

export function parseGnomeButtonLayout(raw: string): DesktopWindowButtonLayout | null {
  const sides = raw
    .trim()
    .replace(/^'(.*)'$/, "$1")
    .split(":");
  if (sides.length !== 2) return null;
  const seen = new Set<DesktopWindowButton>();
  const parseSide = (side: string) => {
    const buttons: DesktopWindowButton[] = [];
    for (const token of side.split(",")) {
      const name = token.trim();
      if (name !== "minimize" && name !== "maximize" && name !== "close") continue;
      if (seen.has(name)) continue;
      seen.add(name);
      buttons.push(name);
    }
    return buttons;
  };
  return { left: parseSide(sides[0]!), right: parseSide(sides[1]!) };
}

export async function readLinuxWindowButtonLayout(input: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exec?: typeof runDesktopCommand;
}): Promise<DesktopWindowButtonLayout | null> {
  if (input.platform !== "linux") return null;
  const { env, exec = runDesktopCommand } = input;
  const desktops = env.XDG_CURRENT_DESKTOP?.toLowerCase()
    .split(":")
    .map((name) => name.trim());
  try {
    if (desktops?.includes("kde") || env.KDE_FULL_SESSION === "true") {
      const readSide = async (key: string, fallback: string) => {
        const args = [
          "--file",
          "kwinrc",
          "--group",
          "org.kde.kdecoration2",
          "--key",
          key,
          "--default",
          fallback,
        ];
        const side = await exec("kreadconfig6", args, env).catch(() =>
          exec("kreadconfig5", args, env),
        );
        const names: Record<string, string> = { I: "minimize", A: "maximize", X: "close" };
        return Array.from(side.trim(), (code) => names[code]).join(",");
      };
      const sides = await Promise.all([
        readSide("ButtonsOnLeft", "MS"),
        readSide("ButtonsOnRight", "IAX"),
      ]);
      return parseGnomeButtonLayout(sides.join(":"));
    }
    if (desktops?.includes("gnome")) {
      return parseGnomeButtonLayout(
        await exec("gsettings", ["get", "org.gnome.desktop.wm.preferences", "button-layout"], env),
      );
    }
    // Other Wayland compositors can share GTK overrides, but GNOME's close-only default isn't theirs.
    if (
      env.WAYLAND_DISPLAY ||
      env.XDG_SESSION_TYPE === "wayland" ||
      env.HYPRLAND_INSTANCE_SIGNATURE
    ) {
      return parseGnomeButtonLayout(
        await exec("dconf", ["read", "/org/gnome/desktop/wm/preferences/button-layout"], env),
      );
    }
  } catch {
    return null;
  }
  return null;
}
