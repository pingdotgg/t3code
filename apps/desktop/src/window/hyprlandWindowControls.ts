// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { runDesktopCommand } from "./linuxDesktopCommand.ts";

export type HyprctlExec = (args: readonly string[]) => Promise<string>;

export function isHyprland(env: NodeJS.ProcessEnv) {
  return (
    Boolean(env.HYPRLAND_INSTANCE_SIGNATURE?.trim()) ||
    env.XDG_CURRENT_DESKTOP?.split(":").some((name) => name.trim().toLowerCase() === "hyprland") ===
      true
  );
}

export function resolveHyprlandWindowControls(input: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  pid: number;
  exec?: HyprctlExec;
  isFocused?: () => boolean;
}) {
  if (input.platform !== "linux" || !isHyprland(input.env)) return null;
  const exec = input.exec ?? ((args) => runDesktopCommand("hyprctl", args, input.env));

  // Only interpolate validated compositor addresses into Lua. Multiple AK Code windows share a PID.
  async function focusedWindow() {
    try {
      const active: unknown = JSON.parse(await exec(["-j", "activewindow"]));
      if (
        input.isFocused?.() === false ||
        !active ||
        typeof active !== "object" ||
        !("pid" in active) ||
        active.pid !== input.pid ||
        !("address" in active) ||
        typeof active.address !== "string" ||
        !/^0x[\da-f]+$/i.test(active.address)
      )
        return null;
      return {
        address: active.address,
        maximized: "fullscreen" in active && active.fullscreen === 1,
      };
    } catch {
      return null;
    }
  }

  // Hyprlang rejects Lua dispatchers. Some versions exit nonzero, others print an error.
  async function dispatch(address: string, lua: string, classic: string) {
    const result = await exec(["dispatch", lua]).catch(() => "");
    if (result.trim() === "ok") return true;
    // Classic fullscreen implicitly targets the active client, which may have changed.
    if ((await focusedWindow())?.address !== address) return false;
    return (await exec(["dispatch", classic]).catch(() => "")).trim() === "ok";
  }

  return {
    async minimize() {
      const active = await focusedWindow();
      if (!active) return false;
      return dispatch(
        active.address,
        `hl.dsp.window.move({ workspace = "special:minimized", follow = false, window = "address:${active.address}" })`,
        `movetoworkspacesilent special:minimized,address:${active.address}`,
      );
    },
    async toggleMaximize() {
      const active = await focusedWindow();
      if (!active) return false;
      return dispatch(
        active.address,
        `hl.dsp.window.fullscreen({ mode = "maximized", action = "toggle", window = "address:${active.address}" })`,
        "fullscreen 1",
      );
    },
    async readIsMaximized() {
      return (await focusedWindow())?.maximized ?? null;
    },
  };
}
