// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { describe, expect, it } from "vite-plus/test";
import { readLinuxWindowButtonLayout } from "./linuxWindowButtonLayout.ts";

describe("Linux window button layout", () => {
  it("keeps GNOME's chosen side, order and omissions without duplicating buttons", async () => {
    const layout = await readLinuxWindowButtonLayout({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
      exec: async (command) => (command === "gsettings" ? "'close, minimize:menu,close'\n" : ""),
    });
    expect(layout).toEqual({ left: ["close", "minimize"], right: [] });
  });

  it("reads KWin decoration codes on Plasma Wayland, including the KDE 5 fallback", async () => {
    const layout = await readLinuxWindowButtonLayout({
      platform: "linux",
      env: { XDG_CURRENT_DESKTOP: "KDE", WAYLAND_DISPLAY: "wayland-0" },
      exec: async (command, args) => {
        if (command !== "kreadconfig5") throw new Error("ENOENT");
        return args.includes("ButtonsOnLeft") ? "MX\n" : "ASI\n";
      },
    });
    expect(layout).toEqual({ left: ["close"], right: ["maximize", "minimize"] });
  });

  it("uses an explicit GTK override on other Wayland compositors", async () => {
    expect(
      await readLinuxWindowButtonLayout({
        platform: "linux",
        env: { XDG_SESSION_TYPE: "wayland" },
        exec: async (command) => (command === "dconf" ? "':maximize,close'" : ""),
      }),
    ).toEqual({ left: [], right: ["maximize", "close"] });
  });

  it("retains native controls when the layout is missing or malformed", async () => {
    const input = { platform: "linux", env: { XDG_CURRENT_DESKTOP: "GNOME" } } as const;
    expect(await readLinuxWindowButtonLayout({ ...input, exec: async () => "a:b:c" })).toBeNull();
    expect(
      await readLinuxWindowButtonLayout({
        ...input,
        exec: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBeNull();
  });
});
