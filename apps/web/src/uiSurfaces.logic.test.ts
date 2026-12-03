import { describe, expect, it } from "vite-plus/test";

import { resolveUiSurfaces } from "./uiSurfaces.logic";

describe("resolveUiSurfaces", () => {
  it("shows everything in the Plana shell without a ui policy", () => {
    const ui = resolveUiSurfaces(undefined);
    expect(ui.shell).toBe("plana");
    expect(ui.visible("git")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(true);
  });

  it("hides only the listed surfaces and settings sections", () => {
    const ui = resolveUiSurfaces({
      shell: "default",
      hidden: ["modelPicker"],
      settingsSections: ["/settings/appearance"],
    });
    expect(ui.shell).toBe("default");
    expect(ui.visible("modelPicker")).toBe(false);
    expect(ui.visible("accessControls")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/appearance")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(false);
  });
});
