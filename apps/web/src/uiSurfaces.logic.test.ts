import { describe, expect, it } from "vite-plus/test";

import { PLANA_DEFAULT_HIDDEN_SURFACES, resolveUiSurfaces } from "./uiSurfaces.logic";

describe("resolveUiSurfaces", () => {
  it("renders the default T3 Code shell with every surface when no policy is set", () => {
    const ui = resolveUiSurfaces(undefined);
    expect(ui.shell).toBe("default");
    for (const surface of PLANA_DEFAULT_HIDDEN_SURFACES) {
      expect(ui.visible(surface)).toBe(true);
    }
  });

  it("hides developer/git/model surfaces by default when a policy picks the Plana shell", () => {
    const ui = resolveUiSurfaces({ shell: "plana" });
    expect(ui.shell).toBe("plana");
    for (const surface of PLANA_DEFAULT_HIDDEN_SURFACES) {
      expect(ui.visible(surface)).toBe(false);
    }
    expect(ui.settingsSectionVisible("/settings/providers")).toBe(true);
  });

  it("hides the Settings rows of the settings a policy hides", () => {
    const ui = resolveUiSurfaces({ hiddenSettings: ["chatWidth", "defaultRuntimeMode"] });
    expect(ui.settingRowVisible("chat-width")).toBe(false);
    expect(ui.settingRowVisible("default-permissions")).toBe(false);
    expect(ui.settingRowVisible("language")).toBe(true);
    expect(ui.settingRowVisible(undefined)).toBe(true);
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
