import { readMobileThemeImport } from "@t3tools/client-runtime/theme-editor";
import { customMobileThemeId } from "@t3tools/shared/mobileTheme";
import { describe, expect, it } from "vite-plus/test";

import { getMobileTerminalTheme } from "./terminalTheme";

describe("getMobileTerminalTheme", () => {
  it("keeps the terminal light when a light theme's canvas and terminal are translucent", () => {
    const { theme } = readMobileThemeImport(
      JSON.stringify({
        version: 1,
        name: "Glass",
        appearance: "light",
        colors: { canvas: "#ffffff33", terminalBackground: "#ffffff33" },
      }),
      [],
    );

    expect(getMobileTerminalTheme(customMobileThemeId(theme), "light", [theme]).background).toBe(
      "#ffffff",
    );
  });
});
