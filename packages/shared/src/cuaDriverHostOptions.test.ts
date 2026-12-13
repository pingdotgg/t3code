import { describe, expect, it } from "vite-plus/test";

import { cuaDriverHostOptions } from "./cuaDriverHostOptions.ts";

describe("Cua host backend selection", () => {
  it("uses Wayland even when the compositor also exposes XWayland", () => {
    const options = cuaDriverHostOptions("/driver", "t3", "linux", {
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: ":0",
    });
    expect(options.environment).toEqual([{ name: "CUA_DRIVER_RS_ENABLE_WAYLAND", value: "1" }]);
  });

  it.each(["0", ""])("preserves an explicit opt-out (%j)", (value) => {
    const environment = { WAYLAND_DISPLAY: "wayland-0", CUA_DRIVER_RS_ENABLE_WAYLAND: value };
    expect(cuaDriverHostOptions("/driver", "t3", "linux", environment).environment).toEqual([
      { name: "CUA_DRIVER_RS_ENABLE_WAYLAND", value },
    ]);
  });

  it("does not enable Wayland for X11 or non-Linux hosts", () => {
    const x11 = cuaDriverHostOptions("/driver", "t3", "linux", { DISPLAY: ":0" });
    expect(x11.environment).toEqual([]);
    expect(x11.noOverlay).toBe(true);
    const mac = cuaDriverHostOptions("/driver", "t3", "darwin", { WAYLAND_DISPLAY: "wayland-0" });
    expect(mac.environment).toEqual([]);
    expect(mac.noOverlay).toBe(false);
  });
});
