// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { expect, it } from "vite-plus/test";
import { resolveDesktopWindowTranslucency, windowMaterialOptions } from "./windowMaterial.ts";

const hyprland = { XDG_CURRENT_DESKTOP: "Hyprland" };

it("requires positive compositor blur detection before making Linux windows transparent", async () => {
  for (const response of ['{"bool":true}', '{"int":1}']) {
    const support = await resolveDesktopWindowTranslucency("linux", hyprland, async (args) =>
      args.join(" ") === "-j getoption decoration:blur:enabled" ? response : "",
    );
    expect(windowMaterialOptions(support, true, "#ffffff")).toEqual({
      transparent: true,
      backgroundColor: "#00000000",
    });
    expect(windowMaterialOptions(support, false, "#ffffff").backgroundColor).toBe("#ffffff");
  }
  for (const response of ['{"bool":false}', '{"int":0}', "garbage", "{}"]) {
    const support = await resolveDesktopWindowTranslucency("linux", hyprland, async () => response);
    expect(windowMaterialOptions(support, true, "#ffffff")).toEqual({ backgroundColor: "#ffffff" });
  }
  expect(
    await resolveDesktopWindowTranslucency("linux", hyprland, async () => {
      throw new Error("ENOENT");
    }),
  ).toBeNull();
  expect(await resolveDesktopWindowTranslucency("linux", {})).toBeNull();
  expect(await resolveDesktopWindowTranslucency("win32", hyprland)).toBeNull();
});

it("applies native macOS vibrancy only while enabled", async () => {
  const support = await resolveDesktopWindowTranslucency("darwin", {});
  expect(windowMaterialOptions(support, true, "#000000").vibrancy).toBe("under-window");
  expect(windowMaterialOptions(support, false, "#000000")).toEqual({ backgroundColor: "#000000" });
});
