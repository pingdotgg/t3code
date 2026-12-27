// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { describe, expect, it } from "vite-plus/test";
import { resolveHyprlandWindowControls, type HyprctlExec } from "./hyprlandWindowControls.ts";

const session = {
  platform: "linux",
  env: { HYPRLAND_INSTANCE_SIGNATURE: "test" },
  pid: 42,
} as const;
const active = { address: "0xabc", pid: 42, fullscreen: 1 };

function controls(exec: HyprctlExec) {
  return resolveHyprlandWindowControls({ ...session, exec })!;
}

describe("Hyprland window controls", () => {
  it.each([true, false])("minimizes silently and toggles maximized mode (Lua %s)", async (lua) => {
    const actions: string[] = [];
    const window = controls(async ([command, value]) => {
      if (command === "-j" && value === "activewindow") return JSON.stringify(active);
      if (command !== "dispatch" || !value) throw new Error("unexpected command");
      if (!lua && value.startsWith("hl.")) return "unknown dispatcher";
      actions.push(value);
      return "ok\n";
    });
    expect(await window.readIsMaximized()).toBe(true);
    expect(await window.toggleMaximize()).toBe(true);
    expect(await window.minimize()).toBe(true);
    expect(actions).toEqual(
      lua
        ? [
            'hl.dsp.window.fullscreen({ mode = "maximized", action = "toggle", window = "address:0xabc" })',
            'hl.dsp.window.move({ workspace = "special:minimized", follow = false, window = "address:0xabc" })',
          ]
        : ["fullscreen 1", "movetoworkspacesilent special:minimized,address:0xabc"],
    );
  });

  it("does not maximize another client if focus moved during classic fallback", async () => {
    let dispatched = 0;
    const window = controls(async ([command]) => {
      if (command === "-j")
        return JSON.stringify(dispatched ? { ...active, address: "0xdef" } : active);
      dispatched++;
      throw new Error("unknown dispatcher");
    });
    expect(await window.toggleMaximize()).toBe(false);
    expect(dispatched).toBe(1);
  });

  it.each([
    { ...active, pid: 55 },
    { ...active, address: '0xab" })' },
  ])("ignores foreign or invalid targets %j", async (client) => {
    const commands: string[] = [];
    const window = controls(async (args) => {
      commands.push(args.join(" "));
      return JSON.stringify(client);
    });
    expect(await window.minimize()).toBe(false);
    expect(commands).toEqual(["-j activewindow"]);
  });

  it("falls back to Electron outside Hyprland or without hyprctl", async () => {
    expect(resolveHyprlandWindowControls({ ...session, env: {} })).toBeNull();
    const missing = controls(async () => {
      throw new Error("ENOENT");
    });
    expect(await missing.toggleMaximize()).toBe(false);
    expect(await missing.readIsMaximized()).toBeNull();
  });
});
