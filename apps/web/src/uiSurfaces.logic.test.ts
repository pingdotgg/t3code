import { describe, expect, it } from "vite-plus/test";

import { PLANA_DEFAULT_HIDDEN_SURFACES, resolveUiSurfaces } from "./uiSurfaces.logic";

describe("resolveUiSurfaces", () => {
  it("hides developer/git/model surfaces by default in the Plana shell without a ui policy", () => {
    const ui = resolveUiSurfaces(undefined);
    expect(ui.shell).toBe("plana");
    for (const surface of PLANA_DEFAULT_HIDDEN_SURFACES) {
      expect(ui.visible(surface)).toBe(false);
    }
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(true);
  });

  it("lets a policy override Plana defaults with an explicit empty hidden list", () => {
    const ui = resolveUiSurfaces({ shell: "plana", hidden: [] });
    expect(ui.shell).toBe("plana");
    expect(ui.visible("git")).toBe(true);
    expect(ui.visible("dev")).toBe(true);
    expect(ui.visible("modelPicker")).toBe(true);
  });

  it("shows everything in the default shell unless listed in hidden", () => {
    const ui = resolveUiSurfaces({
      shell: "default",
      hidden: ["modelPicker"],
      settingsSections: ["/settings/appearance"],
    });
    expect(ui.shell).toBe("default");
    expect(ui.visible("modelPicker")).toBe(false);
    expect(ui.visible("git")).toBe(true);
    expect(ui.visible("accessControls")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/appearance")).toBe(true);
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(false);
  });
});
